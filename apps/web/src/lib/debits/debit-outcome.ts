import {
  type DebitFailureSource,
  DEBIT_NOT_SENT_CODE,
  isStripeLimitFailure,
  DEBIT_CANCELLED_CODE,
  DEBIT_UNMATCHED_CODE,
  type PaymentPurpose,
  storableFailureCode,
  STRIPE_DISCONNECTED_CODE,
} from "@fleetapp/core";
import { recordActivity } from "@fleetapp/db/activity";
import type { AnyTransaction } from "@fleetapp/db/client";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  paymentMandates,
  payments,
  renterStripeCustomers,
} from "@fleetapp/db/schema";
import { and, eq, isNull } from "drizzle-orm";

import { lockPaymentRental } from "../bonds/bond-records";
import { addFailureNotices } from "../notices/failure-notice-records";
import { businessDayOf } from "../payments/business-day";
import type { DebitRead } from "../payments/payments-provider";
import { debitSentAgainFor, stopBookedRetriesOf, updateRetriesOf } from "./debit-retry-records";
import { addStripeLineOnce } from "./stripe-ledger-lines";
import { IS_DEBIT } from "./debit-queries";

const SYSTEM_ACTOR = { type: "system", id: null } as const;

/** A debit row as Stripe's news is applied to it, read under its lock. */
interface LockedDebit {
  id: string;
  rentalId: string;
  purpose: PaymentPurpose;
  amountCents: number;
  status: "pending" | "succeeded" | "failed" | "refunded";
  stripePaymentIntentId: string | null;
  stripeFeeCents: number | null;
  failureCode: string | null;
  notSentFinalAt: Date | null;
}

/**
 * Our debit Stripe's read is about, within this business only (rule 3): by
 * its Stripe ID, or, before that was saved, by our payment ID in Stripe's
 * metadata, trusted only when the amount, customer and direct debit agree
 * with our row (a pointer, never proof). One that points at a reserved row
 * of ours and does not agree with it is named as unmatched.
 */
async function debitOfRead(
  tx: AnyTransaction,
  operatorId: string,
  read: DebitRead,
): Promise<{ id: string; rentalId: string } | { unmatchedId: string } | null> {
  const [byIntent] = await tx
    .select({ id: payments.id, rentalId: payments.rentalId })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, operatorId),
        eq(payments.stripePaymentIntentId, read.paymentIntentId),
        IS_DEBIT,
      ),
    );
  if (byIntent || !read.paymentId) {
    return byIntent ?? null;
  }
  const [reserved] = await tx
    .select({
      id: payments.id,
      rentalId: payments.rentalId,
      amountCents: payments.amountCents,
      mandateId: paymentMandates.stripeMandateId,
      customerId: renterStripeCustomers.stripeCustomerId,
    })
    .from(payments)
    .innerJoin(
      paymentMandates,
      and(eq(paymentMandates.id, payments.mandateId), eq(paymentMandates.operatorId, operatorId)),
    )
    .innerJoin(
      renterStripeCustomers,
      and(
        eq(renterStripeCustomers.renterId, payments.renterId),
        eq(renterStripeCustomers.operatorId, operatorId),
      ),
    )
    .where(
      and(
        eq(payments.operatorId, operatorId),
        eq(payments.id, read.paymentId),
        isNull(payments.stripePaymentIntentId),
        IS_DEBIT,
      ),
    );
  const isSame =
    reserved !== undefined &&
    reserved.amountCents === read.amountCents &&
    reserved.customerId === read.customerId &&
    reserved.mandateId === read.mandateId;
  if (isSame) {
    return { id: reserved.id, rentalId: reserved.rentalId };
  }
  // Ours by its ID, but not the debit we reserved: never applied, a person checks it (W10).
  return reserved ? { unmatchedId: reserved.id } : null;
}

/** One payment of this business: scoped by the business as every query is (rule 1), not by ID alone. */
function ownPayment(operatorId: string, paymentId: string) {
  return and(eq(payments.operatorId, operatorId), eq(payments.id, paymentId));
}

