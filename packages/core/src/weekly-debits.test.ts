import { describe, expect, it } from "vitest";

import {
  debitDescription,
  debitFailureText,
  OWN_FAILURE_CODES,
  renterPaymentOutcome,
  debitPartOutcomes,
  canPlanBeDebited,
  debitPlansOffered,
  debitRecoveryStep,
  firstWeekAfterNotice,
  instalmentShares,
  isRateRise,
  isRentalOpenForDebit,
  isRentWeekDebitable,
  plannedPartsLeft,
  rentWeekCents,
  signedRateChangeStartBlock,
  type DebitPartOutcome,
  type PeriodLedgerLine,
} from "./weekly-debits";

const DAY_MS = 24 * 60 * 60 * 1000;
const HANDED_OVER = new Date("2026-11-03T01:00:00Z");
const WEEK_2 = new Date(HANDED_OVER.getTime() + 7 * DAY_MS);

describe("splitting a one-off charge over weekly debits", () => {
  it("adds back to the charge exactly, odd cents first", () => {
    expect(instalmentShares(100_00, 3)).toEqual([33_34, 33_33, 33_33]);
    expect(instalmentShares(100_02, 3)).toEqual([33_34, 33_34, 33_34]);
    expect(instalmentShares(1_00, 12).reduce((sum, cents) => sum + cents, 0)).toBe(1_00);
  });
});

describe("the plans a one-off charge can take", () => {
  it("offers the weekly ones only while the car is out", () => {
    expect(debitPlansOffered(true)).toEqual(["not_debited", "next_debit", "own_debit", "split"]);
    expect(debitPlansOffered(false)).toEqual(["not_debited", "own_debit"]);
  });
});

describe("the parts of a planned charge still to be taken", () => {
  it("is the whole charge until it is dealt with, then nothing", () => {
    for (const plan of ["next_debit", "own_debit"] as const) {
      expect(plannedPartsLeft({ plan, weeks: null }, 120_00, 0)).toEqual([120_00]);
      expect(plannedPartsLeft({ plan, weeks: null }, 120_00, 1)).toEqual([]);
    }
  });

  it("is a split's shares not yet dealt with, in order", () => {
    const split = { plan: "split", weeks: 3 } as const;

    expect(plannedPartsLeft(split, 100_00, 0)).toEqual([33_34, 33_33, 33_33]);
    expect(plannedPartsLeft(split, 100_00, 1)).toEqual([33_33, 33_33]);
    expect(plannedPartsLeft(split, 100_00, 3)).toEqual([]);
  });

  it("is nothing for a charge that is invoice only", () => {
    expect(plannedPartsLeft({ plan: "not_debited", weeks: null }, 120_00, 0)).toEqual([]);
  });
});

describe("which rentals a debit can be made on", () => {
  const out = { status: "active", rentModel: "blocks", isLongTerm: true } as const;

  it("makes the week's debit only on a long-term weekly rental that is out", () => {
    expect(isRentalOpenForDebit("scheduled_debit", out)).toBe(true);
    expect(isRentalOpenForDebit("scheduled_debit", { ...out, status: "returned" })).toBe(false);
    expect(isRentalOpenForDebit("scheduled_debit", { ...out, isLongTerm: false })).toBe(false);
    expect(
      isRentalOpenForDebit("scheduled_debit", { ...out, rentModel: "weekday", isLongTerm: null }),
    ).toBe(false);
  });

  it("makes a charge's own debit while the rental is booked, out or back, never once closed", () => {
    for (const status of ["booked", "active", "returned"] as const) {
      expect(isRentalOpenForDebit("one_off_debit", { ...out, status })).toBe(true);
    }
    for (const status of ["draft", "closed", "cancelled"] as const) {
      expect(isRentalOpenForDebit("one_off_debit", { ...out, status })).toBe(false);
    }
  });

  it("takes a planned charge by the debit its plan waits for, never while paused", () => {
    const back = { ...out, status: "returned", isPaused: false } as const;

    expect(canPlanBeDebited("own_debit", back)).toBe(true);
    expect(canPlanBeDebited("next_debit", back)).toBe(false);
    expect(canPlanBeDebited("split", back)).toBe(false);
    expect(canPlanBeDebited("split", { ...out, isPaused: false })).toBe(true);
    expect(canPlanBeDebited("split", { ...out, isPaused: true })).toBe(false);
    expect(canPlanBeDebited("own_debit", { ...out, isPaused: true })).toBe(false);
    expect(canPlanBeDebited("not_debited", { ...out, isPaused: false })).toBe(false);
  });
});

