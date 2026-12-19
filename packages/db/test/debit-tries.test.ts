import { randomUUID } from "node:crypto";

import { addDays, todayInTimeZone } from "@fleetapp/core";
import { desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { AnyTransaction } from "../src/client";
import * as schema from "../src/schema";
import { withTenant } from "../src/tenant-context";
import {
  addTestCar,
  addTestRenter,
  connectAs,
  giveTestNotice,
  postgresErrorCodeOf,
  seedTwoOperators,
  testRentalRow,
  type TestConnection,
} from "./fixtures";

const CHECK_VIOLATION = "23514";
const UNIQUE_VIOLATION = "23505";
const PERMISSION_DENIED = "42501";
const RENT_CENTS = 350_00;
const CHARGE_CENTS = 90_00;
const SPLIT_WEEKS = 3;
const PERTH = "Australia/Perth";
const DAY_MS = 24 * 60 * 60 * 1000;
/** A failure the Renter's bank reports (Stripe's own code). */
const BANK_REFUSAL = "refer_to_customer";

type DebitTryKind = (typeof schema.debitItems.$inferInsert)["tryKind"];
type PaymentValues = Partial<typeof schema.payments.$inferInsert>;

function stripeId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

/**
 * A part of a debit tried again, and the facts kept about a failure
 * (migration 0072, docs/plans/phase-4-slice-6.md step 6a): tries are
 * numbered in order, one of each kind, never two at the bank at once; a
 * debit "not sent" is final before anything tries again; parts are counted
 * as parts however many tries each had; a payment no longer failed carries
 * nothing about a failure.
 */
describe("a debit part's tries and a failure's facts", () => {
  let web: TestConnection;
  let admin: TestConnection;
  let superuser: TestConnection;
  let operatorAId: string;
  let operatorBId: string;
  const rentalOf: Record<string, { renterId: string; rentalId: string; mandateId: string }> = {};
  const chargeTypeOf: Record<string, string> = {};
  let nextWeek = 0;

  const as = <Result>(operatorId: string, work: (tx: AnyTransaction) => Promise<Result>) =>
    withTenant(web.db, operatorId, work);

  async function setUpRental(operatorId: string): Promise<void> {
    const renterId = await addTestRenter(web.db, operatorId);
    const vehicleId = await addTestCar(web.db, operatorId);
    await as(operatorId, async (tx) => {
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
      const [type] = await tx
        .insert(schema.chargeTypes)
        .values({ operatorId, builtIn: "weekly_rent" })
        .returning({ id: schema.chargeTypes.id });
      rentalOf[operatorId] = { renterId, rentalId: rental!.id, mandateId: mandate!.id };
      chargeTypeOf[operatorId] = type!.id;
    });
  }

  /** A week of rent on Operator A's rental, each call a later week. */
  async function addRentWeek(): Promise<{ lineId: string; startsAt: Date }> {
    nextWeek += 1;
    const startsAt = new Date(Date.UTC(2027, 0, 3, 1) + nextWeek * 7 * DAY_MS);
    const [line] = await as(operatorAId, (tx) =>
      tx
        .insert(schema.ledgerLines)
        .values({
          operatorId: operatorAId,
          rentalId: rentalOf[operatorAId]!.rentalId,
          kind: "charge",
          chargeTypeId: chargeTypeOf[operatorAId]!,
          amountCents: RENT_CENTS,
          gstCents: 0,
          description: "Rent",
          effectiveOn: "2027-01-03",
          periodStartsAt: startsAt,
          periodEndsAt: new Date(startsAt.getTime() + 7 * DAY_MS),
        })
        .returning({ id: schema.ledgerLines.id }),
    );
    return { lineId: line!.id, startsAt };
  }

  async function reserveDebit(operatorId: string, values: PaymentValues): Promise<string> {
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
          status: "pending",
          mandateId: rental.mandateId,
          requestedAt: new Date(),
          ...values,
        })
        .returning({ id: schema.payments.id }),
    );
    return payment!.id;
  }

  function change(operatorId: string, paymentId: string, values: PaymentValues) {
    return as(operatorId, (tx) =>
      tx.update(schema.payments).set(values).where(eq(schema.payments.id, paymentId)),
    );
  }

  const failDebit = (paymentId: string, failureCode = BANK_REFUSAL) =>
    change(operatorAId, paymentId, { status: "failed", failureCode, settledAt: new Date() });

  async function paymentOf(operatorId: string, paymentId: string) {
    const [payment] = await as(operatorId, (tx) =>
      tx.select().from(schema.payments).where(eq(schema.payments.id, paymentId)),
    );
    return payment!;
  }

  /**
   * Books the second try or re-send a later try is made from (migration
   * 0075), after the part's latest debit, for today. Where the database
   * refuses the booking (that debit's failure does not allow the kind),
   * none is booked and the try is left to the part's own rules. The row
   * booked, if one was.
   */
  async function bookFor(
    tx: AnyTransaction,
    week: { lineId: string },
    kind: "second_try" | "resend",
  ): Promise<string | null> {
    const [latest] = await tx
      .select({ paymentId: schema.debitItems.paymentId })
      .from(schema.debitItems)
      .where(eq(schema.debitItems.ledgerLineId, week.lineId))
      .orderBy(desc(schema.debitItems.tryNumber))
      .limit(1);
    if (!latest?.paymentId) {
      return null;
    }
    const failedPaymentId = latest.paymentId;
    try {
      const [booked] = await tx.transaction((savepoint) =>
        savepoint
          .insert(schema.debitRetries)
          .values({
            operatorId: operatorAId,
            rentalId: rentalOf[operatorAId]!.rentalId,
            paymentId: failedPaymentId,
            kind,
            dueOn: todayInTimeZone(new Date(), PERTH),
          })
          .returning({ id: schema.debitRetries.id }),
      );
      return booked!.id;
    } catch {
      return null;
    }
  }

  /**
   * One try of a rent week's part, in a debit of its own for that week. A
   * second try or a re-send is made from its booked row, as the app makes
   * it, and marks that row made.
   */
  async function tryWeek(
    week: { lineId: string; startsAt: Date },
    tryNumber: number,
    tryKind: DebitTryKind,
  ): Promise<string> {
    return as(operatorAId, async (tx) => {
      const rental = rentalOf[operatorAId]!;
      const bookedId =
        tryKind === "second_try" || tryKind === "resend" ? await bookFor(tx, week, tryKind) : null;
      const [payment] = await tx
        .insert(schema.payments)
        .values({
          operatorId: operatorAId,
          renterId: rental.renterId,
          rentalId: rental.rentalId,
          purpose: "scheduled_debit",
          method: "becs_debit",
          amountCents: RENT_CENTS,
          status: "pending",
          mandateId: rental.mandateId,
          requestedAt: new Date(),
          periodStartsAt: week.startsAt,
          attempt: tryNumber,
        })
        .returning({ id: schema.payments.id });
      await tx.insert(schema.debitItems).values({
        operatorId: operatorAId,
        rentalId: rental.rentalId,
        paymentId: payment!.id,
        ledgerLineId: week.lineId,
        instalment: 1,
        amountCents: RENT_CENTS,
        tryNumber,
        tryKind,
      });
      if (bookedId) {
        await tx
          .update(schema.debitRetries)
          .set({ state: "made", madePaymentId: payment!.id, endedAt: new Date() })
          .where(eq(schema.debitRetries.id, bookedId));
      }
      return payment!.id;
    });
  }

  async function partsDealtWith(operatorId: string, ledgerLineId: string): Promise<number> {
    const result = (await as(operatorId, (tx) =>
      tx.execute(sql`SELECT app.debit_parts_dealt_with(${ledgerLineId}) AS parts`),
    )) as unknown as { rows: { parts: number }[] };
    return result.rows[0]!.parts;
  }

  async function idsOf(query: ReturnType<typeof sql>): Promise<string[]> {
    const result = (await web.db.execute(query)) as unknown as { rows: { id: string }[] };
    return result.rows.map((row) => row.id);
  }

  beforeAll(async () => {
    web = connectAs(inject("webRoleUrl"));
    admin = connectAs(inject("adminRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    ({ operatorAId, operatorBId } = await seedTwoOperators(admin.db));
    await setUpRental(operatorAId);
    await setUpRental(operatorBId);
  });

  afterAll(async () => {
    await Promise.all([web.close(), admin.close(), superuser.close()]);
  });

  it("records a part as its first try unless told otherwise, as the code before this update does", async () => {
    const week = await addRentWeek();
    const paymentId = await reserveDebit(operatorAId, { periodStartsAt: week.startsAt });
    const [part] = await as(operatorAId, (tx) =>
      tx
        .insert(schema.debitItems)
        .values({
          operatorId: operatorAId,
          rentalId: rentalOf[operatorAId]!.rentalId,
          paymentId,
          ledgerLineId: week.lineId,
          instalment: 1,
          amountCents: RENT_CENTS,
        })
        .returning({ tryNumber: schema.debitItems.tryNumber, tryKind: schema.debitItems.tryKind }),
    );
    expect(part).toEqual({ tryNumber: 1, tryKind: "first" });
  });

  it("refuses a second row for the same part and try, and a try numbered wrongly for its kind", async () => {
    const week = await addRentWeek();
    await failDebit(await tryWeek(week, 1, "first"));
    // The week's own "one debit per rental, week and attempt" rule refuses the debit itself.
    expect(await postgresErrorCodeOf(tryWeek(week, 1, "first"))).toBe(UNIQUE_VIOLATION);
    expect(await postgresErrorCodeOf(tryWeek(week, 2, "first"))).toBe(CHECK_VIOLATION);
    // A later debit for the week cannot carry the part as try 1 again, whatever its kind.
    const later = await reserveDebit(operatorAId, { periodStartsAt: week.startsAt, attempt: 2 });
    expect(
      await postgresErrorCodeOf(
        as(operatorAId, (tx) =>
          tx.insert(schema.debitItems).values({
            operatorId: operatorAId,
            rentalId: rentalOf[operatorAId]!.rentalId,
            paymentId: later,
            ledgerLineId: week.lineId,
            instalment: 1,
            amountCents: RENT_CENTS,
            tryNumber: 1,
            tryKind: "by_business",
          }),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    const other = await addRentWeek();
    expect(await postgresErrorCodeOf(tryWeek(other, 1, "second_try"))).toBe(CHECK_VIOLATION);
    expect(await postgresErrorCodeOf(tryWeek(other, 1, "resend"))).toBe(CHECK_VIOLATION);
  });

  it("allows one re-send and one second try per part, and any number asked by the business", async () => {
    const week = await addRentWeek();
    const first = await tryWeek(week, 1, "first");
    await change(operatorAId, first, {
      status: "failed",
      failureCode: "not_sent",
      notSentFinalAt: new Date(),
      settledAt: new Date(),
    });
    await failDebit(await tryWeek(week, 2, "resend"));
    expect(await postgresErrorCodeOf(tryWeek(week, 3, "resend"))).toBe(UNIQUE_VIOLATION);
    await failDebit(await tryWeek(week, 3, "second_try"));
    expect(await postgresErrorCodeOf(tryWeek(week, 4, "second_try"))).toBe(UNIQUE_VIOLATION);
    await failDebit(await tryWeek(week, 4, "by_business"));
    await failDebit(await tryWeek(week, 5, "by_business"));
    expect(await partsDealtWith(operatorAId, week.lineId)).toBe(1);
  });

  it("numbers a part's tries in order, with none skipped", async () => {
    const week = await addRentWeek();
    await failDebit(await tryWeek(week, 1, "first"));
    expect(await postgresErrorCodeOf(tryWeek(week, 3, "second_try"))).toBe(CHECK_VIOLATION);
    await tryWeek(week, 2, "second_try");
  });

  it("refuses a new try while an earlier one is still at the bank", async () => {
    const week = await addRentWeek();
    const first = await tryWeek(week, 1, "first");
    expect(await postgresErrorCodeOf(tryWeek(week, 2, "second_try"))).toBe(CHECK_VIOLATION);
    await failDebit(first);
    const second = await tryWeek(week, 2, "second_try");
    // The second try is live now: nothing more until it ends, whoever asks.
    expect(await postgresErrorCodeOf(tryWeek(week, 3, "by_business"))).toBe(CHECK_VIOLATION);
    await change(operatorAId, second, {
      stripePaymentIntentId: stripeId("pi"),
      status: "succeeded",
      settledAt: new Date(),
    });
    await tryWeek(week, 3, "by_business");
  });

  it("tries again after a debit not sent only once that is final (W13)", async () => {
    const week = await addRentWeek();
    const first = await tryWeek(week, 1, "first");
    await failDebit(first, "not_sent");
    // Stripe may still turn out to have it: a re-send now could put the part at the bank twice.
    expect(await postgresErrorCodeOf(tryWeek(week, 2, "resend"))).toBe(CHECK_VIOLATION);
    await change(operatorAId, first, { notSentFinalAt: new Date() });
    await tryWeek(week, 2, "resend");
  });

  it("keeps a part left out as dealt with: it has no debit to wait for", async () => {
    const week = await addRentWeek();
    await as(operatorAId, (tx) =>
      tx.insert(schema.debitItems).values({
        operatorId: operatorAId,
        rentalId: rentalOf[operatorAId]!.rentalId,
        paymentId: null,
        ledgerLineId: week.lineId,
        instalment: 1,
        amountCents: 0,
        leftOutReason: "nothing_owing",
      }),
    );
    expect(await partsDealtWith(operatorAId, week.lineId)).toBe(1);
  });

  it("says how a failure arrived only on a failed payment, and drops it when Stripe has it after all", async () => {
    const week = await addRentWeek();
    const paymentId = await reserveDebit(operatorAId, { periodStartsAt: week.startsAt });
    // Written on a payment that has not failed, it is dropped: nothing is said of no failure.
    await change(operatorAId, paymentId, { failureSource: "bank" });
    expect((await paymentOf(operatorAId, paymentId)).failureSource).toBeNull();
    await change(operatorAId, paymentId, {
      status: "failed",
      failureCode: "not_sent",
      failureSource: "ours",
      settledAt: new Date(),
    });
    // Found at Stripe, on its way: back to waiting, with nothing left of the failure.
    await change(operatorAId, paymentId, {
      status: "pending",
      failureCode: null,
      settledAt: null,
      stripePaymentIntentId: stripeId("pi"),
    });
    expect(await paymentOf(operatorAId, paymentId)).toMatchObject({
      status: "pending",
      failureSource: null,
      notSentFinalAt: null,
      stripeOutcomeAt: null,
    });
    await change(operatorAId, paymentId, {
      status: "failed",
      failureCode: BANK_REFUSAL,
      failureSource: "bank",
      stripeOutcomeAt: new Date(),
      settledAt: new Date(),
    });
    expect(await paymentOf(operatorAId, paymentId)).toMatchObject({
      status: "failed",
      failureSource: "bank",
    });
    // Only a debit we marked "not sent" can come back: a bank's refusal stays failed.
    expect(
      await postgresErrorCodeOf(
        change(operatorAId, paymentId, { status: "pending", failureCode: null, settledAt: null }),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it("replaces a failure's reason only when it was not sent, so no other failure can take the way back", async () => {
    const bounced = await reserveDebit(operatorAId, {
      periodStartsAt: (await addRentWeek()).startsAt,
    });
    await failDebit(bounced);
    // Relabelled "not sent", a bank's refusal could then be turned back to waiting or paid.
    expect(
      await postgresErrorCodeOf(change(operatorAId, bounced, { failureCode: "not_sent" })),
    ).toBe(CHECK_VIOLATION);
    expect(await postgresErrorCodeOf(change(operatorAId, bounced, { failureCode: null }))).toBe(
      CHECK_VIOLATION,
    );
    const final = await reserveDebit(operatorAId, {
      periodStartsAt: (await addRentWeek()).startsAt,
    });
    await change(operatorAId, final, {
      status: "failed",
      failureCode: "not_sent",
      notSentFinalAt: new Date(),
      settledAt: new Date(),
    });
    // "Needs checking in Stripe" replaces "not sent" (and ends its being final); nothing reopens it.
    await change(operatorAId, final, { failureCode: "unmatched" });
    expect(await paymentOf(operatorAId, final)).toMatchObject({
      failureCode: "unmatched",
      failureSource: "ours",
      notSentFinalAt: null,
    });
    expect(await postgresErrorCodeOf(change(operatorAId, final, { failureCode: "not_sent" }))).toBe(
      CHECK_VIOLATION,
    );
  });

  it("marks our own three reasons as ours whoever writes them, and never another", async () => {
    for (const failureCode of ["not_sent", "unmatched", "stripe_disconnected"]) {
      const paymentId = await reserveDebit(operatorAId, {
        periodStartsAt: (await addRentWeek()).startsAt,
      });
      await change(operatorAId, paymentId, {
        status: "failed",
        failureCode,
        failureSource: "bank",
        settledAt: new Date(),
      });
      expect((await paymentOf(operatorAId, paymentId)).failureSource).toBe("ours");
    }
    const bounced = await reserveDebit(operatorAId, {
      periodStartsAt: (await addRentWeek()).startsAt,
    });
    await failDebit(bounced);
    expect((await paymentOf(operatorAId, bounced)).failureSource).toBeNull();
  });

  it("writes Stripe's time of an outcome once", async () => {
    const paymentId = await reserveDebit(operatorAId, {
      periodStartsAt: (await addRentWeek()).startsAt,
    });
    const clearedAt = new Date("2027-01-05T03:00:00Z");
    await change(operatorAId, paymentId, {
      status: "succeeded",
      stripePaymentIntentId: stripeId("pi"),
      stripeOutcomeAt: clearedAt,
      settledAt: new Date(),
    });
    for (const stripeOutcomeAt of [new Date("2027-01-06T03:00:00Z"), null]) {
      expect(await postgresErrorCodeOf(change(operatorAId, paymentId, { stripeOutcomeAt }))).toBe(
        CHECK_VIOLATION,
      );
    }
    // Any other write leaves it as it is.
    await change(operatorAId, paymentId, { stripeFeeCents: 250 });
    expect((await paymentOf(operatorAId, paymentId)).stripeOutcomeAt).toEqual(clearedAt);
  });

  it("saves a failure reason only when it is a code, never words", async () => {
    const paymentId = await reserveDebit(operatorAId, {
      periodStartsAt: (await addRentWeek()).startsAt,
    });
    for (const failureCode of ["The account of J Citizen is closed", "Refer_To_Customer", ""]) {
      expect(
        await postgresErrorCodeOf(
          change(operatorAId, paymentId, { status: "failed", failureCode, settledAt: new Date() }),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    await failDebit(paymentId);
    expect((await paymentOf(operatorAId, paymentId)).failureCode).toBe(BANK_REFUSAL);
  });

  it("clears a failure's facts even when the code before this update writes the success", async () => {
    const week = await addRentWeek();
    const paymentId = await reserveDebit(operatorAId, { periodStartsAt: week.startsAt });
    await change(operatorAId, paymentId, {
      status: "failed",
      failureCode: "not_sent",
      failureSource: "ours",
      notSentFinalAt: new Date(),
      settledAt: new Date(),
    });
    // That code sets only what it knows: the status, the code and Stripe's ID.
    await change(operatorAId, paymentId, {
      status: "succeeded",
      failureCode: null,
      stripePaymentIntentId: stripeId("pi"),
    });
    expect(await paymentOf(operatorAId, paymentId)).toMatchObject({
      status: "succeeded",
      failureSource: null,
      notSentFinalAt: null,
    });
  });

  it("makes a debit not sent final only as not sent, and keeps when that was", async () => {
    const week = await addRentWeek();
    const paymentId = await reserveDebit(operatorAId, { periodStartsAt: week.startsAt });
    // Only a debit not sent can be final as not sent: on any other it is dropped.
    await change(operatorAId, paymentId, { notSentFinalAt: new Date() });
    expect((await paymentOf(operatorAId, paymentId)).notSentFinalAt).toBeNull();
    const finalAt = new Date("2027-02-01T03:00:00Z");
    await change(operatorAId, paymentId, {
      status: "failed",
      failureCode: "not_sent",
      failureSource: "ours",
      notSentFinalAt: finalAt,
      settledAt: new Date(),
    });
    for (const moved of [new Date("2027-02-02T03:00:00Z"), null]) {
      expect(
        await postgresErrorCodeOf(change(operatorAId, paymentId, { notSentFinalAt: moved })),
      ).toBe(CHECK_VIOLATION);
    }
    expect((await paymentOf(operatorAId, paymentId)).notSentFinalAt).toEqual(finalAt);
    const refused = await reserveDebit(operatorAId, {
      periodStartsAt: (await addRentWeek()).startsAt,
    });
    await change(operatorAId, refused, {
      status: "failed",
      failureCode: BANK_REFUSAL,
      notSentFinalAt: new Date(),
      settledAt: new Date(),
    });
    expect((await paymentOf(operatorAId, refused)).notSentFinalAt).toBeNull();
  });

  it("counts a split's parts, not its tries, in a notice and in tonight's lists", async () => {
    const noticesDue = () => idsOf(sql`SELECT app.operators_with_charge_notices_due() AS id`);
    const debitsDue = () => idsOf(sql`SELECT app.operators_with_debits_due() AS id`);
    const rental = rentalOf[operatorBId]!;
    await superuser.db.execute(
      sql`INSERT INTO stripe_accounts (operator_id, stripe_account_id, is_live, becs_debit_payments)
          VALUES (${operatorBId}, ${stripeId("acct")}, false, 'active')`,
    );
    const today = todayInTimeZone(new Date(), PERTH);
    const { lineId, planId } = await as(operatorBId, async (tx) => {
      const [line] = await tx
        .insert(schema.ledgerLines)
        .values({
          operatorId: operatorBId,
          rentalId: rental.rentalId,
          kind: "charge",
          chargeTypeId: chargeTypeOf[operatorBId]!,
          amountCents: CHARGE_CENTS,
          gstCents: 0,
          description: "Cleaning",
          effectiveOn: "2026-11-12",
        })
        .returning({ id: schema.ledgerLines.id });
      const [plan] = await tx
        .insert(schema.debitPlans)
        .values({
          operatorId: operatorBId,
          rentalId: rental.rentalId,
          ledgerLineId: line!.id,
          plan: "split",
          weeks: SPLIT_WEEKS,
        })
        .returning({ id: schema.debitPlans.id });
      return { lineId: line!.id, planId: plan!.id };
    });
    // The first part's window opened 15 days ago; it was debited 10 days ago and failed twice.
    await giveTestNotice(superuser.db, {
      operatorId: operatorBId,
      rentalId: rental.rentalId,
      ledgerLineId: lineId,
      noticeDate: addDays(today, -15),
    });
    const requestedAt = new Date(Date.now() - 10 * DAY_MS);
    const tryPart = async (tryNumber: number, tryKind: DebitTryKind) => {
      const paymentId = await reserveDebit(operatorBId, {
        purpose: "one_off_debit",
        amountCents: CHARGE_CENTS / SPLIT_WEEKS,
        requestedAt,
      });
      const part = {
        operatorId: operatorBId,
        rentalId: rental.rentalId,
        paymentId,
        ledgerLineId: lineId,
        instalment: 1,
        amountCents: CHARGE_CENTS / SPLIT_WEEKS,
        tryNumber,
        tryKind,
      };
      if (tryKind === "first") {
        await as(operatorBId, (tx) => tx.insert(schema.debitItems).values(part));
      } else {
        // A second try is made only from its booked row, in its own days (0075, proven in
        // debit-retries.test.ts). This one is left as time passing would leave it: only how
        // its part is counted matters here.
        await superuser.db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx.insert(schema.debitItems).values(part);
        });
      }
      await change(operatorBId, paymentId, {
        status: "failed",
        failureCode: BANK_REFUSAL,
        settledAt: new Date(),
      });
    };
    await tryPart(1, "first");
    await tryPart(2, "second_try");
    // The invoice the next notice's email carries (its file is not needed here).
    const documentId = randomUUID();
    await superuser.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.insert(schema.issuedDocuments).values({
        id: documentId,
        operatorId: operatorBId,
        rentalId: rental.rentalId,
        kind: "invoice",
        version: 1,
        fileId: randomUUID(),
        sha256: "0".repeat(64),
      });
    });
    expect(await partsDealtWith(operatorBId, lineId)).toBe(1);
    // One part dealt with, two to go: still to debit, and the second part's window (a week
    // after the first's) has passed, so its notice is due again. Counted by rows, the
    // second part would look done and the third still inside its window.
    expect(await debitsDue()).toContain(operatorBId);
    expect(await noticesDue()).toContain(operatorBId);
    // A new notice states one part before it: two would be the rows.
    const recordNotice = (partsBefore: number) =>
      as(operatorBId, (tx) =>
        tx.insert(schema.debitNotices).values({
          operatorId: operatorBId,
          rentalId: rental.rentalId,
          debitPlanId: planId,
          plan: "split",
          weeks: SPLIT_WEEKS,
          noticeDate: addDays(today, 3),
          partsBefore,
          emailedAt: new Date(),
          issuedDocumentId: documentId,
        }),
      );
    expect(await postgresErrorCodeOf(recordNotice(2))).toBe(CHECK_VIOLATION);
    await recordNotice(1);
  });

  it("keeps each business's tries to itself, and the count away from admin", async () => {
    const week = await addRentWeek();
    await tryWeek(week, 1, "first");
    const seenByB = await as(operatorBId, (tx) =>
      tx
        .select({ id: schema.debitItems.id })
        .from(schema.debitItems)
        .where(eq(schema.debitItems.ledgerLineId, week.lineId)),
    );
    expect(seenByB).toEqual([]);
    // The count reads through the same rule: another business's parts count as none.
    expect(await partsDealtWith(operatorBId, week.lineId)).toBe(0);
    expect(await partsDealtWith(operatorAId, week.lineId)).toBe(1);
    expect(
      await postgresErrorCodeOf(
        admin.db.execute(sql`SELECT app.debit_parts_dealt_with(${week.lineId})`),
      ),
    ).toBe(PERMISSION_DENIED);
  });
});
