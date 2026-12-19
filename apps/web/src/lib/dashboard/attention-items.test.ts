import { debitFailureText, debitNextStepText, NEW_DIRECT_DEBIT_TEXT } from "@fleetapp/core";
import { describe, expect, it } from "vitest";

import { attentionList, attentionSearchText, type AttentionInput } from "./attention-items";
import type { CarPaperworkDue } from "./fleet-overview";
import type { OverdueRental } from "./overdue-rentals";

const TIME_ZONE = "Australia/Sydney";
const TODAY = "2026-11-06";
const WARNING_DAYS = 30;

const none = { total: 0, items: [] };

function input(changes: Partial<AttentionInput>): AttentionInput {
  return {
    window: { today: TODAY },
    overduePayments: none,
    overLimit: null,
    directDebitsEnded: none,
    rentals: [],
    notReady: [],
    paperworkDue: none,
    workshopLate: none,
    licencesDue: none,
    reviewsWaiting: none,
    openDamage: none,
    bondsToRefund: none,
    vehicleWarningDays: WARNING_DAYS,
    ...changes,
  };
}

function rental(
  id: string,
  moment: AttentionInput["rentals"][number]["moment"],
  times: { start: string; end?: string },
): AttentionInput["rentals"][number] {
  return {
    id,
    moment,
    plannedStart: new Date(times.start),
    plannedEnd: times.end ? new Date(times.end) : null,
    renterId: `renter-${id}`,
    renterFullName: `Renter ${id}`,
    vehicleId: `car-${id}`,
    rego: `REGO${id}`,
  };
}

function car(id: string, changes: Partial<CarPaperworkDue>): CarPaperworkDue {
  return {
    id,
    rego: `CAR${id}`,
    make: "Toyota",
    model: "Corolla",
    isRegoOnDirectDebit: false,
    regoExpiresOn: "2027-06-01",
    insuranceEndsOn: "2027-06-01",
    isInsuredToday: true,
    isRegisteredToday: true,
    ...changes,
  };
}

/** A failed debit with no second try or re-send booked after it, and not itself a second try. */
const NO_TRY_BOOKED = { retry: null, wasSecondTry: false, isPaused: false } as const;

function overdueRental(id: string, overdue: OverdueRental["overdue"]): OverdueRental {
  return {
    rentalId: id,
    renterId: `renter-${id}`,
    renterFullName: `Renter ${id}`,
    vehicleId: `car-${id}`,
    rego: `REGO${id}`,
    overdue,
    failedDebit: null,
  };
}

const keysOf = (changes: Partial<AttentionInput>) =>
  attentionList(input(changes), TIME_ZONE).items.map((item) => item.key);

