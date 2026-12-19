import {
  type DebitRetryKind,
  type DebitRetryReason,
  type DebitRetryState,
  type DebitTryKind,
  type DebitedRental,
  describeErrorForLog,
  doesFailureAllowRetry,
  isCheckViolation,
  isRentalOpenForRetry,
  MAXIMUM_ONE_OFF_NOTICE_DAYS,
  operatorSettingsSchema,
  type PaymentPurpose,
  readSettings,
  retryCarryOf,
  type RetryHold,
  type RetryOutlook,
  type RetryStanding,
  retryToBook,
} from "@fleetapp/core";
import { recordActivity } from "@fleetapp/db/activity";
import type { AnyTransaction } from "@fleetapp/db/client";
import { qualified } from "@fleetapp/db/qualified";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  debitItems,
  debitRetries,
  ledgerLines,
  operators,
  payments,
  rentals,
} from "@fleetapp/db/schema";
import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { businessDayOf } from "../payments/business-day";
import { RENTAL_OF_PAYMENT } from "./debit-queries";

/**
 * The tries the app books after a failed debit
 * (docs/plans/phase-4-slice-6c.md): written in the same step that records
 * the failure, under the rental's lock, so the day is known at once and
 * Stripe's message arriving twice books nothing more.
 */

const SYSTEM_ACTOR = { type: "system", id: null } as const;

/** A debit as its tries are booked and ended for: scoped by the business as every query is (rule 1). */
interface DebitRef {
  id: string;
  rentalId: string;
}

/** Whether the part has had a try after this one. */
const HAS_LATER_TRY = sql<boolean>`exists (select 1 from ${debitItems} as later
  where later.ledger_line_id = ${qualified(debitItems.ledgerLineId)}
    and later.instalment = ${qualified(debitItems.instalment)}
    and later.operator_id = ${qualified(debitItems.operatorId)}
    and later.try_number > ${qualified(debitItems.tryNumber)})`;

/** The kind of try each of the debit's parts is, and whether it is still the latest try of them all. */
async function triesOfDebit(
  tx: AnyTransaction,
  operatorId: string,
  paymentId: string,
): Promise<{ partTryKinds: DebitTryKind[]; isLatestTry: boolean }> {
  const parts = await tx
    .select({ tryKind: debitItems.tryKind, hasLaterTry: HAS_LATER_TRY })
    .from(debitItems)
    .where(and(eq(debitItems.operatorId, operatorId), eq(debitItems.paymentId, paymentId)));
  return {
    partTryKinds: parts.map((part) => part.tryKind),
    isLatestTry: parts.every((part) => !part.hasLaterTry),
  };
}

/** The rental's own settings that a second try goes by. */
export interface RentalRetrySettings {
  secondTryWorkingDays: number;
  oneOffNoticeDays: number;
}

/** What a rental whose settings cannot be read is taken to have: no second try, and no email ever notice enough. */
const UNREADABLE_SETTINGS: RentalRetrySettings = {
  secondTryWorkingDays: 0,
  oneOffNoticeDays: MAXIMUM_ONE_OFF_NOTICE_DAYS,
};

/**
 * The rental's own second-try days and one-off notice days, from its copy
 * of the settings (rule 14): one reading for the booking, the Renter's
 * email, the screens and the night, so they cannot disagree. A copy that
 * can no longer be read books no second try and counts no email as notice
 * enough: a failure must always be recorded, and "nothing more is taken"
 * is the cautious outcome. Logged by our IDs only.
 */
export function rentalRetrySettingsOf(
  settingsSnapshot: Record<string, unknown>,
  ids: { operatorId: string; rentalId: string },
): RentalRetrySettings {
  try {
    const settings = readSettings(operatorSettingsSchema, settingsSnapshot);
    return {
      secondTryWorkingDays: settings.secondTryWorkingDays,
      oneOffNoticeDays: settings.oneOffNoticeDays,
    };
  } catch (error) {
    console.error("A rental's settings could not be read: no second try is booked or carried", {
      ...ids,
      ...describeErrorForLog(error),
    });
    return UNREADABLE_SETTINGS;
  }
}

/**
 * Ends a booked try, once, and logs it (rule 19). The caller holds the
 * rental's lock. Whether it was ended now: not when another step already
 * ended it.
 */
