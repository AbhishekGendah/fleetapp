import { describe, expect, it } from "vitest";

import {
  directedMoneyOf,
  MOST_RENTALS_READ_BY_ID,
  onItsWayShares,
  rentalScopeOf,
  standingDirectedMoneyOf,
  type DebitLedgerLine,
  type RentalDebitFacts,
} from "./debit-facts";

const RENT = 350_00;

function line(
  id: string,
  kind: DebitLedgerLine["kind"],
  amountCents: number,
  effectiveOn: string,
): DebitLedgerLine {
  return {
    id,
    kind,
    amountCents,
    effectiveOn,
    reversesId: null,
    periodStartsAt: null,
    isCorrection: false,
    // Entered on the day it counts from, unless a test says otherwise.
    createdAt: new Date(`${effectiveOn}T00:00:00Z`),
  };
}

function facts(changes: Partial<RentalDebitFacts>): RentalDebitFacts {
  return { lines: [], parts: [], clearedParts: [], disputes: [], namedByHand: [], ...changes };
}

describe("which rentals a read names", () => {
  const rentalIds = (count: number): string[] =>
    Array.from({ length: count }, (_, index) => `rental-${index}`);

  it("names the rentals while they are few enough to send with every read", () => {
    const few = rentalIds(MOST_RENTALS_READ_BY_ID);

    expect(rentalScopeOf(few)).toEqual(few);
    expect(rentalScopeOf([])).toEqual([]);
  });

  it("reads the whole business once they are too many to name (an export of every Renter)", () => {
    expect(rentalScopeOf(rentalIds(MOST_RENTALS_READ_BY_ID + 1))).toBe("every_rental");
  });
});

/**
 * The reads are separate statements with no lock, so a debit can settle
 * between the lines read and the parts read (review of the Overdue fix).
 */
describe("money on its way, when a debit settles between two reads", () => {
  const week = line("week", "charge", RENT, "2026-12-04");
  const part = { paymentId: "debit", ledgerLineId: "week", amountCents: RENT };
  const cleared = {
    paymentId: "debit",
    paymentLineId: "paid",
    chargeId: "week",
    amountCents: RENT,
  };
  const onItsWayForWeek = [{ chargeIds: ["week"], amountCents: RENT }];

  it("counts a debit still at the bank", () => {
    const pending = facts({ lines: [week], parts: [{ ...part, status: "pending" }] });

    expect(onItsWayShares(pending)).toEqual(onItsWayForWeek);
  });

  it("still counts a debit as on its way when it cleared after the lines were read", () => {
    // The part already says "succeeded", but its payment line is not among the lines held.
    const settledSince = facts({
      lines: [week],
      parts: [{ ...part, status: "succeeded" }],
      clearedParts: [cleared],
    });

    expect(onItsWayShares(settledSince)).toEqual(onItsWayForWeek);
  });

  it("counts it once when only the cleared part was read after it settled", () => {
    const settledLater = facts({
      lines: [week],
      parts: [{ ...part, status: "pending" }],
      clearedParts: [cleared],
    });

    expect(onItsWayShares(settledLater)).toEqual(onItsWayForWeek);
  });

  it("counts nothing as on its way once the payment line is held, or after a failure", () => {
    const paid = line("paid", "payment", RENT, "2026-12-09");
    const settled = facts({
      lines: [week, paid],
      parts: [{ ...part, status: "succeeded" }],
      clearedParts: [cleared],
    });
    const failed = facts({ lines: [week], parts: [{ ...part, status: "failed" }] });

    expect(onItsWayShares(settled)).toEqual([]);
    expect(onItsWayShares(failed)).toEqual([]);
  });
});

describe("a debit the bank took back in a dispute", () => {
  const lines = [
    line("week", "charge", RENT, "2026-12-04"),
    line("paid", "payment", RENT, "2026-12-09"),
    line("taken-back", "refund", RENT, "2026-12-20"),
  ];
  const clearedParts = [
    { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: RENT },
  ];
  const forWeek = { chargeIds: ["week"], amountCents: RENT };
  const forTakeBack = { chargeIds: ["taken-back"], amountCents: RENT };
  const dispute = { lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null };

  it("no longer pays its week as the business stands, and still does for the debit run", () => {
    const lost = facts({ lines, clearedParts, disputes: [dispute] });

    expect(standingDirectedMoneyOf(lost)).toEqual([
      { lineId: "paid", shares: [forTakeBack, forWeek] },
    ]);
    expect(directedMoneyOf(lost)).toEqual([{ lineId: "paid", shares: [forWeek] }]);
  });

  it("pays its week again once the dispute is won and the line that gave it back is held", () => {
    const givenBack = line("given-back", "payment", RENT, "2026-12-28");
    const wonDispute = { ...dispute, wonLineId: "given-back" };
    const won = facts({ lines: [...lines, givenBack], clearedParts, disputes: [wonDispute] });
    const wonSinceTheLinesWereRead = facts({ lines, clearedParts, disputes: [wonDispute] });

    expect(standingDirectedMoneyOf(won)).toEqual(directedMoneyOf(won));
    expect(standingDirectedMoneyOf(won)).toEqual([
      { lineId: "paid", shares: [forWeek] },
      { lineId: "given-back", shares: [forTakeBack] },
    ]);
    expect(standingDirectedMoneyOf(wonSinceTheLinesWereRead)[0]).toEqual({
      lineId: "paid",
      shares: [forTakeBack, forWeek],
    });
  });
});
