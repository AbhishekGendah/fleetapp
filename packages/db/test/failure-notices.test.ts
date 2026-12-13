import { randomUUID } from "node:crypto";

import { FAILURE_NOTICE_WORDING_VERSION, RENTER_ONLY_NOTICE_STATES } from "@fleetapp/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { AnyTransaction } from "../src/client";
import * as schema from "../src/schema";
import { withTenant } from "../src/tenant-context";
import {
  addTestCar,
  addTestRenter,
  connectAs,
  POSTGRES_ERROR_CODES,
  postgresErrorCodeOf,
  seedTwoOperators,
  testRentalRow,
  type TestConnection,
} from "./fixtures";

const CHECK_VIOLATION = "23514";
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const RENT_CENTS = 350_00;

type NoticeValues = Partial<typeof schema.debitFailureNotices.$inferInsert>;
type NoticeChange = Partial<typeof schema.debitFailureNotices.$inferSelect>;

function stripeId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

interface TestRental {
  renterId: string;
  rentalId: string;
  mandateId: string;
}

/**
 * Notices of a failed payment and of a direct debit that ended (migration
 * 0073, docs/plans/phase-4-slice-6.md step 6b): one per payment (or direct
 * debit) and reader, started waiting, settled once and never changed
 * again, never removed, and kept to their own business.
 */