export async function endRetry(
  tx: AnyTransaction,
  operatorId: string,
  retryId: string,
  ended:
    | { state: "made"; madePaymentId: string }
    | { state: "nothing_owing" }
    | { state: Extract<DebitRetryState, "lapsed" | "stopped">; reason: DebitRetryReason },
  now: Date,
): Promise<boolean> {
  const [changed] = await tx
    .update(debitRetries)
    .set({
      state: ended.state,
      reason: "reason" in ended ? ended.reason : null,
      madePaymentId: "madePaymentId" in ended ? ended.madePaymentId : null,
      endedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(debitRetries.operatorId, operatorId),
        eq(debitRetries.id, retryId),
        eq(debitRetries.state, "booked"),
      ),
    )
    .returning({ id: debitRetries.id });
  if (!changed) {
    return false;
  }
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.debitRetry,
    entityId: retryId,
    action: ACTIVITY_ACTIONS.statusChanged,
    valuesAfter: {
      state: ended.state,
      ...("reason" in ended ? { reason: ended.reason } : {}),
      ...("madePaymentId" in ended ? { paymentId: ended.madePaymentId } : {}),
    },
  });
  return true;
}

/** The tries still booked after this debit. */
function selectBookedRetries(tx: AnyTransaction, operatorId: string, debitId: string) {
  return tx
    .select({ id: debitRetries.id, kind: debitRetries.kind })
    .from(debitRetries)
    .where(
      and(
        eq(debitRetries.operatorId, operatorId),
        eq(debitRetries.paymentId, debitId),
        eq(debitRetries.state, "booked"),
      ),
    );
}

const SUPERSEDED = { state: "stopped", reason: "superseded" } as const;

/**
 * Stops the tries booked after this debit whose failure no longer allows
 * them: a debit marked "not sent" that Stripe turned out to have is no
 * longer one that never left us, so its re-send must never be made.
 */
async function stopRetriesNoLongerAllowed(
  tx: AnyTransaction,
  operatorId: string,
  debit: DebitRef,
  failed: { status: string; failureCode: string | null; isNotSentFinal: boolean },
  now: Date,
): Promise<void> {
  for (const retry of await selectBookedRetries(tx, operatorId, debit.id)) {
    if (failed.status !== "failed" || !doesFailureAllowRetry(retry.kind, failed)) {
      await endRetry(tx, operatorId, retry.id, SUPERSEDED, now);
    }
  }
}

/**
 * Stops every try still booked after this debit. For a debit failed in our
 * records that Stripe now says was paid, or is on its way again: our
 * record cannot follow (a refused debit stays failed, and a person checks
 * it), but the money may be real, so nothing booked after it may take it a
 * second time (review of step 6c part 1, finding A1). The caller holds the
 * rental's lock.
 */
export async function stopBookedRetriesOf(
  tx: AnyTransaction,
  operatorId: string,
  debitId: string,
  now: Date,
): Promise<void> {
  for (const retry of await selectBookedRetries(tx, operatorId, debitId)) {
    await endRetry(tx, operatorId, retry.id, SUPERSEDED, now);
  }
}

/**
 * The debit that was sent again in this debit's place, if its re-send was
 * made: for one marked "not sent" for good that Stripe has after all, both
 * may then be taken, and a person has to refund one (finding A2).
 */
export async function debitSentAgainFor(
  tx: AnyTransaction,
  operatorId: string,
  debitId: string,
): Promise<string | null> {
  const [resend] = await tx
    .select({ madePaymentId: debitRetries.madePaymentId })
    .from(debitRetries)
    .where(
      and(
        eq(debitRetries.operatorId, operatorId),
        eq(debitRetries.paymentId, debitId),
        eq(debitRetries.kind, "resend"),
        eq(debitRetries.state, "made"),
      ),
    );
  return resend?.madePaymentId ?? null;
}

/** The row of a try booked after the debit; none when one of its kind was already booked. */
async function insertRetry(
  tx: AnyTransaction,
  operatorId: string,
  debit: DebitRef,
  toBook: { kind: DebitRetryKind; dueOn: string },
  now: Date,
): Promise<{ id: string } | null> {
  const [booked] = await tx
    .insert(debitRetries)
    .values({
      operatorId,
      rentalId: debit.rentalId,
      paymentId: debit.id,
      kind: toBook.kind,
      dueOn: toBook.dueOn,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: [debitRetries.operatorId, debitRetries.paymentId, debitRetries.kind],
    })
    .returning({ id: debitRetries.id });
  return booked ?? null;
}

