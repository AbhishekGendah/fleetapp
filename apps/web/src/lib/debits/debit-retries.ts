import {
  type ChargeNoticeTerms,
  type DebitRetryKind,
  doesFailureAllowRetry,
  isRentalOpenForRetry,
  isRentWeekDebitable,
  isRetryNoticedInTime,
  isWithinNotice,
  operatorSettingsSchema,
  type PaymentPurpose,
  type PaymentStatus,
  readSettings,
  type RentModel,
  type RentalStatus,
  retryGateOn,
  type RetryPartTonight,
  retryResultOf,
  todayInTimeZone,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { qualified } from "@fleetapp/db/qualified";
import { debitItems, debitRetries, operators, payments, rentals } from "@fleetapp/db/schema";
import { and, asc, eq, gt, lte, max, sql } from "drizzle-orm";

import { lockPaymentRental } from "../bonds/bond-records";
import { debitsResumedAt } from "./debit-queries";
import { debitableMandateOf, insertDebit, type ReservedDebit } from "./debit-reserve";
import { endRetry } from "./debit-retry-records";
import { debitRoomOf, type DebitRoom } from "./debit-room";
import { selectPlansWithNotices } from "./plan-notices";

/**
 * Making the tries the app booked after a failed debit
 * (docs/plans/phase-4-slice-6c.md): the nightly run looks at each one whose
 * day has come, under its rental's lock, and makes it, leaves it for
 * another night, or ends it. A try made is a new debit of its own at
 * Stripe: each part is sized afresh, never more than the failed debit asked
 * for it and never more than is still owing.
 */

/** A booked try whose day has come, as the night's list names it. */
export interface DueRetry {
  id: string;
  rentalId: string;
}

/** The business's booked tries whose day has come by `today`, the earliest day first. */
export async function selectRetriesDue(
  tx: AnyTransaction,
  operatorId: string,
  today: string,
): Promise<DueRetry[]> {
  return tx
    .select({ id: debitRetries.id, rentalId: debitRetries.rentalId })
    .from(debitRetries)
    .where(
      and(
        eq(debitRetries.operatorId, operatorId),
        eq(debitRetries.state, "booked"),
        lte(debitRetries.dueOn, today),
      ),
    )
    .orderBy(asc(debitRetries.dueOn), asc(debitRetries.createdAt), asc(debitRetries.id));
}

/** The moment and the business's own day a try is looked at, and whether the business can debit now. */
export interface RetryClock {
  now: Date;
  today: string;
  canBusinessDebit: boolean;
}

/** A try still booked, with the failed debit it tries again, read under the rental's lock. */
interface BookedRetry {
  id: string;
  kind: DebitRetryKind;
  dueOn: string;
  renterToldAt: Date | null;
  failed: {
    id: string;
    purpose: PaymentPurpose;
    status: PaymentStatus;
    failureCode: string | null;
    notSentFinalAt: Date | null;
    periodStartsAt: Date | null;
    attempt: number;
  };
}

async function bookedRetryOf(
  tx: AnyTransaction,
  operatorId: string,
  retryId: string,
): Promise<BookedRetry | null> {
  const [retry] = await tx
    .select({
      id: debitRetries.id,
      kind: debitRetries.kind,
      dueOn: debitRetries.dueOn,
      renterToldAt: debitRetries.renterToldAt,
      failed: {
        id: payments.id,
        purpose: payments.purpose,
        status: payments.status,
        failureCode: payments.failureCode,
        notSentFinalAt: payments.notSentFinalAt,
        periodStartsAt: payments.periodStartsAt,
        attempt: payments.attempt,
      },
    })
    .from(debitRetries)
    .innerJoin(
      payments,
      and(
        eq(payments.id, debitRetries.paymentId),
        eq(payments.operatorId, debitRetries.operatorId),
      ),
    )
    .where(
      and(
        eq(debitRetries.operatorId, operatorId),
        eq(debitRetries.id, retryId),
        eq(debitRetries.state, "booked"),
      ),
    );
  return retry ?? null;
}

/** The rental as a booked try reads it, with the business's timezone. */
interface RetryRental {
  id: string;
  renterId: string;
  status: RentalStatus;
  rentModel: RentModel;
  isLongTerm: boolean | null;
  handedOverAt: Date | null;
  debitsPausedAt: Date | null;
  settingsSnapshot: Record<string, unknown>;
  timeZone: string;
}

async function retryRentalOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<RetryRental | null> {
  const [rental] = await tx
    .select({
      id: rentals.id,
      renterId: rentals.renterId,
      status: rentals.status,
      rentModel: rentals.rentModel,
      isLongTerm: rentals.isLongTerm,
      handedOverAt: rentals.handedOverAt,
      debitsPausedAt: rentals.debitsPausedAt,
      settingsSnapshot: rentals.settingsSnapshot,
      timeZone: operators.timezone,
    })
    .from(rentals)
    .innerJoin(operators, eq(operators.id, rentals.operatorId))
    .where(and(eq(rentals.operatorId, operatorId), eq(rentals.id, rentalId)));
  return rental ?? null;
}

/** A part the failed debit asked for, and the number of the part's latest try. */
interface FailedPart {
  ledgerLineId: string;
  instalment: number;
  amountCents: number;
  tryNumber: number;
  latestTryNumber: number;
}

const LATEST_TRY_NUMBER = sql<number>`(select max(later.try_number) from ${debitItems} as later
  where later.ledger_line_id = ${qualified(debitItems.ledgerLineId)}
    and later.instalment = ${qualified(debitItems.instalment)}
    and later.operator_id = ${qualified(debitItems.operatorId)})`.mapWith(Number);

/**
 * The failed debit's parts that it is still the latest try of: a part
 * tried again since (by anyone) is no longer this try's to make.
 */
async function partsStillToTry(
  tx: AnyTransaction,
  operatorId: string,
  paymentId: string,
): Promise<FailedPart[]> {
  const parts = await tx
    .select({
      ledgerLineId: debitItems.ledgerLineId,
      instalment: debitItems.instalment,
      amountCents: debitItems.amountCents,
      tryNumber: debitItems.tryNumber,
      latestTryNumber: LATEST_TRY_NUMBER,
    })
    .from(debitItems)
    .where(
      and(
        eq(debitItems.operatorId, operatorId),
        eq(debitItems.paymentId, paymentId),
        gt(debitItems.amountCents, 0),
      ),
    );
  return parts.filter((part) => part.tryNumber === part.latestTryNumber);
}

/** What decides whether a try may carry a part tonight. */
interface CarryRules {
  retry: BookedRetry;
  rental: RetryRental;
  clock: RetryClock;
  /** When the rental's debits were last resumed, for a re-send's week. */
  resumedAt: Date | null;
  /** Each one-off charge's current notice, for a re-send. */
  noticeOf: ReadonlyMap<string, ChargeNoticeTerms>;
}

/**
 * Why a try may not carry a part tonight, if it may not. A second try
 * carries the week's rent (it was already scheduled), and a one-off charge
 * only when the Renter was emailed the day in time. A re-send carries a
 * part only while its first try could still be made: the week began in
 * the last 7 days, the charge is inside the notice the Renter was emailed.
 */
function leftOutFor(
  part: FailedPart,
  weekStartsAt: Date | null,
  rules: CarryRules,
): RetryPartTonight["leftOutFor"] {
  const { retry, rental, clock } = rules;
  if (retry.kind === "second_try") {
    const isNoticed = isRetryNoticedInTime({
      toldOn: retry.renterToldAt ? todayInTimeZone(retry.renterToldAt, rental.timeZone) : null,
      noticeDays: readSettings(operatorSettingsSchema, rental.settingsSnapshot).oneOffNoticeDays,
      dueOn: retry.dueOn,
    });
    return weekStartsAt !== null || isNoticed ? null : "no_notice";
  }
  const isInWindow =
    weekStartsAt === null
      ? isWithinNotice(rules.noticeOf.get(part.ledgerLineId) ?? null, part.instalment, clock.today)
      : rental.handedOverAt !== null &&
        isRentWeekDebitable({
          weekStartsAt,
          handedOverAt: rental.handedOverAt,
          now: clock.now,
          resumedAt: rules.resumedAt,
        });
  return isInWindow ? null : "out_of_window";
}

/** The rental's one-off charges' current notices, by the charge's line. */
async function noticesOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<Map<string, ChargeNoticeTerms>> {
  const plans = await selectPlansWithNotices(tx, operatorId, [rentalId]);
  return new Map(
    plans.flatMap((plan): [string, ChargeNoticeTerms][] =>
      plan.noticeDate !== null && plan.partsBefore !== null
        ? [[plan.lineId, { noticeDate: plan.noticeDate, partsBefore: plan.partsBefore }]]
        : [],
    ),
  );
}

/** A part as tonight finds it: whether the try may carry it, and what would come of it. */
type SizedPart = FailedPart & RetryPartTonight;

/**
 * The failed debit's parts sized for tonight, the week's rent first and
 * then the oldest charge, as every debit lists them. The parts the try may
 * carry are sized together, as the one debit they would be; each of the
 * others alone, only to tell whether anything is still owing for it. A
 * part never asks for more than the failed debit asked for it.
 */
function sizeParts(parts: readonly FailedPart[], room: DebitRoom, rules: CarryRules): SizedPart[] {
  const lineAt = new Map(room.lines.map((line, index) => [line.id, { line, index }]));
  const weekOf = (part: FailedPart): Date | null =>
    lineAt.get(part.ledgerLineId)?.line.periodStartsAt ?? null;
  const placeOf = (part: FailedPart): number =>
    (weekOf(part) === null ? room.lines.length : 0) + (lineAt.get(part.ledgerLineId)?.index ?? 0);
  const inOrder = [...parts]
    .sort((first, second) => placeOf(first) - placeOf(second))
    .map((part) => ({ ...part, leftOutFor: leftOutFor(part, weekOf(part), rules) }));
  const asked = (part: FailedPart) => ({
    ledgerLineId: part.ledgerLineId,
    plannedCents: part.amountCents,
  });
  const carried = inOrder.filter((part) => part.leftOutFor === null);
  const carriedOutcomes = room.outcomes(carried.map(asked));
  const outcomeOf = new Map(carried.map((part, index) => [part, carriedOutcomes[index]]));
  return inOrder.map((part) => ({
    ...part,
    outcome: outcomeOf.get(part) ?? room.outcomes([asked(part)])[0] ?? { kind: "waits" },
  }));
}

/** Which try of its week the new debit is: one more than the week's latest; a charge's own debit follows the failed one. */
async function nextAttemptOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  failed: BookedRetry["failed"],
): Promise<number> {
  if (failed.periodStartsAt === null) {
    return failed.attempt + 1;
  }
  const [week] = await tx
    .select({ latest: max(payments.attempt) })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, operatorId),
        eq(payments.rentalId, rentalId),
        eq(payments.periodStartsAt, failed.periodStartsAt),
      ),
    );
  return (week?.latest ?? failed.attempt) + 1;
}

