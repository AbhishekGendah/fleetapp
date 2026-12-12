import { describe, expect, it } from "vitest";

import {
  chargeRoomOf,
  owingByCharge,
  type DebitLedgerLine,
  type RentalDebitFacts,
} from "./debit-facts";
import { handDirectedMoneyOf } from "./named-by-hand";
import { standingDisputesOf } from "./standing-disputes";
import { canAllBeNamed, owingLinesOf } from "./owing-lines";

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
    // Entered on the day it counts from, unless a test says otherwise.
    createdAt: new Date(`${effectiveOn}T00:00:00Z`),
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
    ).toEqual([
      {
        lineId: "cash",
        isCountedLast: true,
        shares: [{ chargeIds: ["week", "more"], amountCents: 400_00 }],
      },
    ]);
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
 * The business ticks what the list shows as owing, which is what is left
 * once everything paid in before has been counted. So the ticked money
 * takes its place after that money: counted first, it would take the room
 * earlier money had filled, and push that money onto a charge nobody ticked.
 */
describe("a named payment after other money had part-paid what it names", () => {
  const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
  const earlyCash = line("early-cash", "payment", 100_00, "2026-12-05");
  const tollX = line("toll-x", "charge", 60_00, "2026-12-08");

  it("pays every ticked line in full when it pays exactly what the list showed", () => {
    const before = [week, earlyCash, tollX, line("toll-b", "charge", TOLL, "2026-12-10")];
    const lines = [...before, line("cash", "payment", 330_00, "2026-12-11")];

    sameInBoth(facts({ lines: before }), { week: 250_00, "toll-x": 60_00, "toll-b": TOLL });
    sameInBoth(facts({ lines, namedByHand: [named("cash", "week"), named("cash", "toll-b")] }), {
      "toll-x": 60_00,
    });
  });

  it("pays a part-paid week and its correction, leaving the toll between them alone", () => {
    const lines = [
      week,
      earlyCash,
      tollX,
      line("more", "charge", 50_00, "2026-12-15", {
        periodStartsAt: WEEK_STARTS_AT,
        isCorrection: true,
      }),
      line("cash", "payment", 300_00, "2026-12-16"),
    ];

    sameInBoth(facts({ lines, namedByHand: [named("cash", "week")] }), { "toll-x": 60_00 });
  });

  it("counts unticked money entered afterwards before it too, so nothing changes hands", () => {
    const lines = [
      week,
      tollX,
      line("cash", "payment", 60_00, "2026-12-09"),
      line("later-cash", "payment", 100_00, "2026-12-12"),
    ];

    sameInBoth(facts({ lines, namedByHand: [named("cash", "toll-x")] }), { week: 250_00 });
  });
});

describe("several named payments", () => {
  const first = line("first", "charge", 100_00, "2026-12-01");
  const between = line("between", "charge", 60_00, "2026-12-02");
  const last = line("last", "charge", TOLL, "2026-12-03");
  const gone = line("gone", "charge", 40_00, "2026-12-03");
  const goneUndone = line("undo", "reversal", 40_00, "2026-12-06", { reversesId: "gone" });

  it("counts each in the order entered, what one could not place before the next", () => {
    // The first payment's line was reversed, so its $40.00 pays the oldest charge: the list
    // then showed $60.00 on `first`, and the second payment paid exactly that and `last`.
    const lines = [
      first,
      between,
      last,
      gone,
      line("cash-1", "payment", 40_00, "2026-12-04"),
      goneUndone,
      line("cash-2", "payment", 140_00, "2026-12-07"),
    ];
    const namedByHand = [
      named("cash-2", "first"),
      named("cash-2", "last"),
      named("cash-1", "gone"),
    ];

    sameInBoth(facts({ lines, namedByHand }), { between: 60_00 });
  });

  it("goes by when a payment was entered, not the day it was dated", () => {
    // As above, but the second payment is dated back to before the first.
    const lines = [
      first,
      between,
      last,
      gone,
      line("cash-2", "payment", 140_00, "2026-12-03", {
        createdAt: new Date("2026-12-07T00:00:00Z"),
      }),
      line("cash-1", "payment", 40_00, "2026-12-04"),
      goneUndone,
    ];
    const namedByHand = [
      named("cash-2", "first"),
      named("cash-2", "last"),
      named("cash-1", "gone"),
    ];

    sameInBoth(facts({ lines, namedByHand }), { between: 60_00 });
  });
});

