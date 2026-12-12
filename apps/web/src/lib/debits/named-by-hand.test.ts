import { describe, expect, it } from "vitest";

import {
  chargeRoomOf,
  owingByCharge,
  type DebitLedgerLine,
  type RentalDebitFacts,
} from "./debit-facts";
import { handDirectedMoneyOf } from "./named-by-hand";
import { standingDisputesOf } from "./standing-disputes";
import { owingLinesOf } from "./owing-lines";

const RENT = 350_00;
const TOLL = 80_00;
const WEEK_STARTS_AT = new Date("2026-12-04T00:00:00Z");

function line(
  id: string,
  kind: DebitLedgerLine["kind"],
  amountCents: number,
  effectiveOn: string,
  changes: Partial<DebitLedgerLine> = {},
): DebitLedgerLine {
  return {
    id,
    kind,
    amountCents,
    effectiveOn,
    reversesId: null,
    periodStartsAt: null,
    isCorrection: false,
    ...changes,
  };
}

function facts(changes: Partial<RentalDebitFacts>): RentalDebitFacts {
  return { lines: [], parts: [], clearedParts: [], disputes: [], namedByHand: [], ...changes };
}

/** What each reading says is owing, line by line: the debit run's, and the business's standing (Overdue). */
function bothReadings(read: RentalDebitFacts): { run: object; standing: object } {
  return {
    run: Object.fromEntries(owingByCharge(read).map((charge) => [charge.id, charge.owingCents])),
    standing: Object.fromEntries(
      owingLinesOf(read).map((owing) => [owing.lineId, owing.owingCents]),
    ),
  };
}

function sameInBoth(read: RentalDebitFacts, owing: object): void {
  expect(bothReadings(read)).toEqual({ run: owing, standing: owing });
}

const named = (paymentLineId: string, namedLineId: string) => ({ paymentLineId, namedLineId });

/** The three examples of docs/plans/hand-payment-names-its-charge.md, each in both readings. */
describe("the plan's examples", () => {
  it("1: cash for a toll pays the toll, not the week charged before it", () => {
    const lines = [
      line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT }),
      line("toll", "charge", TOLL, "2026-12-04"),
      line("cash", "payment", TOLL, "2026-12-04"),
    ];

    sameInBoth(facts({ lines }), { week: RENT - TOLL, toll: TOLL });
    sameInBoth(facts({ lines, namedByHand: [named("cash", "toll")] }), { week: RENT });
  });

  it("2: cash for a new invoice leaves a split's later debits as booked", () => {
    const lines = [
      line("repair", "charge", 400_00, "2026-11-20"),
      line("first-part", "payment", 100_00, "2026-11-27"),
      line("toll", "charge", 200_00, "2026-12-02"),
      line("cash", "payment", 200_00, "2026-12-02"),
    ];
    const clearedParts = [
      { paymentId: "debit", paymentLineId: "first-part", chargeId: "repair", amountCents: 100_00 },
    ];

    sameInBoth(facts({ lines, clearedParts }), { repair: 100_00, toll: 200_00 });
    sameInBoth(facts({ lines, clearedParts, namedByHand: [named("cash", "toll")] }), {
      repair: 300_00,
    });
  });

  it("3: a week's debit recorded but not yet sent still has its week to take", () => {
    const lines = [
      line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT }),
      line("toll", "charge", TOLL, "2026-12-04"),
      line("cash", "payment", TOLL, "2026-12-04"),
    ];
    const parts = [
      { paymentId: "debit", ledgerLineId: "week", amountCents: RENT, status: "pending" as const },
    ];
    const unticked = chargeRoomOf(facts({ lines, parts }))("week");
    const ticked = chargeRoomOf(facts({ lines, parts, namedByHand: [named("cash", "toll")] }))(
      "week",
    );

    // Oldest first, the week reads as part paid, so its debit is dropped before it is sent.
    expect(unticked).toEqual({ owingCents: RENT - TOLL, pendingCents: RENT });
    expect(ticked).toEqual({ owingCents: RENT, pendingCents: RENT });
  });
});

