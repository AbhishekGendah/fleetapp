import { describe, expect, it } from "vitest";

import { addWorkingDays } from "./calendar-dates";
import {
  DEBIT_FAILURE_RULES,
  debitFailureGroup,
  KNOWN_DEBIT_FAILURE_CODES,
} from "./debit-failures";
import {
  DEBIT_RETRY_KINDS,
  DEBIT_RETRY_REASONS,
  DEBIT_RETRY_STATES,
  isRentalOpenForRetry,
  isRetryLapsed,
  isRetryNoticedInTime,
  resumeDebitsText,
  retryGateOn,
  retryLastDay,
  retryLeftOutText,
  retryNextStepText,
  retryResultOf,
  retryStateOn,
  retryToBook,
  secondTryDayOf,
  type FailedDebitToRetry,
  type RetryNight,
  type RetryPartTonight,
  type RetryStanding,
} from "./debit-retries";
import { operatorSettingsSchema } from "./settings";

const BOUNCED = "refer_to_customer";
/** Monday 14 Dec 2026. */
const MONDAY = "2026-12-14";
const THREE_DAYS = { recordedOn: MONDAY, secondTryWorkingDays: 3 };

describe("working days", () => {
  it("counts Monday to Friday only, across a weekend and a year end", () => {
    expect(addWorkingDays(MONDAY, 3)).toBe("2026-12-17");
    // Wednesday + 3: Thursday, Friday, Monday.
    expect(addWorkingDays("2026-12-16", 3)).toBe("2026-12-21");
    // Friday + 1 is the Monday; Wednesday 30 Dec + 3 crosses the year.
    expect(addWorkingDays("2026-12-18", 1)).toBe("2026-12-21");
    expect(addWorkingDays("2026-12-30", 3)).toBe("2027-01-04");
  });

  it("starts counting on the Monday from a Saturday or a Sunday", () => {
    expect(addWorkingDays("2026-12-19", 1)).toBe("2026-12-21");
    expect(addWorkingDays("2026-12-20", 3)).toBe("2026-12-23");
  });

  it("knows no public holidays: Christmas Day is a working day like any Friday", () => {
    expect(addWorkingDays("2026-12-24", 1)).toBe("2026-12-25");
  });
});

describe("what is booked when a debit fails", () => {
  const failed = (changes: Partial<FailedDebitToRetry> = {}): FailedDebitToRetry => ({
    purpose: "scheduled_debit",
    failureCode: BOUNCED,
    isNotSentFinal: false,
    partTryKinds: ["first"],
    isLatestTry: true,
    ...changes,
  });

  it("books a second try the rental's working days after the day the failure was recorded", () => {
    expect(retryToBook(failed(), THREE_DAYS)).toEqual({ kind: "second_try", dueOn: "2026-12-17" });
    expect(retryToBook(failed({ purpose: "one_off_debit" }), THREE_DAYS)).toEqual({
      kind: "second_try",
      dueOn: "2026-12-17",
    });
    expect(
      retryToBook(failed(), { recordedOn: "2026-12-18", secondTryWorkingDays: 5 })?.dueOn,
    ).toBe("2026-12-25");
  });

  it("books none when the rental's setting is 0", () => {
    expect(retryToBook(failed(), { ...THREE_DAYS, secondTryWorkingDays: 0 })).toBeNull();
  });

  it("books a second try only for a code the whose-failure table allows one after", () => {
    for (const code of [...KNOWN_DEBIT_FAILURE_CODES, "something_new", null]) {
      const allows = DEBIT_FAILURE_RULES[debitFailureGroup(code)].nextTry === "second_try";
      const booked = retryToBook(failed({ failureCode: code, isNotSentFinal: true }), THREE_DAYS);
      expect(booked?.kind === "second_try", String(code)).toBe(allows);
    }
    // Today that is the one code.
    expect(
      KNOWN_DEBIT_FAILURE_CODES.filter(
        (code) => DEBIT_FAILURE_RULES[debitFailureGroup(code)].nextTry === "second_try",
      ),
    ).toEqual([BOUNCED]);
  });

  it("never books a third try, or one after a try the business asked for", () => {
    expect(retryToBook(failed({ partTryKinds: ["second_try"] }), THREE_DAYS)).toBeNull();
    expect(retryToBook(failed({ partTryKinds: ["first", "second_try"] }), THREE_DAYS)).toBeNull();
    expect(retryToBook(failed({ partTryKinds: ["by_business"] }), THREE_DAYS)).toBeNull();
  });

  it("books a second try after a re-send the bank then did not pay", () => {
    expect(retryToBook(failed({ partTryKinds: ["resend"] }), THREE_DAYS)?.kind).toBe("second_try");
  });

  it("never books for a bond payment, a debit with no parts, or one already tried again", () => {
    expect(retryToBook(failed({ purpose: "bond" }), THREE_DAYS)).toBeNull();
    expect(retryToBook(failed({ partTryKinds: [] }), THREE_DAYS)).toBeNull();
    expect(retryToBook(failed({ isLatestTry: false }), THREE_DAYS)).toBeNull();
  });

  it("books a re-send the same night, only once not sent is final and only after a first try", () => {
    const notSent = failed({ failureCode: "not_sent", isNotSentFinal: true });
    expect(retryToBook(notSent, THREE_DAYS)).toEqual({ kind: "resend", dueOn: MONDAY });
    // Whatever the second-try setting: a re-send is ours, never the Renter's.
    expect(retryToBook(notSent, { ...THREE_DAYS, secondTryWorkingDays: 0 })?.kind).toBe("resend");
    expect(retryToBook({ ...notSent, isNotSentFinal: false }, THREE_DAYS)).toBeNull();
    expect(retryToBook({ ...notSent, partTryKinds: ["second_try"] }, THREE_DAYS)).toBeNull();
    expect(retryToBook({ ...notSent, partTryKinds: ["resend"] }, THREE_DAYS)).toBeNull();
  });
});

