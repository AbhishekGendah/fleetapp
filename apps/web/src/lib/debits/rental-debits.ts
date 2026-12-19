import {
  oneOffNoticeDate,
  operatorSettingsSchema,
  readSettings,
  todayInTimeZone,
  type DebitCollectionPlan,
  type DebitLeftOutReason,
  type DebitRetryKind,
  type RentalStatus,
} from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import {
  debitItems,
  debitNotices,
  debitPlans,
  ledgerLines,
  paymentLedgerLines,
  rentals,
} from "@fleetapp/db/schema";
import { qualified } from "@fleetapp/db/qualified";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, desc, eq, isNull, sql } from "drizzle-orm";

import { collectionChoicesFor, isStripeReadyFor } from "./debit-plans";
import { loadRentalDebits, type RentalDebitRow } from "./debit-queries";
import {
  type DebitRetryRow,
  nextStepFactsOf,
  retryFactsOf,
  selectPartsLeftByRetries,
  selectRetries,
} from "./debit-retry-records";
import type { ClearedDebit } from "./last-cleared-text";
import {
  currentNoticeOf,
  NOTICE_OF_PLAN,
  PARTS_DEALT_WITH,
  PLAN_NOTICE_COLUMNS,
} from "./plan-notices";

/** A one-off charge's plan, as the rental's Money card shows and changes it. */
export interface ChargePlanRow {
  ledgerLineId: string;
  plan: DebitCollectionPlan;
  weeks: number | null;
  /** Parts already dealt with (in a debit, or left out of one with nothing left to take): none means it can still be changed. */
  partsDealtWith: number;
  /**
   * Its current notice's first debit day; none until its invoice is emailed
   * with this plan's debit stated, after a change of plan, or once it lapsed.
   */
  noticeDate: string | null;
  /** The charge itself, as the Renter reads it. */
  description: string;
  amountCents: number;
  /** Reversed: no longer owed, so never debited. */
  isReversed: boolean;
}

/** A planned charge still to be debited (in part, for a split): planned for a debit, not reversed. */
export function isWaitingForDebit(plan: ChargePlanRow): boolean {
  const parts = plan.plan === "split" ? (plan.weeks ?? 0) : 1;
  return plan.plan !== "not_debited" && !plan.isReversed && plan.partsDealtWith < parts;
}

/**
 * A part left out of its debit for good (nothing was left to take for it
 * when its turn came), as the rental's page lists it.
 */
export interface LeftOutPartRow {
  id: string;
  /** Always set for a part left out; kept loose as the column allows none. */
  reason: DebitLeftOutReason | null;
  leftOutAt: Date;
  /** The rent week it was for; none for a one-off charge. */
  weekStartsAt: Date | null;
  /** The charge itself, as the Renter reads it. */
  description: string;
  /** An earlier debit for the same charge had been taken back by the bank by then. */
  wasDebitTakenBack: boolean;
}

/**
 * Whether, when a part was left out, the bank had taken back a debit that
 * collected for the same charge and the business had not won it back: the
 * debit's own parts, the line that took its money back, and no line since
 * for the same dispute giving it back.
 */
const WAS_DEBIT_TAKEN_BACK = sql<boolean>`exists (
  select 1
  from ${debitItems} as earlier
  inner join ${paymentLedgerLines} as lost
    on lost.operator_id = earlier.operator_id
    and lost.payment_id = earlier.payment_id
    and lost.reason = 'dispute_lost'
  where earlier.operator_id = ${qualified(debitItems.operatorId)}
    and earlier.ledger_line_id = ${qualified(debitItems.ledgerLineId)}
    and lost.created_at <= ${qualified(debitItems.createdAt)}
    and not exists (
      select 1
      from ${paymentLedgerLines} as won
      where won.operator_id = lost.operator_id
        and won.payment_id = lost.payment_id
        and won.stripe_object_id = lost.stripe_object_id
        and won.reason = 'dispute_won'
    )
)`;

