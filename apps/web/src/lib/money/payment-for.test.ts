import { describe, expect, it } from "vitest";

import { paymentForSummary, tickedOwingCents, type OwingChoice } from "./payment-for";

const choice = (lineId: string, owingCents: number): OwingChoice => ({
  lineId,
  title: "Toll",
  detail: "A toll · 2 Dec 2026",
  owingCents,
  note: null,
});

describe("what is owing on what was ticked", () => {
  const choices = [choice("repair", 300_00), choice("toll", 200_00), choice("fine", 80_00)];

  it("adds up the ticked lines only", () => {
    expect(tickedOwingCents(choices, ["toll", "fine"])).toBe(280_00);
    expect(tickedOwingCents(choices, [])).toBe(0);
  });

  it("counts nothing for a tick that is no longer listed", () => {
    expect(tickedOwingCents(choices, ["toll", "paid-since"])).toBe(200_00);
  });
});

describe("the line that says what the payment will do", () => {
  const one = { count: 1, owingCents: 200_00 };
  const two = { count: 2, owingCents: 280_00 };

  it("says the oldest charge is paid first when nothing is ticked", () => {
    expect(paymentForSummary(500_00, { count: 0, owingCents: 0 })).toBe(
      "Nothing ticked: this pays the oldest charge first.",
    );
  });

  it("says the ticked charges are paid in full at exactly their total, or with no amount yet", () => {
    expect(paymentForSummary(200_00, one)).toBe("Pays the ticked charge in full.");
    expect(paymentForSummary(null, two)).toBe("Pays the ticked charges in full.");
  });

  it("says where the rest goes when the amount is more", () => {
    expect(paymentForSummary(250_00, one)).toBe(
      "$50.00 more than the ticked charge. The rest pays the oldest charge first, or stays as credit.",
    );
  });

  it("says how far short it is, and which is paid first when several are ticked", () => {
    expect(paymentForSummary(150_00, one)).toBe("$50.00 short of the ticked charge.");
    expect(paymentForSummary(279_99, two)).toBe(
      "$0.01 short of the ticked charges. The oldest ticked one is paid first.",
    );
  });
});
