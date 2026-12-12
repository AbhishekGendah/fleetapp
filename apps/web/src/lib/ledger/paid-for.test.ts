import { describe, expect, it } from "vitest";

import { describedWithPaidFor, paidForText } from "./paid-for";

const week = {
  id: "w1",
  description: "Rent, 4 to 11 Dec",
  effectiveOn: "2026-12-04",
  coversPeriod: true,
};
const toll = {
  id: "t1",
  description: "Citylink toll",
  effectiveOn: "2026-12-02",
  coversPeriod: false,
};

describe("what a hand payment said it was for, in words", () => {
  it("gives a one-off charge its day, and rent its own wording", () => {
    expect(paidForText({ namedLines: [toll] })).toBe("Citylink toll, 2 Dec 2026");
    expect(paidForText({ namedLines: [week, toll] })).toBe(
      "Rent, 4 to 11 Dec; Citylink toll, 2 Dec 2026",
    );
  });

  it("is nothing for a payment that named nothing", () => {
    expect(paidForText({ namedLines: [] })).toBeNull();
    expect(describedWithPaidFor("Payment received", { namedLines: [] })).toBe("Payment received");
  });

  it("follows the payment's own description on a statement", () => {
    expect(describedWithPaidFor("Payment received", { namedLines: [toll] })).toBe(
      "Payment received (for Citylink toll, 2 Dec 2026)",
    );
  });
});
