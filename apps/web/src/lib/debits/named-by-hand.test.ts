import { describe, expect, it } from "vitest";

import {
  chargeRoomOf,
  owingByCharge,
  type DebitLedgerLine,
  type RentalDebitFacts,
} from "./debit-facts";
import { handDirectedMoneyOf } from "./named-by-hand";
import { standingDisputesOf } from "./standing-disputes";
import { owingLinesOf, paidPartsOf } from "./owing-lines";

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

/** The rental once these lines are entered too, in the order the database gives them: by the day each counts from, then as entered. */
function entered(read: RentalDebitFacts, ...lines: DebitLedgerLine[]): RentalDebitFacts {
  return {
    ...read,
    lines: [...read.lines, ...lines].sort((first, second) =>
      first.effectiveOn.localeCompare(second.effectiveOn),
    ),
  };
}

/**
 * The rental once a payment for these ticks is saved, as saving does it:
 * what it pays of each ticked line is worked out from the rental as it
 * stood, and kept with it.
 */
function paid(
  read: RentalDebitFacts,
  payment: DebitLedgerLine,
  tickedLineIds: readonly string[],
): RentalDebitFacts {
  const parts = paidPartsOf(read, tickedLineIds, payment.amountCents);
  if (parts === null) {
    throw new Error("a ticked line is not owing");
  }
  return {
    ...entered(read, payment),
    namedByHand: [
      ...read.namedByHand,
      ...parts.map((part) => ({
        paymentLineId: payment.id,
        namedLineId: part.lineId,
        amountCents: part.amountCents,
      })),
    ],
  };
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

/** The most a debit may take for a charge now. */
const debitRoomCents = (read: RentalDebitFacts, lineId: string): number =>
  chargeRoomOf(read)(lineId).owingCents;

const cash = (id: string, amountCents: number, effectiveOn: string): DebitLedgerLine =>
  line(id, "payment", amountCents, effectiveOn);

/** The three examples of docs/plans/hand-payment-names-its-charge.md, each in both readings. */
describe("the plan's examples", () => {
  it("1: cash for a toll pays the toll, not the week charged before it", () => {
    const owed = facts({
      lines: [
        line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT }),
        line("toll", "charge", TOLL, "2026-12-04"),
      ],
    });
    const payment = cash("cash", TOLL, "2026-12-04");

    sameInBoth(entered(owed, payment), { week: RENT - TOLL, toll: TOLL });
    sameInBoth(paid(owed, payment, ["toll"]), { week: RENT });
  });

  it("2: cash for a new invoice leaves a split's later debits as booked", () => {
    const owed = facts({
      lines: [
        line("repair", "charge", 400_00, "2026-11-20"),
        cash("first-part", 100_00, "2026-11-27"),
        line("toll", "charge", 200_00, "2026-12-02"),
      ],
      clearedParts: [
        {
          paymentId: "debit",
          paymentLineId: "first-part",
          chargeId: "repair",
          amountCents: 100_00,
        },
      ],
    });
    const payment = cash("cash", 200_00, "2026-12-02");

    sameInBoth(entered(owed, payment), { repair: 100_00, toll: 200_00 });
    sameInBoth(paid(owed, payment, ["toll"]), { repair: 300_00 });
  });

  it("3: a week's debit recorded but not yet sent still has its week to take", () => {
    const owed = facts({
      lines: [
        line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT }),
        line("toll", "charge", TOLL, "2026-12-04"),
      ],
      parts: [
        {
          paymentId: "debit",
          ledgerLineId: "week",
          instalment: 1,
          tryNumber: 1,
          amountCents: RENT,
          status: "pending" as const,
        },
      ],
    });
    const payment = cash("cash", TOLL, "2026-12-04");

    // Oldest first, the week reads as part paid, so its debit is dropped before it is sent.
    expect(chargeRoomOf(entered(owed, payment))("week")).toEqual({
      owingCents: RENT - TOLL,
      pendingCents: RENT,
    });
    expect(chargeRoomOf(paid(owed, payment, ["toll"]))("week")).toEqual({
      owingCents: RENT,
      pendingCents: RENT,
    });
  });
});