describe("which rent weeks are debited", () => {
  const base = { handedOverAt: HANDED_OVER, resumedAt: null };

  it("debits a week that started in the last 7 days, never the first week", () => {
    expect(isRentWeekDebitable({ ...base, weekStartsAt: WEEK_2, now: WEEK_2 })).toBe(true);
    expect(
      isRentWeekDebitable({
        ...base,
        weekStartsAt: HANDED_OVER,
        now: new Date(HANDED_OVER.getTime() + DAY_MS),
      }),
    ).toBe(false);
  });

  it("leaves a week over 7 days old owing, to the millisecond", () => {
    const justInside = new Date(WEEK_2.getTime() + 7 * DAY_MS - 1);
    const justOutside = new Date(WEEK_2.getTime() + 7 * DAY_MS);
    expect(isRentWeekDebitable({ ...base, weekStartsAt: WEEK_2, now: justInside })).toBe(true);
    expect(isRentWeekDebitable({ ...base, weekStartsAt: WEEK_2, now: justOutside })).toBe(false);
  });

  it("never debits a week before it starts, nor one begun while paused", () => {
    expect(
      isRentWeekDebitable({ ...base, weekStartsAt: WEEK_2, now: new Date(WEEK_2.getTime() - 1) }),
    ).toBe(false);
    expect(
      isRentWeekDebitable({
        ...base,
        weekStartsAt: WEEK_2,
        now: new Date(WEEK_2.getTime() + DAY_MS),
        resumedAt: new Date(WEEK_2.getTime() + 60_000),
      }),
    ).toBe(false);
  });

  it("counts exact 24-hour blocks across a daylight-saving change (debited once)", () => {
    // Sydney moves its clocks forward on 4 Oct 2026; blocks are exact hours, not local days.
    const handedOver = new Date("2026-09-30T23:00:00Z");
    const week2 = new Date(handedOver.getTime() + 7 * DAY_MS);
    expect(
      isRentWeekDebitable({
        handedOverAt: handedOver,
        resumedAt: null,
        weekStartsAt: week2,
        now: week2,
      }),
    ).toBe(true);
    expect(
      debitDescription({ kind: "rent", weekStartsAt: week2 }, "1BRT482", "Australia/Sydney"),
    ).toBe("Rent 1BRT482, week from Thu 8 Oct 2026");
  });
});

describe("a rent week's rent as it stands", () => {
  const line = (
    id: string,
    kind: PeriodLedgerLine["kind"],
    cents: number,
    at: Date | null,
    reversesId: string | null = null,
  ): PeriodLedgerLine => ({
    id,
    kind,
    amountCents: cents,
    periodStartsAt: at,
    reversesId,
  });

  it("is the week's charge plus its corrections, less any reversed", () => {
    const lines = [
      line("rent", "charge", 350_00, WEEK_2),
      line("other-week", "charge", 350_00, HANDED_OVER),
      line("credit", "credit", 50_00, WEEK_2),
      line("extra", "charge", 20_00, WEEK_2),
      line("undo-extra", "reversal", 20_00, null, "extra"),
    ];
    expect(rentWeekCents(lines, WEEK_2)).toBe(300_00);
  });
});