describe("when the clocks do not say which came first", () => {
  const first = line("first", "charge", 100_00, "2026-12-01");
  const between = line("between", "charge", 60_00, "2026-12-02");
  const last = line("last", "charge", TOLL, "2026-12-03");

  it("counts two payments entered in the same instant in the ledger's order, however they were read", () => {
    const lines = [
      first,
      between,
      last,
      line("gone", "charge", 40_00, "2026-12-03"),
      line("undo", "reversal", 40_00, "2026-12-03", { reversesId: "gone" }),
      line("cash-1", "payment", 40_00, "2026-12-04"),
      line("cash-2", "payment", 140_00, "2026-12-04"),
    ];
    const rows = [named("cash-1", "gone"), named("cash-2", "first"), named("cash-2", "last")];

    sameInBoth(facts({ lines, namedByHand: rows }), { between: 60_00 });
    sameInBoth(facts({ lines, namedByHand: [...rows].reverse() }), { between: 60_00 });
  });

  it("still pays the ticked line when its own entry time reads later than the payment's", () => {
    const lines = [
      first,
      { ...last, createdAt: new Date("2026-12-09T00:00:00Z") },
      line("cash", "payment", TOLL, "2026-12-04"),
    ];

    sameInBoth(facts({ lines, namedByHand: [named("cash", "last")] }), { first: 100_00 });
  });
});

describe("a correction added to a week after it was paid by name", () => {
  it("is owing by itself: the payment keeps what it had paid of an older charge", () => {
    const lines = [
      line("older", "charge", 100_00, "2026-11-20"),
      line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT }),
      line("cash", "payment", 400_00, "2026-12-07"),
    ];
    const more = line("more", "charge", 50_00, "2026-12-04", {
      periodStartsAt: WEEK_STARTS_AT,
      isCorrection: true,
      createdAt: new Date("2026-12-15T00:00:00Z"),
    });
    const namedByHand = [named("cash", "week")];

    sameInBoth(facts({ lines, namedByHand }), { older: 50_00 });
    sameInBoth(facts({ lines: [...lines, more], namedByHand }), { older: 50_00, more: 50_00 });
  });
});