/**
 * The try's own debit, reserved before Stripe is asked: the parts taken,
 * each as the next try at its part, and the try marked made, all in the
 * caller's transaction (the database checks each of these against the
 * booked row, migration 0075).
 */
async function reserveRetryDebit(
  tx: AnyTransaction,
  operatorId: string,
  made: { retry: BookedRetry; rental: RetryRental; mandateId: string; now: Date },
  parts: readonly SizedPart[],
): Promise<ReservedDebit> {
  const { retry, rental, now } = made;
  const taken = parts.flatMap((part) =>
    part.leftOutFor === null && part.outcome.kind === "taken"
      ? [{ ...part, cents: part.outcome.cents }]
      : [],
  );
  const reserved = await insertDebit(tx, operatorId, {
    renterId: rental.renterId,
    rentalId: rental.id,
    purpose: retry.failed.purpose,
    mandateId: made.mandateId,
    periodStartsAt: retry.failed.periodStartsAt,
    requestedAt: now,
    attempt: await nextAttemptOf(tx, operatorId, rental.id, retry.failed),
    amountCents: taken.reduce((total, part) => total + part.cents, 0),
  });
  if (!reserved) {
    throw new Error("A booked try's debit clashed with another debit of its week.");
  }
  await tx.insert(debitItems).values(
    taken.map((part) => ({
      operatorId,
      rentalId: rental.id,
      paymentId: reserved.id,
      ledgerLineId: part.ledgerLineId,
      instalment: part.instalment,
      amountCents: part.cents,
      tryNumber: part.latestTryNumber + 1,
      tryKind: retry.kind,
    })),
  );
  const state = { state: "made", madePaymentId: reserved.id } as const;
  if (!(await endRetry(tx, operatorId, retry.id, state, now))) {
    throw new Error("A booked try was ended by another step while its debit was reserved.");
  }
  return reserved;
}