/**
 * The debit, locked FOR UPDATE ("Lock order", kept as FOR UPDATE): saving
 * Stripe's ID writes a column with a unique key, which takes that lock
 * anyway, so it is taken here at the start. Always under the rental's lock.
 */
async function lockDebit(
  tx: AnyTransaction,
  operatorId: string,
  paymentId: string,
): Promise<LockedDebit | null> {
  const [debit] = await tx
    .select({
      id: payments.id,
      rentalId: payments.rentalId,
      purpose: payments.purpose,
      amountCents: payments.amountCents,
      status: payments.status,
      stripePaymentIntentId: payments.stripePaymentIntentId,
      stripeFeeCents: payments.stripeFeeCents,
      failureCode: payments.failureCode,
      notSentFinalAt: payments.notSentFinalAt,
    })
    .from(payments)
    .where(ownPayment(operatorId, paymentId))
    // eslint-disable-next-line no-restricted-syntax -- a unique key is written: see above.
    .for("update");
  return debit ?? null;
}

/**
 * When Stripe's news is applied: our own clock, and Stripe's own time of
 * the outcome when Stripe gave one (its message's time, or its record of
 * the outcome looked up). A debit as read carries no such time.
 */
export interface DebitReadTimes {
  now: Date;
  stripeOutcomeAt: Date | null;
}

/**
 * How Stripe's read reached us: as its answer to our own request, or
 * reported afterwards (its message, a look-up, the 7-day re-read).
 */
export type DebitReadArrival = "answer" | "reported";

/**
 * How a failure Stripe's read shows arrived (money review A-03). In
 * Stripe's answer to our request, Stripe refused it; one of Stripe's own
 * limit codes is Stripe's refusal however it arrives. Reported with a
 * reason after we had recorded the debit as on its way, the bank did not
 * pay it. Otherwise it is not known, and is not guessed: a debit whose
 * answer never reached us, found failed; one reported with no reason at
 * all; or one cancelled in the business's own Stripe account (no bank
 * reported anything).
 */
function failureSourceOf(
  debit: LockedDebit,
  failureCode: string | null,
  arrival: DebitReadArrival,
): DebitFailureSource | null {
  if (arrival === "answer" || isStripeLimitFailure(failureCode)) {
    return "stripe_refused";
  }
  const isReportedByBank = failureCode !== null && failureCode !== DEBIT_CANCELLED_CODE;
  return debit.stripePaymentIntentId === null || !isReportedByBank ? null : "bank";
}

/** A debit's change of status, with everything that changes with it. */
interface StatusChange {
  status: "pending" | "succeeded" | "failed";
  failureCode: string | null;
  failureSource: DebitFailureSource | null;
  notSentFinalAt: null;
  /** Our own time of the outcome; none for one back on its way. */
  settledAt: Date | null;
  stripeOutcomeAt: Date | null;
}

/** A payment that is not failed carries nothing about a failure. */
const NO_FAILURE = { failureCode: null, failureSource: null, notSentFinalAt: null } as const;

function isNotSent(debit: LockedDebit): boolean {
  return debit.status === "failed" && debit.failureCode === DEBIT_NOT_SENT_CODE;
}

/**
 * The status change Stripe's read asks for, if any. A debit waiting
 * settles as Stripe says. A debit we marked "not sent" that Stripe has
 * after all follows Stripe, so money taken or being taken is never left
 * unrecorded (leftover W13): succeeded if it cleared, back to waiting
 * while it is on its way at the bank, failed with Stripe's own reason if
 * it bounced.
 */
function statusChangeFor(
  debit: LockedDebit,
  read: DebitRead,
  times: DebitReadTimes,
  arrival: DebitReadArrival,
): StatusChange | null {
  if (debit.status !== "pending" && !isNotSent(debit)) {
    return null;
  }
  if (read.status === "processing") {
    return debit.status === "pending"
      ? null
      : { status: "pending", ...NO_FAILURE, settledAt: null, stripeOutcomeAt: null };
  }
  const outcome = { settledAt: times.now, stripeOutcomeAt: times.stripeOutcomeAt };
  if (read.status === "succeeded") {
    return { status: "succeeded", ...NO_FAILURE, ...outcome };
  }
  const failureCode = storableFailureCode(read.failureCode);
  return {
    status: "failed",
    failureCode,
    failureSource: failureSourceOf(debit, failureCode, arrival),
    notSentFinalAt: null,
    ...outcome,
  };
}

