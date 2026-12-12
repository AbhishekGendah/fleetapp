import { owingChargesWith, type ChargeShare } from "@fleetapp/core";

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

/**
 * Whether a payment can still name every one of these lines: each a charge
 * of this rental, or money handed back, with something still owing among
 * the lines it stands for. So a tick on a rent week still holds while only
 * its correction is unpaid, and a line paid in full or reversed since the
 * list was shown does not.
 */
export function canAllBeNamed(facts: RentalDebitFacts, lineIds: readonly string[]): boolean {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  const kindOf = new Map(facts.lines.map((line) => [line.id, line.kind]));
  const owingIds = new Set(
    owingChargesWith(facts.lines, standingDirectedMoneyOf(facts)).map((charge) => charge.id),
  );
  return lineIds.every(
    (lineId) =>
      KINDS_THAT_CAN_OWE.includes(kindOf.get(lineId) ?? "") &&
      chargeIdsOf(lineId).some((memberId) => owingIds.has(memberId)),
  );
}
