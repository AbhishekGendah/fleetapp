import { describe, expect, it } from "vitest";

import type { DebitRequest } from "./payments-provider";
import { createStandInPayments, STAND_IN_KEY_LIFETIME_MS } from "./stand-in-provider";

const ACCOUNT_ID = "acct_standin";
const REQUEST: DebitRequest = {
  paymentId: "11111111-1111-4111-8111-111111111111",
  customerId: "cus_standin",
  paymentMethodId: "pm_standin",
  mandateId: "mandate_standin",
  amountCents: 350_00,
  description: "Rent 1ABC123, week from Thu 12 Nov 2026",
};
const STARTED_AT = new Date("2026-12-14T02:00:00Z");
const LIMIT_CODE = "charge_exceeds_source_limit";

/** The stand-in with a clock the test moves. */
function standInAt(start: Date) {
  let now = start;
  return {
    stripe: createStandInPayments("secret", () => now),
    pass(milliseconds: number): void {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

/**
 * Stripe's stand-in keeps a request's key as Stripe does (launch checklist,
 * before step 6c): the same request is answered as first for 24 hours, is
 * a new request after that, and is refused if it asks for something else.
 */
describe("the stand-in's repeated debit requests", () => {
  it("answers the same request as it first did, and makes one debit", async () => {
    const { stripe, pass } = standInAt(STARTED_AT);
    const first = await stripe.createDebit(ACCOUNT_ID, REQUEST);
    pass(STAND_IN_KEY_LIFETIME_MS - 1);
    expect(await stripe.createDebit(ACCOUNT_ID, REQUEST)).toEqual(first);
    expect(stripe.debitsMade()).toHaveLength(1);
  });

  it("forgets the request after 24 hours: the same one then makes a second debit", async () => {
    const { stripe, pass } = standInAt(STARTED_AT);
    await stripe.createDebit(ACCOUNT_ID, REQUEST);
    pass(STAND_IN_KEY_LIFETIME_MS);
    await stripe.createDebit(ACCOUNT_ID, REQUEST);
    expect(stripe.debitsMade()).toHaveLength(2);
  });

  it("answers a refusal again for 24 hours, then asks afresh", async () => {
    const { stripe, pass } = standInAt(STARTED_AT);
    stripe.refuseNextDebits(1, LIMIT_CODE);
    const refused = await stripe.createDebit(ACCOUNT_ID, REQUEST);
    expect(refused).toMatchObject({ status: "refused", failureCode: LIMIT_CODE });
    expect(await stripe.createDebit(ACCOUNT_ID, REQUEST)).toEqual(refused);
    pass(STAND_IN_KEY_LIFETIME_MS);
    expect(await stripe.createDebit(ACCOUNT_ID, REQUEST)).toMatchObject({ status: "sent" });
  });

  it("refuses a repeat that asks for another amount, and makes nothing more", async () => {
    const { stripe } = standInAt(STARTED_AT);
    await stripe.createDebit(ACCOUNT_ID, REQUEST);
    await expect(
      stripe.createDebit(ACCOUNT_ID, { ...REQUEST, amountCents: REQUEST.amountCents - 1 }),
    ).rejects.toThrow("asks for something else");
    expect(stripe.debitsMade()).toHaveLength(1);
  });

  it("dates each debit by its own clock, so a look-up by when it was made finds it", async () => {
    const { stripe, pass } = standInAt(STARTED_AT);
    pass(STAND_IN_KEY_LIFETIME_MS);
    await stripe.createDebit(ACCOUNT_ID, REQUEST);
    const reference = { customerId: REQUEST.customerId, paymentId: REQUEST.paymentId };
    expect(
      await stripe.findDebitByReference(ACCOUNT_ID, { ...reference, createdSince: STARTED_AT }),
    ).not.toBeNull();
    const later = new Date(STARTED_AT.getTime() + 2 * STAND_IN_KEY_LIFETIME_MS);
    expect(
      await stripe.findDebitByReference(ACCOUNT_ID, { ...reference, createdSince: later }),
    ).toBeNull();
  });
});