/**
 * Books a try after the debit, once per kind for good, and logs it. If
 * the database's own rules refuse the booking (migration 0075: a day that
 * is not ahead by its clock), nothing is booked and the step carries on:
 * a failure is always recorded, and "no second try" is the cautious
 * outcome. Logged by our IDs only.
 */
async function bookRetry(
  tx: AnyTransaction,
  operatorId: string,
  debit: DebitRef,
  toBook: { kind: DebitRetryKind; dueOn: string },
  now: Date,
): Promise<void> {
  let booked: { id: string } | null;
  try {
    // In a savepoint: a refusal undoes only the booking, never the failure being recorded.
    booked = await tx.transaction((savepoint) =>
      insertRetry(savepoint, operatorId, debit, toBook, now),
    );
  } catch (error) {
    if (!isCheckViolation(error)) {
      throw error;
    }
    console.error("The database refused to book a try after a failed debit: none is booked", {
      operatorId,
      paymentId: debit.id,
      kind: toBook.kind,
    });
    return;
  }
  if (!booked) {
    return;
  }
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.debitRetry,
    entityId: booked.id,
    action: ACTIVITY_ACTIONS.created,
    valuesAfter: { paymentId: debit.id, rentalId: debit.rentalId, ...toBook },
  });
}

/**
 * Brings a debit's booked tries in line with what was just recorded of it,
 * in the same step and under the rental's lock: one whose failure no longer
 * allows it is stopped, and a failure that allows a try has it booked
 * (`retryToBook`): a second try the rental's own working days after the
 * business's day the failure was recorded, or a re-send the night "not
 * sent" became final.
 */
export async function updateRetriesOf(
  tx: AnyTransaction,
  operatorId: string,
  debit: DebitRef,
  now: Date,
): Promise<void> {
  const [recorded] = await tx
    .select({
      purpose: payments.purpose,
      status: payments.status,
      failureCode: payments.failureCode,
      notSentFinalAt: payments.notSentFinalAt,
      settingsSnapshot: rentals.settingsSnapshot,
    })
    .from(payments)
    .innerJoin(rentals, RENTAL_OF_PAYMENT)
    .where(and(eq(payments.operatorId, operatorId), eq(payments.id, debit.id)));
  if (!recorded) {
    return;
  }
  const failed = { ...recorded, isNotSentFinal: recorded.notSentFinalAt !== null };
  await stopRetriesNoLongerAllowed(tx, operatorId, debit, failed, now);
  if (failed.status !== "failed") {
    return;
  }
  const toBook = retryToBook(
    { ...failed, ...(await triesOfDebit(tx, operatorId, debit.id)) },
    {
      recordedOn: await businessDayOf(tx, operatorId, now),
      ...rentalRetrySettingsOf(recorded.settingsSnapshot, {
        operatorId,
        rentalId: debit.rentalId,
      }),
    },
  );
  if (toBook) {
    await bookRetry(tx, operatorId, debit, toBook, now);
  }
}

/** A booked try as the screens and emails read it: where it stands, on the business's own calendar. */
export interface DebitRetryRow extends RetryStanding {
  id: string;
  rentalId: string;
  /** The failed debit it was booked after. */
  paymentId: string;
  /** The debit it made, if it was made. */
  madePaymentId: string | null;
  /** The business's day the Renter was emailed its day; none when they were not. */
  toldOn: string | null;
  /** The failed debit took some of a week's rent. */
  hasRentPart: boolean;
  /** The failed debit took a one-off charge (or an instalment of one). */
  hasOneOffPart: boolean;
  /** The rental's own notice days for a one-off charge. */
  noticeDays: number;
}

/** Whether the failed debit has a part for a week's rent (`isRent`), or for a one-off charge. */
function hasPartOfKind(isRent: boolean): SQL<boolean> {
  const isOfKind = isRent ? sql`is not null` : sql`is null`;
  return sql<boolean>`exists (select 1 from ${debitItems} as part
    join ${ledgerLines} as charge
      on charge.id = part.ledger_line_id and charge.operator_id = part.operator_id
    where part.payment_id = ${qualified(debitRetries.paymentId)}
      and part.operator_id = ${qualified(debitRetries.operatorId)}
      and part.amount_cents > 0 and charge.period_starts_at ${isOfKind})`;
}

/** A moment as the business's own calendar day, worked out in the database. */
function businessDayOfColumn(moment: AnyPgColumn): SQL<string | null> {
  return sql<string | null>`(${moment} at time zone ${operators.timezone})::date::text`;
}

