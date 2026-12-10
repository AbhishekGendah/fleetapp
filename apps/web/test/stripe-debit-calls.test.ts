import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const ACCOUNT_ID = "acct_1TestConnected";
const PAYMENT_ID = "7f4df1b7-18a9-4b6c-9d7e-2d5a5a3a1c10";
const INTENT = {
  id: "pi_test_debit",
  status: "processing",
  amount: 350_00,
  customer: "cus_test",
  metadata: { payment_id: PAYMENT_ID },
};
/** The debit calls' own limits (docs/plans/money-fixes-before-slice-6.md, part 2). */
const LIMITS = { stripeAccount: ACCOUNT_ID, timeout: 20_000, maxNetworkRetries: 1 };

const calls = vi.hoisted(() => ({
  create: vi.fn(),
  retrieve: vi.fn(),
  list: vi.fn(),
}));

// Stripe's library with its three debit calls recorded, so nothing leaves the machine.
vi.mock("stripe", () => ({
  default: class {
    static errors = { StripeCardError: class {}, StripeInvalidRequestError: class {} };
    paymentIntents = calls;
  },
}));

const { createStripeProvider } = await import("../src/lib/payments/stripe-provider");

/**
 * Every debit call to Stripe goes out on the business's own account inside
 * the debit calls' limits (20 seconds, one more try), never the library's
 * 80 seconds and two more tries, so one slow call can't use up a scheduled
 * run's time (money review finding A-02).
 */
describe("a debit call to Stripe", () => {
  const stripe = createStripeProvider("sk_test_unused", []);

  beforeEach(() => {
    calls.create.mockReset().mockResolvedValue(INTENT);
    calls.retrieve.mockReset().mockResolvedValue(INTENT);
    calls.list.mockReset().mockReturnValue(
      (async function* () {
        yield INTENT;
      })(),
    );
  });

  it("asks for a debit inside the limits, with the payment's own key", async () => {
    await stripe.createDebit(ACCOUNT_ID, {
      paymentId: PAYMENT_ID,
      customerId: "cus_test",
      paymentMethodId: "pm_test",
      mandateId: "mandate_test",
      amountCents: 350_00,
      description: "Rent 1ABC234, week from Thu 12 Nov 2026",
    });
    expect(calls.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 350_00 }), {
      ...LIMITS,
      idempotencyKey: `debit:${PAYMENT_ID}`,
    });
  });

  it("reads a debit, and looks one up by our ID, inside the limits", async () => {
    await stripe.readDebit(ACCOUNT_ID, INTENT.id);
    expect(calls.retrieve).toHaveBeenCalledWith(INTENT.id, expect.anything(), LIMITS);
    const found = await stripe.findDebitByReference(ACCOUNT_ID, {
      customerId: "cus_test",
      paymentId: PAYMENT_ID,
      createdSince: new Date("2026-11-12T00:00:00Z"),
    });
    expect(found?.paymentIntentId).toBe(INTENT.id);
    expect(calls.list).toHaveBeenCalledWith(expect.anything(), LIMITS);
  });
});
