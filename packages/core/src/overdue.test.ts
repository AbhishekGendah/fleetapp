import { describe, expect, it } from "vitest";

import { todayInTimeZone } from "./calendar-dates";
import type { ChargeShare, DatedLedgerLine, MoneyToCome } from "./ledger";
import {
  daysLateText,
  DEFAULT_PAYMENT_GRACE_DAYS,
  lateCharges,
  NO_DEBITS,
  overdueDaysText,
  overdueOf,
  type DebitStanding,
} from "./overdue";
import { operatorSettingsSchema, readSettings } from "./settings";

const GRACE_DAYS = 2;
const RENT = 350_00;
const SYDNEY = "Australia/Sydney";

function line(
  id: string,
  kind: DatedLedgerLine["kind"],
  amountCents: number,
  effectiveOn: string,
  reversesId: string | null = null,
): DatedLedgerLine {
  return { id, kind, amountCents, effectiveOn, reversesId };
}

describe("overdue", () => {
  it("is nothing with no charges at all", () => {
    expect(overdueOf([], "2026-11-07", GRACE_DAYS, NO_DEBITS)).toBeNull();
  });

  it("is nothing once paid in full", () => {
    const lines = [
      line("rent", "charge", RENT, "2026-10-01"),
      line("paid", "payment", RENT, "2026-10-20"),
    ];

    expect(overdueOf(lines, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toBeNull();
  });

  it("counts what is left of a part-paid charge, late from its own due day", () => {
    const lines = [
      line("rent", "charge", RENT, "2026-10-29"),
      line("paid", "payment", 100_00, "2026-10-30"),
    ];

    expect(overdueOf(lines, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toEqual({
      overdueCents: 250_00,
      daysLate: 9,
      oldestDueOn: "2026-10-29",
    });
  });

  it("is not overdue on the last grace day, and is the day after", () => {
    const lines = [line("rent", "charge", RENT, "2026-11-05")];

    expect(overdueOf(lines, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toBeNull();
    expect(overdueOf(lines, "2026-11-08", GRACE_DAYS, NO_DEBITS)).toEqual({
      overdueCents: RENT,
      daysLate: 3,
      oldestDueOn: "2026-11-05",
    });
  });

  it("with no grace days, is overdue the day after it was due, never on the day", () => {
    const lines = [line("rent", "charge", RENT, "2026-11-07")];

    expect(overdueOf(lines, "2026-11-07", 0, NO_DEBITS)).toBeNull();
    expect(overdueOf(lines, "2026-11-08", 0, NO_DEBITS)?.daysLate).toBe(1);
  });

  it("adds up every charge past its grace, but not a newer one still inside it", () => {
    const lines = [
      line("week-1", "charge", RENT, "2026-10-24"),
      line("week-2", "charge", RENT, "2026-10-31"),
      line("week-3", "charge", RENT, "2026-11-06"),
      line("paid", "payment", 50_00, "2026-10-25"),
    ];

    expect(overdueOf(lines, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toEqual({
      overdueCents: 650_00,
      daysLate: 14,
      oldestDueOn: "2026-10-24",
    });
  });

  it("leaves out a reversed charge (and its reversal)", () => {
    const lines = [
      line("wrong", "charge", RENT, "2026-10-01"),
      line("undo", "reversal", RENT, "2026-10-02", "wrong"),
      line("rent", "charge", 100_00, "2026-11-01"),
    ];

    expect(overdueOf(lines, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toEqual({
      overdueCents: 100_00,
      daysLate: 6,
      oldestDueOn: "2026-11-01",
    });
  });

  it("brings a charge back when the payment that covered it is reversed", () => {
    const lines = [
      line("rent", "charge", RENT, "2026-10-01"),
      line("paid", "payment", RENT, "2026-10-02"),
      line("bounced", "reversal", RENT, "2026-11-06", "paid"),
    ];

    expect(overdueOf(lines, "2026-11-07", GRACE_DAYS, NO_DEBITS)?.overdueCents).toBe(RENT);
  });

  it("is nothing when a credit covers the charge, or leaves the Renter in credit", () => {
    const covered = [
      line("rent", "charge", RENT, "2026-10-01"),
      line("goodwill", "credit", RENT, "2026-10-03"),
    ];
    const inCredit = [...covered, line("extra", "credit", 20_00, "2026-10-04")];

    expect(overdueOf(covered, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toBeNull();
    expect(overdueOf(inCredit, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toBeNull();
  });

  it("counts a refund that raises the balance from the day it was made", () => {
    const lines = [
      line("rent", "charge", RENT, "2026-10-01"),
      line("paid", "payment", 400_00, "2026-10-02"),
      // Refunding $80.00 of a $50.00 overpayment leaves $30.00 owing from 3 Nov.
      line("refund", "refund", 80_00, "2026-11-03"),
    ];

    expect(overdueOf(lines, "2026-11-07", GRACE_DAYS, NO_DEBITS)).toEqual({
      overdueCents: 30_00,
      daysLate: 4,
      oldestDueOn: "2026-11-03",
    });
    expect(overdueOf(lines, "2026-11-05", GRACE_DAYS, NO_DEBITS)).toBeNull();
  });

  it("goes by the business's own day: the grace ends at their midnight, not UTC's", () => {
    const lines = [line("rent", "charge", RENT, "2026-11-02")];
    // 1pm UTC on 4 Nov is midnight starting 5 Nov in Sydney (daylight time, UTC+11).
    const lastGraceMoment = new Date("2026-11-04T12:59:59Z");
    const firstLateMoment = new Date("2026-11-04T13:00:00Z");

    expect(
      overdueOf(lines, todayInTimeZone(lastGraceMoment, SYDNEY), GRACE_DAYS, NO_DEBITS),
    ).toBeNull();
    expect(
      overdueOf(lines, todayInTimeZone(firstLateMoment, SYDNEY), GRACE_DAYS, NO_DEBITS),
    ).toEqual({
      overdueCents: RENT,
      daysLate: 3,
      oldestDueOn: "2026-11-02",
    });
  });
});

/**
 * Overdue with direct debits (docs/plans/overdue-and-direct-debits.md,
 * money review B-03 and B-05): money on its way or booked for a debit is
 * not overdue, a failed debit is overdue at once, and a debit's money
 * counts against the charges that debit was for.
 */
describe("overdue with direct debits", () => {
  const debits = (changes: Partial<DebitStanding>): DebitStanding => ({ ...NO_DEBITS, ...changes });
  const share = (amountCents: number, ...chargeIds: string[]) => ({ chargeIds, amountCents });
  const atTheBank = (...shares: ChargeShare[]): MoneyToCome => ({ onItsWay: shares, booked: [] });
  const bookedFor = (...shares: ChargeShare[]): MoneyToCome => ({ onItsWay: [], booked: shares });

  it("is not overdue while the week's debit is on its way, and is the day it fails", () => {
    // Week of Fri 4 Dec, debited that night; the bank answers on Wed 9 Dec.
    const lines = [line("week", "charge", RENT, "2026-12-04")];
    const onItsWay = debits({ toCome: atTheBank(share(RENT, "week")) });
    const failed = debits({ failedChargeIds: new Set(["week"]) });

    expect(overdueOf(lines, "2026-12-07", GRACE_DAYS, NO_DEBITS)?.daysLate).toBe(3);
    expect(overdueOf(lines, "2026-12-07", GRACE_DAYS, onItsWay)).toBeNull();
    expect(overdueOf(lines, "2026-12-09", GRACE_DAYS, failed)).toEqual({
      overdueCents: RENT,
      daysLate: 5,
      oldestDueOn: "2026-12-04",
    });
  });

  it("makes a failed debit overdue at once, whatever the grace days", () => {
    const lines = [line("week", "charge", RENT, "2026-12-04")];
    const failed = debits({ failedChargeIds: new Set(["week"]) });

    // Seven grace days: without a failed debit it is not overdue until day 8.
    expect(overdueOf(lines, "2026-12-07", 7, NO_DEBITS)).toBeNull();
    expect(overdueOf(lines, "2026-12-07", 7, failed)).toEqual({
      overdueCents: RENT,
      daysLate: 3,
      oldestDueOn: "2026-12-04",
    });
    expect(overdueOf(lines, "2026-12-05", GRACE_DAYS, failed)?.daysLate).toBe(1);
  });

  it("counts a debit's money against its own week: the missed week is the unpaid one", () => {
    // Week 1's debit failed; week 2's cleared. Oldest-first would call week 2 the unpaid one.
    const lines = [
      line("week-1", "charge", RENT, "2026-03-01"),
      line("week-2", "charge", RENT, "2026-03-08"),
      line("paid-2", "payment", RENT, "2026-03-10"),
    ];
    const standing = debits({
      directed: [{ lineId: "paid-2", shares: [share(RENT, "week-2")] }],
      failedChargeIds: new Set(["week-1"]),
    });

    expect(overdueOf(lines, "2026-03-10", GRACE_DAYS, NO_DEBITS)).toBeNull();
    expect(overdueOf(lines, "2026-03-10", GRACE_DAYS, standing)).toEqual({
      overdueCents: RENT,
      daysLate: 9,
      oldestDueOn: "2026-03-01",
    });
  });

  it("shows only the late part when some of a charge is on its way", () => {
    const lines = [line("repair", "charge", 400_00, "2026-11-01")];
    const standing = debits({ toCome: atTheBank(share(150_00, "repair")) });

    expect(overdueOf(lines, "2026-11-10", GRACE_DAYS, standing)).toMatchObject({
      overdueCents: 250_00,
      oldestDueOn: "2026-11-01",
    });
  });

  it("is never overdue for a split paid as agreed, only for the part that failed", () => {
    // $400.00 over four weekly debits: the first cleared, the second failed, two still booked.
    const lines = [
      line("repair", "charge", 400_00, "2026-11-01"),
      line("part-1", "payment", 100_00, "2026-11-06"),
    ];
    const cleared = { lineId: "part-1", shares: [share(100_00, "repair")] };
    const asAgreed = debits({ directed: [cleared], toCome: bookedFor(share(300_00, "repair")) });
    const secondFailed = debits({
      directed: [cleared],
      toCome: bookedFor(share(200_00, "repair")),
      failedChargeIds: new Set(["repair"]),
    });

    expect(overdueOf(lines, "2026-11-20", GRACE_DAYS, NO_DEBITS)?.overdueCents).toBe(300_00);
    expect(overdueOf(lines, "2026-11-20", GRACE_DAYS, asAgreed)).toBeNull();
    expect(overdueOf(lines, "2026-11-20", GRACE_DAYS, secondFailed)).toEqual({
      overdueCents: 100_00,
      daysLate: 19,
      oldestDueOn: "2026-11-01",
    });
  });

  it("is cleared by money paid by hand after a failed debit", () => {
    const lines = [
      line("week", "charge", RENT, "2026-12-04"),
      line("cash", "payment", RENT, "2026-12-10"),
    ];
    const failed = debits({ failedChargeIds: new Set(["week"]) });

    expect(overdueOf(lines, "2026-12-11", GRACE_DAYS, failed)).toBeNull();
  });

  it("makes a week owing again from its own date when the bank takes its debit back", () => {
    // The debit cleared on 9 Dec and was lost to a dispute on 20 Dec. The bank's take-back is
    // a refund line of its own day; the debit's money counts against that line first.
    const lines = [
      line("week", "charge", RENT, "2026-12-04"),
      line("paid", "payment", RENT, "2026-12-09"),
      line("taken-back", "refund", RENT, "2026-12-20"),
    ];
    const paidForWeek = { lineId: "paid", shares: [share(RENT, "week")] };
    const takenBack = {
      lineId: "paid",
      shares: [share(RENT, "taken-back"), share(RENT, "week")],
    };

    // Read as paying the week, the take-back would start its own grace days on 20 Dec.
    expect(
      overdueOf(lines, "2026-12-20", GRACE_DAYS, debits({ directed: [paidForWeek] })),
    ).toBeNull();
    expect(overdueOf(lines, "2026-12-20", GRACE_DAYS, debits({ directed: [takenBack] }))).toEqual({
      overdueCents: RENT,
      daysLate: 16,
      oldestDueOn: "2026-12-04",
    });
  });

  it("takes the newest charge's money first when the bank takes back part of a debit", () => {
    // One debit for the week and a cleaning charge; the bank takes $50.00 of it back.
    const lines = [
      line("week", "charge", RENT, "2026-12-04"),
      line("cleaning", "charge", 50_00, "2026-12-04"),
      line("paid", "payment", RENT + 50_00, "2026-12-09"),
      line("taken-back", "refund", 50_00, "2026-12-20"),
    ];
    const takenBack = {
      lineId: "paid",
      shares: [share(50_00, "taken-back"), share(RENT, "week"), share(50_00, "cleaning")],
    };

    expect(lateCharges(lines, debits({ directed: [takenBack] }))).toEqual([
      { id: "cleaning", effectiveOn: "2026-12-04", lateCents: 50_00, hasFailedDebit: false },
    ]);
  });

  it("covers a rent week and its corrections with the week's one debit", () => {
    const lines = [
      line("week", "charge", RENT, "2026-12-04"),
      line("rate-rise", "charge", 20_00, "2026-12-04"),
    ];
    const standing = debits({ toCome: atTheBank(share(370_00, "week", "rate-rise")) });

    expect(overdueOf(lines, "2026-12-10", GRACE_DAYS, standing)).toBeNull();
  });

  it("never counts more as not due than is owing on the charge it is for", () => {
    // A debit on its way for more than its week owes does not hide another charge's arrears.
    const lines = [
      line("old", "charge", 80_00, "2026-11-01"),
      line("week", "charge", RENT, "2026-12-04"),
    ];
    const standing = debits({ toCome: atTheBank(share(RENT + 80_00, "week")) });

    expect(overdueOf(lines, "2026-12-10", GRACE_DAYS, standing)).toMatchObject({
      overdueCents: 80_00,
      oldestDueOn: "2026-11-01",
    });
  });

  it("sets money on its way aside for its own charge, so money paid by hand reaches the charge it is for", () => {
    // The week's debit is at the bank; a towing invoice is paid by transfer meanwhile.
    const lines = [
      line("week", "charge", RENT, "2026-12-04"),
      line("towing", "charge", 200_00, "2026-12-05"),
      line("transfer", "payment", 200_00, "2026-12-05"),
    ];
    const pending = debits({ toCome: atTheBank(share(RENT, "week")) });
    const cleared = debits({ directed: [{ lineId: "debit", shares: [share(RENT, "week")] }] });
    const onceCleared = [...lines, line("debit", "payment", RENT, "2026-12-09")];

    // Oldest-first alone would spend the transfer on the week and call the towing late.
    expect(overdueOf(lines, "2026-12-08", GRACE_DAYS, pending)).toBeNull();
    expect(overdueOf(onceCleared, "2026-12-09", GRACE_DAYS, cleared)).toBeNull();
  });

  it("still shows what a payment by hand left unpaid while a debit is on its way", () => {
    const lines = [
      line("week", "charge", RENT, "2026-12-04"),
      line("towing", "charge", 200_00, "2026-12-05"),
      line("transfer", "payment", 120_00, "2026-12-05"),
    ];
    const pending = debits({ toCome: atTheBank(share(RENT, "week")) });

    expect(overdueOf(lines, "2026-12-08", GRACE_DAYS, pending)).toEqual({
      overdueCents: 80_00,
      daysLate: 3,
      oldestDueOn: "2026-12-05",
    });
  });

  it("counts money paid by hand before a booked debit, as the debit run will when it sizes it", () => {
    // $400.00 over four debits, one cleared, three booked; a later $80.00 invoice paid in cash.
    const lines = [
      line("repair", "charge", 400_00, "2026-11-01"),
      line("part-1", "payment", 100_00, "2026-11-06"),
      line("towing", "charge", 80_00, "2026-12-05"),
      line("cash", "payment", 80_00, "2026-12-05"),
    ];
    const standing = debits({
      directed: [{ lineId: "part-1", shares: [share(100_00, "repair")] }],
      toCome: bookedFor(share(300_00, "repair")),
    });

    // The cash pays the oldest charge (the repair), so its debits will take $80.00 less and
    // nothing will collect the towing: it is the one that needs chasing.
    expect(overdueOf(lines, "2026-12-08", GRACE_DAYS, standing)).toEqual({
      overdueCents: 80_00,
      daysLate: 3,
      oldestDueOn: "2026-12-05",
    });
  });

  it("reads a debit that failed on the charge's own day as due today", () => {
    const lines = [line("week", "charge", RENT, "2026-12-04")];
    const failed = debits({ failedChargeIds: new Set(["week"]) });

    expect(overdueOf(lines, "2026-12-04", GRACE_DAYS, failed)).toEqual({
      overdueCents: RENT,
      daysLate: 0,
      oldestDueOn: "2026-12-04",
    });
    expect(daysLateText(0)).toBe("due today");
    expect(daysLateText(1)).toBe("1 day late");
    expect(daysLateText(9)).toBe("9 days late");
    expect(overdueDaysText(0)).toBe("due today");
    expect(overdueDaysText(1)).toBe("1 day");
    expect(overdueDaysText(9)).toBe("9 days");
  });

  it("lists what is late on each charge, oldest first, for whoever ages arrears", () => {
    const lines = [
      line("week-1", "charge", RENT, "2026-03-01"),
      line("week-2", "charge", RENT, "2026-03-08"),
    ];
    const standing = debits({
      toCome: atTheBank(share(RENT, "week-2")),
      failedChargeIds: new Set(["week-1"]),
    });

    expect(lateCharges(lines, standing)).toEqual([
      { id: "week-1", effectiveOn: "2026-03-01", lateCents: RENT, hasFailedDebit: true },
    ]);
  });
});

describe("the grace days setting", () => {
  it("is 2 days unless changed, a whole number from 0 to 30", () => {
    expect(readSettings(operatorSettingsSchema, {}).paymentGraceDays).toBe(
      DEFAULT_PAYMENT_GRACE_DAYS,
    );
    expect(DEFAULT_PAYMENT_GRACE_DAYS).toBe(2);
    for (const allowed of [0, 30]) {
      expect(operatorSettingsSchema.safeParse({ paymentGraceDays: allowed }).success).toBe(true);
    }
    for (const refused of [-1, 31, 1.5, "2"]) {
      expect(operatorSettingsSchema.safeParse({ paymentGraceDays: refused }).success).toBe(false);
    }
  });
});