describe("the Needs attention list", () => {
  it("puts red before amber before blue, whatever has waited longest", () => {
    const keys = keysOf({
      reviewsWaiting: {
        total: 1,
        items: [{ id: "r1", fullName: "Riley Chen", sentAt: new Date("2026-01-01T00:00:00Z") }],
      },
      openDamage: {
        total: 1,
        items: [
          {
            id: "d1",
            vehicleId: "car-d1",
            rego: "DENT1",
            description: "Dent on bonnet",
            foundOn: "2026-02-01",
            claimStatus: null,
          },
        ],
      },
      rentals: [
        rental("1", "overdue", { start: "2026-10-01T00:00:00Z", end: "2026-11-05T00:00:00Z" }),
      ],
    });
    expect(keys).toEqual([
      "overdue_return-1",
      "damage_open-d1",
      "details_to_review-r1-1767225600000",
    ]);
  });

  it("puts money overdue first of all, longest late first, even before a car with no rego", () => {
    const keys = keysOf({
      overduePayments: {
        total: 2,
        items: [
          overdueRental("o2", { overdueCents: 100_00, daysLate: 3, oldestDueOn: "2026-11-03" }),
          overdueRental("o1", { overdueCents: 450_00, daysLate: 9, oldestDueOn: "2026-10-28" }),
        ],
      },
      rentals: [
        rental("late", "overdue", { start: "2026-09-01T00:00:00Z", end: "2026-10-01T00:00:00Z" }),
      ],
      paperworkDue: {
        total: 1,
        items: [car("x", { regoExpiresOn: null, isRegisteredToday: false })],
      },
    });

    expect(keys).toEqual([
      "overdue_payment-o1",
      "overdue_payment-o2",
      "paperwork-x",
      "overdue_return-late",
    ]);
  });

  it("says how much is overdue and how late, and opens the rental's Money tab", () => {
    const [item] = attentionList(
      input({
        overduePayments: {
          total: 1,
          items: [
            overdueRental("o1", { overdueCents: 450_00, daysLate: 9, oldestDueOn: "2026-10-28" }),
          ],
        },
      }),
      TIME_ZONE,
    ).items;

    expect(item).toMatchObject({
      kind: "overdue_payment",
      urgency: "red",
      label: "Overdue",
      who: { text: "Renter o1", href: "/renters/renter-o1" },
      fix: { text: "$450.00 overdue", href: "/rentals/o1?tab=money" },
      more: ["9 days late", { text: "REGOo1", href: "/cars/car-o1" }],
    });
    expect(attentionSearchText(item!)).toContain("$450.00 overdue · 9 days late");
  });

  it("says why the debit for overdue money failed and what happens next", () => {
    const overdue = overdueRental("o1", {
      overdueCents: 450_00,
      daysLate: 9,
      oldestDueOn: "2026-10-28",
    });
    const [item] = attentionList(
      input({
        overduePayments: {
          total: 1,
          items: [
            {
              ...overdue,
              failedDebit: {
                ...NO_TRY_BOOKED,
                failureCode: "account_closed",
                failureSource: "bank",
              },
            },
          ],
        },
      }),
      TIME_ZONE,
    ).items;

    expect(item?.more).toEqual([
      "9 days late",
      debitFailureText("account_closed", "bank"),
      debitNextStepText({ ...NO_TRY_BOOKED, failureCode: "account_closed" }, TODAY),
      { text: "REGOo1", href: "/cars/car-o1" },
    ]);
    expect(item?.more).toContain(NEW_DIRECT_DEBIT_TEXT);
  });

  it("gives the day of a second try booked for the overdue money", () => {
    const overdue = overdueRental("o1", {
      overdueCents: 350_00,
      daysLate: 2,
      oldestDueOn: "2026-11-02",
    });
    const retry = {
      kind: "second_try",
      state: "booked",
      reason: null,
      dueOn: "2026-11-09",
      endedOn: null,
    } as const;
    const [item] = attentionList(
      input({
        overduePayments: {
          total: 1,
          items: [
            {
              ...overdue,
              failedDebit: {
                failureCode: "refer_to_customer",
                failureSource: "bank",
                retry,
                wasSecondTry: false,
                isPaused: false,
              },
            },
          ],
        },
      }),
      TIME_ZONE,
    ).items;
    expect(item?.more).toContain("We'll try again on or after Mon 9 Nov");
  });

  it("shows one line for debits refused over the Stripe limit, opening payment settings", () => {
    const list = attentionList(
      input({ overLimit: { count: 2, since: new Date("2026-11-04T01:00:00Z") } }),
      TIME_ZONE,
    );

    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({
      key: "stripe_limit",
      kind: "stripe_limit",
      urgency: "red",
      label: "Refused",
      who: { text: "Stripe direct-debit limit", href: "/settings/payments" },
      fix: { text: "2 debits refused: over your Stripe limit", href: "/settings/payments" },
      more: ["Ask Stripe to raise it"],
      waitingSince: "2026-11-04T12:00",
    });
  });

  it("shows a Renter whose direct debit ended, opening the rental to ask for a new one", () => {
    const list = attentionList(
      input({
        directDebitsEnded: {
          total: 1,
          items: [
            {
              renterId: "renter-e1",
              renterFullName: "Renter e1",
              rentalId: "e1",
              vehicleId: "car-e1",
              rego: "REGOe1",
              endedAt: new Date("2026-11-03T01:00:00Z"),
            },
          ],
        },
      }),
      TIME_ZONE,
    );

    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({
      key: "direct_debit_ended-renter-e1",
      kind: "direct_debit_ended",
      urgency: "red",
      label: "Ended",
      who: { text: "Renter e1", href: "/renters/renter-e1" },
      fix: { text: "Direct debit ended", href: "/rentals/e1" },
      more: [NEW_DIRECT_DEBIT_TEXT, "ended Tue 3 Nov", { text: "REGOe1", href: "/cars/car-e1" }],
    });
  });

  it("shows one line, not two, for a failed debit that ended the Renter's direct debit", () => {
    const overdue = overdueRental("o1", {
      overdueCents: 450_00,
      daysLate: 9,
      oldestDueOn: "2026-10-28",
    });
    const endedOf = (id: string) => ({
      renterId: `renter-${id}`,
      renterFullName: `Renter ${id}`,
      rentalId: id,
      vehicleId: `car-${id}`,
      rego: `REGO${id}`,
      endedAt: new Date("2026-11-03T01:00:00Z"),
    });
    const withFailure = (failureCode: string) =>
      attentionList(
        input({
          overduePayments: {
            total: 1,
            items: [
              { ...overdue, failedDebit: { ...NO_TRY_BOOKED, failureCode, failureSource: "bank" } },
            ],
          },
          directDebitsEnded: { total: 2, items: [endedOf("o1"), endedOf("e2")] },
        }),
        TIME_ZONE,
      );

    // The Overdue line already says the direct debit ended and to ask for a new one.
    const told = withFailure("account_closed");
    expect(told.items.map((item) => item.key)).toEqual([
      "overdue_payment-o1",
      "direct_debit_ended-renter-e2",
    ]);
    expect(told.total).toBe(2);
    // A failure that did not end it says nothing of the direct debit: both lines stand.
    expect(withFailure("refer_to_customer").total).toBe(3);
  });

  it("puts the longest waiting first within a colour, dates and moments together", () => {
    const keys = keysOf({
      rentals: [
        rental("late", "overdue", { start: "2026-10-01T00:00:00Z", end: "2026-11-04T00:00:00Z" }),
        rental("later", "overdue", { start: "2026-10-01T00:00:00Z", end: "2026-11-05T03:00:00Z" }),
      ],
      paperworkDue: {
        total: 2,
        items: [
          car("expired", { regoExpiresOn: "2026-11-04", isRegisteredToday: false }),
          car("none", { insuranceEndsOn: null, isInsuredToday: false }),
        ],
      },
    });
    // No insurance on file has waited longest; 4 Nov (a date) comes before 11 am on 4 Nov in Sydney.
    expect(keys).toEqual([
      "paperwork-none",
      "paperwork-expired",
      "overdue_return-late",
      "overdue_return-later",
    ]);
  });

  it("compares moments on the Operator's day, not the server's", () => {
    // 1:30 pm UTC on 4 Nov is 12:30 am on 5 Nov in Sydney: after an expiry dated 4 Nov.
    const keys = keysOf({
      rentals: [
        rental("1", "overdue", { start: "2026-10-01T00:00:00Z", end: "2026-11-04T13:30:00Z" }),
      ],
      paperworkDue: {
        total: 1,
        items: [car("expired", { insuranceEndsOn: "2026-11-04", isInsuredToday: false })],
      },
    });
    expect(keys).toEqual(["paperwork-expired", "overdue_return-1"]);

    const [overdue] = attentionList(
      input({
        rentals: [
          rental("1", "overdue", { start: "2026-10-01T00:00:00Z", end: "2026-11-04T13:30:00Z" }),
        ],
      }),
      TIME_ZONE,
    ).items;
    expect(overdue?.fix.text).toBe("Due back Thu 5 Nov, 12:30 am");
    expect(overdue?.more).toEqual(["1 day late", { text: "REGO1", href: "/cars/car-1" }]);
  });

  it("counts every kind in the total, beyond the few loaded", () => {
    const list = attentionList(
      input({
        paperworkDue: { total: 12, items: [car("1", { regoExpiresOn: "2026-11-20" })] },
        overduePayments: {
          total: 7,
          items: [
            overdueRental("o1", { overdueCents: 100_00, daysLate: 3, oldestDueOn: "2026-11-03" }),
          ],
        },
        bondsToRefund: {
          total: 3,
          items: [
            {
              rentalId: "b1",
              renterId: "renter-b1",
              vehicleId: "car-b1",
              rego: "BOND1",
              renterName: "Sam Patel",
              heldCents: 500_00,
              cancelledAt: new Date("2026-11-03T01:00:00Z"),
            },
          ],
        },
        rentals: [
          rental("1", "overdue", { start: "2026-10-01T00:00:00Z", end: "2026-11-05T00:00:00Z" }),
          rental("2", "pickup_today", { start: "2026-11-06T05:00:00Z" }),
        ],
      }),
      TIME_ZONE,
    );
    // The pickup today is ready, so it needs nothing.
    expect(list.total).toBe(12 + 7 + 3 + 1);
    expect(list.items).toHaveLength(4);
    const bond = list.items.find((item) => item.kind === "bond_to_refund");
    expect(bond).toMatchObject({
      label: "To refund",
      who: { text: "Sam Patel", href: "/renters/renter-b1" },
      fix: { text: "$500.00 bond to refund", href: "/rentals/b1" },
      more: ["cancelled Tue 3 Nov", { text: "BOND1", href: "/cars/car-b1" }],
    });
  });

  it("makes a handover today that is not ready red, and one later this week amber", () => {
    const list = attentionList(
      input({
        rentals: [
          rental("today", "pickup_today", { start: "2026-11-06T05:00:00Z" }),
          rental("later", "starting_this_week", { start: "2026-11-08T05:00:00Z" }),
          rental("late", "late_pickup", { start: "2026-11-05T23:00:00Z" }),
        ],
        notReady: ["today", "later", "late"].map((rentalId) => ({
          rentalId,
          blockers: [
            { code: "contract_unsigned" as const },
            {
              code: "bond_short" as const,
              level: "handover" as const,
              owingCents: 250_00,
              onItsWayCents: 0,
            },
          ],
        })),
      }),
      TIME_ZONE,
    );
    expect(list.items.map((item) => [item.key, item.urgency, item.label])).toEqual([
      ["late_pickup-late", "red", "Late"],
      ["not_ready-today", "red", "Not ready"],
      ["not_ready-later", "amber", "Not ready"],
    ]);
    expect(list.items[1]?.fix.text).toBe("Contract not signed, bond owing $250.00");
    expect(list.items[1]?.more[0]).toBe("Handover today, 4:00 pm");
    expect(list.items[0]?.fix.text).toBe("Handover was due today, 10:00 am");
  });

  it("says a pickup waits on a car still out late, rather than just to check the rental", () => {
    const list = attentionList(
      input({
        rentals: [rental("next", "starting_this_week", { start: "2026-11-08T05:00:00Z" })],
        notReady: [
          {
            rentalId: "next",
            blockers: [{ code: "car_still_out" as const, level: "handover" as const }],
          },
        ],
      }),
      TIME_ZONE,
    );
    expect(list.items[0]?.fix.text).toBe("Car still out");
  });

  it("labels rego and insurance missing, expired or due soon", () => {
    const labels = attentionList(
      input({
        paperworkDue: {
          total: 3,
          items: [
            car("missing", { insuranceEndsOn: null, isInsuredToday: false }),
            car("expired", { regoExpiresOn: "2026-11-01", isRegisteredToday: false }),
            car("due", { regoExpiresOn: "2026-11-12" }),
          ],
        },
      }),
      TIME_ZONE,
    ).items.map((item) => [item.who.text, item.urgency, item.label, item.fix.text]);
    expect(labels).toEqual([
      ["CARmissing", "red", "Missing", "No current insurance"],
      ["CARexpired", "red", "Expired", "Rego expired Sun 1 Nov"],
      ["CARdue", "amber", "Due soon", "Rego due Thu 12 Nov"],
    ]);
  });

  it("searches the words shown", () => {
    const [item] = attentionList(
      input({
        reviewsWaiting: {
          total: 1,
          items: [{ id: "r1", fullName: "Riley Chen", sentAt: new Date("2026-11-05T00:00:00Z") }],
        },
      }),
      TIME_ZONE,
    ).items;
    expect(item && attentionSearchText(item)).toBe(
      "Riley Chen · Sent their licence and contact details to approve · Sent Thu 5 Nov · To review",
    );
  });

  it("is empty when nothing needs attention", () => {
    expect(attentionList(input({}), TIME_ZONE)).toEqual({ items: [], total: 0 });
  });
});
