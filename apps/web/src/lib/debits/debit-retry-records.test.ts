import { MAXIMUM_ONE_OFF_NOTICE_DAYS, operatorSettingsSchema } from "@fleetapp/core";
import { describe, expect, it, vi } from "vitest";

import {
  type DebitRetryRow,
  nextStepFactsOf,
  rentalRetrySettingsOf,
  retryFactsOf,
  retryHoldOf,
  retryOutlookOf,
  type RetryRentalStanding,
} from "./debit-retry-records";

/** Monday 14 Dec 2026; a second try booked for the Thursday. */
const MONDAY = "2026-12-14";
const BOOKED: DebitRetryRow = {
  id: "retry-1",
  rentalId: "rental-1",
  paymentId: "payment-1",
  madePaymentId: null,
  kind: "second_try",
  state: "booked",
  reason: null,
  dueOn: "2026-12-17",
  endedOn: null,
  toldOn: null,
  hasRentPart: true,
  hasOneOffPart: false,
  noticeDays: 3,
};
const OUT: RetryRentalStanding = {
  status: "active",
  rentModel: "blocks",
  isLongTerm: true,
  isPaused: false,
  hasDirectDebit: true,
};
const WEEK = { purpose: "scheduled_debit" } as const;
const CHARGE = { purpose: "one_off_debit" } as const;

describe("what a screen can see is holding a booked try", () => {
  it("sees nothing for a try that can be made, or where there is no try", () => {
    expect(retryHoldOf(BOOKED, WEEK, OUT)).toBeNull();
    expect(retryHoldOf(null, WEEK, { ...OUT, isPaused: true })).toBeNull();
  });

  it("names a pause, and a Renter with no working direct debit", () => {
    expect(retryHoldOf(BOOKED, WEEK, { ...OUT, isPaused: true })).toBe("paused");
    expect(retryHoldOf(BOOKED, WEEK, { ...OUT, hasDirectDebit: false })).toBe("no_direct_debit");
  });

  it("names a rental no longer open for it first: nothing else can free that try", () => {
    const closed: RetryRentalStanding = { ...OUT, status: "closed", isPaused: true };
    expect(retryHoldOf(BOOKED, WEEK, closed)).toBe("rental_closed");
    // A week's second try is still made once the car is back; its re-send is not.
    const back: RetryRentalStanding = { ...OUT, status: "returned" };
    expect(retryHoldOf(BOOKED, WEEK, back)).toBeNull();
    expect(retryHoldOf({ kind: "resend" }, WEEK, back)).toBe("rental_closed");
    // A charge's own second try is made before pickup too, as its first try was.
    expect(retryHoldOf(BOOKED, CHARGE, { ...OUT, status: "booked" })).toBeNull();
  });
});

describe("what a screen says a booked try will carry", () => {
  const known = { today: MONDAY, hold: null, canRenterStillBeTold: true };
  const withCharge: DebitRetryRow = { ...BOOKED, hasOneOffPart: true };

  it("says nothing where there is no try", () => {
    expect(retryOutlookOf(null, known)).toEqual({});
  });

  it("carries everything while the Renter's email can still go in time, or went in time", () => {
    expect(retryOutlookOf(withCharge, known).carry).toBe("all");
    const told: DebitRetryRow = { ...withCharge, toldOn: MONDAY };
    expect(retryOutlookOf(told, { ...known, today: "2026-12-16" }).carry).toBe("all");
  });

  it("says beforehand that the one-off charges will be left out once the email is too late or will never go", () => {
    expect(retryOutlookOf(withCharge, { ...known, today: "2026-12-15" }).carry).toBe("rent_only");
    expect(retryOutlookOf(withCharge, { ...known, canRenterStillBeTold: false }).carry).toBe(
      "rent_only",
    );
    // The rental's own, longer notice is what counts.
    expect(retryOutlookOf({ ...withCharge, noticeDays: 7 }, known).carry).toBe("rent_only");
    const chargeOnly: DebitRetryRow = { ...withCharge, hasRentPart: false };
    expect(retryOutlookOf(chargeOnly, { ...known, today: "2026-12-15" }).carry).toBe("none");
  });

  it("passes on what holds the try, and whether the money was left out of the try made", () => {
    expect(retryOutlookOf(BOOKED, { ...known, hold: "paused" })).toMatchObject({
      hold: "paused",
      isLeftOut: false,
    });
    expect(retryOutlookOf(BOOKED, { ...known, isLeftOut: true }).isLeftOut).toBe(true);
  });
});

describe("the tries booked after a debit", () => {
  const stoppedResend: DebitRetryRow = {
    ...BOOKED,
    id: "retry-0",
    kind: "resend",
    state: "stopped",
    reason: "superseded",
  };

  it("lets a re-send stopped because Stripe had the debit give way to its second try, in either order", () => {
    for (const rows of [
      [stoppedResend, BOOKED],
      [BOOKED, stoppedResend],
    ]) {
      expect(nextStepFactsOf(retryFactsOf(rows), "payment-1").retry?.id).toBe("retry-1");
    }
    expect(nextStepFactsOf(retryFactsOf([stoppedResend]), "payment-1").retry?.id).toBe("retry-0");
  });

  it("knows a debit that was itself a second try", () => {
    const made: DebitRetryRow = { ...BOOKED, state: "made", madePaymentId: "payment-2" };
    const facts = retryFactsOf([made]);
    expect(nextStepFactsOf(facts, "payment-2")).toEqual({ retry: null, wasSecondTry: true });
    expect(nextStepFactsOf(facts, "payment-1").wasSecondTry).toBe(false);
  });
});

describe("a rental's own second-try settings", () => {
  const ids = { operatorId: "operator-1", rentalId: "rental-1" };

  it("reads the rental's own copy, and the defaults for one made before the setting existed", () => {
    const defaults = operatorSettingsSchema.parse({});
    expect(rentalRetrySettingsOf({ ...defaults, secondTryWorkingDays: 5 }, ids)).toEqual({
      secondTryWorkingDays: 5,
      oneOffNoticeDays: defaults.oneOffNoticeDays,
    });
    expect(rentalRetrySettingsOf({}, ids).secondTryWorkingDays).toBe(defaults.secondTryWorkingDays);
  });

  it("books no second try and takes no email as notice enough when the copy cannot be read", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(rentalRetrySettingsOf({ secondTryWorkingDays: "soon" }, ids)).toEqual({
        secondTryWorkingDays: 0,
        oneOffNoticeDays: MAXIMUM_ONE_OFF_NOTICE_DAYS,
      });
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining("settings could not be read"),
        expect.objectContaining(ids),
      );
    } finally {
      logged.mockRestore();
    }
  });
});
