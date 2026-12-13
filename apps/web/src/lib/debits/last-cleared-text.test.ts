import { describe, expect, it } from "vitest";

import { lastClearedText } from "./last-cleared-text";

const PERTH = "Australia/Perth";
const AT = new Date("2026-12-08T02:30:00Z");

/**
 * The "last debit" sentence on the rental and business Renter pages (money
 * review A-04): the time the app noticed is never called the time the
 * money cleared.
 */
describe("the last cleared debit, in words", () => {
  it("says when it cleared, to the minute, with Stripe's own time", () => {
    expect(lastClearedText({ amountCents: 350_00, at: AT, isStripeTime: true }, PERTH)).toMatch(
      /^Last debit \$350\.00 cleared on .*8 Dec.*10:30/,
    );
  });

  it("says only the day it was recorded when Stripe's time is not known", () => {
    expect(lastClearedText({ amountCents: 350_00, at: AT, isStripeTime: false }, PERTH)).toBe(
      "Last debit $350.00 recorded as cleared on Tuesday 8 December.",
    );
  });
});
