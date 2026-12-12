import type { DirectedMoney } from "@fleetapp/core";

import type { RentalDebitFacts } from "./debit-facts";

/**
 * Money a payment entered by hand said it was for
 * (docs/plans/hand-payment-names-its-charge.md), as directed money: it pays
 * the lines the business ticked first, the oldest of them first, and what
 * they cannot take pays the oldest charge, like any other hand money.
 */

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

/**
 * The other side of the same debt, for the lines a named line stands for.
 * A debit paid a charge, then the bank took the money back: the debit run
 * reads the debit as still paying its charge, with the line that took the
 * money back as what is owing; Overdue reads the charge itself as owing
 * again. So a named charge stands for the lines that took its debit's
 * money back too, and a named line that took money back stands for the
 * charges that debit had paid. Naming both sends the hand money to the
 * same debt in either reading.
 */
function sameDebtOf(
  facts: RentalDebitFacts,
  chargeIdsOf: (chargeId: string) => string[],
): (lineIds: readonly string[]) => string[] {
  const lostByPaymentLine = new Map<string, string[]>();
  for (const { paymentLineId, lostLineId } of standingDisputesOf(facts)) {
    lostByPaymentLine.set(paymentLineId, [
      ...(lostByPaymentLine.get(paymentLineId) ?? []),
      lostLineId,
    ]);
  }
  const otherSide = new Map<string, string[]>();
  const pair = (lineId: string, otherIds: readonly string[]): void => {
    otherSide.set(lineId, [...(otherSide.get(lineId) ?? []), ...otherIds]);
  };
  for (const { chargeId, paymentLineId } of facts.clearedParts) {
    for (const lostLineId of lostByPaymentLine.get(paymentLineId) ?? []) {
      pair(chargeId, [lostLineId]);
      pair(lostLineId, chargeIdsOf(chargeId));
    }
  }
  return (lineIds) => lineIds.flatMap((lineId) => otherSide.get(lineId) ?? []);
}

/**
 * Each hand payment that named lines, with what it named as one share:
 * every named line with the lines it stands for (`chargeIdsOf`, and the
 * other side of a debt the bank took back), oldest first, for the whole of
 * the payment. A payment that named nothing is not
 * here, so its money pays the oldest charge first.
 */
export function handDirectedMoneyOf(
  facts: RentalDebitFacts,
  chargeIdsOf: (chargeId: string) => string[],
): DirectedMoney[] {
  if (facts.namedByHand.length === 0) {
    return [];
  }
  const position = new Map(facts.lines.map((line, index) => [line.id, index]));
  const amountOf = new Map(facts.lines.map((line) => [line.id, line.amountCents]));
  const sameDebt = sameDebtOf(facts, chargeIdsOf);
  const namedByPayment = new Map<string, string[]>();
  for (const { paymentLineId, namedLineId } of facts.namedByHand) {
    namedByPayment.set(paymentLineId, [...(namedByPayment.get(paymentLineId) ?? []), namedLineId]);
  }
  return [...namedByPayment].map(([lineId, namedLineIds]) => {
    const oldestFirst = [...namedLineIds].sort(
      (first, second) => (position.get(first) ?? 0) - (position.get(second) ?? 0),
    );
    const chargeIds = oldestFirst.flatMap((namedLineId) => {
      const stoodFor = chargeIdsOf(namedLineId);
      return [...stoodFor, ...sameDebt(stoodFor)];
    });
    return {
      lineId,
      shares: [{ chargeIds: [...new Set(chargeIds)], amountCents: amountOf.get(lineId) ?? 0 }],
    };
  });
}