describe("notices of a failed payment", () => {
  let web: TestConnection;
  let admin: TestConnection;
  let operatorAId: string;
  let operatorBId: string;
  const rentalOf: Record<string, TestRental> = {};

  const as = <Result>(operatorId: string, work: (tx: AnyTransaction) => Promise<Result>) =>
    withTenant(web.db, operatorId, work);

  async function addRental(operatorId: string): Promise<TestRental> {
    const renterId = await addTestRenter(web.db, operatorId);
    const vehicleId = await addTestCar(web.db, operatorId);
    return as(operatorId, async (tx) => {
      const [rental] = await tx
        .insert(schema.rentals)
        .values(testRentalRow({ operatorId, renterId, vehicleId }))
        .returning({ id: schema.rentals.id });
      const [mandate] = await tx
        .insert(schema.paymentMandates)
        .values({
          operatorId,
          renterId,
          method: "becs_debit",
          status: "active",
          stripeSetupIntentId: stripeId("seti"),
          stripePaymentMethodId: stripeId("pm"),
          stripeMandateId: stripeId("mandate"),
          setUpAt: new Date(),
        })
        .returning({ id: schema.paymentMandates.id });
      return { renterId, rentalId: rental!.id, mandateId: mandate!.id };
    });
  }

  let nextWeek = 0;

  /** A failed debit on the business's test rental, each call a later week. */
  async function addFailedDebit(operatorId: string): Promise<string> {
    nextWeek += 1;
    const rental = rentalOf[operatorId]!;
    const [payment] = await as(operatorId, (tx) =>
      tx
        .insert(schema.payments)
        .values({
          operatorId,
          renterId: rental.renterId,
          rentalId: rental.rentalId,
          purpose: "scheduled_debit",
          method: "becs_debit",
          amountCents: RENT_CENTS,
          status: "failed",
          failureCode: "refer_to_customer",
          failureSource: "bank",
          settledAt: new Date(),
          mandateId: rental.mandateId,
          requestedAt: new Date(),
          periodStartsAt: new Date(Date.UTC(2027, 5, 6, 1) + nextWeek * 7 * 24 * 60 * 60 * 1000),
        })
        .returning({ id: schema.payments.id }),
    );
    return payment!.id;
  }

  function noticeRow(operatorId: string, paymentId: string, values: NoticeValues = {}) {
    return {
      operatorId,
      rentalId: rentalOf[operatorId]!.rentalId,
      paymentId,
      reader: "renter" as const,
      ...values,
    };
  }

  function addNotice(operatorId: string, paymentId: string, values: NoticeValues = {}) {
    return as(operatorId, async (tx) => {
      const [notice] = await tx
        .insert(schema.debitFailureNotices)
        .values(noticeRow(operatorId, paymentId, values))
        .returning({ id: schema.debitFailureNotices.id });
      return notice!.id;
    });
  }

  function change(operatorId: string, noticeId: string, values: NoticeChange) {
    return as(operatorId, (tx) =>
      tx
        .update(schema.debitFailureNotices)
        .set(values)
        .where(eq(schema.debitFailureNotices.id, noticeId))
        .returning({ id: schema.debitFailureNotices.id }),
    );
  }

  const SENT = {
    state: "sent",
    sentAt: new Date("2026-12-14T02:00:00Z"),
    wordingVersion: FAILURE_NOTICE_WORDING_VERSION,
  } as const;

  async function waitingOperators(): Promise<string[]> {
    const result = await web.db.execute(
      sql`SELECT operator_id FROM app.operators_with_notices_waiting() AS operator_id`,
    );
    return result.rows.map((row) => String(row.operator_id));
  }

  beforeAll(async () => {
    web = connectAs(inject("webRoleUrl"));
    admin = connectAs(inject("adminRoleUrl"));
    ({ operatorAId, operatorBId } = await seedTwoOperators(admin.db));
    rentalOf[operatorAId] = await addRental(operatorAId);
    rentalOf[operatorBId] = await addRental(operatorBId);
  });

  afterAll(async () => {
    await Promise.all([web.close(), admin.close()]);
  });

  it("keeps one notice per payment and reader, so a failure told twice adds nothing", async () => {
    const paymentId = await addFailedDebit(operatorAId);
    await addNotice(operatorAId, paymentId);
    await addNotice(operatorAId, paymentId, { reader: "business" });

    expect(await postgresErrorCodeOf(addNotice(operatorAId, paymentId))).toBe(UNIQUE_VIOLATION);
    const again = await as(operatorAId, (tx) =>
      tx
        .insert(schema.debitFailureNotices)
        .values(noticeRow(operatorAId, paymentId))
        .onConflictDoNothing()
        .returning({ id: schema.debitFailureNotices.id }),
    );
    expect(again).toEqual([]);
  });

  it("keeps a notice per reason, so a debit that fails again for another reason is told again", async () => {
    const paymentId = await addFailedDebit(operatorAId);
    await addNotice(operatorAId, paymentId, { reader: "business", failureCode: "not_sent" });

    // The same reason again adds nothing; so does no reason twice (a reason not kept).
    expect(
      await postgresErrorCodeOf(
        addNotice(operatorAId, paymentId, { reader: "business", failureCode: "not_sent" }),
      ),
    ).toBe(UNIQUE_VIOLATION);
    await addNotice(operatorAId, paymentId, { reader: "business" });
    expect(
      await postgresErrorCodeOf(addNotice(operatorAId, paymentId, { reader: "business" })),
    ).toBe(UNIQUE_VIOLATION);

    // Found at Stripe after all and bounced by the bank: news again, for both readers.
    await addNotice(operatorAId, paymentId, {
      reader: "business",
      failureCode: "refer_to_customer",
    });
    await addNotice(operatorAId, paymentId, { failureCode: "refer_to_customer" });
  });

  it("starts every notice waiting and untried", async () => {
    const paymentId = await addFailedDebit(operatorAId);

    expect(await postgresErrorCodeOf(addNotice(operatorAId, paymentId, SENT))).toBe(
      CHECK_VIOLATION,
    );
    expect(await postgresErrorCodeOf(addNotice(operatorAId, paymentId, { tries: 1 }))).toBe(
      CHECK_VIOLATION,
    );
    expect(
      await postgresErrorCodeOf(addNotice(operatorAId, paymentId, { state: "held_week" })),
    ).toBe(CHECK_VIOLATION);
  });

  it("settles a notice once: sent stays sent, and is never sent a second time", async () => {
    const paymentId = await addFailedDebit(operatorAId);
    const noticeId = await addNotice(operatorAId, paymentId);
    await change(operatorAId, noticeId, { tries: 1, lastTriedAt: new Date() });
    await change(operatorAId, noticeId, SENT);

    for (const later of [
      { sentAt: new Date() },
      { state: "waiting", sentAt: null, wordingVersion: null },
      { state: "gave_up", sentAt: null, wordingVersion: null },
      { tries: 2 },
    ] as const) {
      expect(await postgresErrorCodeOf(change(operatorAId, noticeId, later))).toBe(CHECK_VIOLATION);
    }
  });

  it("keeps a held or given-up notice as it is, too", async () => {
    for (const state of [
      "held_week",
      "held_month",
      "held_paused",
      "no_address",
      "gave_up",
    ] as const) {
      const noticeId = await addNotice(operatorAId, await addFailedDebit(operatorAId));
      await change(operatorAId, noticeId, { state });

      expect(await postgresErrorCodeOf(change(operatorAId, noticeId, SENT)), state).toBe(
        CHECK_VIOLATION,
      );
    }
  });

  it("says when and in which wording a sent notice went, and only for one sent", async () => {
    const noticeId = await addNotice(operatorAId, await addFailedDebit(operatorAId));

    expect(await postgresErrorCodeOf(change(operatorAId, noticeId, { state: "sent" }))).toBe(
      CHECK_VIOLATION,
    );
    expect(await postgresErrorCodeOf(change(operatorAId, noticeId, { sentAt: SENT.sentAt }))).toBe(
      CHECK_VIOLATION,
    );
    expect(
      await postgresErrorCodeOf(
        change(operatorAId, noticeId, { state: "gave_up", wordingVersion: 1 }),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it("never holds the business's own notice, and never lowers a notice's tries", async () => {
    const paymentId = await addFailedDebit(operatorAId);
    const businessNoticeId = await addNotice(operatorAId, paymentId, { reader: "business" });
    const renterNoticeId = await addNotice(operatorAId, paymentId);
    await change(operatorAId, renterNoticeId, { tries: 2 });

    for (const state of RENTER_ONLY_NOTICE_STATES) {
      expect(
        await postgresErrorCodeOf(change(operatorAId, businessNoticeId, { state })),
        state,
      ).toBe(CHECK_VIOLATION);
    }
    expect(await postgresErrorCodeOf(change(operatorAId, renterNoticeId, { tries: 1 }))).toBe(
      CHECK_VIOLATION,
    );
  });

  it("lets the app change only where a notice stands, and never remove one", async () => {
    const paymentId = await addFailedDebit(operatorAId);
    const otherPaymentId = await addFailedDebit(operatorAId);
    const noticeId = await addNotice(operatorAId, paymentId);

    expect(
      await postgresErrorCodeOf(change(operatorAId, noticeId, { paymentId: otherPaymentId })),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
    expect(await postgresErrorCodeOf(change(operatorAId, noticeId, { reader: "business" }))).toBe(
      POSTGRES_ERROR_CODES.insufficientPrivilege,
    );
    expect(
      await postgresErrorCodeOf(
        as(operatorAId, (tx) =>
          tx.delete(schema.debitFailureNotices).where(eq(schema.debitFailureNotices.id, noticeId)),
        ),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
  });

  it("keeps one business's notices from another, and from the admin app", async () => {
    const paymentId = await addFailedDebit(operatorAId);
    const noticeId = await addNotice(operatorAId, paymentId);

    const seenByB = await as(operatorBId, (tx) =>
      tx.select({ id: schema.debitFailureNotices.id }).from(schema.debitFailureNotices),
    );
    expect(seenByB.map((row) => row.id)).not.toContain(noticeId);
    expect(await change(operatorBId, noticeId, { tries: 1 })).toEqual([]);
    // B cannot write a notice in A's name, or one of its own about A's payment.
    expect(
      await postgresErrorCodeOf(
        as(operatorBId, (tx) =>
          tx.insert(schema.debitFailureNotices).values(noticeRow(operatorAId, paymentId)),
        ),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
    expect(
      await postgresErrorCodeOf(
        as(operatorBId, (tx) =>
          tx.insert(schema.debitFailureNotices).values({
            ...noticeRow(operatorBId, paymentId),
            reader: "business",
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await postgresErrorCodeOf(
        admin.db.select({ id: schema.debitFailureNotices.id }).from(schema.debitFailureNotices),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
    expect(
      await postgresErrorCodeOf(
        admin.db.select({ id: schema.mandateEndNotices.id }).from(schema.mandateEndNotices),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
  });

  it("names for the follow-up only the businesses with a notice waiting", async () => {
    const { operatorAId: waitingId, operatorBId: settledId } = await seedTwoOperators(admin.db);
    rentalOf[waitingId] = await addRental(waitingId);
    rentalOf[settledId] = await addRental(settledId);
    await addNotice(waitingId, await addFailedDebit(waitingId));
    const settledNoticeId = await addNotice(settledId, await addFailedDebit(settledId));
    await change(settledId, settledNoticeId, SENT);

    const waiting = await waitingOperators();

    expect(waiting).toContain(waitingId);
    expect(waiting).not.toContain(settledId);
  });

  it("no longer names a business that is archived, whatever is waiting for it", async () => {
    const { operatorAId: goneId } = await seedTwoOperators(admin.db);
    rentalOf[goneId] = await addRental(goneId);
    await addNotice(goneId, await addFailedDebit(goneId));
    expect(await waitingOperators()).toContain(goneId);

    const superuser = connectAs(inject("superuserUrl"));
    try {
      await superuser.db
        .update(schema.operators)
        .set({ archivedAt: new Date() })
        .where(eq(schema.operators.id, goneId));
    } finally {
      await superuser.close();
    }

    expect(await waitingOperators()).not.toContain(goneId);
  });

  describe("of a direct debit that ended", () => {
    function mandateNoticeRow(operatorId: string, rental: TestRental) {
      return {
        operatorId,
        renterId: rental.renterId,
        rentalId: rental.rentalId,
        mandateId: rental.mandateId,
        reader: "business" as const,
      };
    }

    it("keeps one per direct debit and reader, settled once", async () => {
      const rental = await addRental(operatorAId);
      const [notice] = await as(operatorAId, (tx) =>
        tx
          .insert(schema.mandateEndNotices)
          .values(mandateNoticeRow(operatorAId, rental))
          .returning({ id: schema.mandateEndNotices.id }),
      );
      const settle = (state: "covered" | "gave_up") =>
        as(operatorAId, (tx) =>
          tx
            .update(schema.mandateEndNotices)
            .set({ state })
            .where(eq(schema.mandateEndNotices.id, notice!.id)),
        );

      expect(
        await postgresErrorCodeOf(
          as(operatorAId, (tx) =>
            tx.insert(schema.mandateEndNotices).values(mandateNoticeRow(operatorAId, rental)),
          ),
        ),
      ).toBe(UNIQUE_VIOLATION);
      await settle("covered");
      expect(await postgresErrorCodeOf(settle("gave_up"))).toBe(CHECK_VIOLATION);
    });

    it("names only a rental of the Renter whose direct debit it was", async () => {
      const rental = await addRental(operatorAId);
      const someoneElses = rentalOf[operatorAId]!;

      expect(
        await postgresErrorCodeOf(
          as(operatorAId, (tx) =>
            tx.insert(schema.mandateEndNotices).values({
              ...mandateNoticeRow(operatorAId, rental),
              rentalId: someoneElses.rentalId,
            }),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      // A direct debit of another Renter is refused by the table's own link.
      expect(
        await postgresErrorCodeOf(
          as(operatorAId, (tx) =>
            tx.insert(schema.mandateEndNotices).values({
              ...mandateNoticeRow(operatorAId, rental),
              mandateId: someoneElses.mandateId,
            }),
          ),
        ),
      ).toBe(FOREIGN_KEY_VIOLATION);
    });

    it("keeps one business's from another", async () => {
      const rental = await addRental(operatorAId);
      await as(operatorAId, (tx) =>
        tx.insert(schema.mandateEndNotices).values(mandateNoticeRow(operatorAId, rental)),
      );

      const seenByB = await as(operatorBId, (tx) =>
        tx.select({ id: schema.mandateEndNotices.id }).from(schema.mandateEndNotices),
      );
      expect(seenByB).toEqual([]);
      // Refused before the row rules are reached: B cannot even see A's rental to name it.
      expect(
        await postgresErrorCodeOf(
          as(operatorBId, (tx) =>
            tx.insert(schema.mandateEndNotices).values(mandateNoticeRow(operatorAId, rental)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      // And one in B's own name about A's direct debit is refused by the links.
      const ofB = rentalOf[operatorBId]!;
      expect(
        await postgresErrorCodeOf(
          as(operatorBId, (tx) =>
            tx.insert(schema.mandateEndNotices).values({
              ...mandateNoticeRow(operatorBId, ofB),
              mandateId: rental.mandateId,
            }),
          ),
        ),
      ).toBe(FOREIGN_KEY_VIOLATION);
    });
  });
});