describe("what a named payment's money does", () => {
  const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
  const older = line("older", "charge", 100_00, "2026-11-20");

  it("pays a week with its corrections as one thing, whichever of them was named", () => {
    const lines = [
      older,
      week,
      line("more", "charge", 50_00, "2026-12-06", {
        periodStartsAt: WEEK_STARTS_AT,
        isCorrection: true,
      }),
      line("cash", "payment", RENT + 50_00, "2026-12-07"),
    ];

    sameInBoth(facts({ lines, namedByHand: [named("cash", "more")] }), { older: 100_00 });
    expect(
      handDirectedMoneyOf(facts({ lines, namedByHand: [named("cash", "more")] }), () => [
        "week",
        "more",
      ]),
    ).toEqual([{ lineId: "cash", shares: [{ chargeIds: ["week", "more"], amountCents: 400_00 }] }]);
  });

  it("pays the oldest named line first, in the ledger's order whatever order they were ticked in", () => {
    const lines = [
      older,
      line("toll", "charge", TOLL, "2026-12-01"),
      line("fine", "charge", 200_00, "2026-12-02"),
      line("cash", "payment", 100_00, "2026-12-03"),
    ];

    sameInBoth(facts({ lines, namedByHand: [named("cash", "fine"), named("cash", "toll")] }), {
      older: 100_00,
      fine: 180_00,
    });
  });

  it("sends what the named lines cannot take to the oldest charge", () => {
    const lines = [
      older,
      line("toll", "charge", TOLL, "2026-12-01"),
      line("cash", "payment", 100_00, "2026-12-03"),
    ];

    sameInBoth(facts({ lines, namedByHand: [named("cash", "toll")] }), { older: 80_00 });
  });

  it("is plain oldest-first money once it was reversed, or its named line was", () => {
    const toll = line("toll", "charge", TOLL, "2026-12-01");
    const cash = line("cash", "payment", TOLL, "2026-12-03");
    const cashReversed = [
      older,
      toll,
      cash,
      line("undo", "reversal", TOLL, "2026-12-04", { reversesId: "cash" }),
    ];
    const tollReversed = [
      older,
      toll,
      cash,
      line("undo", "reversal", TOLL, "2026-12-04", { reversesId: "toll" }),
    ];
    const namedByHand = [named("cash", "toll")];

    sameInBoth(facts({ lines: cashReversed, namedByHand }), { older: 100_00, toll: TOLL });
    sameInBoth(facts({ lines: tollReversed, namedByHand }), { older: 20_00 });
  });

  it("directs nothing for a payment recorded after the lines were read", () => {
    // The named rows are read last, so they can name a payment line not held: it brings no money.
    const lines = [older, line("toll", "charge", TOLL, "2026-12-01")];

    sameInBoth(facts({ lines, namedByHand: [named("cash-since", "toll")] }), {
      older: 100_00,
      toll: TOLL,
    });
  });

  it("is the same money whether one payment or two named the line", () => {
    const lines = [
      older,
      line("fine", "charge", 200_00, "2026-12-02"),
      line("cash-1", "payment", 150_00, "2026-12-03"),
      line("cash-2", "payment", 150_00, "2026-12-04"),
    ];

    // $300.00 for a $200.00 fine: the other $100.00 pays the older charge.
    sameInBoth(
      facts({ lines, namedByHand: [named("cash-1", "fine"), named("cash-2", "fine")] }),
      {},
    );
  });
});

/**
 * A debit paid a week, then the bank took the money back. The debit run
 * reads the week as paid and the line that took the money back as owing;
 * Overdue reads the week as owing again. Cash named for the week must pay
 * that debt in both, never an older charge in one of them.
 */
describe("a named payment after the bank took a debit back", () => {
  const older = line("older", "charge", 400_00, "2026-11-20");
  const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
  const lines = [
    older,
    week,
    line("paid", "payment", RENT, "2026-12-09"),
    line("taken-back", "refund", RENT, "2026-12-20"),
    line("cash", "payment", RENT, "2026-12-21"),
  ];
  const clearedParts = [
    { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: RENT },
  ];
  const lost = { lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null };
  const namedByHand = [named("cash", "week")];

  it("pays the week's debt in both readings while the dispute stands", () => {
    const read = facts({ lines, clearedParts, disputes: [lost], namedByHand });

    expect(standingDisputesOf(read)).toEqual([{ paymentLineId: "paid", lostLineId: "taken-back" }]);
    sameInBoth(read, { older: 400_00 });
    // Unnamed, the same cash pays the older charge down in both, and the week's debt stays.
    expect(bothReadings(facts({ lines, clearedParts, disputes: [lost] }))).toEqual({
      run: { older: 50_00, "taken-back": RENT },
      standing: { older: 50_00, week: RENT },
    });
  });

  it("pays the line that took the money back when that is what was named", () => {
    const read = facts({
      lines,
      clearedParts,
      disputes: [lost],
      namedByHand: [named("cash", "taken-back")],
    });

    sameInBoth(read, { older: 400_00 });
  });

  it("goes to the oldest charge once the dispute is won, the week being paid twice over", () => {
    const won = facts({
      lines: [...lines, line("given-back", "payment", RENT, "2026-12-28")],
      clearedParts,
      disputes: [{ ...lost, wonLineId: "given-back" }],
      namedByHand,
    });

    expect(standingDisputesOf(won)).toEqual([]);
    sameInBoth(won, { older: 50_00 });
  });
});