/**
 * One booked try, looked at under its rental's lock (the caller's own
 * transaction). It is made (its debit reserved, for the caller to send
 * once this is saved), left booked for another night, or ended: stopped
 * when it can never be made, lapsed once its days have passed, or closed
 * as "nothing owing". Null unless a debit was reserved. Safe to run again:
 * one already made or ended is left alone (rule 20).
 */
export async function settleRetry(
  tx: AnyTransaction,
  operatorId: string,
  due: DueRetry,
  clock: RetryClock,
): Promise<ReservedDebit | null> {
  if (!(await lockPaymentRental(tx, operatorId, due.rentalId))) {
    return null;
  }
  const retry = await bookedRetryOf(tx, operatorId, due.id);
  const rental = retry ? await retryRentalOf(tx, operatorId, due.rentalId) : null;
  if (!retry || !rental) {
    return null;
  }
  const { failed } = retry;
  const parts = await partsStillToTry(tx, operatorId, failed.id);
  const mandate = await debitableMandateOf(tx, operatorId, rental.renterId);
  const gate = retryGateOn(retry, {
    today: clock.today,
    isStillFailedAsBooked:
      failed.status === "failed" &&
      parts.length > 0 &&
      doesFailureAllowRetry(retry.kind, {
        failureCode: failed.failureCode,
        isNotSentFinal: failed.notSentFinalAt !== null,
      }),
    canBusinessDebit: clock.canBusinessDebit,
    isPaused: rental.debitsPausedAt !== null,
    isRentalOpen: isRentalOpenForRetry({ kind: retry.kind, purpose: failed.purpose }, rental),
    hasDirectDebit: mandate !== null,
  });
  if (gate.step === "end") {
    await endRetry(tx, operatorId, retry.id, gate, clock.now);
  }
  if (gate.step !== "size" || !mandate) {
    return null;
  }
  const sized = sizeParts(parts, await debitRoomOf(tx, operatorId, rental.id), {
    retry,
    rental,
    clock,
    resumedAt: await debitsResumedAt(tx, operatorId, rental.id),
    noticeOf: await noticesOf(tx, operatorId, rental.id),
  });
  const result = retryResultOf(sized);
  if (result.step === "end") {
    await endRetry(tx, operatorId, retry.id, result, clock.now);
  }
  return result.step === "make"
    ? reserveRetryDebit(
        tx,
        operatorId,
        { retry, rental, mandateId: mandate.id, now: clock.now },
        sized,
      )
    : null;
}
