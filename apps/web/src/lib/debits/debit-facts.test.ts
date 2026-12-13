import { owingChargesWith } from "@fleetapp/core";
import { describe, expect, it } from "vitest";

import {
  chargeRoomOf,
  directedMoneyOf,
  failedChargeIdsOf,
  MOST_RENTALS_READ_BY_ID,
  onItsWayShares,
  owingByCharge,
  partsDealtWithOf,
  pendingCentsByCharge,
  rentalScopeOf,
  standingDirectedMoneyOf,
  type DebitLedgerLine,
  type RentalDebitFacts,
} from "./debit-facts";

const RENT = 350_00;
/** A part's first try at its whole charge. */
const FIRST_TRY = { instalment: 1, tryNumber: 1 } as const;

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
  const part = { ...FIRST_TRY, paymentId: "debit", ledgerLineId: "week", amountCents: RENT };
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

/**
 * What a debit may take for a charge: the lesser of what the debit run
 * reads as owing on it and what the business is shown (approved 13 Dec
 * 2026). They only differ while a debit taken back by the bank stands.
 */
describe("the room for a debit on a charge", () => {
  const TOLL = 80_00;
  const week = line("week", "charge", RENT, "2026-12-04");
  const toll = line("toll", "charge", TOLL, "2026-12-10");
  const debited = [week, line("paid", "payment", RENT, "2026-12-09")];
  const clearedParts = [
    { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: RENT },
  ];
  const takenBack = line("taken-back", "refund", RENT, "2026-12-20");
  const dispute = { lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null };
  const roomCents = (read: RentalDebitFacts, lineId: string): number =>
    chargeRoomOf(read)(lineId).owingCents;

  it("is what is owing on the charge, with what is on its way for it, while no debit was taken back", () => {
    const part = { ...FIRST_TRY, paymentId: "debit-2", ledgerLineId: "toll", amountCents: 30_00 };
    const read = facts({
      lines: [...debited, toll, line("cash", "payment", 20_00, "2026-12-11")],
      clearedParts,
      parts: [{ ...part, status: "pending" }],
    });

    expect(chargeRoomOf(read)("toll")).toEqual({ owingCents: 60_00, pendingCents: 30_00 });
    expect(chargeRoomOf(read)("week")).toEqual({ owingCents: 0, pendingCents: 0 });
  });

  it("is nothing for a charge whose debit the bank took back, though the business is shown it as owing", () => {
    const lost = facts({ lines: [...debited, takenBack], clearedParts, disputes: [dispute] });

    expect(roomCents(lost, "week")).toBe(0);
    expect(roomCents(lost, "taken-back")).toBe(0);
  });

  it("is no more than the business is shown, where cash that named nothing sits on different lines in the two", () => {
    // The taken-back week is re-priced afterwards: dearer by $150.00, and that waived. The debit
    // run reads the waiver as paying the dearer line and the cash as paying the taken-back
    // line; the business's list reads the cash against the week first and then the toll.
    const ofWeek = { periodStartsAt: new Date("2026-12-04T00:00:00Z") };
    const repriced = { ...ofWeek, isCorrection: true };
    const lost = facts({
      lines: [
        { ...week, ...ofWeek },
        debited[1]!,
        takenBack,
        line("toll", "charge", TOLL, "2026-12-22"),
        { ...line("dearer", "charge", 150_00, "2026-12-28"), ...repriced },
        { ...line("waived", "credit", 150_00, "2026-12-28"), ...repriced },
        line("cash", "payment", 250_00, "2026-12-29"),
      ],
      clearedParts,
      disputes: [dispute],
    });

    expect(owingChargesWith(lost.lines, directedMoneyOf(lost))).toContainEqual(
      expect.objectContaining({ id: "toll", owingCents: TOLL }),
    );
    expect(roomCents(lost, "toll")).toBe(30_00);
  });

  it("is no more than the debit run reads, where the business is shown more", () => {
    // Cash that named nothing pays the toll in the run's reading (it is older than the
    // taken-back line) and the week in the business's.
    const cash = line("cash", "payment", TOLL, "2026-12-21");
    const lost = facts({
      lines: [...debited, toll, takenBack, cash],
      clearedParts,
      disputes: [dispute],
    });

    expect(roomCents(lost, "toll")).toBe(0);
  });

  it("is what the debit run reads again once the dispute is won", () => {
    const givenBack = line("given-back", "payment", RENT, "2026-12-28");
    const laterToll = line("toll", "charge", TOLL, "2026-12-22");
    const won = facts({
      lines: [...debited, takenBack, laterToll, givenBack],
      clearedParts,
      disputes: [{ ...dispute, wonLineId: "given-back" }],
    });

    expect(roomCents(won, "toll")).toBe(TOLL);
    expect(roomCents(won, "week")).toBe(0);
  });
});

