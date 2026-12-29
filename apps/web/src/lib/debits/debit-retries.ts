import {
  type ChargeNoticeTerms,
  type DebitRetryKind,
  doesFailureAllowRetry,
  isRentalOpenForRetry,
  isRentWeekDebitable,
  isRetryNoticedInTime,
  isWithinNotice,
  type PaymentPurpose,
  type PaymentStatus,
  type RentModel,
  type RentalStatus,
  retryGateOn,
  type RetryGate,
  type RetryPartTonight,
  retryResultOf,
  todayInTimeZone,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { qualified } from "@fleetapp/db/qualified";
import {
  debitFailureNotices,
  debitItems,
  debitRetries,
  operators,
  payments,
  rentals,
} from "@fleetapp/db/schema";
import { and, asc, eq, gt, lte, max, sql } from "drizzle-orm";

import { lockPaymentRental } from "../bonds/bond-records";
import { debitsResumedAt } from "./debit-queries";
import {
  debitableMandateOf,
  insertDebit,
  REFUSED,
  type ReservedDebit,
  unlessRefused,
} from "./debit-reserve";
import { endRetry, rentalRetrySettingsOf } from "./debit-retry-records";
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

/**
 * The moment a try is looked at, and whether the business can debit now.
 * The business's own day is taken from this same moment, under the
 * rental's lock, so the day a try is judged by is the day its debit is
 * dated (a run that crosses the business's midnight never disagrees with
 * itself; review of step 6c part 1, finding B4).
 */
export interface RetryClock {
  now: Date;
  canBusinessDebit: boolean;
  /** Told when the database refuses a one-off part and the rent is tried again alone. */
  onOneOffRefused?: () => void;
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
  now: Date;
  /** The business's own day at `now`. */
  today: string;
  /** The rental's own notice days for a one-off charge. */
  noticeDays: number;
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
  const { retry, rental } = rules;
  if (retry.kind === "second_try") {
    const isNoticed = isRetryNoticedInTime({
      toldOn: retry.renterToldAt ? todayInTimeZone(retry.renterToldAt, rental.timeZone) : null,
      noticeDays: rules.noticeDays,
      dueOn: retry.dueOn,
    });
    return weekStartsAt !== null || isNoticed ? null : "no_notice";
  }
  const isInWindow =
    weekStartsAt === null
      ? isWithinNotice(rules.noticeOf.get(part.ledgerLineId) ?? null, part.instalment, rules.today)
      : rental.handedOverAt !== null &&
        isRentWeekDebitable({
          weekStartsAt,
          handedOverAt: rental.handedOverAt,
          now: rules.now,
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

/**
 * Whether the Renter's email about this failed debit is still waiting to
 * go: its try is not made before it has (a notice no longer waiting never
 * changes again, so one sent or ended unsent is waited for no longer).
 */
async function hasRenterNoticeWaiting(
  tx: AnyTransaction,
  operatorId: string,
  paymentId: string,
): Promise<boolean> {
  const [waiting] = await tx
    .select({ id: debitFailureNotices.id })
    .from(debitFailureNotices)
    .where(
      and(
        eq(debitFailureNotices.operatorId, operatorId),
        eq(debitFailureNotices.paymentId, paymentId),
        eq(debitFailureNotices.reader, "renter"),
        eq(debitFailureNotices.state, "waiting"),
      ),
    )
    .limit(1);
  return waiting !== undefined;
}

/** A part as tonight finds it: whether it is a week's rent, whether the try may carry it, and what would come of it. */
type SizedPart = FailedPart & RetryPartTonight & { isRent: boolean };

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
    .map((part) => ({
      ...part,
      isRent: weekOf(part) !== null,
      leftOutFor: leftOutFor(part, weekOf(part), rules),
    }));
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
  made: RetryToMake,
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

/** A booked try and what it would be made with: its rental and the Renter's direct debit that night. */
interface RetryToMake {
  retry: BookedRetry;
  rental: RetryRental;
  mandateId: string;
  now: Date;
}

/**
 * The try's debit reserved, each step in a savepoint. If the database's
 * own rules refuse it with a one-off part in it (its notice, by the
 * database's clock), the week's rent is still tried again alone, as the
 * week's own debit falls back (`reserveWeekParts`): a refused charge never
 * costs the rent its second try (finding A4). A refusal with no rent to
 * fall back to is thrown, for the run to count.
 */
async function reserveCarriedParts(
  tx: AnyTransaction,
  operatorId: string,
  made: RetryToMake,
  sized: readonly SizedPart[],
  onOneOffRefused?: () => void,
): Promise<ReservedDebit> {
  const reserve = (parts: readonly SizedPart[]) =>
    unlessRefused(tx, (savepoint) => reserveRetryDebit(savepoint, operatorId, made, parts));
  const whole = await reserve(sized);
  if (whole !== REFUSED) {
    return whole;
  }
  const rentOnly = sized.filter((part) => part.isRent);
  const isRentTaken = rentOnly.some(
    (part) => part.leftOutFor === null && part.outcome.kind === "taken",
  );
  const alone = isRentTaken && rentOnly.length < sized.length ? await reserve(rentOnly) : REFUSED;
  if (alone === REFUSED) {
    throw new Error("The database refused a booked try's debit.");
  }
  console.error("A booked try's one-off parts were refused; its rent is tried again alone", {
    operatorId,
    retryId: made.retry.id,
  });
  onOneOffRefused?.();
  return alone;
}

/** A booked try with all that tonight judges it by, read under its rental's lock. */
interface RetryTonight {
  retry: BookedRetry;
  rental: RetryRental;
  /** The failed debit's parts it is still the latest try of. */
  parts: FailedPart[];
  /** The Renter's working direct debit tonight, if they have one. */
  mandate: { id: string } | null;
  /** The business's own day at the moment the try is looked at. */
  today: string;
  isRenterStillToBeEmailed: boolean;
}

async function readRetryTonight(
  tx: AnyTransaction,
  operatorId: string,
  due: DueRetry,
  now: Date,
): Promise<RetryTonight | null> {
  const retry = await bookedRetryOf(tx, operatorId, due.id);
  const rental = retry ? await retryRentalOf(tx, operatorId, due.rentalId) : null;
  if (!retry || !rental) {
    return null;
  }
  return {
    retry,
    rental,
    parts: await partsStillToTry(tx, operatorId, retry.failed.id),
    mandate: await debitableMandateOf(tx, operatorId, rental.renterId),
    today: todayInTimeZone(now, rental.timeZone),
    isRenterStillToBeEmailed: await hasRenterNoticeWaiting(tx, operatorId, retry.failed.id),
  };
}

/** Whether a booked try may be sized tonight, from what was read under the rental's lock. */
function retryGateTonight(found: RetryTonight, canBusinessDebit: boolean): RetryGate {
  const { retry, rental, parts } = found;
  const { failed } = retry;
  return retryGateOn(retry, {
    today: found.today,
    isStillFailedAsBooked:
      failed.status === "failed" &&
      parts.length > 0 &&
      doesFailureAllowRetry(retry.kind, {
        failureCode: failed.failureCode,
        isNotSentFinal: failed.notSentFinalAt !== null,
      }),
    canBusinessDebit,
    isPaused: rental.debitsPausedAt !== null,
    isRentalOpen: isRentalOpenForRetry({ kind: retry.kind, purpose: failed.purpose }, rental),
    hasDirectDebit: found.mandate !== null,
    isRenterStillToBeEmailed: found.isRenterStillToBeEmailed,
  });
}

/** The try's parts as tonight would take them (`sizeParts`), from the rental's records now. */
async function sizedPartsOf(
  tx: AnyTransaction,
  operatorId: string,
  found: RetryTonight,
  now: Date,
): Promise<SizedPart[]> {
  const { retry, rental } = found;
  return sizeParts(found.parts, await debitRoomOf(tx, operatorId, rental.id), {
    retry,
    rental,
    now,
    today: found.today,
    noticeDays: rentalRetrySettingsOf(rental.settingsSnapshot, { operatorId, rentalId: rental.id })
      .oneOffNoticeDays,
    resumedAt: await debitsResumedAt(tx, operatorId, rental.id),
    noticeOf: await noticesOf(tx, operatorId, rental.id),
  });
}

/**
 * Ends a try at the gate, and logs the one ending that should never be: a
 * try whose days ran out while the Renter's email was still waiting. That
 * email goes or ends within 3 days, so this means the job that sends it
 * has not reached the business for a week. Logged by our IDs only.
 */
async function endAtGate(
  tx: AnyTransaction,
  operatorId: string,
  found: RetryTonight,
  ended: Extract<RetryGate, { step: "end" }>,
  now: Date,
): Promise<void> {
  await endRetry(tx, operatorId, found.retry.id, ended, now);
  if (ended.state === "lapsed" && found.isRenterStillToBeEmailed) {
    console.error("A booked try lapsed while the Renter's email about the failure never went", {
      operatorId,
      retryId: found.retry.id,
    });
  }
}

/**
 * One booked try, looked at under its rental's lock (the caller's own
 * transaction). It is made (its debit reserved, for the caller to send
 * once this is saved), left booked for another run, or ended: stopped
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
  const found = await readRetryTonight(tx, operatorId, due, clock.now);
  if (!found) {
    return null;
  }
  const gate = retryGateTonight(found, clock.canBusinessDebit);
  if (gate.step === "end") {
    await endAtGate(tx, operatorId, found, gate, clock.now);
  }
  if (gate.step !== "size" || !found.mandate) {
    return null;
  }
  const sized = await sizedPartsOf(tx, operatorId, found, clock.now);
  const result = retryResultOf(sized);
  if (result.step === "end") {
    await endRetry(tx, operatorId, found.retry.id, result, clock.now);
  }
  if (result.step !== "make") {
    return null;
  }
  const made = {
    retry: found.retry,
    rental: found.rental,
    mandateId: found.mandate.id,
    now: clock.now,
  };
  return reserveCarriedParts(tx, operatorId, made, sized, clock.onOneOffRefused);
}