describe("what comes of each part of a debit", () => {
  const rental = { owingCents: 10_000_00, pendingCents: 0 };
  const rent = { plannedCents: 350_00, owingCents: 350_00, pendingCents: 0 };
  const taken = (cents: number): DebitPartOutcome => ({ kind: "taken", cents });
  const PAID: DebitPartOutcome = { kind: "left_out", reason: "nothing_owing" };
  const TOO_SMALL: DebitPartOutcome = { kind: "left_out", reason: "under_minimum" };
  const WAITS: DebitPartOutcome = { kind: "waits" };

  it("takes what was planned when that much is owing on the part's own charge", () => {
    expect(debitPartOutcomes({ parts: [rent], ...rental })).toEqual([taken(350_00)]);
  });

  it("is capped at what is owing on its own charge, whatever else is owing (finding A-05)", () => {
    // The week's rent was paid another way; $200 is owing for something else.
    expect(
      debitPartOutcomes({
        parts: [{ ...rent, owingCents: 0 }],
        owingCents: 200_00,
        pendingCents: 0,
      }),
    ).toEqual([PAID]);
    expect(debitPartOutcomes({ parts: [{ ...rent, owingCents: 100_00 }], ...rental })).toEqual([
      taken(100_00),
    ]);
  });

  it("waits when money on its way for the same charge would cut it, never taken short or closed", () => {
    const split = { plannedCents: 33_33, owingCents: 100_00, pendingCents: 33_34 };
    // The earlier instalment is on its way and this one still fits whole: taken.
    expect(debitPartOutcomes({ parts: [split], ...rental })).toEqual([taken(33_33)]);
    // Part of the charge was also paid by hand: if the debit on its way bounces, this is still owed.
    expect(debitPartOutcomes({ parts: [{ ...split, pendingCents: 90_00 }], ...rental })).toEqual([
      WAITS,
    ]);
    expect(debitPartOutcomes({ parts: [{ ...split, pendingCents: 120_00 }], ...rental })).toEqual([
      WAITS,
    ]);
    // A part waiting on its own charge's debit never holds up the one after it.
    expect(
      debitPartOutcomes({ parts: [{ ...split, pendingCents: 120_00 }, rent], ...rental }),
    ).toEqual([WAITS, taken(350_00)]);
  });

  it("caps each part on its own, so one paid another way never lowers the other", () => {
    const paid = { plannedCents: 120_00, owingCents: 0, pendingCents: 0 };
    expect(debitPartOutcomes({ parts: [rent, paid], ...rental })).toEqual([taken(350_00), PAID]);
    expect(debitPartOutcomes({ parts: [paid, rent], ...rental })).toEqual([PAID, taken(350_00)]);
  });

  it("never takes more than is owing on the rental less what is on its way: a part that does not fit whole waits", () => {
    const charge = { plannedCents: 120_00, owingCents: 120_00, pendingCents: 0 };
    expect(
      debitPartOutcomes({ parts: [rent, charge], owingCents: 470_00, pendingCents: 70_00 }),
    ).toEqual([taken(350_00), WAITS]);
    expect(
      debitPartOutcomes({ parts: [charge, rent], owingCents: 470_00, pendingCents: 200_00 }),
    ).toEqual([taken(120_00), WAITS]);
    expect(
      debitPartOutcomes({ parts: [rent, charge], owingCents: 470_00, pendingCents: 0 }),
    ).toEqual([taken(350_00), taken(120_00)]);
  });

  it("never takes a part short because of money on its way (review of the A-05 fix)", () => {
    // A $300 debit is on its way and the Renter also paid that $300 by hand: $50 of room tonight.
    // Taking $50 would close the week; if the $300 bounced, the other $300 could never be debited.
    expect(debitPartOutcomes({ parts: [rent], owingCents: 350_00, pendingCents: 300_00 })).toEqual([
      WAITS,
    ]);
    // The $300 bounced: the week is debited whole. It cleared: the week takes the $50 left on it.
    expect(debitPartOutcomes({ parts: [rent], owingCents: 350_00, pendingCents: 0 })).toEqual([
      taken(350_00),
    ]);
    expect(
      debitPartOutcomes({
        parts: [{ ...rent, owingCents: 50_00 }],
        owingCents: 50_00,
        pendingCents: 0,
      }),
    ).toEqual([taken(50_00)]);
  });

  it("leaves a part held back only by money on its way to wait, and every part after it", () => {
    const charge = { plannedCents: 120_00, owingCents: 120_00, pendingCents: 0 };
    // The rent does not fit whole, so nothing after it goes ahead of it.
    expect(
      debitPartOutcomes({ parts: [rent, charge], owingCents: 470_00, pendingCents: 200_00 }),
    ).toEqual([WAITS, WAITS]);
    expect(
      debitPartOutcomes({ parts: [rent, charge], owingCents: 470_00, pendingCents: 500_00 }),
    ).toEqual([WAITS, WAITS]);
    expect(debitPartOutcomes({ parts: [rent], owingCents: 350_00, pendingCents: 349_70 })).toEqual([
      WAITS,
    ]);
    // One with nothing of its own left is closed even while the other waits.
    expect(
      debitPartOutcomes({
        parts: [{ ...rent, owingCents: 0 }, charge],
        owingCents: 120_00,
        pendingCents: 200_00,
      }),
    ).toEqual([PAID, WAITS]);
    // A part too small for a debit by itself is not closed while another waits.
    const small = { plannedCents: 30, owingCents: 30, pendingCents: 0 };
    expect(
      debitPartOutcomes({ parts: [small, charge], owingCents: 120_30, pendingCents: 120_00 }),
    ).toEqual([WAITS, WAITS]);
  });

  it("makes no debit under 50c, and closes parts that small for good", () => {
    expect(debitPartOutcomes({ parts: [{ ...rent, owingCents: 49 }], ...rental })).toEqual([
      TOO_SMALL,
    ]);
    expect(debitPartOutcomes({ parts: [{ ...rent, owingCents: 50 }], ...rental })).toEqual([
      taken(50),
    ]);
    const small = { plannedCents: 30, owingCents: 30, pendingCents: 0 };
    expect(debitPartOutcomes({ parts: [small, { ...small, owingCents: 19 }], ...rental })).toEqual([
      TOO_SMALL,
      TOO_SMALL,
    ]);
    expect(debitPartOutcomes({ parts: [small, small], ...rental })).toEqual([taken(30), taken(30)]);
  });

  it("takes nothing for a Renter in credit, and nothing when there are no parts", () => {
    // In credit overall while the week itself reads owing: it waits, it is not called paid.
    expect(debitPartOutcomes({ parts: [rent], owingCents: -100_00, pendingCents: 0 })).toEqual([
      WAITS,
    ]);
    expect(debitPartOutcomes({ parts: [], ...rental })).toEqual([]);
  });
});

