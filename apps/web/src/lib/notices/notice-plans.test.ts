import { describe, expect, it } from "vitest";

import { businessNoticeVerdict } from "./business-notices";
import type { WaitingFailureNotice, WaitingMandateEndNotice } from "./notice-queries";
import type { DebitRetryRow } from "../debits/debit-retry-records";
import {
  planRenterNotices,
  renterNextTryOf,
  type RenterFailureNotice,
  type RenterNoticeFacts,
} from "./renter-notices";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const NOW = new Date("2026-12-14T02:00:00Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

function failure(
  id: string,
  changes: Partial<Omit<RenterFailureNotice, "payment">> & {
    payment?: Partial<WaitingFailureNotice["payment"]>;
  } = {},
): RenterFailureNotice {
  const { payment, ...rest } = changes;
  return {
    kind: "failure",
    id,
    rentalId: "rental-1",
    createdAt: ago(60 * MINUTE_MS),
    lastTriedAt: null,
    isStillOwing: true,
    // The failure the notice tells is the payment's own, unless a test says it has changed since.
    failureCode: payment?.failureCode ?? "refer_to_customer",
    ...rest,
    payment: {
      id: `payment-${id}`,
      mandateId: "mandate-1",
      purpose: "scheduled_debit",
      method: "becs_debit",
      amountCents: 350_00,
      status: "failed",
      failureCode: "refer_to_customer",
      failureSource: "bank",
      ...payment,
    },
  };
}

function mandateEnd(
  id: string,
  changes: Partial<WaitingMandateEndNotice> = {},
): WaitingMandateEndNotice {
  return {
    kind: "mandate_end",
    id,
    rentalId: "rental-1",
    renterId: "renter-1",
    mandateId: `mandate-${id}`,
    createdAt: ago(60 * MINUTE_MS),
    lastTriedAt: null,
    covering: null,
    isAboutAccountHolder: false,
    ...changes,
  };
}

function facts(changes: Partial<RenterNoticeFacts>): RenterNoticeFacts {
  return {
    now: NOW,
    failures: [],
    mandateEnds: [],
    party: { renterEmail: "riley@example.test", isRenterArchived: false, isPaused: false },
    directDebitsInHand: [],
    sentAts: [],
    isEmailHour: true,
    canBusinessBeReached: true,
    ...changes,
  };
}

const settledOf = (plan: ReturnType<typeof planRenterNotices>) =>
  Object.fromEntries(
    plan.settled.map(({ state, notices }) => [state, notices.map((notice) => notice.id)]),
  );
const sendingOf = (plan: ReturnType<typeof planRenterNotices>) => [
  ...plan.toSend.failures.map((notice) => notice.id),
  ...plan.toSend.mandateEnds.map((notice) => notice.id),
];

describe("what becomes of a rental's waiting Renter notices", () => {
  it("sends failures and a settled direct debit end together", () => {
    const plan = planRenterNotices(
      facts({ failures: [failure("a"), failure("b")], mandateEnds: [mandateEnd("m")] }),
    );
    expect(sendingOf(plan)).toEqual(["a", "b", "m"]);
    expect(plan.settled).toEqual([]);
  });

  it("withdraws a failure that no longer stands or has nothing left owing", () => {
    const plan = planRenterNotices(
      facts({
        failures: [
          failure("found", { payment: { status: "succeeded" } }),
          failure("paid", { isStillOwing: false }),
          failure("stands"),
        ],
      }),
    );
    expect(settledOf(plan)).toEqual({ withdrawn: ["found", "paid"] });
    expect(sendingOf(plan)).toEqual(["stands"]);
  });

  it("withdraws a failure whose payment has failed again for another reason since", () => {
    const plan = planRenterNotices(
      facts({
        failures: [
          failure("stale", { failureCode: "not_sent", payment: { failureCode: "account_closed" } }),
        ],
      }),
    );
    expect(settledOf(plan)).toEqual({ withdrawn: ["stale"] });
  });

  it("covers a direct debit end only by a failed debit's notice that was sent", () => {
    expect(
      settledOf(planRenterNotices(facts({ mandateEnds: [mandateEnd("m", { covering: "sent" })] }))),
    ).toEqual({ covered: ["m"] });
    // No such notice, or one withdrawn, held or given up: the Renter is told of the end itself.
    expect(sendingOf(planRenterNotices(facts({ mandateEnds: [mandateEnd("m")] })))).toEqual(["m"]);
  });

  it("withdraws a direct debit end once the Renter has another, or when it is about the account holder", () => {
    expect(
      settledOf(
        planRenterNotices(
          facts({
            mandateEnds: [mandateEnd("m", { covering: "sent" })],
            directDebitsInHand: ["mandate-new"],
          }),
        ),
      ),
    ).toEqual({ withdrawn: ["m"] });
    expect(
      settledOf(
        planRenterNotices(
          facts({ mandateEnds: [mandateEnd("m", { isAboutAccountHolder: true })] }),
        ),
      ),
    ).toEqual({ withdrawn: ["m"] });
  });

  describe("with the failed debit that ended the direct debit still waiting", () => {
    const ending = { payment: { failureCode: "account_closed", mandateId: "mandate-m" } };
    const justEnded = mandateEnd("m", { covering: "waiting", createdAt: ago(MINUTE_MS) });

    it("sends the two as one email, without waiting for the end's news to settle", () => {
      const plan = planRenterNotices(
        facts({ failures: [failure("a", ending)], mandateEnds: [justEnded] }),
      );
      expect(sendingOf(plan)).toEqual(["a", "m"]);
      expect(plan.settled).toEqual([]);
    });

    it("waits while that notice is another run's, or another rental's", () => {
      const beingSent = failure("a", { ...ending, lastTriedAt: ago(MINUTE_MS) });
      expect(planRenterNotices(facts({ failures: [beingSent], mandateEnds: [justEnded] }))).toEqual(
        { settled: [], toSend: { failures: [], mandateEnds: [] } },
      );
      expect(planRenterNotices(facts({ mandateEnds: [justEnded] }))).toEqual({
        settled: [],
        toSend: { failures: [], mandateEnds: [] },
      });
    });

    it("tells the end by itself when that notice comes to nothing", () => {
      const paid = failure("a", { ...ending, isStillOwing: false });
      const settledEnd = mandateEnd("m", { covering: "waiting" });
      const plan = planRenterNotices(facts({ failures: [paid], mandateEnds: [settledEnd] }));
      expect(settledOf(plan)).toEqual({ withdrawn: ["a"] });
      expect(sendingOf(plan)).toEqual(["m"]);
    });

    it("never rides with a failed bond payment, which is under no direct debit", () => {
      const bond = failure("a", { payment: { ...ending.payment, purpose: "bond" } });
      const plan = planRenterNotices(facts({ failures: [bond], mandateEnds: [justEnded] }));
      expect(sendingOf(plan)).toEqual(["a"]);
    });
  });

  it("leaves a direct debit end waiting until its news has settled", () => {
    const plan = planRenterNotices(
      facts({ mandateEnds: [mandateEnd("m", { createdAt: ago(5 * MINUTE_MS) })] }),
    );
    expect(plan).toEqual({ settled: [], toSend: { failures: [], mandateEnds: [] } });
  });

  it("leaves a notice another run is sending alone, whatever else is true of it", () => {
    const plan = planRenterNotices(
      facts({
        failures: [failure("a", { lastTriedAt: ago(2 * MINUTE_MS), isStillOwing: false })],
        party: { renterEmail: null, isRenterArchived: false, isPaused: true },
      }),
    );
    expect(plan).toEqual({ settled: [], toSend: { failures: [], mandateEnds: [] } });
  });

  it("decides everything outside the hours a Renter may be emailed, and sends nothing", () => {
    const night = { isEmailHour: false };
    // Would be sent: left waiting for the morning, with the limits judged then.
    expect(
      planRenterNotices(
        facts({
          ...night,
          failures: [failure("a")],
          sentAts: [1, 2, 3].map((days) => ago(days * DAY_MS)),
        }),
      ),
    ).toEqual({ settled: [], toSend: { failures: [], mandateEnds: [] } });
    // Never to be sent: settled at once, so the business is not told "will be emailed".
    expect(
      settledOf(
        planRenterNotices(
          facts({
            ...night,
            failures: [failure("a"), failure("paid", { isStillOwing: false })],
            party: { renterEmail: null, isRenterArchived: false, isPaused: false },
          }),
        ),
      ),
    ).toEqual({ no_address: ["a"], withdrawn: ["paid"] });
  });

  it("holds an email that would give the Renter nobody to answer to", () => {
    const plan = planRenterNotices(
      facts({
        failures: [failure("a")],
        mandateEnds: [mandateEnd("m")],
        canBusinessBeReached: false,
      }),
    );
    expect(settledOf(plan)).toEqual({ no_contact: ["a", "m"] });
    expect(sendingOf(plan)).toEqual([]);
  });

  it("gives up after three days, holds while paused, and says when there is no address", () => {
    const old = failure("old", { createdAt: ago(3 * DAY_MS) });
    expect(settledOf(planRenterNotices(facts({ failures: [old, failure("new")] })))).toEqual({
      gave_up: ["old"],
    });
    expect(
      settledOf(
        planRenterNotices(
          facts({
            failures: [failure("a")],
            party: { renterEmail: null, isRenterArchived: false, isPaused: true },
          }),
        ),
      ),
    ).toEqual({ held_paused: ["a"] });
    expect(
      settledOf(
        planRenterNotices(
          facts({
            failures: [failure("a")],
            party: { renterEmail: null, isRenterArchived: false, isPaused: false },
          }),
        ),
      ),
    ).toEqual({ no_address: ["a"] });
  });

  it("holds what would be sent once the Renter has had the most emails allowed", () => {
    const week = planRenterNotices(
      facts({
        failures: [failure("a"), failure("paid", { isStillOwing: false })],
        mandateEnds: [mandateEnd("m")],
        sentAts: [1, 2, 3].map((days) => ago(days * DAY_MS)),
      }),
    );
    // Only what would have gone is held: a notice with nothing to tell is withdrawn as ever.
    expect(settledOf(week)).toEqual({ withdrawn: ["paid"], held_week: ["a", "m"] });
    expect(sendingOf(week)).toEqual([]);
    const month = planRenterNotices(
      facts({
        failures: [failure("a")],
        sentAts: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17].map((days) => ago(days * DAY_MS)),
      }),
    );
    expect(settledOf(month)).toEqual({ held_month: ["a"] });
  });
});