/** Stripe's ID and fee, each written once. */
function stripeDetailsFor(debit: LockedDebit, read: DebitRead) {
  return {
    ...(debit.stripePaymentIntentId === null
      ? { stripePaymentIntentId: read.paymentIntentId }
      : {}),
    ...(debit.stripeFeeCents === null && read.feeCents !== null
      ? { stripeFeeCents: read.feeCents }
      : {}),
  };
}

/** The kinds of thing about Stripe's read of a debit that a person has to check. */
type DebitReadProblemKind =
  | "unmatched"
  | "paid_after_failed"
  | "moving_after_failed"
  | "found_after_final"
  | "sent_again_then_found";

/**
 * What came of applying Stripe's read: the rental a ledger line was added
 * to, if one was (for its receipt), and anything a person has to check.
 */
export interface DebitReadResult {
  rentalWithLine: string | null;
  /**
   * Stripe's debit carries our ID but does not match our record; a debit
   * failed in our records has succeeded at Stripe; or one marked "not sent"
   * for good is at Stripe after all. The first two are never applied. Told
   * to AGS by our payment's ID (rule 7).
   */
  problem: { kind: DebitReadProblemKind; paymentId: string } | null;
}

const NOTHING_APPLIED: DebitReadResult = { rentalWithLine: null, problem: null };

/**
 * A debit failed in our records, for a reason other than "not sent", that
 * Stripe's read is about: it can't follow Stripe (a refused debit stays
 * failed). One Stripe now says succeeded, or is on its way again (someone
 * asked Stripe for it a second time: the app never does), is handed back
 * as a problem: money may move that our records do not show.
 */
function failedDebitResult(
  operatorId: string,
  debit: LockedDebit,
  read: DebitRead,
): DebitReadResult {
  if (read.status === "failed") {
    return NOTHING_APPLIED;
  }
  const kind = read.status === "succeeded" ? "paid_after_failed" : "moving_after_failed";
  console.error("A debit marked failed is no longer failed at Stripe: check it by hand", {
    operatorId,
    paymentId: debit.id,
    kind,
  });
  return { rentalWithLine: null, problem: { kind, paymentId: debit.id } };
}

/** What the activity log keeps of a debit's change of status: never Stripe's free text (rule 7). */
function loggedStatusChange(debit: LockedDebit, change: StatusChange): Record<string, unknown> {
  return {
    status: change.status,
    amountCents: debit.amountCents,
    ...(change.status === "failed"
      ? { failureCode: change.failureCode, failureSource: change.failureSource }
      : {}),
    ...(change.stripeOutcomeAt ? { stripeOutcomeAt: change.stripeOutcomeAt.toISOString() } : {}),
    ...(isNotSent(debit) ? { wasMarked: DEBIT_NOT_SENT_CODE } : {}),
  };
}

/** Saves what Stripe's read changes on the debit, and logs a change of status (rule 19). */
async function saveReadChanges(
  tx: AnyTransaction,
  operatorId: string,
  debit: LockedDebit,
  read: DebitRead,
  statusChange: StatusChange | null,
  now: Date,
): Promise<void> {
  const changes = { ...stripeDetailsFor(debit, read), ...statusChange };
  if (Object.keys(changes).length === 0) {
    return;
  }
  await tx
    .update(payments)
    .set({ ...changes, updatedAt: now })
    .where(ownPayment(operatorId, debit.id));
  if (!statusChange) {
    return;
  }
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.payment,
    entityId: debit.id,
    action: ACTIVITY_ACTIONS.statusChanged,
    valuesAfter: loggedStatusChange(debit, statusChange),
  });
  if (statusChange.status === "failed") {
    await addFailureNotices(tx, operatorId, debit, statusChange.failureCode, now);
  }
  // Whatever it became: a failure that allows a try has it booked, and one booked that no
  // longer fits (a debit "not sent" that Stripe had after all) is stopped.
  await updateRetriesOf(tx, operatorId, debit, now);
}

