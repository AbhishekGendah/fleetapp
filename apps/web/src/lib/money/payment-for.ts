import { formatCents } from "@fleetapp/core";

/**
 * One thing owing on a rental as "Record a payment" lists it to tick
 * (docs/plans/hand-payment-names-its-charge.md).
 */
export interface OwingChoice {
  lineId: string;
  /** What it is, e.g. "Toll" or "Weekly rent". */
  title: string;
  /** Its own words and day, e.g. "Citylink · 2 Dec 2026". */
  detail: string;
  owingCents: number;
  /** A debit already collecting it, or booked for it; none otherwise. */
  note: string | null;
}

/** What is owing in all on the choices ticked. */
export function tickedOwingCents(
  choices: readonly OwingChoice[],
  tickedIds: readonly string[],
): number {
  const ticked = new Set(tickedIds);
  return choices
    .filter((choice) => ticked.has(choice.lineId))
    .reduce((total, choice) => total + choice.owingCents, 0);
}

/**
 * What the payment will do, in a line, as it is typed: where its money
 * goes when it is more or less than what was ticked. `amountCents` is null
 * while the amount box does not hold an amount.
 */
export function paymentForSummary(
  amountCents: number | null,
  ticked: { count: number; owingCents: number },
): string {
  if (ticked.count === 0) {
    return "Nothing ticked: this pays the oldest charge first.";
  }
  const what = ticked.count === 1 ? "the ticked charge" : "the ticked charges";
  if (amountCents === null || amountCents === ticked.owingCents) {
    return `Pays ${what} in full.`;
  }
  if (amountCents > ticked.owingCents) {
    return `${formatCents(amountCents - ticked.owingCents)} more than ${what}. The rest pays the oldest charge first, or stays as credit.`;
  }
  const paidFirst = ticked.count === 1 ? "" : " The oldest ticked one is paid first.";
  return `${formatCents(ticked.owingCents - amountCents)} short of ${what}.${paidFirst}`;
}