describe("what a payment pays of the lines ticked, worked out as it is saved", () => {
  const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
  const more = line("more", "charge", 50_00, "2026-12-06", {
    periodStartsAt: WEEK_STARTS_AT,
    isCorrection: true,
  });
  const older = line("older", "charge", 100_00, "2026-11-20");
  const toll = line("toll", "charge", TOLL, "2026-12-01");
  const fine = line("fine", "charge", 200_00, "2026-12-02");

  it("a week with its corrections as one thing, whichever of them was ticked", () => {
    const owed = facts({ lines: [older, week, more] });
    const read = paid(owed, cash("cash", RENT + 50_00, "2026-12-07"), ["more"]);

    expect(paidPartsOf(owed, ["more"], RENT + 50_00)).toEqual([
      { lineId: "week", amountCents: RENT },
      { lineId: "more", amountCents: 50_00 },
    ]);
    sameInBoth(read, { older: 100_00 });
  });

  it("the oldest ticked line first, whatever order they were ticked in", () => {
    const owed = facts({ lines: [older, toll, fine] });

    expect(paidPartsOf(owed, ["fine", "toll"], 100_00)).toEqual([
      { lineId: "toll", amountCents: TOLL },
      { lineId: "fine", amountCents: 20_00 },
    ]);
    sameInBoth(paid(owed, cash("cash", 100_00, "2026-12-03"), ["fine", "toll"]), {
      older: 100_00,
      fine: 180_00,
    });
  });

  it("a ticked week with its correction before a ticked toll dated between them, as the list shows them", () => {
    const between = line("between", "charge", TOLL, "2026-12-05");
    const owed = facts({ lines: [week, between, more] });

    expect(paidPartsOf(owed, ["between", "week"], 420_00)).toEqual([
      { lineId: "week", amountCents: RENT },
      { lineId: "more", amountCents: 50_00 },
      { lineId: "between", amountCents: 20_00 },
    ]);
  });

  it("no part for a ticked line the money did not reach", () => {
    const owed = facts({ lines: [toll, fine] });

    expect(paidPartsOf(owed, ["toll", "fine"], 50_00)).toEqual([
      { lineId: "toll", amountCents: 50_00 },
    ]);
    sameInBoth(paid(owed, cash("cash", 50_00, "2026-12-03"), ["toll", "fine"]), {
      toll: 30_00,
      fine: 200_00,
    });
  });

  it("no more than is owing on the ticked lines: the rest pays the oldest charge", () => {
    const owed = facts({ lines: [older, toll] });

    expect(paidPartsOf(owed, ["toll"], 100_00)).toEqual([{ lineId: "toll", amountCents: TOLL }]);
    sameInBoth(paid(owed, cash("cash", 100_00, "2026-12-03"), ["toll"]), { older: 80_00 });
  });

  it("only what earlier money had left owing on a line", () => {
    const owed = facts({ lines: [older, fine, cash("early-cash", 250_00, "2026-12-02")] });

    // $250.00 paid the older charge and $150.00 of the fine: $50.00 of it is left to tick.
    expect(paidPartsOf(owed, ["fine"], 200_00)).toEqual([{ lineId: "fine", amountCents: 50_00 }]);
  });

  it("nothing kept for a payment that ticked nothing", () => {
    expect(paidPartsOf(facts({ lines: [older, toll] }), [], 100_00)).toEqual([]);
  });
});