describe("the 30 days' notice of a rate rise", () => {
  it("is for a rise only", () => {
    expect(isRateRise(350_00, 380_00)).toBe(true);
    expect(isRateRise(350_00, 320_00)).toBe(false);
    expect(isRateRise(null, 320_00)).toBe(false);
  });

  it("finds the first rent week starting 30 days on", () => {
    // 30 days after the handover is block 30: the first week start at or after it is block 35.
    expect(firstWeekAfterNotice(HANDED_OVER, HANDED_OVER)).toBe(35);
    expect(firstWeekAfterNotice(HANDED_OVER, new Date(HANDED_OVER.getTime() + 5 * DAY_MS))).toBe(
      35,
    );
    expect(
      firstWeekAfterNotice(HANDED_OVER, new Date(HANDED_OVER.getTime() + 5 * DAY_MS + 1)),
    ).toBe(42);
  });

  it("moves a rise signed late to that week, and leaves a fall as proposed", () => {
    const signedAt = new Date(HANDED_OVER.getTime() + 10 * DAY_MS);
    const moved = { handedOverAt: HANDED_OVER, proposedFromBlock: 35, signedAt };
    expect(signedRateChangeStartBlock({ ...moved, needsNotice: true })).toBe(42);
    expect(signedRateChangeStartBlock({ ...moved, needsNotice: false })).toBe(35);
    expect(signedRateChangeStartBlock({ ...moved, proposedFromBlock: 56, needsNotice: true })).toBe(
      56,
    );
  });
});

