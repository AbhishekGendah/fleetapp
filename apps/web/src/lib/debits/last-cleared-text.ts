import { formatCents, formatDateTimeInTimeZone, formatDayInTimeZone } from "@fleetapp/core";

/** The last debit that cleared: how much, when, and whose clock "when" is. */
export interface ClearedDebit {
  amountCents: number;
  at: Date;
  /** Stripe's own time of clearing; otherwise only when the app recorded it. */
  isStripeTime: boolean;
}

/**
 * The last cleared debit in a sentence. "Cleared on" is said only with
 * Stripe's own time. Without one (Stripe no longer had it, or the debit is
 * from before the time was kept) the day the app recorded it is all that is
 * known, and is called that: it can be days after the money cleared (money
 * review A-04).
 */
export function lastClearedText(cleared: ClearedDebit, timeZone: string): string {
  const amount = formatCents(cleared.amountCents);
  return cleared.isStripeTime
    ? `Last debit ${amount} cleared on ${formatDateTimeInTimeZone(cleared.at, timeZone)}.`
    : `Last debit ${amount} recorded as cleared on ${formatDayInTimeZone(cleared.at, timeZone)}.`;
}
