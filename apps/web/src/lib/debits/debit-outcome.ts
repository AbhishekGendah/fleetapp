import {
  STRIPE_DISCONNECTED_CODE,
  DEBIT_NOT_SENT_CODE,
  DEBIT_UNMATCHED_CODE,
  type PaymentPurpose,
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
import { businessDayOf } from "../payments/business-day";
import type { DebitRead } from "../payments/payments-provider";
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

/**
 * The debit, locked FOR UPDATE ("Lock order", kept as FOR UPDATE): saving
 * Stripe's ID writes a column with a unique key, which takes that lock
 * anyway, so it is taken here at the start. Always under the rental's lock.
 */
async function lockDebit(tx: AnyTransaction, paymentId: string): Promise<LockedDebit | null> {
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
    })
    .from(payments)
    .where(eq(payments.id, paymentId))
    // eslint-disable-next-line no-restricted-syntax -- a unique key is written: see above.
    .for("update");
  return debit ?? null;
}

/** Stripe's ID and fee, each written once; the status moved on if Stripe says it settled. */
function changesFor(debit: LockedDebit, read: DebitRead, now: Date) {
  const isSettling =
    (debit.status === "pending" && read.status !== "processing") || isNotSentButPaid(debit, read);
  return {
    ...(debit.stripePaymentIntentId === null
      ? { stripePaymentIntentId: read.paymentIntentId }
      : {}),
    ...(debit.stripeFeeCents === null && read.feeCents !== null
      ? { stripeFeeCents: read.feeCents }
      : {}),
    ...(isSettling
      ? {
          status: read.status === "succeeded" ? ("succeeded" as const) : ("failed" as const),
          failureCode: read.status === "failed" ? read.failureCode : null,
          settledAt: now,
        }
      : {}),
  };
}

/**
 * A debit we marked "not sent" (recovery found none at Stripe) that Stripe
 * now says was made and succeeded: the money was taken, so it becomes
 * succeeded with its payment line, never left owing to be taken again.
 */
function isNotSentButPaid(debit: LockedDebit, read: DebitRead): boolean {
  return (
    debit.status === "failed" &&
    debit.failureCode === DEBIT_NOT_SENT_CODE &&
    read.status === "succeeded"
  );
}

/**
 * What came of applying Stripe's read: the rental a ledger line was added
 * to, if one was (for its receipt), and anything a person has to check.
 */
export interface DebitReadResult {
  rentalWithLine: string | null;
  /**
   * Stripe's debit carries our ID but does not match our record, or a debit
   * failed in our records has succeeded at Stripe: never applied, told to
   * AGS by our payment's ID (rule 7).
   */
  problem: { kind: "unmatched" | "paid_after_failed"; paymentId: string } | null;
}

const NOTHING_APPLIED: DebitReadResult = { rentalWithLine: null, problem: null };

/**
 * What Stripe says of a debit, applied once in the business's own
 * transaction: its Stripe ID and fee saved, and, when it cleared, a payment
 * line on the ledger (decision 2: counted only when the money arrived),
 * dated the business's own day it happened. The rental is locked first
 * ("Lock order"), then the debit. Recorded whatever the rental's status:
 * the money really moved. A debit failed in our records that Stripe now
 * says succeeded can't follow (a refused debit stays failed), and one that
 * does not match our record is never applied: both are handed back as a
 * problem and logged by our IDs only.
 */
