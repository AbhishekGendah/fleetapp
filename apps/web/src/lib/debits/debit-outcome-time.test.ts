import { DEBIT_CANCELLED_CODE } from "@fleetapp/core";
import { describe, expect, it, vi } from "vitest";

import type { DebitRead } from "../payments/payments-provider";
import { cancelOutcomeTimeOf, stripeOutcomeTimeOf } from "./debit-outcome-time";

vi.mock("server-only", () => ({}));

const CANCELLED_AT = new Date("2026-12-10T03:00:00Z");
const BOUNCED_AT = new Date("2026-12-08T03:00:00Z");

function failedRead(failureCode: string): DebitRead {
  return {
    status: "failed",
    failureCode,
    cancelledAt: CANCELLED_AT,
    paymentIntentId: "pi_cancelled",
  } as DebitRead;
}

describe("when a cancelled debit's outcome was", () => {
  it("is the cancelling for a debit that ended by being cancelled", async () => {
    const read = failedRead(DEBIT_CANCELLED_CODE);
    const provider = { findDebitOutcomeTime: vi.fn() };

    expect(cancelOutcomeTimeOf(read)).toEqual(CANCELLED_AT);
    expect(await stripeOutcomeTimeOf(provider, "acct_1", read, BOUNCED_AT)).toEqual(CANCELLED_AT);
    expect(provider.findDebitOutcomeTime).not.toHaveBeenCalled();
  });

  it("is the bank's own day for a debit the bank refused first and that was cancelled afterwards", async () => {
    const read = failedRead("refer_to_customer");
    const provider = { findDebitOutcomeTime: vi.fn().mockResolvedValue(BOUNCED_AT) };

    expect(cancelOutcomeTimeOf(read)).toBeNull();
    expect(await stripeOutcomeTimeOf(provider, "acct_1", read, BOUNCED_AT)).toEqual(BOUNCED_AT);
  });
});