/**
 * A part can be tried again (docs/plans/phase-4-slice-6.md, step 6a): each
 * try is its own row, and everything that reads the parts reads a part
 * once, by its latest try.
 */
describe("a part of a debit that was tried again", () => {
  const WEEK_STARTS_AT = new Date("2026-12-04T00:00:00Z");
  const week = { ...line("week", "charge", RENT, "2026-12-04"), periodStartsAt: WEEK_STARTS_AT };
  const more = {
    ...line("more", "charge", 20_00, "2026-12-06"),
    periodStartsAt: WEEK_STARTS_AT,
    isCorrection: true,
  };
  const split = line("split", "charge", 300_00, "2026-12-05");
  const tryOf = (
    tryNumber: number,
    status: "pending" | "succeeded" | "failed",
    changes: Partial<RentalDebitFacts["parts"][number]> = {},
  ): RentalDebitFacts["parts"][number] => ({
    paymentId: `debit-${tryNumber}`,
    ledgerLineId: "week",
    instalment: 1,
    tryNumber,
    amountCents: RENT,
    status,
    ...changes,
  });
  const leftOut = { ...tryOf(1, "failed"), paymentId: null, amountCents: 0, status: null };

  it("counts parts dealt with, not rows: a second and third try add nothing", () => {
    const once = [tryOf(1, "failed")];
    const thrice = [tryOf(1, "failed"), tryOf(2, "failed"), tryOf(3, "pending")];

    expect(partsDealtWithOf(thrice)).toEqual(partsDealtWithOf(once));
    expect(partsDealtWithOf(thrice)).toEqual(new Map([["week", 1]]));
  });

  it("counts each instalment of a split once, however often each was tried", () => {
    const ofSplit = { ledgerLineId: "split", amountCents: 100_00 };
    const parts = [
      tryOf(1, "failed", { ...ofSplit, instalment: 1 }),
      tryOf(2, "succeeded", { ...ofSplit, instalment: 1 }),
      tryOf(1, "succeeded", { ...ofSplit, instalment: 2 }),
      { ...leftOut, ledgerLineId: "split", instalment: 3 },
      tryOf(1, "pending"),
    ];

    expect(partsDealtWithOf(parts)).toEqual(
      new Map([
        ["split", 3],
        ["week", 1],
      ]),
    );
  });

  it("reads a failure from the latest try only, whatever order the rows come in", () => {
    const failedOf = (...parts: RentalDebitFacts["parts"]): string[] =>
      [...failedChargeIdsOf(facts({ lines: [week, more, split], parts }))].sort();

    expect(failedOf(tryOf(1, "failed"))).toEqual(["more", "week"]);
    expect(failedOf(tryOf(1, "failed"), tryOf(2, "pending"))).toEqual([]);
    expect(failedOf(tryOf(2, "succeeded"), tryOf(1, "failed"))).toEqual([]);
    expect(failedOf(tryOf(2, "failed"), tryOf(1, "failed"))).toEqual(["more", "week"]);
    expect(failedOf(tryOf(3, "failed"), tryOf(1, "failed"), tryOf(2, "failed"))).toEqual([
      "more",
      "week",
    ]);
    // Each instalment of a split by its own latest try.
    const ofSplit = { ledgerLineId: "split", amountCents: 100_00 };
    expect(
      failedOf(
        tryOf(1, "failed", { ...ofSplit, instalment: 1 }),
        tryOf(2, "succeeded", { ...ofSplit, instalment: 1 }),
        tryOf(1, "failed", { ...ofSplit, instalment: 2 }),
      ),
    ).toEqual(["split"]);
  });

  it("counts only the try at the bank as on its way, never the failed one before it", () => {
    const parts = [tryOf(1, "failed"), tryOf(2, "pending", { amountCents: 200_00 })];

    expect(pendingCentsByCharge(parts)).toEqual(new Map([["week", 200_00]]));
    expect(onItsWayShares(facts({ lines: [week], parts }))).toEqual([
      { chargeIds: ["week"], amountCents: 200_00 },
    ]);
  });
});

