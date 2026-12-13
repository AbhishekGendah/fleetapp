import { describe, expect, it } from "vitest";

import { entryForClosedPayment, entryRefusalText, PAID_IN_STRIPE } from "./closed-payment-input";

const CLOSED = {
  id: "33333333-3333-4333-8333-333333333333",
  method: "card",
  amountCents: 500_00,
} as const;

describe("an entry by hand checked against the closed payment it names", () => {
  it("is an ordinary entry when it names none", () => {
    expect(entryForClosedPayment({ method: "cash", amountCents: 80_00 }, null)).toEqual({
      status: "ok",
      method: "cash",
      closedPayment: null,
    });
    // A payment found by mistake is never tied to an entry that named none.
    expect(
      entryForClosedPayment({ method: "cash", amountCents: 80_00, forPaymentId: null }, CLOSED),
    ).toMatchObject({ status: "ok", closedPayment: null });
  });

  it("is refused when the payment it names was not found", () => {
    expect(
      entryForClosedPayment({ method: "cash", amountCents: 80_00, forPaymentId: CLOSED.id }, null),
    ).toEqual({ status: "payment_not_recordable" });
  });

  it("takes any amount that came another way, tied to the payment", () => {
    expect(
      entryForClosedPayment(
        { method: "bank_transfer", amountCents: 80_00, forPaymentId: CLOSED.id },
        CLOSED,
      ),
    ).toEqual({ status: "ok", method: "bank_transfer", closedPayment: CLOSED });
  });

  it("keeps the payment's own method for money found in Stripe, only for its own amount", () => {
    const found = { method: PAID_IN_STRIPE, forPaymentId: CLOSED.id } as const;

    expect(entryForClosedPayment({ ...found, amountCents: 500_00 }, CLOSED)).toEqual({
      status: "ok",
      method: "card",
      closedPayment: CLOSED,
    });
    expect(entryForClosedPayment({ ...found, amountCents: 499_99 }, CLOSED)).toEqual({
      status: "amount_differs",
      amountCents: 500_00,
    });
  });

  it("never says found in Stripe of money that names no payment", () => {
    expect(entryForClosedPayment({ method: PAID_IN_STRIPE, amountCents: 500_00 }, null)).toEqual({
      status: "payment_not_recordable",
    });
  });

  it("says the amount to use when it differs", () => {
    expect(entryRefusalText({ status: "amount_differs", amountCents: 500_00 })).toContain(
      "$500.00",
    );
  });
});
