import { owingChargesWith, type ChargeShare, type OwingCharge } from "@fleetapp/core";

import {
  chargeGroupsOf,
  onItsWayShares,
  standingDirectedMoneyOf,
  type RentalDebitFacts,
} from "./debit-facts";

/**
 * One thing still owing on a rental, as the business is shown it: a
 * one-off charge, a rent week with its corrections, or money handed back
 * that is owed again. What "Record a payment" lists to tick
 * (docs/plans/hand-payment-names-its-charge.md).
 */
export interface OwingLine {
  /** The oldest line still owing of those it stands for: what a payment names. */
  lineId: string;
  owingCents: number;
  /** Of that, what a debit already at the bank is collecting. */
  onItsWayCents: number;
  /** Of that, what is booked for debits the Renter was told of. */
  bookedCents: number;
}

function centsFor(shares: readonly ChargeShare[], lineId: string): number {
  return shares
    .filter((share) => share.chargeIds.includes(lineId))
    .reduce((total, share) => total + share.amountCents, 0);
}

/**
 * What is owing on a rental, oldest first, counted as Overdue counts it
 * (`standingDirectedMoneyOf`), so the business ticks the same lines it is
 * shown as owing. `booked` is what the debit run would still take for each
 * charge; none when only the lines themselves are wanted.
 */
export function owingLinesOf(
  facts: RentalDebitFacts,
  booked: readonly ChargeShare[] = [],
): OwingLine[] {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  const onItsWay = onItsWayShares(facts);
  const standsFor = new Map<string, string>();
  const owingCents = new Map<string, number>();
  for (const charge of owingChargesWith(facts.lines, standingDirectedMoneyOf(facts))) {
    const lineId = standsFor.get(charge.id) ?? charge.id;
    for (const memberId of chargeIdsOf(charge.id)) {
      standsFor.set(memberId, lineId);
    }
    owingCents.set(lineId, (owingCents.get(lineId) ?? 0) + charge.owingCents);
  }
  return [...owingCents].map(([lineId, cents]) => ({
    lineId,
    owingCents: cents,
    onItsWayCents: centsFor(onItsWay, lineId),
    bookedCents: centsFor(booked, lineId),
  }));
}

/** The kinds of line that can be owing: the only kinds a payment can name (the database refuses any other). */
const KINDS_THAT_CAN_OWE: readonly string[] = ["charge", "refund"];

/** How much of a payment is counted against one line. */
export interface PaidPart {
  lineId: string;
  amountCents: number;
}

/**
 * The owing lines the ticks stand for, in the order the business was shown
 * them: each ticked line of the list in turn, the oldest first, with the
 * lines it stands for in the ledger's own order.
 */
function tickedOwingOf(
  owing: readonly OwingCharge[],
  tickedLineIds: readonly string[],
  chargeIdsOf: (chargeId: string) => string[],
): OwingCharge[] {
  const tickedIds = new Set(tickedLineIds.flatMap(chargeIdsOf));
  const listPlace = new Map<string, number>();
  owing.forEach((charge, place) => {
    for (const memberId of chargeIdsOf(charge.id)) {
      listPlace.set(memberId, listPlace.get(memberId) ?? place);
    }
  });
  return owing
    .map((charge, place) => ({ charge, place, listPlace: listPlace.get(charge.id) ?? place }))
    .filter(({ charge }) => tickedIds.has(charge.id))
    .sort((first, second) => first.listPlace - second.listPlace || first.place - second.place)
    .map(({ charge }) => charge);
}

/**
 * How a payment's money is counted against the lines the business ticked,
 * worked out once, as the payment is saved, from the same reading the
 * business ticked from (`owingLinesOf`): down the ticked lines, for no more
 * than is owing on each, until the money runs out. Kept with the payment
 * from then on, so what it paid never shifts with what happens later. A
 * ticked line the money did not reach gets no part; what is left of the
 * payment after the ticked lines named nothing and pays the oldest charge
 * first.
 *
 * Null when a tick cannot be named: each must be a charge of this rental,
 * or money handed back, with something still owing among the lines it
 * stands for. So a tick on a rent week holds while only its correction is
 * unpaid, and a line with nothing left owing since the list was shown (paid
 * in full, or reversed) is refused rather than quietly dropped.
 */
export function paidPartsOf(
  facts: RentalDebitFacts,
  tickedLineIds: readonly string[],
  amountCents: number,
): PaidPart[] | null {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  const kindOf = new Map(facts.lines.map((line) => [line.id, line.kind]));
  const owing = owingChargesWith(facts.lines, standingDirectedMoneyOf(facts));
  const owingIds = new Set(owing.map((charge) => charge.id));
  const canBeNamed = (lineId: string): boolean =>
    KINDS_THAT_CAN_OWE.includes(kindOf.get(lineId) ?? "") &&
    chargeIdsOf(lineId).some((memberId) => owingIds.has(memberId));
  if (!tickedLineIds.every(canBeNamed)) {
    return null;
  }
  const paidParts: PaidPart[] = [];
  let moneyLeft = amountCents;
  for (const charge of tickedOwingOf(owing, tickedLineIds, chargeIdsOf)) {
    const part = Math.min(charge.owingCents, moneyLeft);
    moneyLeft -= part;
    if (part > 0) {
      paidParts.push({ lineId: charge.id, amountCents: part });
    }
  }
  return paidParts;
}