/**
 * One week paid by two debits (a second try, or a debit the business asks
 * for): the money that came in first counts first, whatever order the
 * database returns the rows in.
 */
describe("a fixed order when one charge is paid by two debits", () => {
  const week = line("week", "charge", RENT, "2026-12-04");
  const toll = line("toll", "charge", 60_00, "2026-12-05");
  const first = line("paid-1", "payment", 200_00, "2026-12-08");
  const second = line("paid-2", "payment", 210_00, "2026-12-12");
  const lostFirst = line("lost-1", "refund", 200_00, "2026-12-14");
  const lostSecond = line("lost-2", "refund", 210_00, "2026-12-15");
  const clearedParts = [
    { paymentId: "debit-1", paymentLineId: "paid-1", chargeId: "week", amountCents: 200_00 },
    { paymentId: "debit-2", paymentLineId: "paid-2", chargeId: "week", amountCents: 150_00 },
    { paymentId: "debit-2", paymentLineId: "paid-2", chargeId: "toll", amountCents: 60_00 },
  ];
  const disputes = [
    { lostLineId: "lost-2", paymentLineId: "paid-2", wonLineId: null },
    { lostLineId: "lost-1", paymentLineId: "paid-1", wonLineId: null },
  ];
  const lines = [week, toll, first, second, lostFirst, lostSecond];
  const reversed = <Row>(rows: readonly Row[]): Row[] => [...rows].reverse();
  const readingsOf = (read: RentalDebitFacts) => ({
    directed: directedMoneyOf(read),
    standingDirected: standingDirectedMoneyOf(read),
    run: owingByCharge(read),
    standing: owingChargesWith(read.lines, standingDirectedMoneyOf(read)),
    room: read.lines.map((each) => chargeRoomOf(read)(each.id)),
  });

  it("lists the debits' money in the ledger's order, each one's charges oldest first", () => {
    const read = facts({ lines, clearedParts: reversed(clearedParts) });

    expect(directedMoneyOf(read)).toEqual([
      { lineId: "paid-1", shares: [{ chargeIds: ["week"], amountCents: 200_00 }] },
      {
        lineId: "paid-2",
        shares: [
          { chargeIds: ["week"], amountCents: 150_00 },
          { chargeIds: ["toll"], amountCents: 60_00 },
        ],
      },
    ]);
  });

  it("reads the same whichever order the rows come in, also after both debits were taken back", () => {
    const inOrder = facts({ lines, clearedParts, disputes });
    const shuffled = facts({
      lines,
      clearedParts: reversed(clearedParts),
      disputes: reversed(disputes),
    });

    expect(readingsOf(shuffled)).toEqual(readingsOf(inOrder));
  });

  it("keeps a fixed order for money whose line is not among the lines held yet", () => {
    const notHeldYet = [
      { paymentId: "debit-b", paymentLineId: "line-b", chargeId: "week", amountCents: 100_00 },
      { paymentId: "debit-a", paymentLineId: "line-a", chargeId: "week", amountCents: 100_00 },
    ];
    const read = (parts: typeof notHeldYet) =>
      directedMoneyOf(facts({ lines: [week], clearedParts: parts })).map((money) => money.lineId);

    expect(read(notHeldYet)).toEqual(["line-a", "line-b"]);
    expect(read(reversed(notHeldYet))).toEqual(["line-a", "line-b"]);
  });
});
