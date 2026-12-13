import { describe, expect, it } from "vitest";

import { KNOWN_DEBIT_FAILURE_CODES, STRIPE_LIMIT_FAILURE_CODES } from "./debit-failures";
import {
  debitNextStepText,
  emailedFailureReason,
  failureNoticeReaders,
  isMandateEndSettled,
  isNoticeBeingSent,
  isNoticeGivenUp,
  isRenterEmailHour,
  NOTICE_STATES,
  REASON_ON_RENTAL_PAGE_TEXT,
  renterEmailLimitReached,
  renterNextTryText,
  renterToldText,
} from "./failure-notices";
import { OWN_FAILURE_CODES } from "./weekly-debits";

const PERTH = "Australia/Perth";
const SYDNEY = "Australia/Sydney";
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-14T02:00:00Z");

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS);
}

describe("who is told about a failed payment", () => {
  it("tells the Renter only when their own bank did not pay", () => {
    const renterCodes = KNOWN_DEBIT_FAILURE_CODES.filter((code) =>
      failureNoticeReaders(code).includes("renter"),
    );
    expect([...renterCodes].sort()).toEqual([
      "account_closed",
      "debit_not_authorized",
      "invalid_routing_number",
      "no_account",
      "refer_to_customer",
    ]);
  });

  it("tells the business alone about a limit refusal, a failure of ours, or a reason not known", () => {
    const businessOnly = [
      ...STRIPE_LIMIT_FAILURE_CODES,
      ...OWN_FAILURE_CODES,
      "recipient_deceased",
      "internal",
      "a_code_stripe_adds_later",
      null,
    ];
    for (const code of businessOnly) {
      expect(failureNoticeReaders(code), String(code)).toEqual(["business"]);
    }
  });
});

describe("when a Renter may be emailed", () => {
  it.each([
    ["2026-12-13T23:29:00Z", PERTH, false], // 7:29am
    ["2026-12-13T23:30:00Z", PERTH, true], // 7:30am
    ["2026-12-14T13:00:00Z", PERTH, true], // 9:00pm
    ["2026-12-14T13:01:00Z", PERTH, false], // 9:01pm
    ["2026-12-13T19:30:00Z", PERTH, false], // 3:30am, a follow-up's own time
    ["2026-12-13T20:30:00Z", SYDNEY, true], // 7:30am daylight time
    ["2026-06-13T21:29:00Z", SYDNEY, false], // 7:29am standard time
    ["2026-06-13T21:30:00Z", SYDNEY, true], // 7:30am standard time
  ])("at %s in %s: %s", (moment, timeZone, expected) => {
    expect(isRenterEmailHour(new Date(moment), timeZone)).toBe(expected);
  });

  it("holds a fourth email inside seven days", () => {
    expect(renterEmailLimitReached([daysAgo(1), daysAgo(3)], NOW)).toBeNull();
    expect(renterEmailLimitReached([daysAgo(1), daysAgo(3), daysAgo(6.9)], NOW)).toBe("week");
    expect(renterEmailLimitReached([daysAgo(1), daysAgo(3), daysAgo(7)], NOW)).toBeNull();
  });

  it("holds an eleventh email inside thirty days", () => {
    const spread = [8, 10, 12, 14, 16, 18, 20, 22, 24].map(daysAgo);
    expect(renterEmailLimitReached(spread, NOW)).toBeNull();
    expect(renterEmailLimitReached([...spread, daysAgo(29.9)], NOW)).toBe("month");
    expect(renterEmailLimitReached([...spread, daysAgo(30)], NOW)).toBeNull();
  });

  it("counts failures told in one email as the one email they were", () => {
    const together = daysAgo(2);
    expect(renterEmailLimitReached([together, together, together], NOW)).toBeNull();
    expect(renterEmailLimitReached([together, together, daysAgo(1), daysAgo(3)], NOW)).toBe("week");
  });

  it("never counts an email dated after now", () => {
    const later = new Date(NOW.getTime() + DAY_MS);
    expect(renterEmailLimitReached([later, daysAgo(1), daysAgo(2)], NOW)).toBeNull();
  });
});

describe("a notice that cannot be sent", () => {
  it("is given up after three days", () => {
    expect(isNoticeGivenUp(daysAgo(2.9), NOW)).toBe(false);
    expect(isNoticeGivenUp(daysAgo(3), NOW)).toBe(true);
  });
});

