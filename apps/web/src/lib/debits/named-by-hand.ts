import type { ChargeShare, DirectedMoney } from "@fleetapp/core";

import type { DebitLedgerLine, RentalDebitFacts } from "./debit-facts";
import { standingDisputesOf } from "./standing-disputes";

/**
 * Money a payment entered by hand said it was for
 * (docs/plans/hand-payment-names-its-charge.md), as directed money: it pays
 * the lines the business ticked first, the oldest of them first, and what
 * they cannot take pays the oldest charge, like any other hand money.
 */

type ClearedPart = RentalDebitFacts["clearedParts"][number];

/** A debit the bank took back: the lines that took its money back, and what it had collected, oldest charge first. */
interface DisputedDebit {
  lostLineIds: string[];
  parts: ClearedPart[];
}

function disputedDebitsOf(facts: RentalDebitFacts): DisputedDebit[] {
  const position = new Map(facts.lines.map((line, index) => [line.id, index]));
  const lostByPaymentLine = new Map<string, string[]>();
  for (const { paymentLineId, lostLineId } of standingDisputesOf(facts)) {
    lostByPaymentLine.set(paymentLineId, [
      ...(lostByPaymentLine.get(paymentLineId) ?? []),
      lostLineId,
    ]);
  }
  return [...lostByPaymentLine].map(([paymentLineId, lostLineIds]) => ({
    lostLineIds,
    parts: facts.clearedParts
      .filter((part) => part.paymentLineId === paymentLineId)
      .sort(
        (first, second) =>
          (position.get(first.chargeId) ?? 0) - (position.get(second.chargeId) ?? 0),
      ),
  }));
}

/**
 * The other side of the same debt, for one named line. A debit paid a
 * charge, then the bank took the money back: the debit run reads the debit
 * as still paying its charge, with the line that took the money back as
 * what is owing; Overdue reads the charge itself as owing again. So a named
 * charge is also for the line that took its debit's money back, and a named
 * line that took money back is also for the charges that debit had paid:
 * the hand money reaches the same debt in either reading. Each never for
 * more than the debit had collected for that charge, so a ticked toll takes
 * none of the money owed for the week the same debit had paid.
 *
 * These come after every named line's own share. Money paid in before can
 * have gone to the charge in one reading and to the line that took the
 * money back in the other, so the two are not owing the same amounts; were
 * the other side counted before the next named line, it could take that
 * line's money, and the debit run would then debit a charge the business
 * said was paid.
 */
function otherSideShares(
  debits: readonly DisputedDebit[],
  namedLineId: string,
  stoodFor: (chargeId: string) => string[],
): ChargeShare[] {
  const namedIds = stoodFor(namedLineId);
  return debits.flatMap(({ lostLineIds, parts }) => {
    if (lostLineIds.includes(namedLineId)) {
      return parts.map((part) => ({
        chargeIds: stoodFor(part.chargeId),
        amountCents: part.amountCents,
      }));
    }
    const collectedCents = parts
      .filter((part) => namedIds.includes(part.chargeId))
      .reduce((total, part) => total + part.amountCents, 0);
    return collectedCents > 0 ? [{ chargeIds: lostLineIds, amountCents: collectedCents }] : [];
  });
}

/** A hand payment that named lines: its own line, and what it named. */
interface NamedPayment {
  payment: DebitLedgerLine;
  namedLineIds: string[];
}

/**
 * The payments that named lines, in the order they were entered (two
 * entered in the same instant: in the ledger's order, so the answer never
 * depends on the order the rows were read in). One entered after the lines
 * were read brings no money yet, so is left out.
 */
function namedPaymentsOf(facts: RentalDebitFacts): NamedPayment[] {
  const position = new Map(facts.lines.map((line, index) => [line.id, index]));
  const lineOf = new Map(facts.lines.map((line) => [line.id, line]));
  const namedByPayment = new Map<string, string[]>();
  for (const { paymentLineId, namedLineId } of facts.namedByHand) {
    namedByPayment.set(paymentLineId, [...(namedByPayment.get(paymentLineId) ?? []), namedLineId]);
  }
  return [...namedByPayment]
    .flatMap(([paymentLineId, namedLineIds]) => {
      const payment = lineOf.get(paymentLineId);
      return payment ? [{ payment, namedLineIds }] : [];
    })
    .sort(
      (first, second) =>
        first.payment.createdAt.getTime() - second.payment.createdAt.getTime() ||
        (position.get(first.payment.id) ?? 0) - (position.get(second.payment.id) ?? 0),
    );
}

/**
 * Each hand payment that named lines, as money counted after everything
 * else, in the order the payments were entered: the business ticked what
 * was owing once all the money before had been counted. A named line gets
 * a share of its own, the oldest named line first, each for the lines it
 * stood for when the payment was entered (`chargeIdsOf`, less any added
 * since: a later correction to a ticked week is not what was paid); then
 * comes the other side of each debt the bank took back. A payment that
 * named nothing is not here, so its money pays the oldest charge first.
 */
export function handDirectedMoneyOf(
  facts: RentalDebitFacts,
  chargeIdsOf: (chargeId: string) => string[],
): DirectedMoney[] {
  if (facts.namedByHand.length === 0) {
    return [];
  }
  const position = new Map(facts.lines.map((line, index) => [line.id, index]));
  const enteredAt = new Map(facts.lines.map((line) => [line.id, line.createdAt.getTime()]));
  const debits = disputedDebitsOf(facts);
  return namedPaymentsOf(facts).map(({ payment, namedLineIds }) => {
    const paidAt = payment.createdAt.getTime();
    // The line itself always counts, whatever the clocks say: it was there to be ticked.
    const stoodFor = (chargeId: string): string[] =>
      chargeIdsOf(chargeId).filter(
        (lineId) => lineId === chargeId || (enteredAt.get(lineId) ?? Infinity) <= paidAt,
      );
    const oldestFirst = [...new Set(namedLineIds)].sort(
      (first, second) => (position.get(first) ?? 0) - (position.get(second) ?? 0),
    );
    return {
      lineId: payment.id,
      isCountedLast: true,
      shares: [
        ...oldestFirst.map((namedLineId) => ({
          chargeIds: stoodFor(namedLineId),
          amountCents: payment.amountCents,
        })),
        ...oldestFirst.flatMap((namedLineId) => otherSideShares(debits, namedLineId, stoodFor)),
      ],
    };
  });
}