/**
 * Our debit Stripe's read is about, under its rental's lock and then its
 * own ("Lock order"); null when the read is not about one of ours, and a
 * problem when it points at ours without matching it.
 */
async function lockDebitOfRead(
  tx: AnyTransaction,
  operatorId: string,
  read: DebitRead,
): Promise<LockedDebit | DebitReadResult | null> {
  const found = await debitOfRead(tx, operatorId, read);
  if (found && "unmatchedId" in found) {
    console.error("A debit at Stripe does not match our record: check it by hand", {
      operatorId,
      paymentId: found.unmatchedId,
    });
    return { rentalWithLine: null, problem: { kind: "unmatched", paymentId: found.unmatchedId } };
  }
  if (!found || !(await lockPaymentRental(tx, operatorId, found.rentalId))) {
    return null;
  }
  const debit = await lockDebit(tx, operatorId, found.id);
  const isSameIntent =
    debit !== null &&
    (debit.stripePaymentIntentId ?? read.paymentIntentId) === read.paymentIntentId;
  return isSameIntent ? debit : null;
}

/**
 * What a person has to check when Stripe has a debit we had marked "not
 * sent" for good: by then it may have been sent again as a new debit. If
 * it was, and this one was not simply bounced, both may be taken from the
 * Renter's bank: the debit sent again is named, to be refunded (finding
 * A2). Otherwise the debit itself is named. None for one not yet final.
 */
async function foundAfterFinalProblem(
  tx: AnyTransaction,
  operatorId: string,
  debit: LockedDebit,
  read: DebitRead,
): Promise<DebitReadResult["problem"]> {
  if (debit.notSentFinalAt === null) {
    return null;
  }
  const sentAgainId =
    read.status === "failed" ? null : await debitSentAgainFor(tx, operatorId, debit.id);
  return sentAgainId
    ? { kind: "sent_again_then_found", paymentId: sentAgainId }
    : { kind: "found_after_final", paymentId: debit.id };
}

/**
 * What Stripe says of a debit, applied once in the business's own
 * transaction: its Stripe ID and fee saved, and, when it cleared, a payment
 * line on the ledger (decision 2: counted only when the money arrived),
 * dated the business's own day Stripe says it cleared, or the day we
 * learned it when Stripe gave no time (money review A-04). The rental is
 * locked first ("Lock order"), then the debit. Recorded whatever the
 * rental's status: the money really moved. A debit failed in our records
 * that Stripe now says succeeded can't follow (a refused debit stays
 * failed), and one that does not match our record is never applied: both
 * are handed back as a problem and logged by our IDs only. A debit "not
 * sent" follows Stripe (`statusChangeFor`); one that was final is handed
 * back as a problem too, since something may have tried again since.
 */
export async function applyDebitRead(
  tx: AnyTransaction,
  operatorId: string,
  read: DebitRead,
  times: DebitReadTimes,
  arrival: DebitReadArrival = "reported",
): Promise<DebitReadResult> {
  const debit = await lockDebitOfRead(tx, operatorId, read);
  if (!debit) {
    return NOTHING_APPLIED;
  }
  if (!("id" in debit)) {
    return debit;
  }
  if (debit.status === "failed" && !isNotSent(debit)) {
    if (read.status !== "failed") {
      // Stripe no longer says it failed: a second try booked after it must not take the money too.
      await stopBookedRetriesOf(tx, operatorId, debit.id, times.now);
    }
    return failedDebitResult(operatorId, debit, read);
  }
  const statusChange = statusChangeFor(debit, read, times, arrival);
  await saveReadChanges(tx, operatorId, debit, read, statusChange, times.now);
  const problem = await foundAfterFinalProblem(tx, operatorId, debit, read);
  if (problem) {
    console.error("A debit marked not sent for good is at Stripe after all: check it by hand", {
      operatorId,
      paymentId: debit.id,
    });
  }
  if (read.status !== "succeeded") {
    return { rentalWithLine: null, problem };
  }
  const isAdded = await addStripeLineOnce(tx, operatorId, {
    rentalId: debit.rentalId,
    paymentId: debit.id,
    reason: "settled",
    stripeObjectId: null,
    amountCents: debit.amountCents,
    effectiveOn: await businessDayOf(tx, operatorId, times.stripeOutcomeAt ?? times.now),
  });
  return { rentalWithLine: isAdded ? debit.rentalId : null, problem };
}