describe("what a named payment's money does afterwards", () => {
  const older = line("older", "charge", 100_00, "2026-11-20");
  const toll = line("toll", "charge", TOLL, "2026-12-01");
  const owed = facts({ lines: [older, toll] });

  it("is plain oldest-first money once it was reversed, or its named line was", () => {
    const read = paid(owed, cash("cash", TOLL, "2026-12-03"), ["toll"]);
    const undo = (reversesId: string): DebitLedgerLine =>
      line("undo", "reversal", TOLL, "2026-12-04", { reversesId });

    sameInBoth(entered(read, undo("cash")), { older: 100_00, toll: TOLL });
    sameInBoth(entered(read, undo("toll")), { older: 20_00 });
  });

  it("directs nothing for a payment recorded after the lines were read", () => {
    // The named rows are read last, so they can name a payment line not held: it brings no money.
    const namedByHand = [{ paymentLineId: "cash-since", namedLineId: "toll", amountCents: TOLL }];

    sameInBoth(facts({ lines: [older, toll], namedByHand }), { older: 100_00, toll: TOLL });
  });

  it("is the same money whether one payment or two paid the line", () => {
    const fine = line("fine", "charge", 200_00, "2026-12-02");
    const first = paid(facts({ lines: [older, fine] }), cash("cash-1", 150_00, "2026-12-03"), [
      "fine",
    ]);
    const second = paid(first, cash("cash-2", 150_00, "2026-12-04"), ["fine"]);

    // $300.00 for a $200.00 fine: the second payment's other $100.00 pays the older charge.
    expect(second.namedByHand.map((part) => part.amountCents)).toEqual([150_00, 50_00]);
    sameInBoth(second, {});
  });

  it("reads each payment as one share for each line it paid, the line itself first", () => {
    const read = paid(owed, cash("cash", 150_00, "2026-12-03"), ["toll", "older"]);

    expect(handDirectedMoneyOf(read, (chargeId) => [chargeId])).toEqual([
      {
        lineId: "cash",
        shares: [
          { chargeIds: ["older"], amountCents: 100_00 },
          { chargeIds: ["toll"], amountCents: 50_00 },
        ],
      },
    ]);
  });
});

/**
 * The business ticks what the list shows as owing, which is what is left
 * once everything paid in before has been counted. What is kept for a
 * ticked line is never more than that, so the money paid in before stays
 * where it was: it is not pushed onto a charge nobody ticked.
 */
describe("a named payment after other money had part-paid what it names", () => {
  const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
  const earlyCash = cash("early-cash", 100_00, "2026-12-05");
  const tollX = line("toll-x", "charge", 60_00, "2026-12-08");

  it("pays every ticked line in full when it pays exactly what the list showed", () => {
    const before = facts({
      lines: [week, earlyCash, tollX, line("toll-b", "charge", TOLL, "2026-12-10")],
    });

    sameInBoth(before, { week: 250_00, "toll-x": 60_00, "toll-b": TOLL });
    sameInBoth(paid(before, cash("cash", 330_00, "2026-12-11"), ["week", "toll-b"]), {
      "toll-x": 60_00,
    });
  });

  it("pays a part-paid week and its correction, leaving the toll between them alone", () => {
    const before = facts({
      lines: [
        week,
        earlyCash,
        tollX,
        line("more", "charge", 50_00, "2026-12-15", {
          periodStartsAt: WEEK_STARTS_AT,
          isCorrection: true,
        }),
      ],
    });

    sameInBoth(paid(before, cash("cash", 300_00, "2026-12-16"), ["week"]), { "toll-x": 60_00 });
  });

  it("leaves unticked money entered afterwards to pay the oldest charge", () => {
    const read = paid(facts({ lines: [week, tollX] }), cash("cash", 60_00, "2026-12-09"), [
      "toll-x",
    ]);

    sameInBoth(entered(read, cash("later-cash", 100_00, "2026-12-12")), { week: 250_00 });
  });
});