async function loadLeftOutParts(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<LeftOutPartRow[]> {
  return tx
    .select({
      id: debitItems.id,
      reason: debitItems.leftOutReason,
      leftOutAt: debitItems.createdAt,
      weekStartsAt: ledgerLines.periodStartsAt,
      description: ledgerLines.description,
      wasDebitTakenBack: WAS_DEBIT_TAKEN_BACK,
    })
    .from(debitItems)
    .innerJoin(
      ledgerLines,
      and(
        eq(ledgerLines.id, debitItems.ledgerLineId),
        eq(ledgerLines.operatorId, debitItems.operatorId),
      ),
    )
    .where(
      and(
        eq(debitItems.operatorId, operatorId),
        eq(debitItems.rentalId, rentalId),
        isNull(debitItems.paymentId),
      ),
    )
    .orderBy(desc(debitItems.createdAt));
}

/** The day a one-off charge added now could first be debited, and today, on the business's clock. */
export interface NoticeClock {
  today: string;
  /** Today plus the rental's notice period (its settings copy, rule 14). */
  expectedNoticeDate: string;
}

/** The rental's notice clock, from its settings copy. */
function noticeClockOf(
  settingsSnapshot: Record<string, unknown>,
  clock: { now: Date; timeZone: string },
): NoticeClock {
  const { oneOffNoticeDays } = readSettings(operatorSettingsSchema, settingsSnapshot);
  return {
    today: todayInTimeZone(clock.now, clock.timeZone),
    expectedNoticeDate: oneOffNoticeDate(clock.now, clock.timeZone, oneOffNoticeDays),
  };
}

/**
 * A debit on a rental with what the app booked after it or made it as
 * (docs/plans/phase-4-slice-6c.md): a second try or a re-send.
 */
export interface RentalDebit extends RentalDebitRow {
  /** The try booked after it failed, if one was. */
  retry: DebitRetryRow | null;
  /** It was itself a second try: there is never a third. */
  wasSecondTry: boolean;
  /** The kind of try it was made as; none for a first try. */
  madeAs: DebitRetryKind | null;
  /** The lines of its parts that its try, once made, did not carry. */
  leftLineIds: readonly string[];
}

/** What the rental's page shows about its debits (docs/plans/phase-4-slice-5.md, Screens). */
export interface RentalDebitState {
  debits: RentalDebit[];
  /** Parts never debited because nothing was left to take for them, newest first. */
  leftOut: LeftOutPartRow[];
  /** The ways a new one-off charge can be collected; none without a working direct debit. */
  choices: DebitCollectionPlan[];
  /** The rental's default for a one-off charge, from its settings copy (rule 14). */
  defaultCollection: DebitCollectionPlan;
  isPaused: boolean;
  plans: ChargePlanRow[];
  pending: { cents: number; since: Date } | null;
  lastCleared: ClearedDebit | null;
  notice: NoticeClock;
}

/** The most recent debit that cleared (the debits come newest first), with whose time its time is. */
function lastClearedOf(debits: RentalDebitRow[]): ClearedDebit | null {
  const cleared = debits.find(
    (debit) => debit.status === "succeeded" || debit.status === "refunded",
  );
  return cleared?.outcomeAt
    ? {
        amountCents: cleared.amountCents,
        at: cleared.outcomeAt,
        isStripeTime: cleared.isStripeOutcomeTime,
      }
    : null;
}

export async function loadRentalDebitState(
  database: AnyDatabase,
  operatorId: string,
  rental: {
    id: string;
    renterId: string;
    status: RentalStatus;
    settingsSnapshot: Record<string, unknown>;
  },
  clock: { now: Date; timeZone: string },
): Promise<RentalDebitState> {
  const isStripeReady = await isStripeReadyFor(database, operatorId);
  const [debitRows, inTenant] = await Promise.all([
    loadRentalDebits(database, operatorId, rental.id),
    withTenant(database, operatorId, async (tx) => ({
      retries: retryFactsOf(await selectRetries(tx, operatorId, { rentalIds: [rental.id] })),
      partsLeft: await selectPartsLeftByRetries(tx, operatorId, rental.id),
      choices: await collectionChoicesFor(tx, operatorId, rental, isStripeReady),
      leftOut: await loadLeftOutParts(tx, operatorId, rental.id),
      paused: await tx
        .select({ at: rentals.debitsPausedAt })
        .from(rentals)
        .where(and(eq(rentals.id, rental.id), eq(rentals.operatorId, operatorId))),
      plans: await tx
        .select({
          ledgerLineId: debitPlans.ledgerLineId,
          plan: debitPlans.plan,
          weeks: debitPlans.weeks,
          partsDealtWith: PARTS_DEALT_WITH,
          ...PLAN_NOTICE_COLUMNS,
          description: ledgerLines.description,
          amountCents: ledgerLines.amountCents,
          isReversed: sql<boolean>`exists (select 1 from ${ledgerLines} reversal
            where reversal.reverses_id = ${qualified(debitPlans.ledgerLineId)})`,
        })
        .from(debitPlans)
        .leftJoin(debitNotices, NOTICE_OF_PLAN)
        .innerJoin(
          ledgerLines,
          and(
            eq(ledgerLines.id, debitPlans.ledgerLineId),
            eq(ledgerLines.operatorId, debitPlans.operatorId),
          ),
        )
        .where(and(eq(debitPlans.operatorId, operatorId), eq(debitPlans.rentalId, rental.id))),
    })),
  ]);
  const debits = debitRows.map((debit): RentalDebit => ({
    ...debit,
    ...nextStepFactsOf(inTenant.retries, debit.id),
    madeAs: inTenant.retries.madeAs.get(debit.id) ?? null,
    leftLineIds: inTenant.partsLeft.get(debit.id) ?? [],
  }));
  const pendingDebits = debits.filter((debit) => debit.status === "pending");
  const oldestPending = pendingDebits.at(-1);
  return {
    debits,
    leftOut: inTenant.leftOut,
    choices: inTenant.choices,
    defaultCollection: readSettings(operatorSettingsSchema, rental.settingsSnapshot)
      .oneOffChargeCollection,
    isPaused: Boolean(inTenant.paused[0]?.at),
    plans: inTenant.plans.map(({ noticeId, noticeDate, partsBefore, ...plan }) => ({
      ...plan,
      noticeDate:
        currentNoticeOf(
          { noticeId, noticeDate, partsBefore },
          plan.partsDealtWith,
          todayInTimeZone(clock.now, clock.timeZone),
        )?.noticeDate ?? null,
    })),
    pending: oldestPending
      ? {
          cents: pendingDebits.reduce((total, debit) => total + debit.amountCents, 0),
          since: oldestPending.requestedAt,
        }
      : null,
    lastCleared: lastClearedOf(debits),
    notice: noticeClockOf(rental.settingsSnapshot, clock),
  };
}

/**
 * The ways a new one-off charge on this rental can be collected, its
 * default, and the day it could first be debited (from a damage record).
 */
export async function loadCollectionChoices(
  database: AnyDatabase,
  operatorId: string,
  rentalId: string,
  clock: { now: Date; timeZone: string },
): Promise<Pick<RentalDebitState, "choices" | "defaultCollection" | "notice">> {
  const isStripeReady = await isStripeReadyFor(database, operatorId);
  return withTenant(database, operatorId, async (tx) => {
    const [rental] = await tx
      .select({
        renterId: rentals.renterId,
        status: rentals.status,
        settingsSnapshot: rentals.settingsSnapshot,
      })
      .from(rentals)
      .where(and(eq(rentals.id, rentalId), eq(rentals.operatorId, operatorId)));
    const snapshot = rental?.settingsSnapshot ?? {};
    const defaultCollection = readSettings(operatorSettingsSchema, snapshot).oneOffChargeCollection;
    return {
      choices: rental ? await collectionChoicesFor(tx, operatorId, rental, isStripeReady) : [],
      defaultCollection,
      notice: noticeClockOf(snapshot, clock),
    };
  });
}