/** Which tries to read: those of these rentals, or those booked after or made as these debits. */
export type RetryScope = { rentalIds: readonly string[] } | { paymentIds: readonly string[] };

/** The booked tries in scope, in the order they were booked, inside the business (rules 1 and 2). */
export async function selectRetries(
  tx: AnyTransaction,
  operatorId: string,
  scope: RetryScope,
): Promise<DebitRetryRow[]> {
  const ids = "rentalIds" in scope ? scope.rentalIds : scope.paymentIds;
  if (ids.length === 0) {
    return [];
  }
  const inScope =
    "rentalIds" in scope
      ? inArray(debitRetries.rentalId, [...ids])
      : or(
          inArray(debitRetries.paymentId, [...ids]),
          inArray(debitRetries.madePaymentId, [...ids]),
        );
  const rows = await tx
    .select({
      id: debitRetries.id,
      rentalId: debitRetries.rentalId,
      paymentId: debitRetries.paymentId,
      madePaymentId: debitRetries.madePaymentId,
      kind: debitRetries.kind,
      state: debitRetries.state,
      reason: debitRetries.reason,
      dueOn: debitRetries.dueOn,
      endedOn: businessDayOfColumn(debitRetries.endedAt),
      toldOn: businessDayOfColumn(debitRetries.renterToldAt),
      hasRentPart: hasPartOfKind(true),
      hasOneOffPart: hasPartOfKind(false),
      settingsSnapshot: rentals.settingsSnapshot,
    })
    .from(debitRetries)
    .innerJoin(operators, eq(operators.id, debitRetries.operatorId))
    .innerJoin(
      rentals,
      and(eq(rentals.id, debitRetries.rentalId), eq(rentals.operatorId, debitRetries.operatorId)),
    )
    .where(and(eq(debitRetries.operatorId, operatorId), inScope))
    .orderBy(asc(debitRetries.createdAt), asc(debitRetries.id));
  return rows.map(({ settingsSnapshot, ...retry }) => ({
    ...retry,
    noticeDays: rentalRetrySettingsOf(settingsSnapshot, { operatorId, rentalId: retry.rentalId })
      .oneOffNoticeDays,
  }));
}

/** A rental as a screen knows it stands for a booked try. */
export interface RetryRentalStanding extends DebitedRental {
  isPaused: boolean;
  /** The Renter has a working direct debit; taken as so where the screen does not know. */
  hasDirectDebit: boolean;
}

/**
 * What a screen can see is holding a failed debit's booked try, in the
 * order that settles it: a rental no longer open for it (it will not be
 * made), then a pause, then no working direct debit.
 */
export function retryHoldOf(
  retry: Pick<DebitRetryRow, "kind"> | null,
  debit: { purpose: PaymentPurpose },
  rental: RetryRentalStanding,
): RetryHold | null {
  if (!retry) {
    return null;
  }
  if (!isRentalOpenForRetry({ kind: retry.kind, purpose: debit.purpose }, rental)) {
    return "rental_closed";
  }
  if (rental.isPaused) {
    return "paused";
  }
  return rental.hasDirectDebit ? null : "no_direct_debit";
}

/**
 * What a screen knows of whether a failed debit's booked try will be made,
 * and with what (`RetryOutlook`), so its line promises no more than the
 * night will do: what holds it, and whether its one-off charges will be
 * carried (`retryCarryOf`).
 */
export function retryOutlookOf(
  retry: DebitRetryRow | null,
  known: {
    today: string;
    hold: RetryHold | null;
    /** The Renter's email about the failure has not gone yet and still may. */
    canRenterStillBeTold: boolean;
    /** The money the line is about was left out of the try that was made. */
    isLeftOut?: boolean;
  },
): RetryOutlook {
  if (!retry) {
    return {};
  }
  return {
    hold: known.hold,
    isLeftOut: known.isLeftOut ?? false,
    carry: retryCarryOf(retry, retry, {
      today: known.today,
      noticeDays: retry.noticeDays,
      canRenterStillBeTold: known.canRenterStillBeTold,
    }),
  };
}

/** What a set of debits' booked tries say of each debit. */
export interface RetryFacts {
  /** The try booked after a failed debit, by that debit: the latest, where it had two. */
  after: ReadonlyMap<string, DebitRetryRow>;
  /** The kind of try a debit was made as, by the debit it made. */
  madeAs: ReadonlyMap<string, DebitRetryKind>;
}

export const NO_RETRY_FACTS: RetryFacts = { after: new Map(), madeAs: new Map() };

