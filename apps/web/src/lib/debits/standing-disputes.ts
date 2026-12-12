import type { RentalDebitFacts } from "./debit-facts";

/** A dispute the bank decided against the business that still stands: the line that took the money back, and the payment line the money had come in on. */
export interface StandingDispute {
  paymentLineId: string;
  lostLineId: string;
}

/**
 * The disputes still standing: lost, and not won since. Won only once the
 * line that gave the money back is among the lines held.
 */
export function standingDisputesOf(facts: RentalDebitFacts): StandingDispute[] {
  const heldLineIds = new Set(facts.lines.map((line) => line.id));
  return facts.disputes.flatMap(({ paymentLineId, lostLineId, wonLineId }) => {
    const isWon = wonLineId !== null && heldLineIds.has(wonLineId);
    return paymentLineId !== null && !isWon ? [{ paymentLineId, lostLineId }] : [];
  });
}