describe("what becomes of the business's own waiting notice", () => {
  const none = { now: NOW, rentersWithDirectDebit: new Set<string>() };

  it("sends a failure that stands, whatever is owing, and withdraws one that no longer does", () => {
    expect(businessNoticeVerdict(failure("a", { isStillOwing: false }), none)).toBe("send");
    expect(businessNoticeVerdict(failure("a", { payment: { status: "pending" } }), none)).toBe(
      "withdrawn",
    );
  });

  it("withdraws a notice of a reason the payment no longer has: the new reason has its own", () => {
    const stale = failure("a", {
      failureCode: "not_sent",
      payment: { failureCode: "refer_to_customer" },
    });
    expect(businessNoticeVerdict(stale, none)).toBe("withdrawn");
  });

  it("covers, withdraws or waits on a direct debit's end as the Renter's does", () => {
    expect(businessNoticeVerdict(mandateEnd("m"), none)).toBe("send");
    // The business's failure notice is never held: one waiting or sent tells of the end.
    expect(businessNoticeVerdict(mandateEnd("m", { covering: "waiting" }), none)).toBe("covered");
    expect(businessNoticeVerdict(mandateEnd("m", { covering: "sent" }), none)).toBe("covered");
    expect(businessNoticeVerdict(mandateEnd("m", { createdAt: ago(5 * MINUTE_MS) }), none)).toBe(
      "wait",
    );
    expect(
      businessNoticeVerdict(mandateEnd("m"), {
        now: NOW,
        rentersWithDirectDebit: new Set(["renter-1"]),
      }),
    ).toBe("withdrawn");
  });

  it("gives up after three days and leaves a notice being sent alone", () => {
    expect(businessNoticeVerdict(failure("a", { createdAt: ago(3 * DAY_MS) }), none)).toBe(
      "gave_up",
    );
    expect(businessNoticeVerdict(failure("a", { lastTriedAt: ago(MINUTE_MS) }), none)).toBe("wait");
  });
});

