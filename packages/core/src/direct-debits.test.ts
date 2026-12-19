import { describe, expect, it } from "vitest";

import {
  bondPayableOnlineCents,
  bondToCollectCents,
  bondUnconfirmedText,
  debitListTitle,
  directDebitState,
  isDirectDebitMissingForHandover,
  isOvertakenMandate,
  mandateStatusOf,
  renterBondUnconfirmedText,
  STRIPE_ID_PATTERNS,
} from "./direct-debits";

describe("a Renter's direct debit", () => {
  it("is not set up when there is nothing, and set up when one is active", () => {
    expect(directDebitState([])).toBe("not_set_up");
    expect(
      directDebitState([
        { status: "inactive", endReason: "replaced" },
        { status: "active", endReason: null },
      ]),
    ).toBe("active");
  });

  it("waits while Stripe checks one, and shows a bank's cancellation", () => {
    expect(directDebitState([{ status: "waiting", endReason: null }])).toBe("waiting");
    expect(directDebitState([{ status: "inactive", endReason: "cancelled" }])).toBe("cancelled");
    // A replaced one with nothing newer is simply not set up.
    expect(directDebitState([{ status: "inactive", endReason: "replaced" }])).toBe("not_set_up");
  });

  it("reads Stripe's mandate statuses, anything unknown as not usable", () => {
    expect(mandateStatusOf("active")).toBe("active");
    expect(mandateStatusOf("pending")).toBe("waiting");
    expect(mandateStatusOf("inactive")).toBe("inactive");
    expect(mandateStatusOf("something_new")).toBe("inactive");
  });
});

describe("a direct debit before handover", () => {
  const RULES = { isRequiredBeforeHandover: true, canTakeStripePayments: true };

  it("is missing until active, when the rules want it", () => {
    expect(isDirectDebitMissingForHandover({ ...RULES, state: "not_set_up" })).toBe(true);
    expect(isDirectDebitMissingForHandover({ ...RULES, state: "waiting" })).toBe(true);
    expect(isDirectDebitMissingForHandover({ ...RULES, state: "cancelled" })).toBe(true);
    expect(isDirectDebitMissingForHandover({ ...RULES, state: "active" })).toBe(false);
  });

  it("never holds up a business not taking payments by Stripe, or one that turned it off", () => {
    expect(
      isDirectDebitMissingForHandover({
        ...RULES,
        canTakeStripePayments: false,
        state: "not_set_up",
      }),
    ).toBe(false);
    expect(
      isDirectDebitMissingForHandover({
        ...RULES,
        isRequiredBeforeHandover: false,
        state: "not_set_up",
      }),
    ).toBe(false);
  });
});

describe("the bond still to collect", () => {
  it("counts what is held and what is on its way, never below nothing", () => {
    expect(bondToCollectCents({ requiredCents: 50_000, heldCents: 0, pendingCents: 0 })).toBe(
      50_000,
    );
    expect(
      bondToCollectCents({ requiredCents: 50_000, heldCents: 20_000, pendingCents: 10_000 }),
    ).toBe(20_000);
    expect(bondToCollectCents({ requiredCents: 50_000, heldCents: 0, pendingCents: 50_000 })).toBe(
      0,
    );
    expect(bondToCollectCents({ requiredCents: 50_000, heldCents: 60_000, pendingCents: 0 })).toBe(
      0,
    );
  });
});

describe("the bond the Renter can pay on Stripe's page", () => {
  it("is what is still to collect, down to Stripe's 50 cent minimum (review KM-2)", () => {
    expect(bondPayableOnlineCents(50_000)).toBe(50_000);
    expect(bondPayableOnlineCents(50)).toBe(50);
    expect(bondPayableOnlineCents(49)).toBe(0);
    expect(bondPayableOnlineCents(0)).toBe(0);
  });
});

describe("which direct debit is current", () => {
  const MONDAY = new Date("2026-11-02T01:00:00Z");
  const TUESDAY = new Date("2026-11-03T01:00:00Z");

  it("is the one set up last, whatever order Stripe tells us in (review KS-2)", () => {
    expect(isOvertakenMandate(MONDAY, [{ setUpAt: TUESDAY }])).toBe(true);
    expect(isOvertakenMandate(TUESDAY, [{ setUpAt: MONDAY }])).toBe(false);
    expect(isOvertakenMandate(MONDAY, [])).toBe(false);
    expect(isOvertakenMandate(MONDAY, [{ setUpAt: MONDAY }])).toBe(false);
  });
});

describe("Stripe's IDs", () => {
  it("are told apart by their shape", () => {
    expect(STRIPE_ID_PATTERNS.customer.test("cus_A1b2")).toBe(true);
    expect(STRIPE_ID_PATTERNS.customer.test("pm_A1b2")).toBe(false);
    expect(STRIPE_ID_PATTERNS.checkoutSession.test("cs_test_a1B2")).toBe(true);
    expect(STRIPE_ID_PATTERNS.mandate.test("mandate_1Ab")).toBe(true);
    expect(STRIPE_ID_PATTERNS.paymentIntent.test("pi_1Ab; drop table")).toBe(false);
  });
});

