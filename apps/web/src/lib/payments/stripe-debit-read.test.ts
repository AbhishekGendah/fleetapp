import { DEBIT_CANCELLED_CODE } from "@fleetapp/core";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { debitReadOf } = await import("./stripe-provider");

const PAYMENT_ID = "0d640f35-e009-41e4-9064-194d93d9463c";
const CANCELLED_AT_SECONDS = 1_797_000_000;

function intent(changes: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "pi_test",
    status: "processing",
    amount: 350_00,
    customer: "cus_test",
    metadata: { payment_id: PAYMENT_ID },
    last_payment_error: null,
    latest_charge: null,
    ...changes,
  };
}

describe("a debit as read from Stripe", () => {
  it("reads one on its way with no failure", () => {
    expect(debitReadOf(intent({}))).toMatchObject({
      status: "processing",
      failureCode: null,
      cancelledAt: null,
      paymentId: PAYMENT_ID,
    });
  });

  it("reads the bank's reason for one the bank did not pay", () => {
    const read = debitReadOf(
      intent({
        status: "requires_payment_method",
        last_payment_error: { code: "refer_to_customer" },
      }),
    );

    expect(read).toMatchObject({
      status: "failed",
      failureCode: "refer_to_customer",
      cancelledAt: null,
    });
  });

  it("gives one cancelled in Stripe our own reason and Stripe's time, never no reason", () => {
    const read = debitReadOf(intent({ status: "canceled", canceled_at: CANCELLED_AT_SECONDS }));

    expect(read).toMatchObject({
      status: "failed",
      failureCode: DEBIT_CANCELLED_CODE,
      cancelledAt: new Date(CANCELLED_AT_SECONDS * 1000),
    });
  });

  it("keeps the bank's reason for one that failed at the bank and was cancelled afterwards", () => {
    const read = debitReadOf(
      intent({
        status: "canceled",
        canceled_at: CANCELLED_AT_SECONDS,
        last_payment_error: { code: "account_closed" },
      }),
    );

    expect(read.failureCode).toBe("account_closed");
  });
});
