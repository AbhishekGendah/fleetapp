import { formatCalendarDate } from "@fleetapp/core";

import type { LedgerLineView } from "./ledger-queries";

const BETWEEN_NAMED_LINES = "; ";

/**
 * What a payment entered by hand said it was for, in words for the business
 * and the Renter (docs/plans/hand-payment-names-its-charge.md): each line
 * it named, oldest first, a one-off charge with its day (rent's own wording
 * already says its days). Null when it named nothing: it paid the oldest
 * charge first.
 */
export function paidForText(line: Pick<LedgerLineView, "namedLines">): string | null {
  if (line.namedLines.length === 0) {
    return null;
  }
  return line.namedLines
    .map((named) =>
      named.coversPeriod
        ? named.description
        : `${named.description}, ${formatCalendarDate(named.effectiveOn)}`,
    )
    .join(BETWEEN_NAMED_LINES);
}

/** A line's description as a statement shows it, with what a hand payment was for. */
export function describedWithPaidFor(
  description: string,
  line: Pick<LedgerLineView, "namedLines">,
): string {
  const paidFor = paidForText(line);
  return paidFor ? `${description} (for ${paidFor})` : description;
}