describe("what a debit is called in a list", () => {
  const WEEK = new Date("2026-12-07T00:00:00+08:00");
  const PERTH = "Australia/Perth";

  it("names a week's debit by its week, on the business's own clock", () => {
    const title = debitListTitle({ purpose: "scheduled_debit", periodStartsAt: WEEK }, PERTH);
    expect(title).toMatch(/^Weekly debit · week from .*7 Dec/);
    expect(title).not.toContain("one-off charges only");
  });

  it("says when a week's debit took no rent", () => {
    expect(
      debitListTitle(
        { purpose: "scheduled_debit", periodStartsAt: WEEK, isChargesOnly: true },
        PERTH,
      ),
    ).toMatch(/^Weekly debit · week from .* · one-off charges only$/);
  });

  it("marks a debit the app made after an earlier one failed", () => {
    expect(
      debitListTitle(
        { purpose: "scheduled_debit", periodStartsAt: WEEK, madeAs: "second_try" },
        PERTH,
      ),
    ).toMatch(/^Weekly debit · week from .*7 Dec.* · second try$/);
    expect(
      debitListTitle({ purpose: "one_off_debit", periodStartsAt: null, madeAs: "resend" }, PERTH),
    ).toBe("One-off debit · sent again");
  });

  it("never marks a one-off debit, which is only ever one-off charges (review of the fix)", () => {
    expect(
      debitListTitle(
        { purpose: "one_off_debit", periodStartsAt: null, isChargesOnly: true },
        PERTH,
      ),
    ).toBe("One-off debit");
  });
});

describe("bond that was being paid when Stripe was disconnected", () => {
  const CLEARING = { unconfirmedCents: 500_00, unconfirmedPageCents: 0 };
  const ON_A_PAGE = { unconfirmedCents: 500_00, unconfirmedPageCents: 500_00 };

  it("tells the business to check it in Stripe and record it from the payment's own row if it was paid", () => {
    const text = bondUnconfirmedText(CLEARING, { canRecordByHand: true });
    expect(text).toMatch(/^A bond payment of \$500\.00 through Stripe was under way/);
    // Review of step 6b part 2, finding C4: the plain form here would not tie the entry to the payment.
    expect(text).toMatch(
      /If it was paid, use "Record this payment" beside that payment on this page/,
    );
    expect(text).not.toMatch(/record it here/);
  });

  it("says where each is recorded when a payment and a page were both cut off", () => {
    const text = bondUnconfirmedText(
      { unconfirmedCents: 500_00, unconfirmedPageCents: 200_00 },
      { canRecordByHand: true },
    );
    expect(text).toMatch(
      /use "Record this payment" beside that payment on this page, so the entry is tied to it\. If the page was paid, record it here\.$/,
    );
  });

  it("says to refund it in Stripe where the rental takes no bond by hand any more", () => {
    expect(bondUnconfirmedText(CLEARING, { canRecordByHand: false })).toMatch(
      /If it was paid, refund it from your Stripe dashboard\.$/,
    );
  });

  it("tells the Renter it could not be confirmed, never that it failed", () => {
    const text = renterBondUnconfirmedText(CLEARING, "Perth Car Rentals");
    expect(text).toBe(
      "We could not confirm your bond payment of $500.00. Please contact Perth Car Rentals.",
    );
    expect(text).not.toMatch(/fail/i);
  });

  it("never calls a page that may not have been paid a payment under way", () => {
    const text = bondUnconfirmedText(ON_A_PAGE, { canRecordByHand: true });
    expect(text).toBe(
      "Stripe's page for a bond payment of $500.00 was open or just finished when Stripe was disconnected, so we never heard whether it was paid. Check it in your Stripe dashboard; a bank debit can take up to 3 business days to clear there. If it was paid, record it here.",
    );
    expect(text).not.toMatch(/under way/);
  });

  it("says until when a cut-off page may still be paid, so it is not checked too early", () => {
    expect(
      bondUnconfirmedText(ON_A_PAGE, {
        canRecordByHand: true,
        pagePayableUntilText: "11 Dec 2026, 3:40 pm",
      }),
    ).toMatch(
      /The Renter may still be able to pay on it until 11 Dec 2026, 3:40 pm, so check after then\. Check it in your Stripe dashboard; a bank debit can take up to 3 business days to clear there\./,
    );
  });

  it("never tells the Renter they paid on a page we only know was opened", () => {
    expect(renterBondUnconfirmedText(ON_A_PAGE, "Perth Car Rentals")).toBe(
      "If you paid your bond of $500.00 on Stripe's page, we could not confirm it. Please contact Perth Car Rentals.",
    );
  });

  it("says each part when a payment and a page are both unconfirmed", () => {
    const both = { unconfirmedCents: 500_00, unconfirmedPageCents: 200_00 };
    expect(renterBondUnconfirmedText(both, "Perth Car Rentals")).toBe(
      "We could not confirm your bond payment of $300.00. If you paid your bond of $200.00 on Stripe's page, we could not confirm it. Please contact Perth Car Rentals.",
    );
    expect(bondUnconfirmedText(both, { canRecordByHand: true })).toMatch(
      /^A bond payment of \$300\.00 .* Stripe's page for a bond payment of \$200\.00 /,
    );
  });

  it("says nothing when there is none", () => {
    const none = { unconfirmedCents: 0, unconfirmedPageCents: 0 };
    expect(bondUnconfirmedText(none, { canRecordByHand: true })).toBe("");
    expect(renterBondUnconfirmedText(none, "Perth Car Rentals")).toBe("");
  });
});
