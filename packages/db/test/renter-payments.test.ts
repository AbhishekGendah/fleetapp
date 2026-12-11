import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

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
const RESTRICT_VIOLATION = "23001";
const UNIQUE_VIOLATION = "23505";
const BOND_CENTS = 500_00;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

/** A made-up Stripe ID of a given kind, unique to this run. */
function stripeId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

/**
 * A Renter's direct debit and payments through Stripe (slice 4): only
 * Stripe's IDs, one active direct debit per Renter, a payment whose status
 * only moves forward and whose bond entry matches it, all kept to its
 * business (rule 1) and away from the admin app (rule 5).
 */
describe("Renter payments", () => {
  let web: TestConnection;
  let admin: TestConnection;
  let superuser: TestConnection;
  let operatorAId: string;
  let operatorBId: string;
  let renterId: string;
  let rentalId: string;
  let linkId: string;

  function addMandate(values: Partial<typeof schema.paymentMandates.$inferInsert> = {}) {
    return withTenant(web.db, operatorAId, (tx) =>
      tx
        .insert(schema.paymentMandates)
        .values({
          operatorId: operatorAId,
          renterId,
          method: "becs_debit",
          status: "active",
          stripeSetupIntentId: stripeId("seti"),
          stripePaymentMethodId: stripeId("pm"),
          stripeMandateId: stripeId("mandate"),
          setUpAt: new Date(),
          ...values,
        })
        .returning({ id: schema.paymentMandates.id }),
    );
  }

  async function addPayment(values: Partial<typeof schema.payments.$inferInsert> = {}) {
    const [payment] = await withTenant(web.db, operatorAId, (tx) =>
      tx
        .insert(schema.payments)
        .values({
          operatorId: operatorAId,
          renterId,
          rentalId,
          purpose: "bond",
          method: "card",
          amountCents: BOND_CENTS,
          status: "pending",
          stripeCheckoutSessionId: stripeId("cs_test"),
          stripePaymentIntentId: stripeId("pi"),
          ...values,
        })
        .returning({ id: schema.payments.id }),
    );
    return payment!.id;
  }

  function setPaymentStatus(
    paymentId: string,
    status: "pending" | "succeeded" | "failed" | "refunded",
  ) {
    return withTenant(web.db, operatorAId, (tx) =>
      tx
        .update(schema.payments)
        .set({ status, settledAt: status === "pending" ? null : new Date() })
        .where(eq(schema.payments.id, paymentId)),
    );
  }

  function addBondFromPayment(paymentId: string, amountCents = BOND_CENTS) {
    return withTenant(web.db, operatorAId, (tx) =>
      tx.insert(schema.bondMovements).values({
        operatorId: operatorAId,
        rentalId,
        kind: "received",
        amountCents,
        method: "card",
        occurredOn: "2026-12-01",
        paymentId,
      }),
    );
  }

  beforeAll(async () => {
    web = connectAs(inject("webRoleUrl"));
    admin = connectAs(inject("adminRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    ({ operatorAId, operatorBId } = await seedTwoOperators(admin.db));
    renterId = await addTestRenter(web.db, operatorAId);
    const vehicleId = await addTestCar(web.db, operatorAId);
    const [rental] = await withTenant(web.db, operatorAId, (tx) =>
      tx
        .insert(schema.rentals)
        .values(
          testRentalRow(
            { operatorId: operatorAId, renterId, vehicleId },
            {
              plannedStart: new Date("2026-11-01T01:00:00Z"),
              plannedEnd: new Date("2026-11-20T01:00:00Z"),
            },
          ),
        )
        .returning({ id: schema.rentals.id }),
    );
    rentalId = rental!.id;
    const [user] = await admin.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.operatorId, operatorAId));
    const [link] = await withTenant(web.db, operatorAId, (tx) =>
      tx
        .insert(schema.renterLinks)
        .values({
          operatorId: operatorAId,
          renterId,
          rentalId,
          purpose: "set_up_payments",
          tokenHash: randomUUID(),
          sentToEmail: "sam@example.test",
          expiresAt: new Date(Date.now() + ONE_DAY_MS),
          createdByUserId: user!.id,
        })
        .returning({ id: schema.renterLinks.id }),
    );
    linkId = link!.id;
  });

  afterAll(async () => {
    await Promise.all([web.close(), admin.close(), superuser.close()]);
  });

  it("keeps one Stripe customer per Renter, by Stripe's ID shape, never changed", async () => {
    const add = (stripeCustomerId: string) =>
      withTenant(web.db, operatorAId, (tx) =>
        tx
          .insert(schema.renterStripeCustomers)
          .values({ operatorId: operatorAId, renterId, stripeCustomerId }),
      );
    await add(stripeId("cus"));
    const codes = [
      await postgresErrorCodeOf(add(stripeId("cus"))),
      await postgresErrorCodeOf(add("a bank account")),
      await postgresErrorCodeOf(
        withTenant(web.db, operatorAId, (tx) =>
          tx.update(schema.renterStripeCustomers).set({ stripeCustomerId: stripeId("cus") }),
        ),
      ),
    ];
    expect(codes).toEqual([
      UNIQUE_VIOLATION,
      CHECK_VIOLATION,
      POSTGRES_ERROR_CODES.insufficientPrivilege,
    ]);
  });

  it("keeps one active direct debit per Renter, BECS only, ended ones with their reason", async () => {
    await addMandate();
    const codes = [
      await postgresErrorCodeOf(addMandate()),
      await postgresErrorCodeOf(addMandate({ status: "waiting", method: "card" })),
      await postgresErrorCodeOf(addMandate({ status: "inactive" })),
      await postgresErrorCodeOf(addMandate({ status: "waiting", stripeMandateId: "1234 5678" })),
    ];
    expect(codes).toEqual([UNIQUE_VIOLATION, CHECK_VIOLATION, CHECK_VIOLATION, CHECK_VIOLATION]);
    expect(
      await postgresErrorCodeOf(
        addMandate({ status: "inactive", endReason: "replaced", endedAt: new Date() }),
      ),
    ).toBeUndefined();
  });

  it("moves a payment's status only forward, and never changes its amount", async () => {
    const paymentId = await addPayment();
    const codes = [
      await postgresErrorCodeOf(setPaymentStatus(paymentId, "refunded")),
      await postgresErrorCodeOf(setPaymentStatus(paymentId, "succeeded")),
      await postgresErrorCodeOf(setPaymentStatus(paymentId, "pending")),
      await postgresErrorCodeOf(setPaymentStatus(paymentId, "refunded")),
      await postgresErrorCodeOf(
        withTenant(web.db, operatorAId, (tx) =>
          tx
            .update(schema.payments)
            .set({ amountCents: 1 })
            .where(eq(schema.payments.id, paymentId)),
        ),
      ),
      await postgresErrorCodeOf(
        superuser.db.delete(schema.payments).where(eq(schema.payments.id, paymentId)),
      ),
    ];
    expect(codes).toEqual([
      CHECK_VIOLATION,
      undefined,
      CHECK_VIOLATION,
      undefined,
      POSTGRES_ERROR_CODES.insufficientPrivilege,
      POSTGRES_ERROR_CODES.restrictViolation,
    ]);
  });

  it("puts a payment on the bond once, only once it succeeded, for its exact amount", async () => {
    const pending = await addPayment();
    expect(await postgresErrorCodeOf(addBondFromPayment(pending))).toBe(CHECK_VIOLATION);
    await setPaymentStatus(pending, "succeeded");
    const codes = [
      await postgresErrorCodeOf(addBondFromPayment(pending, BOND_CENTS - 1)),
      await postgresErrorCodeOf(addBondFromPayment(pending)),
      await postgresErrorCodeOf(addBondFromPayment(pending)),
    ];
    expect(codes).toEqual([CHECK_VIOLATION, undefined, UNIQUE_VIOLATION]);
  });

  it("keeps it all to its business, and away from the admin app", async () => {
    await addPayment();
    const seenByB = await withTenant(web.db, operatorBId, async (tx) => [
      ...(await tx.select().from(schema.payments)),
      ...(await tx.select().from(schema.paymentMandates)),
      ...(await tx.select().from(schema.renterStripeCustomers)),
    ]);
    const codes = [
      await postgresErrorCodeOf(admin.db.select().from(schema.payments)),
      await postgresErrorCodeOf(admin.db.select().from(schema.paymentMandates)),
      await postgresErrorCodeOf(admin.db.select().from(schema.renterStripeCustomers)),
      // Operator B cannot put a payment on Operator A's rental.
      await postgresErrorCodeOf(
        withTenant(web.db, operatorBId, (tx) =>
          tx.insert(schema.payments).values({
            operatorId: operatorAId,
            renterId,
            rentalId,
            purpose: "bond",
            method: "card",
            amountCents: 1,
            status: "pending",
            stripeCheckoutSessionId: stripeId("cs_test"),
            stripePaymentIntentId: stripeId("pi"),
          }),
        ),
      ),
    ];
    expect(seenByB).toEqual([]);
    expect(codes).toEqual(Array(4).fill(POSTGRES_ERROR_CODES.insufficientPrivilege));
  });

  function openCheckout(values: Partial<typeof schema.stripeCheckouts.$inferInsert> = {}) {
    return withTenant(web.db, operatorAId, (tx) =>
      tx
        .insert(schema.stripeCheckouts)
        .values({
          operatorId: operatorAId,
          rentalId,
          linkId,
          purpose: "bond",
          amountCents: BOND_CENTS,
          stripeCheckoutSessionId: stripeId("cs_test"),
          url: "https://checkout.stripe.test/pay",
          expiresAt: new Date(Date.now() + ONE_HOUR_MS),
          ...values,
        })
        .returning({ id: schema.stripeCheckouts.id }),
    );
  }

  it("keeps one open Stripe bond page per rental, moving only from open (review KS-1)", async () => {
    const [first] = await openCheckout();
    const codes = [
      await postgresErrorCodeOf(openCheckout()),
      await postgresErrorCodeOf(openCheckout({ purpose: "direct_debit", amountCents: null })),
      await postgresErrorCodeOf(openCheckout({ purpose: "direct_debit" })),
    ];
    expect(codes).toEqual([UNIQUE_VIOLATION, undefined, CHECK_VIOLATION]);

    const setStatus = (status: "open" | "complete" | "expired") =>
      withTenant(web.db, operatorAId, (tx) =>
        tx
          .update(schema.stripeCheckouts)
          .set({ status })
          .where(eq(schema.stripeCheckouts.id, first!.id)),
      );
    await setStatus("expired");
    expect(await postgresErrorCodeOf(openCheckout())).toBeUndefined();
    const changes = [
      await postgresErrorCodeOf(setStatus("open")),
      await postgresErrorCodeOf(
        withTenant(web.db, operatorAId, (tx) =>
          tx
            .update(schema.stripeCheckouts)
            .set({ amountCents: 1 })
            .where(eq(schema.stripeCheckouts.id, first!.id)),
        ),
      ),
      await postgresErrorCodeOf(
        withTenant(web.db, operatorAId, (tx) =>
          tx.delete(schema.stripeCheckouts).where(eq(schema.stripeCheckouts.id, first!.id)),
        ),
      ),
    ];
    expect(changes).toEqual([
      CHECK_VIOLATION,
      POSTGRES_ERROR_CODES.insufficientPrivilege,
      POSTGRES_ERROR_CODES.insufficientPrivilege,
    ]);
  });

  describe("a bond page when the Stripe account is disconnected (docs/plans/bond-at-stripe-disconnect.md)", () => {
    type PageStatus = (typeof schema.stripeCheckouts.$inferSelect)["status"];

    function setPageStatus(pageId: string, status: PageStatus) {
      return withTenant(web.db, operatorAId, (tx) =>
        tx
          .update(schema.stripeCheckouts)
          .set({ status })
          .where(eq(schema.stripeCheckouts.id, pageId)),
      );
    }

    /** A new bond page of the rental, moved to a status; any page left open is expired first. */
    async function bondPage(status: PageStatus, sessionId = stripeId("cs_test")): Promise<string> {
      await superuser.db.execute(
        sql`UPDATE stripe_checkouts SET status = 'expired' WHERE status = 'open' AND rental_id = ${rentalId}`,
      );
      const [page] = await openCheckout({ stripeCheckoutSessionId: sessionId });
      if (status !== "open") {
        await setPageStatus(page!.id, status);
      }
      return page!.id;
    }

    function setDisconnected(operatorId: string, isDisconnected: boolean) {
      return superuser.db.execute(
        sql`UPDATE stripe_accounts SET disconnected_at = ${isDisconnected ? sql`now()` : sql`NULL`}
          WHERE operator_id = ${operatorId}`,
      );
    }

    async function operatorsToClose(): Promise<string[]> {
      const found = (await web.db.execute(
        sql`SELECT app.operators_with_debits_to_close() AS id`,
      )) as unknown as { rows: { id: string }[] };
      return found.rows.map((row) => row.id);
    }

    beforeAll(async () => {
      for (const operatorId of [operatorAId, operatorBId]) {
        await superuser.db.execute(
          sql`INSERT INTO stripe_accounts (operator_id, stripe_account_id, is_live, becs_debit_payments)
              VALUES (${operatorId}, ${stripeId("acct")}, false, 'active')`,
        );
      }
    });

    afterAll(async () => {
      await setDisconnected(operatorAId, false);
      await setDisconnected(operatorBId, false);
    });

    it("is never closed as disconnected while the account is connected", async () => {
      const open = await bondPage("open");
      const finished = await bondPage("complete");
      expect([
        await postgresErrorCodeOf(setPageStatus(open, "disconnected")),
        await postgresErrorCodeOf(setPageStatus(finished, "disconnected")),
      ]).toEqual([CHECK_VIOLATION, CHECK_VIOLATION]);
      expect(await operatorsToClose()).not.toContain(operatorAId);
    });

    it("is closed only when it is a bond page not settled, and never moves again", async () => {
      const paidSessionId = stripeId("cs_test");
      const pages = {
        finishedAndPaid: await bondPage("complete", paidSessionId),
        expired: await bondPage("expired"),
        finished: await bondPage("complete"),
        open: await bondPage("open"),
      };
      const [directDebit] = await openCheckout({ purpose: "direct_debit", amountCents: null });
      // No payment of A's is waiting, so only its pages can name it.
      await superuser.db.execute(
        sql`UPDATE payments SET status = 'failed', settled_at = now()
          WHERE status = 'pending' AND rental_id = ${rentalId}`,
      );
      await setDisconnected(operatorAId, true);
      await setDisconnected(operatorBId, true);

      // Named for closing: A has pages not settled; B, as disconnected, has nothing waiting.
      expect(await operatorsToClose()).toContain(operatorAId);
      expect(await operatorsToClose()).not.toContain(operatorBId);
      await addPayment({ stripeCheckoutSessionId: paidSessionId });

      expect([
        await postgresErrorCodeOf(setPageStatus(pages.finishedAndPaid, "disconnected")),
        await postgresErrorCodeOf(setPageStatus(pages.expired, "disconnected")),
        await postgresErrorCodeOf(setPageStatus(directDebit!.id, "disconnected")),
        await postgresErrorCodeOf(setPageStatus(pages.finished, "disconnected")),
        await postgresErrorCodeOf(setPageStatus(pages.open, "disconnected")),
      ]).toEqual([CHECK_VIOLATION, CHECK_VIOLATION, CHECK_VIOLATION, undefined, undefined]);
      expect([
        await postgresErrorCodeOf(setPageStatus(pages.open, "open")),
        await postgresErrorCodeOf(setPageStatus(pages.open, "complete")),
        await postgresErrorCodeOf(setPageStatus(pages.finished, "expired")),
      ]).toEqual([CHECK_VIOLATION, CHECK_VIOLATION, CHECK_VIOLATION]);
      // Operator B cannot close Operator A's page (rule 1): it changes nothing.
      const stillOpen = await bondPage("open");
      await withTenant(web.db, operatorBId, (tx) =>
        tx
          .update(schema.stripeCheckouts)
          .set({ status: "disconnected" })
          .where(eq(schema.stripeCheckouts.id, stillOpen)),
      );
      const [page] = await withTenant(web.db, operatorAId, (tx) =>
        tx
          .select({ status: schema.stripeCheckouts.status })
          .from(schema.stripeCheckouts)
          .where(eq(schema.stripeCheckouts.id, stillOpen)),
      );
      expect(page!.status).toBe("open");
    });

    /** Leaves nothing of Operator A's waiting: its account disconnected, bond pages settled, payments ended. */
    async function nothingOfAWaiting(): Promise<void> {
      // Set here, not left over from the test before: each test stands alone (review B-5c).
      await setDisconnected(operatorAId, true);
      // Only the direct-debit page is left open: nothing of the bond's is waiting.
      await superuser.db.execute(
        sql`UPDATE stripe_checkouts SET status = 'expired'
          WHERE status = 'open' AND purpose = 'bond' AND rental_id = ${rentalId}`,
      );
      await superuser.db.execute(
        sql`UPDATE stripe_checkouts SET status = 'disconnected'
          WHERE status = 'complete' AND purpose = 'bond' AND rental_id = ${rentalId}
            AND stripe_checkout_session_id NOT IN (
              SELECT stripe_checkout_session_id FROM payments
              WHERE stripe_checkout_session_id IS NOT NULL)`,
      );
      await superuser.db.execute(
        sql`UPDATE payments SET status = 'failed', settled_at = now()
          WHERE status = 'pending' AND rental_id = ${rentalId}`,
      );
    }

    it("names a business with only a bond payment still clearing", async () => {
      await nothingOfAWaiting();
      expect(await operatorsToClose()).not.toContain(operatorAId);
      await addPayment({ method: "becs_debit" });
      expect(await operatorsToClose()).toContain(operatorAId);
    });

    it("names a business with only a finished bond page, until its payment is recorded (review B-5b)", async () => {
      await nothingOfAWaiting();
      const sessionId = stripeId("cs_test");
      await bondPage("complete", sessionId);
      expect(await operatorsToClose()).toContain(operatorAId);
      // Its payment recorded, and already ended: the page is settled, so nothing is left to close.
      await addPayment({
        stripeCheckoutSessionId: sessionId,
        status: "succeeded",
        settledAt: new Date(),
      });
      expect(await operatorsToClose()).not.toContain(operatorAId);
    });
  });

  it("takes a refund or dispute off a Stripe bond once, never more than was paid (review A5-4)", async () => {
    const paymentId = await addPayment();
    await setPaymentStatus(paymentId, "succeeded");
    await addBondFromPayment(paymentId);
    const takeBack = (stripeObjectId: string | null, amountCents: number) =>
      withTenant(web.db, operatorAId, (tx) =>
        tx.insert(schema.bondMovements).values({
          operatorId: operatorAId,
          rentalId,
          kind: "refunded",
          amountCents,
          method: "card",
          occurredOn: "2026-12-02",
          paymentId,
          stripeObjectId,
          stripeObjectKind: stripeObjectId ? "refund" : null,
        }),
      );
    const refundId = stripeId("re");
    const codes = [
      await postgresErrorCodeOf(takeBack(refundId, 100_00)),
      await postgresErrorCodeOf(takeBack(refundId, 100_00)),
      await postgresErrorCodeOf(takeBack(stripeId("re"), BOND_CENTS + 1)),
      await postgresErrorCodeOf(takeBack(null, 100_00)),
      await postgresErrorCodeOf(takeBack("not a Stripe ID", 100_00)),
    ];
    expect(codes).toEqual([
      undefined,
      UNIQUE_VIOLATION,
      CHECK_VIOLATION,
      CHECK_VIOLATION,
      CHECK_VIOLATION,
    ]);
  });

  it("lets only the 'tell Stripe' note on a Renter's Stripe customer change (review A5-6)", async () => {
    const changeCustomer = (change: Partial<typeof schema.renterStripeCustomers.$inferInsert>) =>
      withTenant(web.db, operatorAId, (tx) =>
        tx
          .update(schema.renterStripeCustomers)
          .set(change)
          .where(eq(schema.renterStripeCustomers.renterId, renterId))
          .returning({ needsUpdate: schema.renterStripeCustomers.needsUpdate }),
      );
    expect(await changeCustomer({ needsUpdate: true })).toEqual([{ needsUpdate: true }]);
    expect(await postgresErrorCodeOf(changeCustomer({ createdAt: new Date() }))).toBe(
      POSTGRES_ERROR_CODES.insufficientPrivilege,
    );
    const viaOwner = await postgresErrorCodeOf(
      superuser.db
        .update(schema.renterStripeCustomers)
        .set({ stripeCustomerId: stripeId("cus") })
        .where(eq(schema.renterStripeCustomers.renterId, renterId)),
    );
    expect(viaOwner).toBe(RESTRICT_VIOLATION);
  });

  it("keeps Stripe pages and link counts to their business, and away from the admin app", async () => {
    await withTenant(web.db, operatorAId, (tx) =>
      tx.insert(schema.renterLinkAttempts).values({
        operatorId: operatorAId,
        linkId,
        action: "stripePages",
        hourStartsAt: new Date("2026-11-04T01:00:00Z"),
      }),
    );
    const seenByB = await withTenant(web.db, operatorBId, async (tx) => [
      ...(await tx.select().from(schema.stripeCheckouts)),
      ...(await tx.select().from(schema.renterLinkAttempts)),
    ]);
    const codes = [
      await postgresErrorCodeOf(admin.db.select().from(schema.stripeCheckouts)),
      await postgresErrorCodeOf(admin.db.select().from(schema.renterLinkAttempts)),
      await postgresErrorCodeOf(
        withTenant(web.db, operatorAId, (tx) =>
          tx.insert(schema.renterLinkAttempts).values({
            operatorId: operatorAId,
            linkId,
            action: "anything",
            hourStartsAt: new Date("2026-11-04T02:00:00Z"),
          }),
        ),
      ),
    ];
    expect(seenByB).toEqual([]);
    expect(codes).toEqual([
      POSTGRES_ERROR_CODES.insufficientPrivilege,
      POSTGRES_ERROR_CODES.insufficientPrivilege,
      CHECK_VIOLATION,
    ]);
  });
});
