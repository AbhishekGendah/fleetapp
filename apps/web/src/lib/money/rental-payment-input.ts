import { isRecordId } from "@fleetapp/core";
import { z } from "zod";

import {
  MANUAL_PAYMENT_FIELDS,
  manualPaymentInputSchema,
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
  .transform(namedLineIdsIn)
  .refine(
    (lineIds) => lineIds.length <= MOST_NAMED_LINES && lineIds.every(isRecordId),
    NAMED_LINES_MESSAGE,
  );

function buildRentalPaymentSchema(today: string) {
  return manualPaymentInputSchema(today).extend({ namedLineIds });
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