/** A failure to record on a debit: its code, Stripe's ID if it gave one, and how it arrived. */
export interface DebitFailure {
  failureCode: string | null;
  paymentIntentId: string | null;
  source: DebitFailureSource;
  /** For "not sent" only: whether it is already final (`notSentFinalAt`). */
  isNotSentFinal?: boolean;
}

/**
 * Marks a debit failed and logs it; the caller holds its rental's lock and
 * has checked the debit. `logged` is anything more the log entry should say.
 */
async function markDebitFailed(
  tx: AnyTransaction,
  operatorId: string,
  { id: debitId, rentalId }: { id: string; rentalId: string },
  failure: DebitFailure,
  now: Date,
  logged: Record<string, unknown> = {},
): Promise<void> {
  const failureCode = storableFailureCode(failure.failureCode);
  const isFinal = failure.isNotSentFinal === true && failureCode === DEBIT_NOT_SENT_CODE;
  await tx
    .update(payments)
    .set({
      status: "failed",
      failureCode,
      failureSource: failure.source,
      settledAt: now,
      updatedAt: now,
      notSentFinalAt: isFinal ? now : null,
      ...(failure.paymentIntentId ? { stripePaymentIntentId: failure.paymentIntentId } : {}),
    })
    .where(ownPayment(operatorId, debitId));
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.payment,
    entityId: debitId,
    action: ACTIVITY_ACTIONS.statusChanged,
    valuesAfter: {
      status: "failed",
      failureCode,
      failureSource: failure.source,
      ...(isFinal ? { isNotSentFinal: true } : {}),
      ...logged,
    },
  });
  // "Not sent" is told only once it is final: until then Stripe may have it after all.
  if (failureCode !== DEBIT_NOT_SENT_CODE || isFinal) {
    await addFailureNotices(tx, operatorId, { id: debitId, rentalId }, failureCode, now);
  }
  await updateRetriesOf(tx, operatorId, { id: debitId, rentalId }, now);
}

/**
 * The debit under its rental's lock and its own (the rental first, as
 * everywhere), or null when the rental is not this business's, the debit
 * is gone, or it is no longer as the caller read it (`isStill`): someone
 * else has dealt with it since.
 */
async function lockDebitStill(
  tx: AnyTransaction,
  operatorId: string,
  debit: { id: string; rentalId: string },
  isStill: (locked: LockedDebit) => boolean,
): Promise<LockedDebit | null> {
  if (!(await lockPaymentRental(tx, operatorId, debit.rentalId))) {
    return null;
  }
  const locked = await lockDebit(tx, operatorId, debit.id);
  return locked && isStill(locked) ? locked : null;
}

/**
 * A reserved debit that never became one at Stripe: refused at once (with
 * Stripe's reason, and its ID if it gave one), or never made at all ("not
 * sent": ours, not the Renter's, so no "your payment failed" email and no
 * fee follow). Left alone if Stripe's news already gave it a Stripe ID, or
 * it is no longer waiting. Whether it was marked failed now.
 */
export async function failReservedDebit(
  tx: AnyTransaction,
  operatorId: string,
  debit: { id: string; rentalId: string },
  failure: DebitFailure,
  now: Date,
): Promise<boolean> {
  const locked = await lockDebitStill(
    tx,
    operatorId,
    debit,
    (row) => row.status === "pending" && row.stripePaymentIntentId === null,
  );
  if (!locked) {
    return false;
  }
  await markDebitFailed(tx, operatorId, debit, failure, now);
  return true;
}

/**
 * A debit "not sent" becomes final (leftover W13): Stripe was asked for it
 * by our reference once its request could no longer be made, and has no
 * such payment. Only from then may anything try again. Whether it was
 * made final now; left alone if it has changed since it was read.
 */
