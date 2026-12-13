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
  listEvents: vi.fn(),
}));

// Stripe's library with its three debit calls recorded, so nothing leaves the machine.
vi.mock("stripe", () => ({
  default: class {
    static errors = { StripeCardError: class {}, StripeInvalidRequestError: class {} };
    paymentIntents = calls;
    events = { list: calls.listEvents };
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

const SINCE = new Date("2026-11-12T00:00:00Z");
const CLEARED_AT_SECONDS = 1_794_000_000;

/** An outcome event as Stripe lists it, for the debit named. */
function outcomeEvent(paymentIntentId: string, created = CLEARED_AT_SECONDS) {
  return {
    id: `evt_${paymentIntentId}_${created}`,
    created,
    data: { object: { id: paymentIntentId } },
  };
}

function listing(events: Iterable<unknown>) {
  return (async function* () {
    yield* events;
  })();
}

/**
 * Stripe's own time of a debit's outcome (money review A-04), found in the
 * business's list of events: Stripe cannot be asked for one payment's
 * events, so the list is looked through, inside limits, and a search given
 * up is logged and never read as an answer.
 */
describe("finding when Stripe says a debit cleared or failed", () => {
  const stripe = createStripeProvider("sk_test_unused", []);
  const ask = (status: "succeeded" | "failed") =>
    stripe.findDebitOutcomeTime(ACCOUNT_ID, { paymentIntentId: INTENT.id, status, since: SINCE });

  beforeEach(() => {
    calls.listEvents.mockReset();
    vi.restoreAllMocks();
  });

  it("asks the business's own account for the outcome's kind of event since the debit was made", async () => {
    calls.listEvents.mockReturnValue(
      listing([
        outcomeEvent("pi_another_sale"),
        outcomeEvent(INTENT.id),
        outcomeEvent(INTENT.id, 1),
      ]),
    );
    expect(await ask("succeeded")).toEqual(new Date(CLEARED_AT_SECONDS * 1000));
    expect(calls.listEvents).toHaveBeenCalledWith(
      { type: "payment_intent.succeeded", created: { gte: SINCE.getTime() / 1000 }, limit: 100 },
      LIMITS,
    );
    calls.listEvents.mockReturnValue(listing([outcomeEvent(INTENT.id)]));
    await ask("failed");
    expect(calls.listEvents).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "payment_intent.payment_failed" }),
      LIMITS,
    );
  });

  it("has no time when Stripe lists no such event for the debit", async () => {
    calls.listEvents.mockReturnValue(listing([outcomeEvent("pi_another_sale")]));
    expect(await ask("succeeded")).toBeNull();
  });

  it("gives up after 1,000 events of the business's other payments, and logs that it did", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const others = Array.from({ length: 1_000 }, (_, index) => outcomeEvent(`pi_other_${index}`));
    calls.listEvents.mockReturnValue(listing([...others, outcomeEvent(INTENT.id)]));
    expect(await ask("succeeded")).toBeNull();
    expect(logged).toHaveBeenCalledWith("Gave up looking for Stripe's time of a debit's outcome", {
      paymentIntentId: INTENT.id,
      eventsLookedAt: 1_000,
    });
  });

  it("gives up once the search has taken 20 seconds, however few events it got through", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    calls.listEvents.mockReturnValue(
      (async function* () {
        yield outcomeEvent("pi_other_1");
        clock.mockReturnValue(startedAt + 20_000);
        yield outcomeEvent("pi_other_2");
        yield outcomeEvent(INTENT.id);
      })(),
    );
    expect(await ask("succeeded")).toBeNull();
    expect(logged).toHaveBeenCalledWith(expect.any(String), {
      paymentIntentId: INTENT.id,
      eventsLookedAt: 2,
    });
  });

  it("lets a failed call be seen as a failure, never as 'Stripe has none'", async () => {
    calls.listEvents.mockReturnValue(
      (async function* () {
        yield outcomeEvent("pi_other_1");
        throw new Error("Stripe is busy");
      })(),
    );
    await expect(ask("succeeded")).rejects.toThrow("Stripe is busy");
  });
});
