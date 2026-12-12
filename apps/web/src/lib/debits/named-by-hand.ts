import type { ChargeShare, DirectedMoney } from "@fleetapp/core";

import type { RentalDebitFacts } from "./debit-facts";
import { standingDisputesOf } from "./standing-disputes";

/**
 * Money a payment entered by hand said it was for
 * (docs/plans/hand-payment-names-its-charge.md), as directed money. How
 * much of the payment went to each ticked line was worked out once, as the
 * payment was saved, and kept with it: here it is only read, so what a
 * payment paid never shifts with what happens later.
 */

/** What one debit the bank took back (a dispute still standing) had collected for one charge, and the lines that took it back. */
interface TakenBack {
  cents: number;
  lostLineIds: string[];
}

/**
 * The other side of the same debt, for every charge a debit had collected
 * for before the bank took the money back, by the first line the charge
 * stands for. The debit run reads the debit as still paying its charge,
 * with the line that took the money back as what is owing; Overdue reads
 * the charge itself as owing again. So money for such a charge is also for
 * the line that took its debit's money back, for as much as that debit had
 * collected for that charge: it reaches the same debt in either reading.
 */
function takenBackByCharge(
  facts: RentalDebitFacts,
  chargeIdsOf: (chargeId: string) => string[],
  placeOf: (lineId: string) => number,
): Map<string, TakenBack[]> {
  const lostByPaymentLine = new Map<string, string[]>();
  for (const { paymentLineId, lostLineId } of standingDisputesOf(facts)) {
    lostByPaymentLine.set(
      paymentLineId,
      [...(lostByPaymentLine.get(paymentLineId) ?? []), lostLineId].sort(
        (first, second) => placeOf(first) - placeOf(second),
      ),
    );
  }
  const takenBack = new Map<string, TakenBack[]>();
  for (const { chargeId, amountCents, lostLineIds } of lastTakenBackFirst(
    facts.clearedParts.flatMap((part) => {
      const lostLineIds = lostByPaymentLine.get(part.paymentLineId);
      return lostLineIds ? [{ ...part, lostLineIds }] : [];
    }),
    placeOf,
  )) {
    const key = chargeIdsOf(chargeId)[0] ?? chargeId;
    takenBack.set(key, [...(takenBack.get(key) ?? []), { cents: amountCents, lostLineIds }]);
  }
  return takenBack;
}

type TakenBackPart = RentalDebitFacts["clearedParts"][number] & { lostLineIds: string[] };

/**
 * The parts of debits the bank took back, in a fixed order, never the
 * order the database happened to return them in (a reading must not change
 * from one read to the next): the debit taken back last first, then by the
 * debit and the charge. Which comes first only matters when two debits for
 * one charge were both taken back. Last first is a tie-break, not a
 * promise: it leaves the line that took the money back earlier to money
 * that named nothing, which pays the oldest line first, and that agrees
 * with Overdue in the plain case and no less often than the other way
 * round in the rest.
 */
function lastTakenBackFirst(
  parts: readonly TakenBackPart[],
  placeOf: (lineId: string) => number,
): TakenBackPart[] {
  const takenBackAt = (part: TakenBackPart): number => placeOf(part.lostLineIds[0] ?? "");
  return [...parts].sort(
    (first, second) =>
      takenBackAt(second) - takenBackAt(first) ||
      placeOf(second.paymentLineId) - placeOf(first.paymentLineId) ||
      placeOf(first.chargeId) - placeOf(second.chargeId),
  );
}

/**
 * The shares of one named line's money. All of it is for the line itself
 * first. What the line cannot take by now (a debit paid it as well, or it
 * was reversed) stays with the same debt if it can: for as much as each
 * debit taken back had collected for its charge, it goes next to the line
 * that took that debit's money back, and never to more of that line than
 * that (the line may stand for other charges too); then, and for the rest,
 * to the rest of its rent week. Only then does it pay the oldest charge.
 *
 * The share that keeps to the rent week comes first, so it is the line's
 * own room it fills: what overflows is then the part a debit had paid.
 */
function sharesOfPart(
  part: { namedLineId: string; amountCents: number },
  memberIds: readonly string[],
  takenBack: readonly TakenBack[],
): ChargeShare[] {
  const inOrder = (...lineIds: string[]): string[] => [...new Set([part.namedLineId, ...lineIds])];
  const forTakenBack: ChargeShare[] = [];
  let leftCents = part.amountCents;
  for (const { cents, lostLineIds } of takenBack) {
    const amountCents = Math.min(leftCents, cents);
    leftCents -= amountCents;
    forTakenBack.push({ chargeIds: inOrder(...lostLineIds, ...memberIds), amountCents });
  }
  return [{ chargeIds: inOrder(...memberIds), amountCents: leftCents }, ...forTakenBack].filter(
    (share) => share.amountCents > 0,
  );
}

/**
 * Each hand payment that named lines, in the ledger's order, with the
 * shares of each line it paid (`sharesOfPart`), the oldest line first. A
 * payment that named nothing is not here, so all its money pays the oldest
 * charge first.
 */
export function handDirectedMoneyOf(
  facts: RentalDebitFacts,
  chargeIdsOf: (chargeId: string) => string[],
): DirectedMoney[] {
  if (facts.namedByHand.length === 0) {
    return [];
  }
  const position = new Map(facts.lines.map((line, index) => [line.id, index]));
  const placeOf = (lineId: string): number => position.get(lineId) ?? facts.lines.length;
  const takenBack = takenBackByCharge(facts, chargeIdsOf, placeOf);
  const partsByPayment = new Map<string, RentalDebitFacts["namedByHand"]>();
  for (const part of facts.namedByHand) {
    partsByPayment.set(part.paymentLineId, [
      ...(partsByPayment.get(part.paymentLineId) ?? []),
      part,
    ]);
  }
  return [...partsByPayment]
    .sort(([first], [second]) => placeOf(first) - placeOf(second))
    .map(([lineId, parts]) => ({
      lineId,
      shares: [...parts]
        .sort((first, second) => placeOf(first.namedLineId) - placeOf(second.namedLineId))
        .flatMap((part) => {
          const memberIds = chargeIdsOf(part.namedLineId);
          return sharesOfPart(part, memberIds, takenBack.get(memberIds[0] ?? "") ?? []);
        }),
    }));
}