describe("which lines a payment can still name", () => {
  const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
  const more = line("more", "charge", 50_00, "2026-12-06", {
    periodStartsAt: WEEK_STARTS_AT,
    isCorrection: true,
  });
  const toll = line("toll", "charge", TOLL, "2026-12-08");
  const read = facts({
    lines: [
      week,
      more,
      toll,
      line("undone", "charge", 30_00, "2026-12-08"),
      line("undo", "reversal", 30_00, "2026-12-09", { reversesId: "undone" }),
      line("cash", "payment", RENT, "2026-12-09"),
    ],
  });

  it("a line with something still owing, alone or with others", () => {
    expect(canAllBeNamed(read, ["toll"])).toBe(true);
    expect(canAllBeNamed(read, ["more", "toll"])).toBe(true);
    expect(canAllBeNamed(read, [])).toBe(true);
  });

  it("a paid week while its correction is still owing: the tick stands for the whole week", () => {
    expect(owingLinesOf(read).map((owing) => owing.lineId)).toEqual(["more", "toll"]);
    expect(canAllBeNamed(read, ["week"])).toBe(true);
  });

  it("never a line with nothing left owing, a line that is not a charge, or one not held", () => {
    const paid = facts({ lines: [...read.lines, line("cash-2", "payment", 130_00, "2026-12-10")] });

    expect(canAllBeNamed(paid, ["week"])).toBe(false);
    expect(canAllBeNamed(paid, ["toll"])).toBe(false);
    expect(canAllBeNamed(read, ["undone"])).toBe(false);
    expect(canAllBeNamed(read, ["undo"])).toBe(false);
    expect(canAllBeNamed(read, ["cash"])).toBe(false);
    expect(canAllBeNamed(read, ["toll", "another-rental's-line"])).toBe(false);
  });

  it("never a week's own credit or reversal, though the week is still owing", () => {
    const lines = [
      week,
      line("less", "credit", 20_00, "2026-12-06", {
        periodStartsAt: WEEK_STARTS_AT,
        isCorrection: true,
      }),
    ];

    expect(canAllBeNamed(facts({ lines }), ["week"])).toBe(true);
    expect(canAllBeNamed(facts({ lines }), ["less"])).toBe(false);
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

/**
 * One debit paid a week and a toll, and the bank took all of it back. A
 * tick on the toll is for the toll's part of that debt only: none of the
 * money ticked for another charge goes to the week's part.
 */
describe("a named payment after the bank took back a debit for two charges", () => {
  const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
  const toll = line("toll", "charge", TOLL, "2026-12-04");
  const paid = line("paid", "payment", RENT + TOLL, "2026-12-09");
  const takenBack = line("taken-back", "refund", RENT + TOLL, "2026-12-20");
  const clearedParts = [
    { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: RENT },
    { paymentId: "debit", paymentLineId: "paid", chargeId: "toll", amountCents: TOLL },
  ];
  const disputes = [{ lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null }];

  it("pays the toll's part and the other ticked charge, leaving the week's part", () => {
    const lines = [
      week,
      toll,
      paid,
      takenBack,
      line("new", "charge", 200_00, "2026-12-22"),
      line("cash", "payment", 280_00, "2026-12-22"),
    ];
    const namedByHand = [named("cash", "toll"), named("cash", "new")];

    expect(bothReadings(facts({ lines, clearedParts, disputes, namedByHand }))).toEqual({
      run: { "taken-back": RENT },
      standing: { week: RENT },
    });
  });

  it("sends no more than the toll's part to the line that took the money back", () => {
    const lines = [
      line("older", "charge", 400_00, "2026-11-20"),
      week,
      toll,
      paid,
      takenBack,
      line("cash", "payment", 130_00, "2026-12-22"),
    ];

    // $130.00 for an $80.00 toll: the other $50.00 pays the oldest charge in each reading.
    expect(
      bothReadings(facts({ lines, clearedParts, disputes, namedByHand: [named("cash", "toll")] })),
    ).toEqual({
      run: { older: 350_00, "taken-back": RENT },
      standing: { older: 350_00, week: RENT },
    });
  });

  it("pays a ticked charge before the taken-back line, so the debit run never debits it", () => {
    // Cash paid in before went to the week in one reading and the taken-back line in the other.
    const lines = [
      week,
      toll,
      paid,
      takenBack,
      line("early-cash", "payment", 100_00, "2026-12-21"),
      line("new", "charge", 200_00, "2026-12-22"),
      line("cash", "payment", 450_00, "2026-12-22"),
    ];
    const namedByHand = [named("cash", "week"), named("cash", "new")];

    expect(bothReadings(facts({ lines, clearedParts, disputes, namedByHand }))).toEqual({
      run: { "taken-back": TOLL },
      standing: { toll: TOLL },
    });
  });

  it("pays a week the debit had only part-paid: its own lines, then its part taken back", () => {
    const lines = [
      week,
      line("early-cash", "payment", 100_00, "2026-12-04"),
      line("repair", "charge", 400_00, "2026-12-05"),
      line("paid", "payment", RENT, "2026-12-09"),
      line("taken-back", "refund", RENT, "2026-12-20"),
      line("cash", "payment", 250_00, "2026-12-21"),
    ];
    const parts = [
      { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: 250_00 },
      { paymentId: "debit", paymentLineId: "paid", chargeId: "repair", amountCents: 100_00 },
    ];

    expect(
      bothReadings(
        facts({ lines, clearedParts: parts, disputes, namedByHand: [named("cash", "week")] }),
      ),
    ).toEqual({
      run: { repair: 300_00, "taken-back": 100_00 },
      standing: { repair: 400_00 },
    });
  });
});

/**
 * A known limit, kept here so a change to it is noticed
 * (docs/launch-checklist.md, with B-04): the two readings count money that
 * named nothing against different lines after a lost dispute. When a charge
 * is dated after the day its own debit was taken back, which only a charge
 * dated in the future allows, the debit run can read a ticked, paid charge
 * as part owing. The total is right in both.
 */
describe("a charge dated after the day its own debit was taken back", () => {
  it("leaves the run reading short on a ticked week the list showed as paid", () => {
    const lines = [
      line("paid", "payment", 300_00, "2026-12-02"),
      line("taken-back", "refund", 300_00, "2026-12-05"),
      line("week", "charge", RENT, "2026-12-08", { periodStartsAt: new Date("2026-12-08") }),
      line("early-cash", "payment", 100_00, "2026-12-08"),
      line("cash", "payment", 250_00, "2026-12-09"),
      line("repair", "charge", 300_00, "2026-12-20", { createdAt: new Date("2026-12-01") }),
    ];
    const read = facts({
      lines,
      clearedParts: [
        { paymentId: "debit", paymentLineId: "paid", chargeId: "repair", amountCents: 300_00 },
      ],
      disputes: [{ lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null }],
      namedByHand: [named("cash", "week")],
    });

    expect(bothReadings(read)).toEqual({
      run: { "taken-back": 200_00, week: 100_00 },
      standing: { repair: 300_00 },
    });
  });
});
