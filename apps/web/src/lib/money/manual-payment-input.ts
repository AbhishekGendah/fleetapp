import { centsForEditing, optionalLine, requiredDollars } from "@fleetapp/core";
import { z } from "zod";

import { requiredDate } from "../vehicles/amount-input";
import { closedPaymentShape, isMethodAllowed, METHOD_NOT_ALLOWED } from "./closed-payment-input";

const ABOVE_ZERO_MESSAGE = "Enter more than $0.";
const FUTURE_MESSAGE = "This can't be a day still to come.";

/**
 * Money received by hand (a bond, a rent payment): how much, how (bank
 * transfer or cash), the day, and the transfer's reference or receipt
 * number in capitals (rule 31). `today` is the Operator's, so it cannot be
 * dated in the future. It may be for a payment through Stripe that failed
 * or was closed ("Record this payment"), and only then may say the money
 * was found in Stripe; the rule that it must name one is added by each
 * form's own schema, last (`isMethodAllowed`).
 */
function buildManualPaymentShape(today: string) {
  return {
    amountCents: requiredDollars.refine((cents) => cents > 0, ABOVE_ZERO_MESSAGE),
    reference: optionalLine.transform((value) => value?.toUpperCase() ?? null),
    occurredOn: requiredDate.refine((day) => day <= today, FUTURE_MESSAGE),
    ...closedPaymentShape,
  } as const;
}

type ManualPaymentShape = ReturnType<typeof buildManualPaymentShape>;

/** The boxes of money received by hand, for a form's schema that adds its own (see above). */
export function manualPaymentShape(today: string): ManualPaymentShape {
  return buildManualPaymentShape(today);
}

function buildManualPaymentSchema(today: string) {
  return z.object(manualPaymentShape(today)).refine(isMethodAllowed, METHOD_NOT_ALLOWED);
}

type ManualPaymentSchema = ReturnType<typeof buildManualPaymentSchema>;

export function manualPaymentInputSchema(today: string): ManualPaymentSchema {
  return buildManualPaymentSchema(today);
}

export type ManualPaymentInput = z.infer<ManualPaymentSchema>;
/** Money received by hand as the code that saves it takes it: the closed payment it is for is named only by "Record this payment". */
export type HandPayment = Omit<ManualPaymentInput, "forPaymentId"> & {
  forPaymentId?: string | null;
};
export const MANUAL_PAYMENT_FIELDS = [
  "amountCents",
  "method",
  "reference",
  "occurredOn",
  "forPaymentId",
] as const;
export type ManualPaymentField = (typeof MANUAL_PAYMENT_FIELDS)[number];
export const REQUIRED_MANUAL_PAYMENT_FIELDS: ReadonlySet<ManualPaymentField> = new Set([
  "amountCents",
  "method",
  "occurredOn",
]);

/** What the form starts with: the amount suggested (if any), by bank transfer, today. */
export function manualPaymentStart(
  suggestedCents: number,
  today: string,
): Record<ManualPaymentField, string> {
  return {
    amountCents: suggestedCents > 0 ? centsForEditing(suggestedCents) : "",
    method: "bank_transfer",
    reference: "",
    occurredOn: today,
    forPaymentId: "",
  };
}
