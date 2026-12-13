import { randomUUID } from "node:crypto";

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
const BOND_CENTS = 500_00;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

type CheckValues = Partial<typeof schema.paymentChecks.$inferInsert>;
type PaymentValues = Partial<typeof schema.payments.$inferInsert>;

function stripeId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

interface TestBusiness {
  userId: string;
  renterId: string;
  rentalId: string;
  linkId: string;
  mandateId: string;
}

/**
 * What the business said of a failed payment or a cut-off Stripe page
 * (migration 0074, docs/plans/phase-4-slice-6.md step 6b part 2): a plain
 * "Checked" once each, or the entry made by hand for a payment, of the
 * payment's own kind. Added to, never changed, and kept to its own
 * business.
 */
describe("what a business said of a failed payment", () => {
  let web: TestConnection;
  let admin: TestConnection;
  let superuser: TestConnection;
  let operatorAId: string;
  let operatorBId: string;
  const businessOf: Record<string, TestBusiness> = {};

  const as = <Result>(operatorId: string, work: (tx: AnyTransaction) => Promise<Result>) =>
    withTenant(web.db, operatorId, work);

  async function addBusiness(operatorId: string): Promise<TestBusiness> {
    const renterId = await addTestRenter(web.db, operatorId);
    const vehicleId = await addTestCar(web.db, operatorId);
    const [user] = await admin.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.operatorId, operatorId));
    return as(operatorId, async (tx) => {
      const [rental] = await tx
        .insert(schema.rentals)
        .values(testRentalRow({ operatorId, renterId, vehicleId }))
        .returning({ id: schema.rentals.id });
      const [link] = await tx
        .insert(schema.renterLinks)
        .values({
          operatorId,
          renterId,
          rentalId: rental!.id,
          purpose: "set_up_payments",
          tokenHash: randomUUID(),
          sentToEmail: "sam@example.test",
          expiresAt: new Date(Date.now() + ONE_DAY_MS),
          createdByUserId: user!.id,
        })
        .returning({ id: schema.renterLinks.id });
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
      return {
        userId: user!.id,
        renterId,
        rentalId: rental!.id,
        linkId: link!.id,
        mandateId: mandate!.id,
      };
    });
  }

  let nextWeek = 0;

  /** A debit of the business's test rental, failed unless told otherwise; each call a later week. */
  async function addPayment(operatorId: string, values: PaymentValues = {}): Promise<string> {
    nextWeek += 1;
    const business = businessOf[operatorId]!;
    const [payment] = await as(operatorId, (tx) =>
      tx
        .insert(schema.payments)
        .values({
          operatorId,
          renterId: business.renterId,
          rentalId: business.rentalId,
          purpose: "scheduled_debit",
          method: "becs_debit",
          amountCents: RENT_CENTS,
          status: "failed",
          failureCode: "stripe_disconnected",
          failureSource: "ours",
          settledAt: new Date(),
          mandateId: business.mandateId,
          requestedAt: new Date(),
          periodStartsAt: new Date(Date.UTC(2028, 5, 6, 1) + nextWeek * 7 * ONE_DAY_MS),
          ...values,
        })
        .returning({ id: schema.payments.id }),
    );
    return payment!.id;
  }

  function addBondPayment(operatorId: string): Promise<string> {
    return addPayment(operatorId, {
      purpose: "bond",
      amountCents: BOND_CENTS,
      failureSource: null,
      mandateId: null,
      requestedAt: null,
      periodStartsAt: null,
      stripeCheckoutSessionId: stripeId("cs_test"),
      stripePaymentIntentId: stripeId("pi"),
    });
  }

  /**
   * Writes an entry by hand in the transaction given and says how a check
   * names it: an entry is tied to its payment as it is entered, so each is
   * written in the check's own transaction.
   */
  type EntryWriter = (tx: AnyTransaction) => Promise<CheckValues>;

  /** A ledger line of the business's test rental: a payment entered by a person unless told otherwise. */
  function ledgerLine(
    operatorId: string,
    values: Partial<typeof schema.ledgerLines.$inferInsert> = {},
  ): EntryWriter {
    const business = businessOf[operatorId]!;
    return async (tx) => {
      const [line] = await tx
        .insert(schema.ledgerLines)
        .values({
          operatorId,
          rentalId: business.rentalId,
          kind: "payment",
          amountCents: RENT_CENTS,
          gstCents: 0,
          description: "Payment received",
          effectiveOn: "2026-12-14",
          method: "becs_debit",
          createdByUserId: business.userId,
          ...values,
        })
        .returning({ id: schema.ledgerLines.id });
      return { ledgerLineId: line!.id };
    };
  }

  function bondReceived(operatorId: string): EntryWriter {
    const business = businessOf[operatorId]!;
    return async (tx) => {
      const [movement] = await tx
        .insert(schema.bondMovements)
        .values({
          operatorId,
          rentalId: business.rentalId,
          kind: "received",
          amountCents: BOND_CENTS,
          method: "becs_debit",
          occurredOn: "2026-12-14",
          createdByUserId: business.userId,
        })
        .returning({ id: schema.bondMovements.id });
      return { bondMovementId: movement!.id };
    };
  }

  /** A bond page of the business's test rental, cut off by a disconnect unless left open. */
  async function addPage(operatorId: string, isCutOff = true): Promise<string> {
    const business = businessOf[operatorId]!;
    return as(operatorId, async (tx) => {
      const [page] = await tx
        .insert(schema.stripeCheckouts)
        .values({
          operatorId,
          rentalId: business.rentalId,
          linkId: business.linkId,
          purpose: "bond",
          amountCents: BOND_CENTS,
          stripeCheckoutSessionId: stripeId("cs_test"),
          url: "https://checkout.stripe.test/pay",
          expiresAt: new Date(Date.now() + ONE_DAY_MS),
        })
        .returning({ id: schema.stripeCheckouts.id });
      await tx
        .update(schema.stripeCheckouts)
        .set({ status: isCutOff ? "disconnected" : "expired" })
        .where(eq(schema.stripeCheckouts.id, page!.id));
      return page!.id;
    });
  }

  function checkRow(operatorId: string, values: CheckValues) {
    const business = businessOf[operatorId]!;
    return {
      operatorId,
      rentalId: business.rentalId,
      checkedByUserId: business.userId,
      ...values,
    };
  }

  /** Writes a check, after its entries by hand (if any) in the same transaction. Gives what the check named. */
  function addCheck(operatorId: string, values: CheckValues, ...entries: EntryWriter[]) {
    return as(operatorId, async (tx) => {
      let named = values;
      for (const writeEntry of entries) {
        named = { ...named, ...(await writeEntry(tx)) };
      }
      const [check] = await tx
        .insert(schema.paymentChecks)
        .values(checkRow(operatorId, named))
        .returning({ id: schema.paymentChecks.id });
      return { ...named, id: check!.id };
    });
  }

  const refusal = (operatorId: string, values: CheckValues, ...entries: EntryWriter[]) =>
    postgresErrorCodeOf(addCheck(operatorId, values, ...entries));

  beforeAll(async () => {
    web = connectAs(inject("webRoleUrl"));
    admin = connectAs(inject("adminRoleUrl"));
    ({ operatorAId, operatorBId } = await seedTwoOperators(admin.db));
    businessOf[operatorAId] = await addBusiness(operatorAId);
    businessOf[operatorBId] = await addBusiness(operatorBId);
    // A page is cut off only for a business whose Stripe account is disconnected.
    superuser = connectAs(inject("superuserUrl"));
    await superuser.db.execute(
      sql`INSERT INTO stripe_accounts (operator_id, stripe_account_id, is_live, becs_debit_payments, disconnected_at)
          VALUES (${operatorAId}, ${stripeId("acct")}, false, 'active', now())`,
    );
  });

  afterAll(async () => {
    await Promise.all([web.close(), admin.close(), superuser.close()]);
  });

  it("takes a plain Checked once for a payment and once for a cut-off page", async () => {
    const paymentId = await addPayment(operatorAId);
    const checkoutId = await addPage(operatorAId);
    await addCheck(operatorAId, { paymentId });
    await addCheck(operatorAId, { checkoutId });

    expect(await refusal(operatorAId, { paymentId })).toBe(UNIQUE_VIOLATION);
    expect(await refusal(operatorAId, { checkoutId })).toBe(UNIQUE_VIOLATION);
  });

  it("is about a payment or a page, never both and never neither", async () => {
    const paymentId = await addPayment(operatorAId);
    const checkoutId = await addPage(operatorAId);

    expect(await refusal(operatorAId, {})).toBe(CHECK_VIOLATION);
    expect(await refusal(operatorAId, { paymentId, checkoutId })).toBe(CHECK_VIOLATION);
  });

  it("checks only a payment that failed, and only a bond page cut off by a disconnect", async () => {
    const cleared = await addPayment(operatorAId, {
      status: "succeeded",
      failureCode: null,
      failureSource: null,
      stripePaymentIntentId: stripeId("pi"),
    });
    const expiredPage = await addPage(operatorAId, false);

    expect(await refusal(operatorAId, { paymentId: cleared })).toBe(CHECK_VIOLATION);
    expect(await refusal(operatorAId, { checkoutId: expiredPage })).toBe(CHECK_VIOLATION);
  });

  it("links a failed debit to a payment line entered by hand, once", async () => {
    const paymentId = await addPayment(operatorAId);
    const { ledgerLineId } = await addCheck(operatorAId, { paymentId }, ledgerLine(operatorAId));

    // The same entry never stands for a second payment.
    const other = await addPayment(operatorAId);
    expect(await refusal(operatorAId, { paymentId: other, ledgerLineId })).toBe(UNIQUE_VIOLATION);
    // A plain Checked can still be said of a payment that was recorded.
    await addCheck(operatorAId, { paymentId });
  });

  it("refuses a line Stripe's news wrote, a line that is not a payment, and a bond entry for a debit", async () => {
    const paymentId = await addPayment(operatorAId);
    const bySystem = ledgerLine(operatorAId, { createdByUserId: null });
    const refund = ledgerLine(operatorAId, {
      kind: "refund",
      amountCents: 10_00,
      description: "Money handed back",
      method: "cash",
    });

    expect(await refusal(operatorAId, { paymentId }, bySystem)).toBe(CHECK_VIOLATION);
    expect(await refusal(operatorAId, { paymentId }, refund)).toBe(CHECK_VIOLATION);
    expect(await refusal(operatorAId, { paymentId }, bondReceived(operatorAId))).toBe(
      CHECK_VIOLATION,
    );
  });

  it("links a failed bond payment to bond received by hand, never to a payment line or a page", async () => {
    const paymentId = await addBondPayment(operatorAId);
    const checkoutId = await addPage(operatorAId);
    const line = ledgerLine(operatorAId);
    const bond = bondReceived(operatorAId);

    expect(await refusal(operatorAId, { paymentId }, line)).toBe(CHECK_VIOLATION);
    expect(await refusal(operatorAId, { checkoutId }, bond)).toBe(CHECK_VIOLATION);
    expect(await refusal(operatorAId, { paymentId }, line, bond)).toBe(CHECK_VIOLATION);
    await addCheck(operatorAId, { paymentId }, bond);
  });

  // Review of step 6b part 2, finding B3: an older entry is never tied to a payment afterwards.
  it("ties an entry only as it is entered, never one written in an earlier transaction", async () => {
    const debitId = await addPayment(operatorAId);
    const bondPaymentId = await addBondPayment(operatorAId);
    const earlierLine = await as(operatorAId, ledgerLine(operatorAId));
    const earlierBond = await as(operatorAId, bondReceived(operatorAId));

    expect(await refusal(operatorAId, { paymentId: debitId, ...earlierLine })).toBe(
      CHECK_VIOLATION,
    );
    expect(await refusal(operatorAId, { paymentId: bondPaymentId, ...earlierBond })).toBe(
      CHECK_VIOLATION,
    );
  });

  // Finding B1: Stripe may still tell us such a debit was paid, and records that by itself.
  it("says nothing of a debit we have no record of sending, and takes one that failed with no code", async () => {
    const notSent = await addPayment(operatorAId, { failureCode: "not_sent" });
    const noCode = await addPayment(operatorAId, { failureCode: null, failureSource: "bank" });

    expect(await refusal(operatorAId, { paymentId: notSent }, ledgerLine(operatorAId))).toBe(
      CHECK_VIOLATION,
    );
    expect(await refusal(operatorAId, { paymentId: notSent })).toBe(CHECK_VIOLATION);
    await addCheck(operatorAId, { paymentId: noCode }, ledgerLine(operatorAId));
  });

  it("is added to, never changed or removed", async () => {
    const paymentId = await addPayment(operatorAId);
    const { id: checkId } = await addCheck(operatorAId, { paymentId });

    const codes = [
      await postgresErrorCodeOf(
        as(operatorAId, (tx) =>
          tx
            .update(schema.paymentChecks)
            .set({ createdAt: new Date() })
            .where(eq(schema.paymentChecks.id, checkId)),
        ),
      ),
      await postgresErrorCodeOf(
        as(operatorAId, (tx) =>
          tx.delete(schema.paymentChecks).where(eq(schema.paymentChecks.id, checkId)),
        ),
      ),
    ];
    expect(codes).toEqual(Array(2).fill(POSTGRES_ERROR_CODES.insufficientPrivilege));
  });

  it("keeps one business's checks from another, and from the admin app", async () => {
    const paymentId = await addPayment(operatorAId);
    const { id: checkId } = await addCheck(operatorAId, { paymentId });

    const seenByB = await as(operatorBId, (tx) =>
      tx.select({ id: schema.paymentChecks.id }).from(schema.paymentChecks),
    );
    expect(seenByB.map((row) => row.id)).not.toContain(checkId);
    // B cannot write a check in A's name, one of its own about A's payment, or one by A's person.
    const other = await addPayment(operatorAId);
    expect(
      await postgresErrorCodeOf(
        as(operatorBId, (tx) =>
          tx.insert(schema.paymentChecks).values(checkRow(operatorAId, { paymentId: other })),
        ),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
    expect(await refusal(operatorBId, { paymentId: other })).toBe(FOREIGN_KEY_VIOLATION);
    const ownPayment = await addPayment(operatorBId);
    expect(
      await refusal(operatorBId, {
        paymentId: ownPayment,
        checkedByUserId: businessOf[operatorAId]!.userId,
      }),
    ).toBe(CHECK_VIOLATION);
    expect(
      await postgresErrorCodeOf(
        admin.db.select({ id: schema.paymentChecks.id }).from(schema.paymentChecks),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
  });
});