describe("which rentals a booked try is made on", () => {
  const rental = (status: "booked" | "active" | "returned" | "closed" | "cancelled") =>
    ({ status, rentModel: "blocks", isLongTerm: true }) as const;
  const WEEKLY = "scheduled_debit";

  it("makes a second try while the car is out or back, never once the rental is closed or cancelled", () => {
    const open = (status: Parameters<typeof rental>[0]) =>
      isRentalOpenForRetry({ kind: "second_try", purpose: WEEKLY }, rental(status));
    expect(["active", "returned"].map((status) => open(status as "active"))).toEqual([true, true]);
    expect(["booked", "closed", "cancelled"].map((status) => open(status as "closed"))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("makes a re-send only where its first try could still be made", () => {
    const open = (purpose: "scheduled_debit" | "one_off_debit", status: "active" | "returned") =>
      isRentalOpenForRetry({ kind: "resend", purpose }, rental(status));
    expect(open(WEEKLY, "active")).toBe(true);
    // A week's debit is only made while the car is out; a charge's own debit also once it is back.
    expect(open(WEEKLY, "returned")).toBe(false);
    expect(open("one_off_debit", "returned")).toBe(true);
  });
});

describe("when a booked try is made", () => {
  const DUE = "2026-12-17";
  const night = (changes: Partial<RetryNight> = {}): RetryNight => ({
    today: DUE,
    isStillFailedAsBooked: true,
    canBusinessDebit: true,
    isPaused: false,
    isRentalOpen: true,
    hasDirectDebit: true,
    ...changes,
  });
  const gate = (changes: Partial<RetryNight> = {}) => retryGateOn({ dueOn: DUE }, night(changes));

  it("is sized on its day and for 7 days after, never before", () => {
    expect(gate({ today: "2026-12-16" })).toEqual({ step: "wait", reason: "not_due" });
    expect(gate()).toEqual({ step: "size" });
    expect(gate({ today: retryLastDay(DUE) })).toEqual({ step: "size" });
    expect(retryLastDay(DUE)).toBe("2026-12-24");
  });

  it("lapses the day after its last day, and never fires late", () => {
    expect(isRetryLapsed(DUE, "2026-12-24")).toBe(false);
    expect(isRetryLapsed(DUE, "2026-12-25")).toBe(true);
    expect(gate({ today: "2026-12-25" })).toEqual({
      step: "end",
      state: "lapsed",
      reason: "not_made",
    });
  });

  it("waits while the business cannot debit, the rental is paused or it is closed", () => {
    expect(gate({ canBusinessDebit: false })).toEqual({
      step: "wait",
      reason: "business_cannot_debit",
    });
    expect(gate({ isPaused: true })).toEqual({ step: "wait", reason: "paused" });
    expect(gate({ isRentalOpen: false })).toEqual({ step: "wait", reason: "rental_closed" });
  });

  it("lapses with what was holding it as the reason", () => {
    const late = { today: "2026-12-25" };
    expect(gate({ ...late, isPaused: true })).toMatchObject({ state: "lapsed", reason: "paused" });
    expect(gate({ ...late, canBusinessDebit: false, isPaused: true })).toMatchObject({
      state: "lapsed",
      reason: "business_cannot_debit",
    });
    expect(gate({ ...late, hasDirectDebit: false })).toMatchObject({
      state: "lapsed",
      reason: "no_direct_debit",
    });
  });

  it("is stopped at once with no working direct debit, but not while something else holds it", () => {
    expect(gate({ hasDirectDebit: false })).toEqual({
      step: "end",
      state: "stopped",
      reason: "no_direct_debit",
    });
    expect(gate({ hasDirectDebit: false, isPaused: true })).toEqual({
      step: "wait",
      reason: "paused",
    });
  });

  it("is stopped when the failed debit is no longer the failure it was booked on, even before its day", () => {
    expect(gate({ isStillFailedAsBooked: false, today: "2026-12-15" })).toEqual({
      step: "end",
      state: "stopped",
      reason: "superseded",
    });
  });
});

describe("what comes of a booked try's parts", () => {
  const carried = (outcome: RetryPartTonight["outcome"]): RetryPartTonight => ({
    leftOutFor: null,
    outcome,
  });
  const TAKEN = { kind: "taken", cents: 250_00 } as const;
  const PAID = { kind: "left_out", reason: "nothing_owing" } as const;
  const WAITS = { kind: "waits" } as const;

  it("is made when any part it may carry takes something", () => {
    expect(retryResultOf([carried(TAKEN), carried(PAID)])).toEqual({ step: "make" });
    expect(retryResultOf([carried(TAKEN), { leftOutFor: "no_notice", outcome: TAKEN }])).toEqual({
      step: "make",
    });
  });

  it("ends as nothing owing only when nothing is, under Stripe's 50c included", () => {
    expect(retryResultOf([carried(PAID)])).toEqual({
      step: "end",
      state: "nothing_owing",
      reason: null,
    });
    expect(retryResultOf([carried({ kind: "left_out", reason: "under_minimum" })])).toMatchObject({
      state: "nothing_owing",
    });
    expect(retryResultOf([])).toMatchObject({ state: "nothing_owing" });
    expect(
      retryResultOf([carried(PAID), { leftOutFor: "no_notice", outcome: PAID }]),
    ).toMatchObject({ state: "nothing_owing" });
  });

  it("waits while money on its way holds a part it may carry", () => {
    expect(retryResultOf([carried(WAITS), carried(PAID)])).toEqual({
      step: "wait",
      reason: "money_on_its_way",
    });
  });

  it("names a part still owing that it may not carry as the reason it ended", () => {
    expect(retryResultOf([{ leftOutFor: "no_notice", outcome: TAKEN }])).toEqual({
      step: "end",
      state: "stopped",
      reason: "no_notice",
    });
    expect(retryResultOf([carried(PAID), { leftOutFor: "out_of_window", outcome: WAITS }])).toEqual(
      { step: "end", state: "lapsed", reason: "out_of_window" },
    );
  });
});

describe("a one-off charge's notice of the second try", () => {
  const DUE = "2026-12-17";

  it("needs the Renter's email at least the notice days before the day", () => {
    expect(isRetryNoticedInTime({ toldOn: MONDAY, noticeDays: 3, dueOn: DUE })).toBe(true);
    expect(isRetryNoticedInTime({ toldOn: "2026-12-15", noticeDays: 3, dueOn: DUE })).toBe(false);
    expect(isRetryNoticedInTime({ toldOn: MONDAY, noticeDays: 7, dueOn: DUE })).toBe(false);
  });

  it("is not given without an email, and never on under 3 days", () => {
    expect(isRetryNoticedInTime({ toldOn: null, noticeDays: 3, dueOn: DUE })).toBe(false);
    expect(isRetryNoticedInTime({ toldOn: "2026-12-16", noticeDays: 0, dueOn: DUE })).toBe(false);
  });
});

describe("how a booked try reads", () => {
  const TODAY = MONDAY;
  const retry = (changes: Partial<RetryStanding> = {}): RetryStanding => ({
    kind: "second_try",
    state: "booked",
    reason: null,
    dueOn: "2026-12-17",
    endedOn: null,
    ...changes,
  });

  it("reads one whose days passed as lapsed, though it is still recorded as booked", () => {
    expect(retryStateOn(retry(), "2026-12-24")).toBe("booked");
    expect(retryStateOn(retry(), "2026-12-25")).toBe("lapsed");
    expect(retryNextStepText(retry(), "2026-12-25")).toBe(
      "The second try was not made: it could not be made within 7 days of its day",
    );
    expect(secondTryDayOf(retry(), "2026-12-25")).toBeNull();
  });

  it("gives the day of a second try still to come, never of a re-send or one that ended", () => {
    expect(secondTryDayOf(retry(), TODAY)).toBe("2026-12-17");
    expect(secondTryDayOf(retry({ kind: "resend" }), TODAY)).toBeNull();
    expect(secondTryDayOf(retry({ state: "made" }), TODAY)).toBeNull();
    expect(secondTryDayOf(null, TODAY)).toBeNull();
  });

  it("has plain words for every kind, state and reason, and never a code", () => {
    for (const kind of DEBIT_RETRY_KINDS) {
      for (const state of DEBIT_RETRY_STATES) {
        for (const reason of [...DEBIT_RETRY_REASONS, null]) {
          const text = retryNextStepText(retry({ kind, state, reason }), TODAY);
          expect(text.length, `${kind} ${state} ${reason}`).toBeGreaterThan(10);
          expect(text, `${kind} ${state} ${reason}`).not.toMatch(/_|undefined|null/);
        }
      }
    }
  });

  it("says a booked try waits while debits are paused, and by when they must be resumed", () => {
    expect(retryNextStepText(retry(), TODAY, true)).toBe(
      "A second try is booked, but automatic debits are paused: it is made only if they are resumed by Thu 24 Dec",
    );
    expect(retryNextStepText(retry({ kind: "resend", dueOn: TODAY }), TODAY, true)).toBe(
      "It is to be sent again, but automatic debits are paused: it is sent only if they are resumed by Mon 21 Dec",
    );
    // Only while it is still booked: what became of it reads the same paused or not.
    expect(retryNextStepText(retry({ state: "made", endedOn: "2026-12-17" }), TODAY, true)).toBe(
      "Tried again on Thu 17 Dec",
    );
  });

  it("says why one was not made", () => {
    expect(retryNextStepText(retry({ state: "stopped", reason: "no_direct_debit" }), TODAY)).toBe(
      "The second try was not made: the Renter has no working direct debit. Ask the Renter for a new one",
    );
    expect(
      retryNextStepText(retry({ kind: "resend", state: "lapsed", reason: "paused" }), TODAY),
    ).toBe("Not sent again: automatic debits were paused for this rental");
    expect(retryNextStepText(retry({ state: "nothing_owing" }), TODAY)).toBe(
      "No second try was needed: it was paid another way",
    );
  });
});

describe("a charge left out of a try that was made", () => {
  it("is named, with what to do, and nothing is said when none was left", () => {
    expect(retryLeftOutText("second_try", ["Cleaning · 2 Dec 2026"])).toBe(
      "Left out of the second try: Cleaning · 2 Dec 2026. Collect it another way",
    );
    expect(retryLeftOutText("resend", ["Toll", "Cleaning"])).toBe(
      "Left out of the debit sent again: Toll; Cleaning. Collect it another way",
    );
    expect(retryLeftOutText("second_try", [])).toBeNull();
  });
});

describe("what resuming automatic debits will do", () => {
  const booked: RetryStanding = {
    kind: "second_try",
    state: "booked",
    reason: null,
    dueOn: "2026-12-17",
    endedOn: null,
  };

  it("says a try still booked inside its days will then be made", () => {
    expect(resumeDebitsText([booked], MONDAY)).toMatch(
      /stay owing, to collect another way\. A failed debit's second try \(or a debit to be sent again\) is still booked: it will be made at the next nightly run\.$/,
    );
    expect(resumeDebitsText([booked, booked], MONDAY)).toContain(
      "2 failed debits have a second try (or a debit to be sent again) still booked: they will be made",
    );
  });

  it("says nothing of one that has ended or whose days have passed", () => {
    const plain = resumeDebitsText([], MONDAY);
    expect(plain).toMatch(/to collect another way\.$/);
    expect(resumeDebitsText([{ ...booked, state: "lapsed", reason: "paused" }], MONDAY)).toBe(
      plain,
    );
    expect(resumeDebitsText([booked], "2026-12-25")).toBe(plain);
  });
});

describe("the second-try setting", () => {
  it("starts at 3 working days, for a business and for a rental made before it existed", () => {
    expect(operatorSettingsSchema.parse({}).secondTryWorkingDays).toBe(3);
  });

  it("takes 0 to 5 whole days", () => {
    const parse = (days: number) =>
      operatorSettingsSchema.safeParse({ secondTryWorkingDays: days }).success;
    expect([0, 5].map(parse)).toEqual([true, true]);
    expect([-1, 6, 1.5].map(parse)).toEqual([false, false, false]);
  });
});
