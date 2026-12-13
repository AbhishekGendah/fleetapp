import {
  formatCents,
  isRecordId,
  MANUAL_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  REQUIRED_MESSAGE,
  type PaymentMethod,
} from "@fleetapp/core";
import { z } from "zod";

/**
 * "Record this payment" from a payment through Stripe that failed or was
 * closed (docs/plans/phase-4-slice-6.md, step 6b part 2): the entry made
 * by hand says which payment it is for, and may say the money did arrive
 * in Stripe after all, so it keeps that payment's own method (card or
 * direct debit) instead of reading as a transfer or cash.
 */

/** "How" for money the business found in its Stripe account: the closed payment's own method is kept. */
export const PAID_IN_STRIPE = "in_stripe";
/** How an entry made for a closed payment can say it was paid. */
export const RECORD_METHODS = [...MANUAL_PAYMENT_METHODS, PAID_IN_STRIPE] as const;
export type RecordMethod = (typeof RECORD_METHODS)[number];

export const RECORD_METHOD_LABELS: Readonly<Record<RecordMethod, string>> = {
  bank_transfer: PAYMENT_METHOD_LABELS.bank_transfer,
  cash: PAYMENT_METHOD_LABELS.cash,
  [PAID_IN_STRIPE]: "In Stripe: it shows as paid in my Stripe account",
};

const FOR_PAYMENT_MESSAGE =
  "This payment can no longer be recorded here: it was recorded already, or is no longer a failed payment of this rental. Refresh the page.";
const IN_STRIPE_MESSAGE = "Choose bank transfer or cash.";

/** The closed payment an entry is for, as a form sends it: its ID, or empty (or not sent) for none. */
const forPaymentId = z
  .string()
  .default("")
  .transform((value) => value.trim())
  .refine((value) => value === "" || isRecordId(value), FOR_PAYMENT_MESSAGE)
  .transform((value) => (value === "" ? null : value));

/** What a form for money received by hand sends as well when it can be for a closed payment. */
export const closedPaymentShape = {
  forPaymentId,
  method: z.enum(RECORD_METHODS, REQUIRED_MESSAGE),
} as const;

/** "In Stripe" is only said of a payment through Stripe: never of money with no closed payment named. */
export function isMethodAllowed(values: {
  method: RecordMethod;
  forPaymentId: string | null;
}): boolean {
  return values.method !== PAID_IN_STRIPE || values.forPaymentId !== null;
}

export const METHOD_NOT_ALLOWED = { path: ["method"], message: IN_STRIPE_MESSAGE };

/** A closed payment as an entry made for it needs it: its own method and amount. */
export interface ClosedPayment {
  id: string;
  method: PaymentMethod;
  amountCents: number;
}

/**
 * Why an entry cannot be made for the closed payment it names: it is not
 * this rental's failed payment or is already recorded, or money found in
 * Stripe was entered for another amount than the payment's own.
 */
export type EntryRefusal =
  { status: "payment_not_recordable" } | { status: "amount_differs"; amountCents: number };

/** How an entry for a closed payment is saved, or why it cannot be. */
export type EntryForClosedPayment =
  { status: "ok"; method: PaymentMethod; closedPayment: ClosedPayment | null } | EntryRefusal;

/**
 * Checks an entry against the closed payment it names, already read under
 * the rental's lock (`found`: none when it is not this rental's failed
 * payment, or is already recorded). Money found in Stripe is that payment
 * itself, so it is recorded for exactly its amount and under its method;
 * money that came another way is whatever was handed over.
 */
export function entryForClosedPayment(
  input: { method: RecordMethod; amountCents: number; forPaymentId?: string | null },
  found: ClosedPayment | null,
): EntryForClosedPayment {
  const isNamed = (input.forPaymentId ?? null) !== null;
  if (isNamed && !found) {
    return { status: "payment_not_recordable" };
  }
  const closedPayment = isNamed ? found : null;
  if (input.method !== PAID_IN_STRIPE) {
    return { status: "ok", method: input.method, closedPayment };
  }
  if (!closedPayment) {
    return { status: "payment_not_recordable" };
  }
  if (input.amountCents !== closedPayment.amountCents) {
    return { status: "amount_differs", amountCents: closedPayment.amountCents };
  }
  return { status: "ok", method: closedPayment.method, closedPayment };
}

/** What the business reads when an entry for a closed payment is refused. */
export function entryRefusalText(refusal: EntryRefusal): string {
  return refusal.status === "amount_differs"
    ? `A payment found in Stripe is recorded for its own amount, ${formatCents(refusal.amountCents)}. Change the amount, or choose bank transfer or cash.`
    : FOR_PAYMENT_MESSAGE;
}