export async function applyDebitRead(
  tx: AnyTransaction,
  operatorId: string,
  read: DebitRead,
  times: { now: Date; occurredAt: Date },
): Promise<DebitReadResult> {
  const found = await debitOfRead(tx, operatorId, read);
  if (found && "unmatchedId" in found) {
    console.error("A debit at Stripe does not match our record: check it by hand", {
      operatorId,
      paymentId: found.unmatchedId,
    });
    return { rentalWithLine: null, problem: { kind: "unmatched", paymentId: found.unmatchedId } };
  }
  if (!found || !(await lockPaymentRental(tx, operatorId, found.rentalId))) {
    return NOTHING_APPLIED;
  }
  const debit = await lockDebit(tx, found.id);
  if (!debit || (debit.stripePaymentIntentId ?? read.paymentIntentId) !== read.paymentIntentId) {
    return NOTHING_APPLIED;
  }
  if (debit.status === "failed" && !isNotSentButPaid(debit, read)) {
    if (read.status !== "succeeded") {
      return NOTHING_APPLIED;
    }
    console.error("A debit marked failed has succeeded at Stripe: check it by hand", {
      operatorId,
      paymentId: debit.id,
    });
    return { rentalWithLine: null, problem: { kind: "paid_after_failed", paymentId: debit.id } };
  }
  const changes = changesFor(debit, read, times.now);
  if (Object.keys(changes).length > 0) {
    await tx
      .update(payments)
      .set({ ...changes, updatedAt: times.now })
      .where(eq(payments.id, debit.id));
  }
  if ("status" in changes) {
    await recordActivity(tx, {
      operatorId,
      actor: SYSTEM_ACTOR,
      entityType: ACTIVITY_ENTITY_TYPES.payment,
      entityId: debit.id,
      action: ACTIVITY_ACTIONS.statusChanged,
      valuesAfter: { status: changes.status, amountCents: debit.amountCents },
    });
  }
  if (read.status !== "succeeded") {
    return NOTHING_APPLIED;
  }
  const isAdded = await addStripeLineOnce(tx, operatorId, {
    rentalId: debit.rentalId,
    paymentId: debit.id,
    reason: "settled",
    stripeObjectId: null,
    amountCents: debit.amountCents,
    effectiveOn: await businessDayOf(tx, operatorId, times.occurredAt),
  });
  return { rentalWithLine: isAdded ? debit.rentalId : null, problem: null };
}

/**
 * Marks a debit failed and logs it; the caller holds its rental's lock and
 * has checked the debit. `logged` is anything more the log entry should say.
 */
async function markDebitFailed(
  tx: AnyTransaction,
  operatorId: string,
  debitId: string,
  failure: { failureCode: string | null; paymentIntentId: string | null },
  now: Date,
  logged: Record<string, unknown> = {},
): Promise<void> {
  await tx
    .update(payments)
    .set({
      status: "failed",
      failureCode: failure.failureCode,
      settledAt: now,
      updatedAt: now,
      ...(failure.paymentIntentId ? { stripePaymentIntentId: failure.paymentIntentId } : {}),
    })
    .where(eq(payments.id, debitId));
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.payment,
    entityId: debitId,
    action: ACTIVITY_ACTIONS.statusChanged,
    valuesAfter: { status: "failed", failureCode: failure.failureCode, ...logged },
  });
}

/**
 * A reserved debit that never became one at Stripe: refused at once (with
 * Stripe's reason, and its ID if it gave one), or never made at all
 * (recovery found none after a day: "not sent", ours, not the Renter's, so
 * slice 6 sends no "your payment failed" email). Failed, never sent again.
 * Left alone if Stripe's news already gave it a Stripe ID, or it is no
 * longer waiting. Whether it was marked failed now.
 */
export async function failReservedDebit(
  tx: AnyTransaction,
  operatorId: string,
  debit: { id: string; rentalId: string },
  failure: { failureCode: string | null; paymentIntentId: string | null },
  now: Date,
): Promise<boolean> {
  if (!(await lockPaymentRental(tx, operatorId, debit.rentalId))) {
    return false;
  }
  const locked = await lockDebit(tx, debit.id);
  if (!locked || locked.status !== "pending" || locked.stripePaymentIntentId !== null) {
    return false;
  }
  await markDebitFailed(tx, operatorId, debit.id, failure, now);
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
  if (!(await lockPaymentRental(tx, operatorId, debit.rentalId))) {
    return false;
  }
  const locked = await lockDebit(tx, debit.id);
  if (!locked || locked.status !== "pending") {
    return false;
  }
  // What it was and for how much: the business checks it in Stripe from the log too (review B-4).
  await markDebitFailed(tx, operatorId, debit.id, DISCONNECTED, now, {
    purpose: locked.purpose,
    amountCents: locked.amountCents,
  });
  return true;
}

/** The "not sent" failure recovery records. */
export const NOT_SENT = { failureCode: DEBIT_NOT_SENT_CODE, paymentIntentId: null } as const;
/** The failure a look-up records for a debit found at Stripe that does not match ours. */
export const UNMATCHED = { failureCode: DEBIT_UNMATCHED_CODE, paymentIntentId: null } as const;
/** The failure a debit still waiting gets when its business's Stripe account is disconnected. */
const DISCONNECTED = { failureCode: STRIPE_DISCONNECTED_CODE, paymentIntentId: null } as const;