export async function markNotSentFinal(
  tx: AnyTransaction,
  operatorId: string,
  debit: { id: string; rentalId: string },
  now: Date,
): Promise<boolean> {
  const locked = await lockDebitStill(
    tx,
    operatorId,
    debit,
    (row) => isNotSent(row) && row.notSentFinalAt === null,
  );
  if (!locked) {
    return false;
  }
  await tx
    .update(payments)
    .set({ notSentFinalAt: now, updatedAt: now })
    .where(ownPayment(operatorId, debit.id));
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.payment,
    entityId: debit.id,
    action: ACTIVITY_ACTIONS.updated,
    valuesAfter: { failureCode: DEBIT_NOT_SENT_CODE, isNotSentFinal: true },
  });
  await addFailureNotices(tx, operatorId, debit, DEBIT_NOT_SENT_CODE, now);
  // Final now: only from here may it be sent again.
  await updateRetriesOf(tx, operatorId, debit, now);
  return true;
}

/**
 * A debit "not sent" that Stripe has under our ID without matching our
 * record (amount, customer or direct debit): closed as unmatched for a
 * person to check (as leftover W10), so it is never taken as final or
 * tried again. Whether it was closed now.
 */
export async function failNotSentAsUnmatched(
  tx: AnyTransaction,
  operatorId: string,
  debit: { id: string; rentalId: string },
  now: Date,
): Promise<boolean> {
  const locked = await lockDebitStill(tx, operatorId, debit, isNotSent);
  if (!locked) {
    return false;
  }
  await markDebitFailed(tx, operatorId, debit, UNMATCHED, now, {
    wasMarked: DEBIT_NOT_SENT_CODE,
  });
  return true;
}

/**
 * A payment still waiting when the business's Stripe account was
 * disconnected: a debit (docs/plans/money-fixes-before-slice-6.md, part 4)
 * or a bond paid by bank debit on Stripe's page
 * (docs/plans/bond-at-stripe-disconnect.md). Stripe no longer tells us how
 * it ended, so it is closed as failed with our own reason for the business
 * to check in Stripe, whether or not Stripe had given it an ID. Ours, not
 * the Renter's, like "not sent". Nothing is written to the ledger or the
 * bond. The rental is locked first, then the payment. Whether it was
 * closed now.
 */
export async function failDisconnectedPayment(
  tx: AnyTransaction,
  operatorId: string,
  debit: { id: string; rentalId: string },
  now: Date,
): Promise<boolean> {
  const locked = await lockDebitStill(tx, operatorId, debit, (row) => row.status === "pending");
  if (!locked) {
    return false;
  }
  // What it was and for how much: the business checks it in Stripe from the log too (review B-4).
  await markDebitFailed(tx, operatorId, debit, DISCONNECTED, now, {
    purpose: locked.purpose,
    amountCents: locked.amountCents,
  });
  return true;
}

const OURS = { paymentIntentId: null, source: "ours" } as const;
/**
 * "Not sent", final at once: Stripe was never asked for it, or was asked
 * for it by our reference once its request could no longer be made and had
 * no such payment.
 */
export const NOT_SENT_FOR_GOOD: DebitFailure = {
  ...OURS,
  failureCode: DEBIT_NOT_SENT_CODE,
  isNotSentFinal: true,
};
/** "Not sent" for now: looked up while its request could still be made, so not yet final. */
export const NOT_SENT_FOR_NOW: DebitFailure = { ...OURS, failureCode: DEBIT_NOT_SENT_CODE };
/** The failure a look-up records for a debit found at Stripe that does not match ours. */
export const UNMATCHED: DebitFailure = { ...OURS, failureCode: DEBIT_UNMATCHED_CODE };
/** The failure a debit still waiting gets when its business's Stripe account is disconnected. */
const DISCONNECTED: DebitFailure = { ...OURS, failureCode: STRIPE_DISCONNECTED_CODE };

/** Stripe's refusal of our request, as the failure to record. */
export function refusedByStripe(answer: {
  failureCode: string | null;
  paymentIntentId: string | null;
}): DebitFailure {
  return {
    failureCode: answer.failureCode,
    paymentIntentId: answer.paymentIntentId,
    source: "stripe_refused",
  };
}
