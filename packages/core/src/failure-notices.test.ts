import { describe, expect, it } from "vitest";

import { KNOWN_DEBIT_FAILURE_CODES, STRIPE_LIMIT_FAILURE_CODES } from "./debit-failures";
import type { RetryStanding } from "./debit-retries";
import {
  debitNextStepText,
  emailedFailureReason,
  failureNoticeReaders,
  hasFailureEndedDirectDebit,
  isFailureToCheck,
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
    ["2026-06-14T21:29:00Z", SYDNEY, false], // 7:29am standard time
    ["2026-06-14T21:30:00Z", SYDNEY, true], // 7:30am standard time
    ["2026-06-13T21:30:00Z", SYDNEY, false], // 7:30am on a Sunday
    ["2026-12-12T00:59:00Z", PERTH, false], // 8:59am on a Saturday
    ["2026-12-12T01:00:00Z", PERTH, true], // 9:00am on a Saturday
    ["2026-12-13T01:00:00Z", PERTH, true], // 9:00am on a Sunday
    ["2026-12-13T13:01:00Z", PERTH, false], // 9:01pm on a Sunday
    ["2026-12-11T23:30:00Z", PERTH, false], // 7:30am on a Saturday, still Friday in UTC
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

  const failed = (
    failureCode: string | null,
    retry: RetryStanding | null = null,
    wasSecondTry = false,
  ) => ({ failureCode, retry, wasSecondTry });
  const BOOKED: RetryStanding = {
    kind: "second_try",
    state: "booked",
    reason: null,
    dueOn: "2026-11-19",
    endedOn: null,
  };

  it("names the day of a second try only where one is booked", () => {
    expect(debitNextStepText(failed("refer_to_customer", BOOKED), TODAY)).toBe(
      "We'll try again on or after Thu 19 Nov",
    );
    expect(debitNextStepText(failed("refer_to_customer"), TODAY)).toBe("No automatic second try");
    expect(debitNextStepText(failed("charge_exceeds_source_limit"), TODAY)).toBe(
      "No automatic second try",
    );
  });

  it("says what became of a booked try, and that a failed second try is the last", () => {
    expect(
      debitNextStepText(
        failed("refer_to_customer", { ...BOOKED, state: "made", endedOn: "2026-11-19" }),
        TODAY,
      ),
    ).toBe("Tried again on Thu 19 Nov");
    expect(
      debitNextStepText(failed("not_sent", { ...BOOKED, kind: "resend", dueOn: TODAY }), TODAY),
    ).toBe("We'll send it again overnight, on or after Mon 16 Nov");
    expect(debitNextStepText(failed("refer_to_customer", null, true), TODAY)).toBe(
      "The second try was not paid either. No more automatic tries",
    );
  });

  it("never says the bank did not pay a second try that never reached it", () => {
    for (const code of ["not_sent", "charge_exceeds_source_limit", "stripe_disconnected", null]) {
      expect(debitNextStepText(failed(code, null, true), TODAY), String(code)).toBe(
        "This was the second try. No more automatic tries",
      );
    }
  });

  it("says a debit marked not sent is being checked, and sent again once that is certain", () => {
    expect(debitNextStepText({ ...failed("not_sent"), isNotSentOpen: true }, TODAY)).toBe(
      "We are checking whether Stripe has it. If Stripe never had it, it is sent again once",
    );
  });

  it("passes on what the screen knows of whether a booked try will be made", () => {
    expect(
      debitNextStepText(
        { ...failed("refer_to_customer", BOOKED), outlook: { hold: "paused" } },
        TODAY,
      ),
    ).toMatch(/^A second try is booked, but automatic debits are paused/);
  });

  it("asks for a new direct debit where the old one ended or its details are wrong", () => {
    for (const code of [
      "debit_not_authorized",
      "account_closed",
      "no_account",
      "invalid_routing_number",
    ]) {
      expect(debitNextStepText(failed(code), TODAY), code).toBe(
        "Ask the Renter for a new direct debit",
      );
    }
  });

  it("promises nothing where no try is booked: our own failures, or a reason not known", () => {
    for (const code of [...OWN_FAILURE_CODES, "recipient_deceased", "something_new", null]) {
      expect(debitNextStepText(failed(code), TODAY), String(code)).toBe("No automatic second try");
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
      "An email was sent to the Renter on Mon 14 Dec",
    );
  });

  it("says so when the Renter is not emailed at all", () => {
    expect(renterToldText(null, clock)).toBe("The Renter is not emailed about this one");
  });

  it("uses the plan's words for an email held by the weekly limit", () => {
    expect(renterToldText({ state: "held_week", sentAt: null }, clock)).toBe(
      "Email to the Renter held: three already sent in the last 7 days",
    );
  });
});