describe("what a Renter is told of a second try", () => {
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
  const RENT = { description: "Rent, week from Mon 7 Dec", isOneOff: false };
  const CLEANING = { description: "Interior cleaning", isOneOff: true };
  const clock = (today = MONDAY, noticeDays = 3) => ({ today, noticeDays });
  const DAYS = "on or after Thu 17 Dec 2026, and will not start a new try after Thu 24 Dec 2026";
  const NO_TRY = { text: "We will not try this debit again automatically.", toldRetryId: null };

  it("gives the day and the last day, and names the try as told", () => {
    expect(renterNextTryOf(BOOKED, [RENT], clock())).toEqual({
      text: `We will try again ${DAYS}.`,
      toldRetryId: "retry-1",
    });
  });

  it("carries a one-off charge when the email goes at least the notice days before the day", () => {
    expect(renterNextTryOf(BOOKED, [RENT, CLEANING], clock()).text).toBe(
      `We will try again ${DAYS}.`,
    );
  });

  it("names a one-off charge as left out when the email goes too late, or the rental's notice is longer", () => {
    const leftOut = `We will try again ${DAYS}, but not for this debit's part of: Interior cleaning. We will not try that part again automatically.`;
    expect(renterNextTryOf(BOOKED, [RENT, CLEANING], clock("2026-12-15"))).toEqual({
      text: leftOut,
      toldRetryId: "retry-1",
    });
    expect(renterNextTryOf(BOOKED, [RENT, CLEANING], clock(MONDAY, 7)).text).toBe(leftOut);
  });

  it("promises no try for a debit of one-off charges only that would all be left out", () => {
    expect(renterNextTryOf(BOOKED, [CLEANING], clock("2026-12-15"))).toEqual(NO_TRY);
    // In time, the charge's own debit is tried again.
    expect(renterNextTryOf(BOOKED, [CLEANING], clock()).toldRetryId).toBe("retry-1");
  });

  it("promises none when no second try is booked, it is a re-send, it has ended or its days have passed", () => {
    expect(renterNextTryOf(null, [RENT], clock())).toEqual(NO_TRY);
    expect(renterNextTryOf({ ...BOOKED, kind: "resend" }, [RENT], clock())).toEqual(NO_TRY);
    expect(
      renterNextTryOf({ ...BOOKED, state: "stopped", reason: "no_direct_debit" }, [RENT], clock()),
    ).toEqual(NO_TRY);
    expect(renterNextTryOf(BOOKED, [RENT], clock("2026-12-25"))).toEqual(NO_TRY);
  });

  it("says a try already made was made, never that there will be none (review finding C2)", () => {
    const made: DebitRetryRow = {
      ...BOOKED,
      state: "made",
      madePaymentId: "payment-2",
      endedOn: "2026-12-17",
    };
    expect(renterNextTryOf(made, [RENT, CLEANING], clock("2026-12-17"))).toEqual({
      text: "We tried this debit again on Thu 17 Dec 2026. Anything of it that try did not take will not be tried again automatically.",
      toldRetryId: null,
    });
  });

  it("says the try needs a new direct debit when the same email says theirs has ended", () => {
    expect(renterNextTryOf(BOOKED, [RENT], { ...clock(), needsNewDirectDebit: true }).text).toBe(
      `We will try again ${DAYS}, if you have set up a new direct debit by then.`,
    );
  });

  it("gives no day for a try the rental is no longer open for: the night will not make it", () => {
    expect(renterNextTryOf(BOOKED, [RENT], { ...clock(), isRentalClosedForIt: true })).toEqual(
      NO_TRY,
    );
  });
});