describe("what a debit says", () => {
  it("names the car and the week in the business's timezone, never a person", () => {
    expect(
      debitDescription({ kind: "rent", weekStartsAt: WEEK_2 }, "1BRT482", "Australia/Sydney"),
    ).toBe("Rent 1BRT482, week from Tue 10 Nov 2026");
    // 8pm UTC on 9 Nov is already the 10th in Perth and Sydney: the business's day, not UTC's.
    expect(
      debitDescription(
        { kind: "rent", weekStartsAt: new Date("2026-11-09T20:00:00Z") },
        "1BRT482",
        "Australia/Perth",
      ),
    ).toBe("Rent 1BRT482, week from Tue 10 Nov 2026");
    expect(
      debitDescription(
        { kind: "rent", weekStartsAt: new Date("2026-11-09T20:00:00Z") },
        "1BRT482",
        "Australia/Sydney",
      ),
    ).toBe("Rent 1BRT482, week from Tue 10 Nov 2026");
    expect(
      debitDescription({ kind: "one_off", requestedAt: WEEK_2 }, "1BRT482", "Australia/Perth"),
    ).toBe("Charges 1BRT482, Tue 10 Nov 2026");
  });

  it("puts Stripe's reasons in plain words", () => {
    expect(debitFailureText("insufficient_funds")).toBe("Not enough money in the account");
    expect(debitFailureText("amount_too_large")).toBe("Over your Stripe direct-debit limit");
    expect(debitFailureText("something_new")).toBe("The bank did not pay it");
    expect(debitFailureText(null)).toBe("The bank did not pay it");
  });
});

describe("a payment as the Renter's own copy of their records reads it", () => {
  it("never says Failed, or shows our code, for a reason that is ours", () => {
    for (const failureCode of OWN_FAILURE_CODES) {
      const outcome = renterPaymentOutcome({ status: "failed", failureCode });
      expect(outcome.status).not.toMatch(/fail/i);
      expect(outcome.reason).not.toContain(failureCode);
      // "Not taken" would be more than we know: one can still be found at Stripe later.
      expect(outcome.status).not.toMatch(/taken/i);
      expect(outcome.reason).toMatch(/^[A-Z]/);
    }
  });

  it("says a payment closed at a Stripe disconnect was not confirmed", () => {
    expect(renterPaymentOutcome({ status: "failed", failureCode: "stripe_disconnected" })).toEqual({
      status: "Not confirmed",
      reason: "The business's Stripe account was disconnected before we heard how it ended",
    });
  });

  it("keeps the bank's own reason as Stripe gave it", () => {
    expect(renterPaymentOutcome({ status: "failed", failureCode: "insufficient_funds" })).toEqual({
      status: "Failed",
      reason: "insufficient_funds",
    });
    expect(renterPaymentOutcome({ status: "succeeded", failureCode: null })).toEqual({
      status: "Paid",
      reason: null,
    });
  });
});

describe("recovering a debit whose answer was never saved", () => {
  const requestedAt = new Date("2026-11-10T18:00:00Z");
  const after = (ms: number) => new Date(requestedAt.getTime() + ms);

  it("leaves one under 15 minutes old, asks again within 23 hours, then looks it up", () => {
    expect(debitRecoveryStep(requestedAt, after(14 * 60_000))).toBe("wait");
    expect(debitRecoveryStep(requestedAt, after(15 * 60_000))).toBe("ask_again");
    expect(debitRecoveryStep(requestedAt, after(23 * 60 * 60_000 - 1))).toBe("ask_again");
    expect(debitRecoveryStep(requestedAt, after(23 * 60 * 60_000))).toBe("look_up");
  });
});