describe("sending a notice", () => {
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

  const DAYS = "on or after Thu 19 Nov 2026, and will not start a new try after Thu 26 Nov 2026";

  it("tells the Renter whether a debit will be tried again, with the day and the last day a try is started", () => {
    expect(renterNextTryText({ secondTryOn: null, leftOut: [] })).toBe(
      "We will not try this debit again automatically.",
    );
    // The year too: the email is the whole notice of the second try. The last day is when the
    // last try is started, never called the last day the money can leave the account.
    expect(renterNextTryText({ secondTryOn: "2026-11-19", leftOut: [] })).toBe(
      `We will try again ${DAYS}.`,
    );
  });

  it("names a charge the second try will not carry, without saying later parts of it never will be", () => {
    expect(renterNextTryText({ secondTryOn: "2026-11-19", leftOut: ["Interior cleaning"] })).toBe(
      `We will try again ${DAYS}, but not for this debit's part of: Interior cleaning. We will not try that part again automatically.`,
    );
    expect(
      renterNextTryText({ secondTryOn: "2026-11-19", leftOut: ["Interior cleaning", "Toll"] }),
    ).toBe(
      `We will try again ${DAYS}, but not for this debit's part of: Interior cleaning; Toll. We will not try those parts again automatically.`,
    );
  });

  it("says the try needs a new direct debit when the same email says theirs has ended", () => {
    expect(
      renterNextTryText({ secondTryOn: "2026-11-19", leftOut: [], needsNewDirectDebit: true }),
    ).toBe(`We will try again ${DAYS}, if you have set up a new direct debit by then.`);
  });

  it("says a debit was already tried again when the email goes after that, never that it will not be", () => {
    expect(renterNextTryText({ secondTryOn: null, leftOut: [], triedAgainOn: "2026-11-19" })).toBe(
      "We tried this debit again on Thu 19 Nov 2026. Anything of it that try did not take will not be tried again automatically.",
    );
  });

  it("keeps a reason about the account holder out of the business's email", () => {
    const debit = (failureCode: string | null) =>
      ({ purpose: "scheduled_debit", failureCode }) as const;
    expect(emailedFailureReason(debit("recipient_deceased"), "bank")).toBe(
      REASON_ON_RENTAL_PAGE_TEXT,
    );
    // A reason not known says only that: nothing private in it.
    expect(emailedFailureReason(debit("something_new"), "bank")).toBe("The bank did not pay it");
    expect(emailedFailureReason(debit(null), null)).toBe(
      "The payment failed and no reason was given",
    );
    expect(emailedFailureReason(debit("refer_to_customer"), "bank")).toContain(
      "The Renter's bank did not pay it",
    );
    expect(emailedFailureReason(debit("charge_exceeds_source_limit"), "stripe_refused")).toContain(
      "Over your Stripe direct-debit limit",
    );
  });

  it("says a direct debit ended for a debit under one, never for a bond paid on Stripe's page", () => {
    const closed = { failureCode: "account_closed" } as const;
    expect(emailedFailureReason({ purpose: "one_off_debit", ...closed }, "bank")).toBe(
      "The bank account is closed. The direct debit has ended",
    );
    expect(emailedFailureReason({ purpose: "bond", ...closed }, "bank")).toBe(
      "The bank account is closed",
    );
    expect(hasFailureEndedDirectDebit({ purpose: "scheduled_debit", ...closed })).toBe(true);
    expect(hasFailureEndedDirectDebit({ purpose: "bond", ...closed })).toBe(false);
    expect(
      hasFailureEndedDirectDebit({ purpose: "scheduled_debit", failureCode: "refer_to_customer" }),
    ).toBe(false);
  });

  it("calls a failure whose outcome is not known one to check, never not paid", () => {
    for (const code of ["stripe_disconnected", "unmatched", "cancelled_in_stripe"]) {
      expect(isFailureToCheck(code), code).toBe(true);
    }
    for (const code of ["refer_to_customer", "account_closed", "not_sent", null]) {
      expect(isFailureToCheck(code), String(code)).toBe(false);
    }
  });
});