/**
 * The tries by the debit each was booked after, and by the debit each
 * made. A debit can have two booked after it: a re-send stopped because
 * Stripe turned out to have the debit, then the second try booked once
 * the bank did not pay it. The one stopped that way gives way to the
 * other, whatever order they are read in.
 */
export function retryFactsOf(retries: readonly DebitRetryRow[]): RetryFacts {
  const after = new Map<string, DebitRetryRow>();
  for (const retry of retries) {
    if (!after.has(retry.paymentId) || retry.reason !== "superseded") {
      after.set(retry.paymentId, retry);
    }
  }
  return {
    after,
    madeAs: new Map(
      retries.flatMap((retry): [string, DebitRetryKind][] =>
        retry.madePaymentId ? [[retry.madePaymentId, retry.kind]] : [],
      ),
    ),
  };
}

/** What a failed debit's booked tries say of it, as its next step is worded from. */
export function nextStepFactsOf(
  facts: RetryFacts,
  paymentId: string,
): { retry: DebitRetryRow | null; wasSecondTry: boolean } {
  return {
    retry: facts.after.get(paymentId) ?? null,
    wasSecondTry: facts.madeAs.get(paymentId) === "second_try",
  };
}

/**
 * The parts of each failed debit that its try, once made, did not carry
 * (no notice in time, its week past, or held by other money on its way),
 * by the failed debit: the lines of those parts. Whether anything is still
 * owing on them is for the reader to say.
 */
export async function selectPartsLeftByRetries(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<Map<string, string[]>> {
  const rows = await tx
    .select({ paymentId: debitRetries.paymentId, ledgerLineId: debitItems.ledgerLineId })
    .from(debitRetries)
    .innerJoin(
      debitItems,
      and(
        eq(debitItems.paymentId, debitRetries.paymentId),
        eq(debitItems.operatorId, debitRetries.operatorId),
      ),
    )
    .where(
      and(
        eq(debitRetries.operatorId, operatorId),
        eq(debitRetries.rentalId, rentalId),
        eq(debitRetries.state, "made"),
        sql`${qualified(debitItems.amountCents)} > 0`,
        sql`not exists (select 1 from ${debitItems} as carried
          where carried.payment_id = ${qualified(debitRetries.madePaymentId)}
            and carried.ledger_line_id = ${qualified(debitItems.ledgerLineId)}
            and carried.instalment = ${qualified(debitItems.instalment)})`,
      ),
    );
  const left = new Map<string, string[]>();
  for (const row of rows) {
    left.set(row.paymentId, [...(left.get(row.paymentId) ?? []), row.ledgerLineId]);
  }
  return left;
}

/**
 * Records that the Renter was emailed these second tries' day, as that
 * email is confirmed sent: by the database's own clock, once. A one-off
 * charge is part of a second try only if this was at least its notice
 * days before the day. Never allowed to undo the step it is part of (the
 * email has gone and must be marked sent): a refusal by the database's own
 * rules is logged by our IDs and leaves the try without a notice, which
 * only ever means the charge is left out.
 */
export async function markRetriesTold(
  tx: AnyTransaction,
  operatorId: string,
  retryIds: readonly string[],
): Promise<void> {
  if (retryIds.length === 0) {
    return;
  }
  try {
    await tx.transaction(async (savepoint) => {
      const told = await savepoint
        .update(debitRetries)
        .set({ renterToldAt: sql`now()`, updatedAt: sql`now()` })
        .where(
          and(
            eq(debitRetries.operatorId, operatorId),
            inArray(debitRetries.id, [...retryIds]),
            eq(debitRetries.kind, "second_try"),
            eq(debitRetries.state, "booked"),
            sql`${debitRetries.renterToldAt} is null`,
          ),
        )
        .returning({ id: debitRetries.id });
      // The fact a one-off charge's second try rests on: logged like every change (rule 19).
      for (const retry of told) {
        await recordActivity(savepoint, {
          operatorId,
          actor: SYSTEM_ACTOR,
          entityType: ACTIVITY_ENTITY_TYPES.debitRetry,
          entityId: retry.id,
          action: ACTIVITY_ACTIONS.updated,
          valuesAfter: { isRenterTold: true },
        });
      }
    });
  } catch (error) {
    if (!isCheckViolation(error)) {
      throw error;
    }
    console.error("The database refused to record that a Renter was told a second try's day", {
      operatorId,
      retryIds,
    });
  }
}
