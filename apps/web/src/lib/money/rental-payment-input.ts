import { isRecordId } from "@fleetapp/core";
import { z } from "zod";

import { isMethodAllowed, METHOD_NOT_ALLOWED } from "./closed-payment-input";
import {
  MANUAL_PAYMENT_FIELDS,
  manualPaymentShape,
  manualPaymentStart,
  type ManualPaymentField,
} from "./manual-payment-input";

/**
 * A payment received by hand on a rental: as any money received by hand,
 * and it may say which of the rental's owing lines it is for
 * (docs/plans/hand-payment-names-its-charge.md). A form sends the ticked
 * lines' IDs in one box, joined by commas; ticking nothing sends it empty.
 */

/** Far more than a rental has owing at once, and few enough that a forged request cannot send thousands. */
export const MOST_NAMED_LINES = 100;
const NAMED_LINES_SEPARATOR = ",";
/** A record ID as text: 32 hex digits and 4 hyphens. */
const RECORD_ID_LENGTH = 36;
/** The longest text that many IDs make, so a forged request cannot send a huge one to be split. */
const MOST_NAMED_LINES_TEXT = MOST_NAMED_LINES * (RECORD_ID_LENGTH + NAMED_LINES_SEPARATOR.length);
const NAMED_LINES_MESSAGE = "Choose from the charges listed.";

/** The ticked lines' IDs as the form sends them. */
export function namedLinesText(lineIds: readonly string[]): string {
  return lineIds.join(NAMED_LINES_SEPARATOR);
}

/** The IDs in what the form sent, each once, in its order; none for an empty box. */
export function namedLineIdsIn(text: string): string[] {
  const lineIds = text
    .split(NAMED_LINES_SEPARATOR)
    .map((lineId) => lineId.trim())
    .filter((lineId) => lineId !== "");
  return [...new Set(lineIds)];
}

const namedLineIds = z
  .string()
  .max(MOST_NAMED_LINES_TEXT, NAMED_LINES_MESSAGE)
  .transform(namedLineIdsIn)
  .refine(
    (lineIds) => lineIds.length <= MOST_NAMED_LINES && lineIds.every(isRecordId),
    NAMED_LINES_MESSAGE,
  );

function buildRentalPaymentSchema(today: string) {
  return z
    .object({ ...manualPaymentShape(today), namedLineIds })
    .refine(isMethodAllowed, METHOD_NOT_ALLOWED);
}

type RentalPaymentSchema = ReturnType<typeof buildRentalPaymentSchema>;

export function rentalPaymentInputSchema(today: string): RentalPaymentSchema {
  return buildRentalPaymentSchema(today);
}

export type RentalPaymentInput = z.infer<RentalPaymentSchema>;
export const RENTAL_PAYMENT_FIELDS = [...MANUAL_PAYMENT_FIELDS, "namedLineIds"] as const;
export type RentalPaymentField = (typeof RENTAL_PAYMENT_FIELDS)[number];

/** What the form starts with: as any money received by hand, with nothing ticked. */
export function rentalPaymentStart(
  suggestedCents: number,
  today: string,
): Record<RentalPaymentField, string> {
  const start: Record<ManualPaymentField, string> = manualPaymentStart(suggestedCents, today);
  return { ...start, namedLineIds: "" };
}
