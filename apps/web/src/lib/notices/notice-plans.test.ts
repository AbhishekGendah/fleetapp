import { describe, expect, it } from "vitest";

import { businessNoticeVerdict } from "./business-notices";
import type { WaitingFailureNotice, WaitingMandateEndNotice } from "./notice-queries";
import {
  planRenterNotices,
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
    ...rest,
    payment: {
      id: `payment-${id}`,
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
    isCovered: false,
    ...changes,
  };
}

function facts(changes: Partial<RenterNoticeFacts>): RenterNoticeFacts {
  return {
    now: NOW,
    failures: [],
    mandateEnds: [],
    party: { renterEmail: "riley@example.test", isRenterArchived: false, isPaused: false },
    hasDirectDebitNow: false,
    sentAts: [],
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

  it("covers a direct debit end a failed debit already tells, and withdraws one replaced", () => {
    expect(
      settledOf(planRenterNotices(facts({ mandateEnds: [mandateEnd("m", { isCovered: true })] }))),
    ).toEqual({ covered: ["m"] });
    expect(
      settledOf(
        planRenterNotices(
          facts({ mandateEnds: [mandateEnd("m", { isCovered: true })], hasDirectDebitNow: true }),
        ),
      ),
    ).toEqual({ withdrawn: ["m"] });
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

  it("covers, withdraws or waits on a direct debit's end as the Renter's does", () => {
    expect(businessNoticeVerdict(mandateEnd("m"), none)).toBe("send");
    expect(businessNoticeVerdict(mandateEnd("m", { isCovered: true }), none)).toBe("covered");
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