describe("what happens next, for the business", () => {
  const TODAY = "2026-11-16";

  it("names the day of a second try only where one is booked for the Renter's bank not paying", () => {
    expect(debitNextStepText("refer_to_customer", "2026-11-19", TODAY)).toBe(
      "We'll try again on or after Thu 19 Nov",
    );
    expect(debitNextStepText("refer_to_customer", null, TODAY)).toBe("No automatic second try");
    expect(debitNextStepText("charge_exceeds_source_limit", "2026-11-19", TODAY)).toBe(
      "No automatic second try",
    );
  });

  it("asks for a new direct debit where the old one ended or its details are wrong", () => {
    for (const code of [
      "debit_not_authorized",
      "account_closed",
      "no_account",
      "invalid_routing_number",
    ]) {
      expect(debitNextStepText(code, null, TODAY), code).toBe(
        "Ask the Renter for a new direct debit",
      );
    }
  });

  it("promises nothing for our own failures or a reason not known", () => {
    for (const code of [...OWN_FAILURE_CODES, "recipient_deceased", "something_new", null]) {
      expect(debitNextStepText(code, "2026-11-19", TODAY), String(code)).toBe(
        "No automatic second try",
      );
    }
  });
});

describe("what the Renter has been told, for the business", () => {
  const clock = { timeZone: PERTH, today: "2026-12-14" };

  it("has words for every state, and never an address", () => {
    for (const state of NOTICE_STATES) {
      const text = renterToldText({ state, sentAt: NOW }, clock);
      expect(text.length, state).toBeGreaterThan(10);
      expect(text, state).not.toContain("@");
    }
  });

  it("says the day an email went, on the business's clock", () => {
    expect(renterToldText({ state: "sent", sentAt: NOW }, clock)).toBe(
      "The Renter was emailed on Mon 14 Dec",
    );
  });

  it("says so when the Renter is not emailed at all", () => {
    expect(renterToldText(null, clock)).toBe("The Renter is not emailed about this one");
  });

  it("uses the plan's words for an email held by the weekly limit", () => {
    expect(renterToldText({ state: "held_week", sentAt: null }, clock)).toBe(
      "Email to the Renter held: three already sent this week",
    );
  });
});

describe("sending a notice", () => {
  const TODAY = "2026-11-16";

  it("leaves a notice a run began sending to that run for ten minutes", () => {
    const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
    expect(isNoticeBeingSent(null, NOW)).toBe(false);
    expect(isNoticeBeingSent(minutesAgo(1), NOW)).toBe(true);
    expect(isNoticeBeingSent(minutesAgo(9), NOW)).toBe(true);
    expect(isNoticeBeingSent(minutesAgo(10), NOW)).toBe(false);
  });

  it("waits 15 minutes before a direct debit's end is told on its own", () => {
    const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
    expect(isMandateEndSettled(minutesAgo(14), NOW)).toBe(false);
    expect(isMandateEndSettled(minutesAgo(15), NOW)).toBe(true);
    // A clock that reads earlier than the notice never counts as settled.
    expect(isMandateEndSettled(new Date(NOW.getTime() + 60_000), NOW)).toBe(false);
  });

  it("tells the Renter whether a debit will be tried again, and nothing when none is listed", () => {
    expect(renterNextTryText(0, null, TODAY)).toBeNull();
    expect(renterNextTryText(1, null, TODAY)).toBe(
      "We will not try this debit again automatically.",
    );
    expect(renterNextTryText(2, null, TODAY)).toBe(
      "We will not try these debits again automatically.",
    );
    expect(renterNextTryText(1, "2026-11-19", TODAY)).toBe(
      "We will try again on or after Thu 19 Nov.",
    );
  });

  it("keeps a reason about the account holder out of the business's email", () => {
    expect(emailedFailureReason("recipient_deceased", "bank")).toBe(REASON_ON_RENTAL_PAGE_TEXT);
    // A reason not known says only that: nothing private in it.
    expect(emailedFailureReason("something_new", "bank")).toBe("The bank did not pay it");
    expect(emailedFailureReason(null, null)).toBe("The payment failed and no reason was given");
    expect(emailedFailureReason("refer_to_customer", "bank")).toContain(
      "The Renter's bank did not pay it",
    );
    expect(emailedFailureReason("charge_exceeds_source_limit", "stripe_refused")).toContain(
      "Over your Stripe direct-debit limit",
    );
  });
});