/** What a payment paid was settled as it was saved: nothing entered afterwards moves it. */
describe("what a named payment paid, after later changes", () => {
  const first = line("first", "charge", 100_00, "2026-12-01");
  const between = line("between", "charge", 60_00, "2026-12-02");
  const last = line("last", "charge", TOLL, "2026-12-03");
  const gone = line("gone", "charge", 40_00, "2026-12-03");
  const goneUndone = line("undo", "reversal", 40_00, "2026-12-06", { reversesId: "gone" });
  const owed = facts({ lines: [first, between, last, gone] });

  it("stays with a later named payment's lines when an earlier one's line is reversed", () => {
    // The first payment's line was reversed, so its $40.00 pays the oldest charge: the list
    // then showed $60.00 on `first`, and the second payment paid exactly that and `last`.
    const afterFirst = entered(
      paid(owed, cash("cash-1", 40_00, "2026-12-04"), ["gone"]),
      goneUndone,
    );
    const afterSecond = paid(afterFirst, cash("cash-2", 140_00, "2026-12-07"), ["first", "last"]);

    sameInBoth(afterFirst, { first: 60_00, between: 60_00, last: TOLL });
    sameInBoth(afterSecond, { between: 60_00 });
  });

  it("is the same whatever day the payment is dated: a payment dated back pays what was ticked", () => {
    const afterFirst = entered(
      paid(owed, cash("cash-1", 40_00, "2026-12-04"), ["gone"]),
      goneUndone,
    );
    const afterSecond = paid(afterFirst, cash("cash-2", 140_00, "2026-11-30"), ["first", "last"]);

    expect(afterSecond.lines[0]?.id).toBe("cash-2");
    sameInBoth(afterSecond, { between: 60_00 });
  });

  it("leaves a correction added to a paid week owing by itself", () => {
    const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
    const older = line("older", "charge", 100_00, "2026-11-20");
    const read = paid(facts({ lines: [older, week] }), cash("cash", 400_00, "2026-12-07"), [
      "week",
    ]);
    const more = line("more", "charge", 50_00, "2026-12-15", {
      periodStartsAt: WEEK_STARTS_AT,
      isCorrection: true,
    });

    // The payment keeps what it had paid of the older charge.
    sameInBoth(read, { older: 50_00 });
    sameInBoth(entered(read, more), { older: 50_00, more: 50_00 });
  });

  it("leaves a debit that collects that correction paying the correction, not an older charge", () => {
    // The debit names the week, and the week is paid: without care its $50.00 would take the
    // week's room, and push $50.00 of the ticked cash onto the older toll nobody ticked.
    const week = line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT });
    const toll = line("toll", "charge", TOLL, "2026-11-20");
    const read = paid(facts({ lines: [toll, week] }), cash("cash", RENT, "2026-12-07"), ["week"]);
    const more = line("more", "charge", 50_00, "2026-12-15", {
      periodStartsAt: WEEK_STARTS_AT,
      isCorrection: true,
    });
    const debited = {
      ...entered(read, more, cash("debit-line", 50_00, "2026-12-18")),
      clearedParts: [
        { paymentId: "debit", paymentLineId: "debit-line", chargeId: "week", amountCents: 50_00 },
      ],
    };

    expect(chargeRoomOf(entered(read, more))("week").owingCents).toBe(50_00);
    sameInBoth(debited, { toll: TOLL });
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
      cash("cash", RENT, "2026-12-09"),
    ],
  });
  const canBeNamed = (from: RentalDebitFacts, lineIds: string[]): boolean =>
    paidPartsOf(from, lineIds, 10_00) !== null;

  it("a line with something still owing, alone or with others", () => {
    expect(canBeNamed(read, ["toll"])).toBe(true);
    expect(canBeNamed(read, ["more", "toll"])).toBe(true);
  });

  it("a paid week while its correction is still owing: the tick stands for the whole week", () => {
    expect(owingLinesOf(read).map((owing) => owing.lineId)).toEqual(["more", "toll"]);
    expect(paidPartsOf(read, ["week"], RENT)).toEqual([{ lineId: "more", amountCents: 50_00 }]);
  });

  it("never a line with nothing left owing, a line that is not a charge, or one not held", () => {
    const allPaid = entered(read, cash("cash-2", 130_00, "2026-12-10"));

    expect(canBeNamed(allPaid, ["week"])).toBe(false);
    expect(canBeNamed(allPaid, ["toll"])).toBe(false);
    expect(canBeNamed(read, ["undone"])).toBe(false);
    expect(canBeNamed(read, ["undo"])).toBe(false);
    expect(canBeNamed(read, ["cash"])).toBe(false);
    expect(canBeNamed(read, ["toll", "another-rental's-line"])).toBe(false);
  });

  it("never a week's own credit or reversal, though the week is still owing", () => {
    const lines = [
      week,
      line("less", "credit", 20_00, "2026-12-06", {
        periodStartsAt: WEEK_STARTS_AT,
        isCorrection: true,
      }),
    ];

    expect(paidPartsOf(facts({ lines }), ["week"], RENT)).toEqual([
      { lineId: "week", amountCents: RENT - 20_00 },
    ]);
    expect(canBeNamed(facts({ lines }), ["less"])).toBe(false);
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
  const lost = { lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null };
  const takenBack = facts({
    lines: [
      older,
      week,
      cash("paid", RENT, "2026-12-09"),
      line("taken-back", "refund", RENT, "2026-12-20"),
    ],
    clearedParts: [
      { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: RENT },
    ],
    disputes: [lost],
  });
  const payment = cash("cash", RENT, "2026-12-21");

  it("pays the week's debt in both readings while the dispute stands", () => {
    expect(standingDisputesOf(takenBack)).toEqual([
      { paymentLineId: "paid", lostLineId: "taken-back" },
    ]);
    sameInBoth(paid(takenBack, payment, ["week"]), { older: 400_00 });
    // Unnamed, the same cash pays the older charge down in both, and the week's debt stays.
    expect(bothReadings(entered(takenBack, payment))).toEqual({
      run: { older: 50_00, "taken-back": RENT },
      standing: { older: 50_00, week: RENT },
    });
  });

  it("cannot name the line that took the money back: the week is what the list shows as owing", () => {
    expect(owingLinesOf(takenBack).map((owing) => owing.lineId)).toEqual(["older", "week"]);
    expect(paidPartsOf(takenBack, ["taken-back"], RENT)).toBeNull();
  });

  it("goes to the oldest charge once the dispute is won, the week being paid twice over", () => {
    const won = {
      ...entered(paid(takenBack, payment, ["week"]), cash("given-back", RENT, "2026-12-28")),
      disputes: [{ ...lost, wonLineId: "given-back" }],
    };

    expect(standingDisputesOf(won)).toEqual([]);
    sameInBoth(won, { older: 50_00 });
  });

  it("leaves a toll ticked with the week owing in both when the money only covers the week", () => {
    // The week is the older of the two ticked, so all $350.00 is kept for it; none for the toll.
    const withToll = entered(takenBack, line("toll", "charge", TOLL, "2026-12-10"));
    const read = paid(withToll, payment, ["week", "toll"]);

    expect(read.namedByHand).toEqual([
      { paymentLineId: "cash", namedLineId: "week", amountCents: RENT },
    ]);
    sameInBoth(read, { older: 400_00, toll: TOLL });
  });

  it("leaves a correction added to the week afterwards owing by itself in both", () => {
    const more = line("more", "charge", 50_00, "2026-12-22", {
      periodStartsAt: WEEK_STARTS_AT,
      isCorrection: true,
    });

    sameInBoth(entered(paid(takenBack, payment, ["week"]), more), { older: 400_00, more: 50_00 });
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
  const disputes = [{ lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null }];
  const takenBack = facts({
    lines: [
      week,
      toll,
      cash("paid", RENT + TOLL, "2026-12-09"),
      line("taken-back", "refund", RENT + TOLL, "2026-12-20"),
    ],
    clearedParts: [
      { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: RENT },
      { paymentId: "debit", paymentLineId: "paid", chargeId: "toll", amountCents: TOLL },
    ],
    disputes,
  });

  it("pays the toll's part and the other ticked charge, leaving the week's part", () => {
    const withNew = entered(takenBack, line("new", "charge", 200_00, "2026-12-22"));

    expect(
      bothReadings(paid(withNew, cash("cash", 280_00, "2026-12-22"), ["toll", "new"])),
    ).toEqual({
      run: { "taken-back": RENT },
      standing: { week: RENT },
    });
  });

  it("sends no more than the toll's part to the line that took the money back", () => {
    const withOlder = entered(takenBack, line("older", "charge", 400_00, "2026-11-20"));

    // $130.00 for an $80.00 toll: the other $50.00 pays the oldest charge in each reading.
    expect(bothReadings(paid(withOlder, cash("cash", 130_00, "2026-12-22"), ["toll"]))).toEqual({
      run: { older: 350_00, "taken-back": RENT },
      standing: { older: 350_00, week: RENT },
    });
  });

  it("counts two payments for the toll once each: the second's spare money pays the oldest charge", () => {
    const withOlder = entered(takenBack, line("older", "charge", TOLL, "2026-11-20"));
    const first = paid(withOlder, cash("cash-1", 50_00, "2026-12-21"), ["toll"]);
    const second = paid(first, cash("cash-2", TOLL, "2026-12-22"), ["toll"]);

    // The list showed $30.00 left on the toll, so $50.00 of the second payment named nothing.
    expect(second.namedByHand.map((part) => part.amountCents)).toEqual([50_00, 30_00]);
    expect(bothReadings(second)).toEqual({
      run: { older: 30_00, "taken-back": RENT },
      standing: { older: 30_00, week: RENT },
    });
  });

  it("pays a ticked charge before the taken-back line, so the debit run never debits it", () => {
    // Cash paid in before went to the week in one reading and the taken-back line in the other.
    const before = entered(
      takenBack,
      cash("early-cash", 100_00, "2026-12-21"),
      line("new", "charge", 200_00, "2026-12-22"),
    );

    expect(bothReadings(paid(before, cash("cash", 450_00, "2026-12-22"), ["week", "new"]))).toEqual(
      {
        run: { "taken-back": TOLL },
        standing: { toll: TOLL },
      },
    );
  });

  it("pays a week the debit had only part-paid in both readings, and never reads more owing on another charge than the business is shown", () => {
    const before = facts({
      lines: [
        week,
        cash("early-cash", 100_00, "2026-12-04"),
        line("repair", "charge", 400_00, "2026-12-05"),
        cash("paid", RENT, "2026-12-09"),
        line("taken-back", "refund", RENT, "2026-12-20"),
      ],
      clearedParts: [
        { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: 250_00 },
        { paymentId: "debit", paymentLineId: "paid", chargeId: "repair", amountCents: 100_00 },
      ],
      disputes,
    });

    // The run reads the earlier cash as paying the repair, where Overdue reads it as paying the
    // week: the totals agree, and the run takes no more for the repair than is shown as owing.
    const read = paid(before, cash("cash", 250_00, "2026-12-21"), ["week"]);

    expect(bothReadings(read)).toEqual({
      run: { repair: 200_00, "taken-back": 200_00 },
      standing: { repair: 400_00 },
    });
    expect(debitRoomCents(read, "repair")).toBe(200_00);
  });
});

/**
 * A repair was debited in two parts, by two debits, and the bank took both
 * back. The first debit had collected for a toll as well, so the line that
 * took it back stands for more than the repair: money ticked for the repair
 * goes to each taken-back line only for what that debit had collected for
 * the repair, or the toll's money would have nowhere to go but a charge
 * nobody ticked.
 */
describe("a named payment after the bank took back two debits for one charge", () => {
  const takenBack = facts({
    lines: [
      line("repair", "charge", 100_00, "2026-12-01"),
      line("toll", "charge", TOLL, "2026-12-02"),
      line("late", "charge", 60_00, "2026-12-03"),
      cash("paid-1", 50_00 + TOLL, "2026-12-05"),
      cash("paid-2", 50_00, "2026-12-12"),
      line("taken-back-1", "refund", 50_00 + TOLL, "2026-12-15"),
      line("taken-back-2", "refund", 50_00, "2026-12-16"),
    ],
    clearedParts: [
      { paymentId: "debit-1", paymentLineId: "paid-1", chargeId: "repair", amountCents: 50_00 },
      { paymentId: "debit-1", paymentLineId: "paid-1", chargeId: "toll", amountCents: TOLL },
      { paymentId: "debit-2", paymentLineId: "paid-2", chargeId: "repair", amountCents: 50_00 },
    ],
    disputes: [
      { lostLineId: "taken-back-1", paymentLineId: "paid-1", wonLineId: null },
      { lostLineId: "taken-back-2", paymentLineId: "paid-2", wonLineId: null },
    ],
  });

  it("pays both ticked charges in both readings, leaving the unticked one as it was", () => {
    const read = paid(takenBack, cash("cash", 100_00 + TOLL, "2026-12-20"), ["repair", "toll"]);

    sameInBoth(read, { late: 60_00 });
  });

  it("reads the repair's money as for each taken-back line up to that debit's part of the repair", () => {
    const read = paid(takenBack, cash("cash", 100_00, "2026-12-20"), ["repair"]);

    expect(handDirectedMoneyOf(read, (chargeId) => [chargeId])).toEqual([
      {
        lineId: "cash",
        shares: [
          { chargeIds: ["repair", "taken-back-2"], amountCents: 50_00 },
          { chargeIds: ["repair", "taken-back-1"], amountCents: 50_00 },
        ],
      },
    ]);
    expect(bothReadings(read)).toEqual({
      run: { late: 60_00, "taken-back-1": TOLL },
      standing: { toll: TOLL, late: 60_00 },
    });
  });

  it("reads the same whatever order the database returns the debits' rows in", () => {
    const split = facts({
      lines: [
        line("repair", "charge", 100_00, "2026-12-01"),
        cash("paid-1", 50_00, "2026-12-05"),
        cash("paid-2", 50_00, "2026-12-12"),
        line("taken-back-1", "refund", 50_00, "2026-12-15"),
        line("toll", "charge", 40_00, "2026-12-17"),
        line("taken-back-2", "refund", 50_00, "2026-12-20"),
      ],
      clearedParts: [
        { paymentId: "debit-1", paymentLineId: "paid-1", chargeId: "repair", amountCents: 50_00 },
        { paymentId: "debit-2", paymentLineId: "paid-2", chargeId: "repair", amountCents: 50_00 },
      ],
      disputes: [
        { lostLineId: "taken-back-1", paymentLineId: "paid-1", wonLineId: null },
        { lostLineId: "taken-back-2", paymentLineId: "paid-2", wonLineId: null },
      ],
    });
    const read = entered(
      paid(split, cash("ticked", 50_00, "2026-12-21"), ["repair"]),
      cash("cash", 50_00, "2026-12-22"),
    );
    const otherOrder = {
      ...read,
      clearedParts: [...read.clearedParts].reverse(),
      disputes: [...read.disputes].reverse(),
      namedByHand: [...read.namedByHand].reverse(),
    };

    expect(bothReadings(otherOrder)).toEqual(bothReadings(read));
    // The ticked money reaches the later taken-back line, so the cash that
    // named nothing finds the earlier one, as it finds the repair in Overdue.
    sameInBoth(read, { toll: 40_00 });
  });

  it("goes by when each debit was taken back, not when it was made", () => {
    const laterDebitLostFirst = facts({
      lines: [
        line("repair", "charge", 100_00, "2026-12-01"),
        cash("paid-1", 50_00, "2026-12-05"),
        cash("paid-2", 50_00, "2026-12-12"),
        line("taken-back-2", "refund", 50_00, "2026-12-15"),
        line("toll", "charge", 40_00, "2026-12-17"),
        line("taken-back-1", "refund", 50_00, "2026-12-20"),
      ],
      clearedParts: [
        { paymentId: "debit-1", paymentLineId: "paid-1", chargeId: "repair", amountCents: 50_00 },
        { paymentId: "debit-2", paymentLineId: "paid-2", chargeId: "repair", amountCents: 50_00 },
      ],
      disputes: [
        { lostLineId: "taken-back-1", paymentLineId: "paid-1", wonLineId: null },
        { lostLineId: "taken-back-2", paymentLineId: "paid-2", wonLineId: null },
      ],
    });

    sameInBoth(
      entered(
        paid(laterDebitLostFirst, cash("ticked", 50_00, "2026-12-21"), ["repair"]),
        cash("cash", 50_00, "2026-12-22"),
      ),
      { toll: 40_00 },
    );
  });

  it("keeps to the line itself first for what no debit had collected of it", () => {
    const partDebited = {
      ...takenBack,
      clearedParts: takenBack.clearedParts.slice(0, 2),
      disputes: takenBack.disputes.slice(0, 1),
      lines: takenBack.lines.filter((held) => !held.id.endsWith("-2")),
    };
    const read = paid(partDebited, cash("cash", 100_00, "2026-12-20"), ["repair"]);

    expect(handDirectedMoneyOf(read, (chargeId) => [chargeId])[0]?.shares).toEqual([
      { chargeIds: ["repair"], amountCents: 50_00 },
      { chargeIds: ["repair", "taken-back-1"], amountCents: 50_00 },
    ]);
    expect(bothReadings(read)).toEqual({
      run: { late: 60_00, "taken-back-1": TOLL },
      standing: { toll: TOLL, late: 60_00 },
    });
  });
});

/**
 * After a lost dispute the two readings count money that named nothing
 * against different lines of the same debt, so the debit run's own reading
 * can show as part owing a charge the business ticked and paid in full
 * from its list (the total is right in both). A debit takes the lesser of
 * the two for each charge (`chargeRoomOf`), so it takes nothing for that
 * charge. The readings themselves are kept here so a change is noticed.
 */
describe("money that named nothing, after the bank took a debit back", () => {
  it("takes nothing for a ticked week the run reads as short, when a charge is dated after its own debit was taken back", () => {
    const before = facts({
      lines: [
        cash("paid", 300_00, "2026-12-02"),
        line("taken-back", "refund", 300_00, "2026-12-05"),
        line("week", "charge", RENT, "2026-12-08", { periodStartsAt: new Date("2026-12-08") }),
        cash("early-cash", 100_00, "2026-12-08"),
        line("repair", "charge", 300_00, "2026-12-20"),
      ],
      clearedParts: [
        { paymentId: "debit", paymentLineId: "paid", chargeId: "repair", amountCents: 300_00 },
      ],
      disputes: [{ lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null }],
    });

    const read = paid(before, cash("cash", 250_00, "2026-12-09"), ["week"]);

    expect(bothReadings(read)).toEqual({
      run: { "taken-back": 200_00, week: 100_00 },
      standing: { repair: 300_00 },
    });
    expect(debitRoomCents(read, "week")).toBe(0);
    // Nor for the repair, whose debit was taken back: it is not debited again.
    expect(debitRoomCents(read, "repair")).toBe(0);
  });

  it("takes nothing for a ticked toll the run reads as short, when the taken-back week is re-priced afterwards", () => {
    const repriced = 150_00;
    const before = facts({
      lines: [
        line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT }),
        cash("paid", RENT, "2026-12-07"),
        line("taken-back", "refund", RENT, "2026-12-20"),
        line("toll", "charge", TOLL, "2026-12-22"),
        line("dearer", "charge", repriced, "2026-12-28", {
          periodStartsAt: WEEK_STARTS_AT,
          isCorrection: true,
        }),
        line("waived", "credit", repriced, "2026-12-28", {
          periodStartsAt: WEEK_STARTS_AT,
          isCorrection: true,
        }),
        cash("early-cash", 250_00, "2026-12-29"),
      ],
      clearedParts: [
        { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: RENT },
      ],
      disputes: [{ lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null }],
    });
    const listed = 30_00;
    expect(owingLinesOf(before).find((owing) => owing.lineId === "toll")?.owingCents).toBe(listed);

    // Before the tick the run already read more on the toll than the list showed.
    expect(debitRoomCents(before, "toll")).toBe(listed);
    const read = paid(before, cash("cash", listed, "2026-12-30"), ["toll"]);

    expect(bothReadings(read)).toEqual({
      run: { "taken-back": 100_00, toll: 50_00 },
      standing: { dearer: repriced },
    });
    expect(debitRoomCents(read, "toll")).toBe(0);
  });

  it("takes nothing for a ticked week the run reads as short, when its taken-back debit had collected for another charge too", () => {
    const week = { periodStartsAt: WEEK_STARTS_AT, isCorrection: true };
    const weekDebited = 45_68;
    const repair = 260_00;
    const start = facts({
      lines: [
        line("week", "charge", RENT, "2026-12-04", { periodStartsAt: WEEK_STARTS_AT }),
        line("credit-1", "credit", 150_00, "2026-12-14", week),
      ],
    });
    const tickedTwice = paid(
      entered(
        paid(start, cash("cash-1", 200_00, "2026-12-15"), ["week"]),
        line("dearer-1", "charge", 60_00, "2026-12-17", week),
      ),
      cash("cash-2", 24_32, "2026-12-20"),
      ["dearer-1"],
    );
    const takenBack: RentalDebitFacts = {
      ...entered(
        tickedTwice,
        line("repair", "charge", repair, "2026-12-22"),
        line("credit-2", "credit", 30_00, "2026-12-25", week),
        line("dearer-2", "charge", 80_00, "2026-12-26", week),
        line("credit-3", "credit", 40_00, "2026-12-26", week),
        cash("paid", weekDebited + repair, "2026-12-29"),
        line("taken-back", "refund", weekDebited + repair, "2026-12-31"),
      ),
      clearedParts: [
        { paymentId: "debit", paymentLineId: "paid", chargeId: "week", amountCents: weekDebited },
        { paymentId: "debit", paymentLineId: "paid", chargeId: "repair", amountCents: repair },
      ],
      disputes: [{ lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null }],
    };

    const read = paid(takenBack, cash("cash-3", weekDebited, "2027-01-02"), ["week"]);

    expect(bothReadings(read)).toEqual({
      run: { "dearer-2": 24_32, "taken-back": 235_68 },
      standing: { repair },
    });
    expect(debitRoomCents(read, "week")).toBe(0);
  });
});
