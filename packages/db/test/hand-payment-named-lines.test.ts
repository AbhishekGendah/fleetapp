import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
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
const TOLL_CENTS = 80_00;
/** What a payment says went to each line it names, unless a test says otherwise. */
const PART_CENTS = 20_00;

type LineValues = Partial<typeof schema.ledgerLines.$inferInsert>;

/**
 * What a payment entered by hand was for (migration 0071,
 * docs/plans/hand-payment-names-its-charge.md): said as the payment is
 * entered and never afterwards, only by a payment a person entered, only
 * for a line that can be owing on the same rental, and kept to its business.
 */
describe("what a hand payment was for", () => {
  let web: TestConnection;
  let admin: TestConnection;
  let superuser: TestConnection;
  let operatorAId: string;
  let operatorBId: string;
  let userId: string;
  let renterId: string;
  let rentalId: string;
  let otherRentalId: string;
  let chargeTypeId: string;

  const asA = <Result>(work: (tx: AnyTransaction) => Promise<Result>) =>
    withTenant(web.db, operatorAId, work);

  async function insertLine(tx: AnyTransaction, values: LineValues = {}): Promise<string> {
    const [line] = await tx
      .insert(schema.ledgerLines)
      .values({
        operatorId: operatorAId,
        rentalId,
        kind: "charge",
        chargeTypeId,
        amountCents: TOLL_CENTS,
        gstCents: 0,
        description: "A line",
        effectiveOn: "2026-12-04",
        ...values,
      })
      .returning({ id: schema.ledgerLines.id });
    return line!.id;
  }

  const addLine = (values: LineValues = {}) => asA((tx) => insertLine(tx, values));

  function handPaymentValues(values: LineValues = {}): LineValues {
    return {
      kind: "payment",
      chargeTypeId: null,
      method: "cash",
      createdByUserId: userId,
      ...values,
    };
  }

  function nameLine(
    tx: AnyTransaction,
    paymentLineId: string,
    namedLineId: string,
    amountCents = PART_CENTS,
  ) {
    return tx
      .insert(schema.handPaymentNamedLines)
      .values({ operatorId: operatorAId, rentalId, paymentLineId, namedLineId, amountCents });
  }

  /** A payment entered now that says it is for these lines, as the app does it: all at once. */
  function payFor(
    namedLineIds: readonly string[],
    values: LineValues = {},
    partCents = PART_CENTS,
  ): Promise<string> {
    return asA(async (tx) => {
      const paymentLineId = await insertLine(tx, handPaymentValues(values));
      for (const namedLineId of namedLineIds) {
        await nameLine(tx, paymentLineId, namedLineId, partCents);
      }
      return paymentLineId;
    });
  }

  async function addRental(): Promise<string> {
    const vehicleId = await addTestCar(web.db, operatorAId);
    const [rental] = await asA((tx) =>
      tx
        .insert(schema.rentals)
        .values(testRentalRow({ operatorId: operatorAId, renterId, vehicleId }))
        .returning({ id: schema.rentals.id }),
    );
    return rental!.id;
  }

  beforeAll(async () => {
    web = connectAs(inject("webRoleUrl"));
    admin = connectAs(inject("adminRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    ({ operatorAId, operatorBId } = await seedTwoOperators(admin.db));
    const [user] = await admin.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.operatorId, operatorAId));
    userId = user!.id;
    renterId = await addTestRenter(web.db, operatorAId);
    rentalId = await addRental();
    otherRentalId = await addRental();
    const [type] = await asA((tx) =>
      tx
        .insert(schema.chargeTypes)
        .values({ operatorId: operatorAId, builtIn: "toll" })
        .returning({ id: schema.chargeTypes.id }),
    );
    chargeTypeId = type!.id;
  });

  afterAll(async () => {
    await Promise.all([web.close(), admin.close(), superuser.close()]);
  });

  it("lets a payment a person enters say which lines it is for, each once", async () => {
    const tollId = await addLine();
    const handedBackId = await addLine({
      kind: "refund",
      chargeTypeId: null,
      method: "becs_debit",
    });
    const paymentLineId = await payFor([tollId, handedBackId]);
    const rows = await asA((tx) =>
      tx
        .select({
          namedLineId: schema.handPaymentNamedLines.namedLineId,
          amountCents: schema.handPaymentNamedLines.amountCents,
        })
        .from(schema.handPaymentNamedLines)
        .where(eq(schema.handPaymentNamedLines.paymentLineId, paymentLineId)),
    );
    expect(rows.map((row) => row.namedLineId).sort()).toEqual([tollId, handedBackId].sort());
    expect(rows.map((row) => row.amountCents)).toEqual([PART_CENTS, PART_CENTS]);
    expect(await postgresErrorCodeOf(payFor([tollId, tollId]))).toBe(UNIQUE_VIOLATION);
  });

  it("keeps how much went to each line: more than nothing, and never more in all than the payment", async () => {
    const tollId = await addLine();
    const otherTollId = await addLine();
    const half = TOLL_CENTS / 2;

    // The whole payment, split between two lines, is allowed; a cent more is not.
    await payFor([tollId, otherTollId], {}, half);
    expect(await postgresErrorCodeOf(payFor([tollId], {}, TOLL_CENTS + 1))).toBe(CHECK_VIOLATION);
    const tooMuchBetweenThem = asA(async (tx) => {
      const paymentLineId = await insertLine(tx, handPaymentValues());
      await nameLine(tx, paymentLineId, tollId, half);
      await nameLine(tx, paymentLineId, otherTollId, half + 1);
    });
    expect(await postgresErrorCodeOf(tooMuchBetweenThem)).toBe(CHECK_VIOLATION);
    expect(await postgresErrorCodeOf(payFor([tollId], {}, 0))).toBe(CHECK_VIOLATION);
    expect(await postgresErrorCodeOf(payFor([tollId], {}, -PART_CENTS))).toBe(CHECK_VIOLATION);
  });

  it("refuses to say it afterwards: what a payment was for is fixed when it is entered", async () => {
    const tollId = await addLine();
    const paymentLineId = await addLine(handPaymentValues());
    expect(await postgresErrorCodeOf(asA((tx) => nameLine(tx, paymentLineId, tollId)))).toBe(
      CHECK_VIOLATION,
    );
  });

  it("reads 'as it is entered' from the transaction itself, never from a clock", async () => {
    const tollId = await addLine();
    // Two transactions can begin in the same microsecond, so a matching time
    // proves nothing: a payment whose time was set by hand is still this
    // transaction's own, and one written inside a savepoint is not.
    await payFor([tollId], { createdAt: new Date("2026-12-01T00:00:00Z") });
    const inSavepoint = asA(async (tx) => {
      const paymentLineId = await tx.transaction((savepoint) =>
        insertLine(savepoint, handPaymentValues()),
      );
      await nameLine(tx, paymentLineId, tollId);
    });
    expect(await postgresErrorCodeOf(inSavepoint)).toBe(CHECK_VIOLATION);
  });

  it("refuses it for a payment no person entered", async () => {
    const tollId = await addLine();
    expect(await postgresErrorCodeOf(payFor([tollId], { createdByUserId: null }))).toBe(
      CHECK_VIOLATION,
    );
  });

  /** A cleared debit's payment line with a person's name on it, tied to its debit and named, in either order. */
  function stripeLineNamed(tollId: string, order: "tied_first" | "named_first"): Promise<void> {
    return asA(async (tx) => {
      const [mandate] = await tx
        .insert(schema.paymentMandates)
        .values({
          operatorId: operatorAId,
          renterId,
          method: "becs_debit",
          status: "active",
          stripeSetupIntentId: `seti_${randomUUID().replaceAll("-", "")}`,
          stripePaymentMethodId: `pm_${randomUUID().replaceAll("-", "")}`,
          stripeMandateId: `mandate_${randomUUID().replaceAll("-", "")}`,
          setUpAt: new Date(),
        })
        .returning({ id: schema.paymentMandates.id });
      const [debit] = await tx
        .insert(schema.payments)
        .values({
          operatorId: operatorAId,
          renterId,
          rentalId,
          purpose: "scheduled_debit",
          method: "becs_debit",
          amountCents: TOLL_CENTS,
          status: "pending",
          mandateId: mandate!.id,
          periodStartsAt: new Date("2026-12-04T01:00:00Z"),
          requestedAt: new Date(),
        })
        .returning({ id: schema.payments.id });
      await tx
        .update(schema.payments)
        .set({
          stripePaymentIntentId: `pi_${randomUUID().replaceAll("-", "")}`,
          status: "succeeded",
          settledAt: new Date(),
        })
        .where(eq(schema.payments.id, debit!.id));
      const paymentLineId = await insertLine(tx, handPaymentValues({ method: "becs_debit" }));
      if (order === "named_first") {
        await nameLine(tx, paymentLineId, tollId);
      }
      await tx.insert(schema.paymentLedgerLines).values({
        operatorId: operatorAId,
        rentalId,
        paymentId: debit!.id,
        ledgerLineId: paymentLineId,
        reason: "settled",
      });
      if (order === "tied_first") {
        await nameLine(tx, paymentLineId, tollId);
      }
    });
  }

  it("refuses it for a line Stripe's news made, even one with a person's name on it", async () => {
    const tollId = await addLine();
    expect(await postgresErrorCodeOf(stripeLineNamed(tollId, "tied_first"))).toBe(CHECK_VIOLATION);
  });

  it("refuses to tie a payment to a Stripe debit once it has said what it was for", async () => {
    const tollId = await addLine();
    expect(await postgresErrorCodeOf(stripeLineNamed(tollId, "named_first"))).toBe(CHECK_VIOLATION);
  });

  it("names only what can be owing: never another payment or a credit", async () => {
    const otherPaymentId = await addLine(handPaymentValues());
    const creditId = await addLine({ kind: "credit" });
    expect(await postgresErrorCodeOf(payFor([otherPaymentId]))).toBe(CHECK_VIOLATION);
    expect(await postgresErrorCodeOf(payFor([creditId]))).toBe(CHECK_VIOLATION);
  });

  it("names only lines of the payment's own rental", async () => {
    const elsewhereId = await addLine({ rentalId: otherRentalId });
    expect(await postgresErrorCodeOf(payFor([elsewhereId]))).toBe(FOREIGN_KEY_VIOLATION);
  });

  it("is added to, never changed or removed, by the app or by anyone else", async () => {
    const tollId = await addLine();
    const paymentLineId = await payFor([tollId]);
    const ofPayment = eq(schema.handPaymentNamedLines.paymentLineId, paymentLineId);
    const otherTollId = await addLine();
    expect(
      await postgresErrorCodeOf(
        asA((tx) =>
          tx
            .update(schema.handPaymentNamedLines)
            .set({ namedLineId: otherTollId })
            .where(ofPayment),
        ),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
    expect(
      await postgresErrorCodeOf(
        asA((tx) => tx.delete(schema.handPaymentNamedLines).where(ofPayment)),
      ),
    ).toBe(POSTGRES_ERROR_CODES.insufficientPrivilege);
    expect(
      await postgresErrorCodeOf(
        superuser.db
          .update(schema.handPaymentNamedLines)
          .set({ namedLineId: otherTollId })
          .where(ofPayment),
      ),
    ).toBe(POSTGRES_ERROR_CODES.restrictViolation);
    expect(
      await postgresErrorCodeOf(superuser.db.delete(schema.handPaymentNamedLines).where(ofPayment)),
    ).toBe(POSTGRES_ERROR_CODES.restrictViolation);
  });

  it("keeps each business's rows to itself, and away from admin", async () => {
    const tollId = await addLine();
    const paymentLineId = await payFor([tollId]);
    const seenByB = await withTenant(web.db, operatorBId, (tx) =>
      tx.select().from(schema.handPaymentNamedLines),
    );
    expect(seenByB).toEqual([]);
    const otherTollId = await addLine();
    const addedByB = (operatorId: string) =>
      withTenant(web.db, operatorBId, (tx) =>
        tx.insert(schema.handPaymentNamedLines).values({
          operatorId,
          rentalId,
          paymentLineId,
          namedLineId: otherTollId,
          amountCents: PART_CENTS,
        }),
      );
    expect(await postgresErrorCodeOf(addedByB(operatorAId))).toBe(
      POSTGRES_ERROR_CODES.insufficientPrivilege,
    );
    expect(await postgresErrorCodeOf(addedByB(operatorBId))).toBe(FOREIGN_KEY_VIOLATION);
    expect(await postgresErrorCodeOf(admin.db.select().from(schema.handPaymentNamedLines))).toBe(
      POSTGRES_ERROR_CODES.insufficientPrivilege,
    );
  });
});
