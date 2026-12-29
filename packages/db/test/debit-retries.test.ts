import { randomUUID } from "node:crypto";

import {
  addDays,
  addWorkingDays,
  DEBIT_FAILURE_RULES,
  debitFailureGroup,
  KNOWN_DEBIT_FAILURE_CODES,
  MAXIMUM_SECOND_TRY_WORKING_DAYS,
  RETRY_LAPSE_DAYS,
  todayInTimeZone,
} from "@fleetapp/core";
import { and, eq, sql } from "drizzle-orm";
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
const PERTH = "Australia/Perth";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** The one failure a second try may follow: the Renter's bank did not pay and gave no reason. */
const BOUNCED = "refer_to_customer";
const NOT_SENT = "not_sent";

type RetryKind = (typeof schema.debitRetries.$inferInsert)["kind"];
type RetryValues = Partial<typeof schema.debitRetries.$inferInsert>;
type PaymentValues = Partial<typeof schema.payments.$inferInsert>;
/** A part of a debit: the charge's line, and the week it is for when it is rent. */
interface Part {
  lineId: string;
  startsAt: Date | null;
}

function stripeId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

/**
 * A second try or a re-send booked after a failed debit (migration 0075,
 * docs/plans/phase-4-slice-6c.md): booked only after a failure that allows
 * it, once per failed debit and kind, for a day ahead; made only by a
 * debit of its own parts inside its days; a one-off charge's part only
 * with the Renter emailed in time; never changed once it is no longer
 * booked; and each business's own.
 */
describe("a second try or a re-send booked after a failed debit", () => {
  let web: TestConnection;
  let admin: TestConnection;
  let superuser: TestConnection;
  let operatorAId: string;
  let operatorBId: string;
  const rentalOf: Record<string, { renterId: string; rentalId: string; mandateId: string }> = {};
  const chargeTypeOf: Record<string, string> = {};
  let nextWeek = 0;
  const today = () => todayInTimeZone(new Date(), PERTH);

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

  /** A week of rent on the business's rental, each call a later week. */
  async function addRentWeek(operatorId = operatorAId): Promise<Part> {
    nextWeek += 1;
    const startsAt = new Date(Date.UTC(2027, 0, 3, 1) + nextWeek * 7 * DAY_MS);
    const [line] = await as(operatorId, (tx) =>
      tx
        .insert(schema.ledgerLines)
        .values({
          operatorId,
          rentalId: rentalOf[operatorId]!.rentalId,
          kind: "charge",
          chargeTypeId: chargeTypeOf[operatorId]!,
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

  /** A one-off charge on Operator A's rental, to be debited on its own, with its notice come today. */
  async function addNoticedCharge(): Promise<Part> {
    const rental = rentalOf[operatorAId]!;
    const [line] = await as(operatorAId, async (tx) => {
      const added = await tx
        .insert(schema.ledgerLines)
        .values({
          operatorId: operatorAId,
          rentalId: rental.rentalId,
          kind: "charge",
          chargeTypeId: chargeTypeOf[operatorAId]!,
          amountCents: CHARGE_CENTS,
          gstCents: 0,
          description: "Cleaning",
          effectiveOn: "2027-01-03",
        })
        .returning({ id: schema.ledgerLines.id });
      await tx.insert(schema.debitPlans).values({
        operatorId: operatorAId,
        rentalId: rental.rentalId,
        ledgerLineId: added[0]!.id,
        plan: "own_debit",
      });
      return added;
    });
    await giveTestNotice(superuser.db, {
      operatorId: operatorAId,
      rentalId: rental.rentalId,
      ledgerLineId: line!.id,
      noticeDate: today(),
    });
    return { lineId: line!.id, startsAt: null };
  }

  /** A debit of one part, reserved now: a try of the given number and kind. */
  async function debitPart(
    part: Part,
    values: {
      tryNumber?: number;
      tryKind?: "first" | "second_try" | "resend" | "by_business";
      /** What the debit asks for the part, when not all of it. */
      cents?: number;
    } & PaymentValues = {},
    operatorId = operatorAId,
  ): Promise<string> {
    const { tryNumber = 1, tryKind = "first", cents, ...payment } = values;
    const rental = rentalOf[operatorId]!;
    const amountCents = cents ?? (part.startsAt ? RENT_CENTS : CHARGE_CENTS);
    return as(operatorId, async (tx) => {
      const [debit] = await tx
        .insert(schema.payments)
        .values({
          operatorId,
          renterId: rental.renterId,
          rentalId: rental.rentalId,
          purpose: part.startsAt ? "scheduled_debit" : "one_off_debit",
          method: "becs_debit",
          amountCents,
          status: "pending",
          mandateId: rental.mandateId,
          requestedAt: new Date(),
          periodStartsAt: part.startsAt,
          attempt: tryNumber,
          ...payment,
        })
        .returning({ id: schema.payments.id });
      await tx.insert(schema.debitItems).values({
        operatorId,
        rentalId: rental.rentalId,
        paymentId: debit!.id,
        ledgerLineId: part.lineId,
        instalment: 1,
        amountCents,
        tryNumber,
        tryKind,
      });
      return debit!.id;
    });
  }

  function change(operatorId: string, paymentId: string, values: PaymentValues) {
    return as(operatorId, (tx) =>
      tx.update(schema.payments).set(values).where(eq(schema.payments.id, paymentId)),
    );
  }

  /** The debit as failed: bounced by the bank, or "not sent" and final. */
  const fail = (
    paymentId: string,
    failureCode: string | null = BOUNCED,
    operatorId = operatorAId,
  ) =>
    change(operatorId, paymentId, {
      status: "failed",
      failureCode,
      settledAt: new Date(),
      ...(failureCode === NOT_SENT ? { notSentFinalAt: new Date() } : {}),
    });

  /** A part's first debit, failed: bounced by the bank unless another reason is given. */
  async function failedFirstTry(part: Part, failureCode: string | null = BOUNCED) {
    const paymentId = await debitPart(part);
    await fail(paymentId, failureCode);
    return paymentId;
  }

  function book(
    paymentId: string,
    kind: RetryKind = "second_try",
    values: RetryValues = {},
    operatorId = operatorAId,
  ): Promise<string> {
    return as(operatorId, async (tx) => {
      const [booked] = await tx
        .insert(schema.debitRetries)
        .values({
          operatorId,
          rentalId: rentalOf[operatorId]!.rentalId,
          paymentId,
          kind,
          dueOn: today(),
          ...values,
        })
        .returning({ id: schema.debitRetries.id });
      return booked!.id;
    });
  }

  function setRetry(retryId: string, values: RetryValues, operatorId = operatorAId) {
    return as(operatorId, (tx) =>
      tx
        .update(schema.debitRetries)
        .set(values)
        .where(eq(schema.debitRetries.id, retryId))
        .returning({ id: schema.debitRetries.id }),
    );
  }

  const markMade = (retryId: string, madePaymentId: string) =>
    setRetry(retryId, { state: "made", madePaymentId, endedAt: new Date() });

  /** Leaves a booked row as time passing would: its day, and when the Renter was told, moved back. */
  async function age(retryId: string, values: { dueOn?: string; renterToldAt?: Date }) {
    await superuser.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.update(schema.debitRetries).set(values).where(eq(schema.debitRetries.id, retryId));
    });
  }

  async function retryOf(retryId: string, operatorId = operatorAId) {
    const [retry] = await as(operatorId, (tx) =>
      tx.select().from(schema.debitRetries).where(eq(schema.debitRetries.id, retryId)),
    );
    return retry;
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

  describe("booking", () => {
    it("agrees with the app's own table on which failure allows a second try, for every code", async () => {
      for (const code of [...KNOWN_DEBIT_FAILURE_CODES, "something_new", null]) {
        const allowsInApp = DEBIT_FAILURE_RULES[debitFailureGroup(code)].nextTry === "second_try";
        const result = (await as(operatorAId, (tx) =>
          tx.execute(
            sql`SELECT app.debit_failure_allows_retry('second_try', ${code}, now()) AS allows`,
          ),
        )) as unknown as { rows: { allows: boolean }[] };
        expect(result.rows[0]!.allows, String(code)).toBe(allowsInApp);
      }
    });

    it("allows a re-send only after a debit not sent, once that is final", async () => {
      for (const code of [...KNOWN_DEBIT_FAILURE_CODES, "something_new", null]) {
        const allowsInApp = DEBIT_FAILURE_RULES[debitFailureGroup(code)].nextTry === "resend";
        const result = (await as(operatorAId, (tx) =>
          tx.execute(sql`SELECT app.debit_failure_allows_retry('resend', ${code}, now()) AS final,
            app.debit_failure_allows_retry('resend', ${code}, null) AS not_final`),
        )) as unknown as { rows: { final: boolean; not_final: boolean }[] };
        expect(result.rows[0], String(code)).toEqual({ final: allowsInApp, not_final: false });
      }
    });

    it("books a second try after the bank did not pay, and a re-send after a debit never sent", async () => {
      const bounced = await failedFirstTry(await addRentWeek());
      const retryId = await book(bounced);
      expect(await retryOf(retryId)).toMatchObject({
        kind: "second_try",
        state: "booked",
        dueOn: today(),
        reason: null,
        madePaymentId: null,
        renterToldAt: null,
        endedAt: null,
      });
      const unsent = await failedFirstTry(await addRentWeek(), NOT_SENT);
      await book(unsent, "resend");
    });

    it("refuses the wrong kind for the failure, and any try after a failure that allows none", async () => {
      const bounced = await failedFirstTry(await addRentWeek());
      expect(await postgresErrorCodeOf(book(bounced, "resend"))).toBe(CHECK_VIOLATION);
      const unsent = await failedFirstTry(await addRentWeek(), NOT_SENT);
      expect(await postgresErrorCodeOf(book(unsent, "second_try"))).toBe(CHECK_VIOLATION);
      for (const code of ["account_closed", "charge_exceeds_source_limit", "unmatched", null]) {
        const failed = await failedFirstTry(await addRentWeek(), code);
        for (const kind of ["second_try", "resend"] as const) {
          expect(await postgresErrorCodeOf(book(failed, kind)), `${code} ${kind}`).toBe(
            CHECK_VIOLATION,
          );
        }
      }
    });

    it("refuses a re-send of a debit not sent that is not final yet", async () => {
      const paymentId = await debitPart(await addRentWeek());
      await change(operatorAId, paymentId, {
        status: "failed",
        failureCode: NOT_SENT,
        settledAt: new Date(),
      });
      expect(await postgresErrorCodeOf(book(paymentId, "resend"))).toBe(CHECK_VIOLATION);
    });

    it("refuses a debit that has not failed, and a bond payment", async () => {
      const pending = await debitPart(await addRentWeek());
      expect(await postgresErrorCodeOf(book(pending))).toBe(CHECK_VIOLATION);
      const rental = rentalOf[operatorAId]!;
      const [bond] = await as(operatorAId, (tx) =>
        tx
          .insert(schema.payments)
          .values({
            operatorId: operatorAId,
            renterId: rental.renterId,
            rentalId: rental.rentalId,
            purpose: "bond",
            method: "becs_debit",
            amountCents: RENT_CENTS,
            status: "pending",
            stripeCheckoutSessionId: stripeId("cs"),
            stripePaymentIntentId: stripeId("pi"),
          })
          .returning({ id: schema.payments.id }),
      );
      await fail(bond!.id);
      expect(await postgresErrorCodeOf(book(bond!.id))).toBe(CHECK_VIOLATION);
    });

    it("books a second try only after a first try or its re-send, and a re-send only after a first try", async () => {
      /** A week whose first debit failed, tried again as booked: the new debit, failed in turn. */
      const triedAgain = async (kind: RetryKind, first: string, then: string) => {
        const week = await addRentWeek();
        const retryId = await book(await failedFirstTry(week, first), kind);
        const again = await debitPart(week, { tryNumber: 2, tryKind: kind });
        await markMade(retryId, again);
        await fail(again, then);
        return again;
      };
      // After a second try: never a third, nor a re-send of one that was not sent.
      const unpaidTwice = await triedAgain("second_try", BOUNCED, BOUNCED);
      expect(await postgresErrorCodeOf(book(unpaidTwice))).toBe(CHECK_VIOLATION);
      const secondNotSent = await triedAgain("second_try", BOUNCED, NOT_SENT);
      expect(await postgresErrorCodeOf(book(secondNotSent, "resend"))).toBe(CHECK_VIOLATION);
      // After a re-send that was not sent either: never sent a third time.
      const notSentTwice = await triedAgain("resend", NOT_SENT, NOT_SENT);
      expect(await postgresErrorCodeOf(book(notSentTwice, "resend"))).toBe(CHECK_VIOLATION);

      // After a try the business asked for: never the app's to try again.
      const asked = await debitPart(await addRentWeek(), { tryKind: "by_business" });
      await fail(asked);
      expect(await postgresErrorCodeOf(book(asked))).toBe(CHECK_VIOLATION);

      // After a re-send the bank then did not pay: its one second try.
      await book(await triedAgain("resend", NOT_SENT, BOUNCED));
    });

    it("refuses a failed debit with no parts recorded: there would be nothing to size", async () => {
      const rental = rentalOf[operatorAId]!;
      const [empty] = await as(operatorAId, (tx) =>
        tx
          .insert(schema.payments)
          .values({
            operatorId: operatorAId,
            renterId: rental.renterId,
            rentalId: rental.rentalId,
            purpose: "one_off_debit",
            method: "becs_debit",
            amountCents: CHARGE_CENTS,
            status: "pending",
            mandateId: rental.mandateId,
            requestedAt: new Date(),
          })
          .returning({ id: schema.payments.id }),
      );
      await fail(empty!.id);
      expect(await postgresErrorCodeOf(book(empty!.id))).toBe(CHECK_VIOLATION);
    });

    it("books one of a kind per failed debit, for good", async () => {
      const bounced = await failedFirstTry(await addRentWeek());
      const retryId = await book(bounced);
      expect(await postgresErrorCodeOf(book(bounced))).toBe(UNIQUE_VIOLATION);
      await setRetry(retryId, { state: "nothing_owing", endedAt: new Date() });
      expect(await postgresErrorCodeOf(book(bounced))).toBe(UNIQUE_VIOLATION);
    });

    it("books a second try for a day ahead, within the longest setting, and a re-send for today", async () => {
      const day = (days: number) => ({ dueOn: addDays(today(), days) });
      const bounced = await failedFirstTry(await addRentWeek());
      expect(await postgresErrorCodeOf(book(bounced, "second_try", day(-1)))).toBe(CHECK_VIOLATION);
      expect(await postgresErrorCodeOf(book(bounced, "second_try", day(9)))).toBe(CHECK_VIOLATION);
      await book(bounced, "second_try", day(8));
      // The 8 covers the longest setting from any day of the week, and a day for the clocks.
      const LONGEST_AHEAD_DAYS = 8;
      for (let weekday = 0; weekday < 7; weekday += 1) {
        const from = addDays("2026-12-14", weekday);
        const longest = addWorkingDays(from, MAXIMUM_SECOND_TRY_WORKING_DAYS);
        expect(longest <= addDays(from, LONGEST_AHEAD_DAYS - 1), from).toBe(true);
      }
      const unsent = await failedFirstTry(await addRentWeek(), NOT_SENT);
      expect(await postgresErrorCodeOf(book(unsent, "resend", day(2)))).toBe(CHECK_VIOLATION);
      expect(await postgresErrorCodeOf(book(unsent, "resend", day(-2)))).toBe(CHECK_VIOLATION);
      await book(unsent, "resend", day(1));
    });

    it("starts booked, with nothing yet told or made", async () => {
      const bounced = await failedFirstTry(await addRentWeek());
      expect(
        await postgresErrorCodeOf(
          book(bounced, "second_try", { state: "nothing_owing", endedAt: new Date() }),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await postgresErrorCodeOf(book(bounced, "second_try", { renterToldAt: new Date() })),
      ).toBe(CHECK_VIOLATION);
    });
  });

  describe("while booked", () => {
    it("records once when the Renter was told the day, as their email is sent", async () => {
      const retryId = await book(await failedFirstTry(await addRentWeek()));
      for (const renterToldAt of [
        new Date(Date.now() - 2 * HOUR_MS),
        new Date(Date.now() + HOUR_MS),
      ]) {
        expect(await postgresErrorCodeOf(setRetry(retryId, { renterToldAt }))).toBe(
          CHECK_VIOLATION,
        );
      }
      const toldAt = new Date();
      await setRetry(retryId, { renterToldAt: toldAt });
      expect((await retryOf(retryId))!.renterToldAt).toEqual(toldAt);
      expect(await postgresErrorCodeOf(setRetry(retryId, { renterToldAt: new Date() }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await postgresErrorCodeOf(setRetry(retryId, { renterToldAt: null }))).toBe(
        CHECK_VIOLATION,
      );
    });

    it("never says a Renter was told the day of a re-send: it is ours", async () => {
      const retryId = await book(await failedFirstTry(await addRentWeek(), NOT_SENT), "resend");
      expect(await postgresErrorCodeOf(setRetry(retryId, { renterToldAt: new Date() }))).toBe(
        CHECK_VIOLATION,
      );
    });

    it("keeps its day, its kind and the debit it is for", async () => {
      const retryId = await book(await failedFirstTry(await addRentWeek()));
      const other = await failedFirstTry(await addRentWeek());
      for (const values of [
        { dueOn: addDays(today(), 2) },
        { kind: "resend" as const },
        { paymentId: other },
      ]) {
        expect(await postgresErrorCodeOf(setRetry(retryId, values))).toBe(PERMISSION_DENIED);
      }
    });
  });

  describe("making it", () => {
    it("is made by a debit of the failed debit's own part, once, and then never changes", async () => {
      const week = await addRentWeek();
      const retryId = await book(await failedFirstTry(week));
      const madeId = await debitPart(week, { tryNumber: 2, tryKind: "second_try" });
      await markMade(retryId, madeId);
      expect(await retryOf(retryId)).toMatchObject({ state: "made", madePaymentId: madeId });
      for (const values of [
        { state: "booked" as const, madePaymentId: null, endedAt: null },
        { state: "lapsed" as const, reason: "not_made" as const, madePaymentId: null },
        { updatedAt: new Date() },
      ]) {
        expect(await postgresErrorCodeOf(setRetry(retryId, values))).toBe(CHECK_VIOLATION);
      }
    });

    it("refuses a later try with no booked row, or once that row has ended", async () => {
      const week = await addRentWeek();
      const bounced = await failedFirstTry(week);
      const again = () => debitPart(week, { tryNumber: 2, tryKind: "second_try" });
      expect(await postgresErrorCodeOf(again())).toBe(CHECK_VIOLATION);
      const retryId = await book(bounced);
      await setRetry(retryId, { state: "stopped", reason: "no_direct_debit", endedAt: new Date() });
      expect(await postgresErrorCodeOf(again())).toBe(CHECK_VIOLATION);
    });

    it("refuses a second try while the Renter's email about the failure is still to go", async () => {
      const week = await addRentWeek();
      const bounced = await failedFirstTry(week);
      const retryId = await book(bounced);
      const rental = rentalOf[operatorAId]!;
      const [toRenter, toBusiness] = await as(operatorAId, (tx) =>
        tx
          .insert(schema.debitFailureNotices)
          .values(
            (["renter", "business"] as const).map((reader) => ({
              operatorId: operatorAId,
              rentalId: rental.rentalId,
              paymentId: bounced,
              failureCode: BOUNCED,
              reader,
            })),
          )
          .returning({ id: schema.debitFailureNotices.id }),
      );
      const again = () => debitPart(week, { tryNumber: 2, tryKind: "second_try" });
      expect(await postgresErrorCodeOf(again())).toBe(CHECK_VIOLATION);

      // The business's own email is not what the Renter waits to hear: only the Renter's counts.
      const end = (noticeId: string, state: "no_address" | "gave_up") =>
        as(operatorAId, (tx) =>
          tx
            .update(schema.debitFailureNotices)
            .set({ state })
            .where(eq(schema.debitFailureNotices.id, noticeId)),
        );
      await end(toBusiness!.id, "gave_up");
      expect(await postgresErrorCodeOf(again())).toBe(CHECK_VIOLATION);

      // Ended without being sent: that is final, so nothing more is waited for.
      await end(toRenter!.id, "no_address");
      await markMade(retryId, await again());
    });

    it("refuses a later try of another kind than the row booked", async () => {
      const week = await addRentWeek();
      await book(await failedFirstTry(week, NOT_SENT), "resend");
      expect(
        await postgresErrorCodeOf(debitPart(week, { tryNumber: 2, tryKind: "second_try" })),
      ).toBe(CHECK_VIOLATION);
      await debitPart(week, { tryNumber: 2, tryKind: "resend" });
    });

    it("refuses a try before its day and after its 7 days", async () => {
      const early = await addRentWeek();
      await book(await failedFirstTry(early), "second_try", { dueOn: addDays(today(), 1) });
      const tryEarly = () => debitPart(early, { tryNumber: 2, tryKind: "second_try" });
      expect(await postgresErrorCodeOf(tryEarly())).toBe(CHECK_VIOLATION);

      const late = await addRentWeek();
      const retryId = await book(await failedFirstTry(late));
      const tryLate = () => debitPart(late, { tryNumber: 2, tryKind: "second_try" });
      // The app's own number of days (`RETRY_LAPSE_DAYS`), so the two cannot drift apart.
      await age(retryId, { dueOn: addDays(today(), -(RETRY_LAPSE_DAYS + 1)) });
      expect(await postgresErrorCodeOf(tryLate())).toBe(CHECK_VIOLATION);
      await age(retryId, { dueOn: addDays(today(), -RETRY_LAPSE_DAYS) });
      await markMade(retryId, await tryLate());
    });

    it("never takes more for a part than the failed debit asked for it", async () => {
      const week = await addRentWeek();
      const PART_CENTS = RENT_CENTS - 100_00;
      const bounced = await debitPart(week, { cents: PART_CENTS });
      await fail(bounced);
      const retryId = await book(bounced);
      const again = (cents: number) =>
        debitPart(week, { tryNumber: 2, tryKind: "second_try", cents });
      expect(await postgresErrorCodeOf(again(PART_CENTS + 1))).toBe(CHECK_VIOLATION);
      expect(await postgresErrorCodeOf(again(RENT_CENTS))).toBe(CHECK_VIOLATION);
      // Less is fine: some of it was paid another way since.
      await markMade(retryId, await again(PART_CENTS - 50_00));
    });

    it("refuses a part of a second try or a re-send that belongs to no debit", async () => {
      const week = await addRentWeek();
      await book(await failedFirstTry(week));
      const rental = rentalOf[operatorAId]!;
      const loose = as(operatorAId, (tx) =>
        tx.insert(schema.debitItems).values({
          operatorId: operatorAId,
          rentalId: rental.rentalId,
          paymentId: null,
          ledgerLineId: week.lineId,
          instalment: 1,
          amountCents: 0,
          tryNumber: 2,
          tryKind: "second_try",
        }),
      );
      expect(await postgresErrorCodeOf(loose)).toBe(CHECK_VIOLATION);
    });

    it("refuses a re-send while it is not certain the first debit never reached Stripe", async () => {
      const week = await addRentWeek();
      const unsent = await failedFirstTry(week, NOT_SENT);
      await book(unsent, "resend");
      // As if "not sent" were not final after all: both could then be at the bank.
      await superuser.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx
          .update(schema.payments)
          .set({ notSentFinalAt: null })
          .where(eq(schema.payments.id, unsent));
      });
      expect(await postgresErrorCodeOf(debitPart(week, { tryNumber: 2, tryKind: "resend" }))).toBe(
        CHECK_VIOLATION,
      );
    });

    it("goes by the debit's own time for a week's rent, as every week's debit does", async () => {
      const week = await addRentWeek();
      const retryId = await book(await failedFirstTry(week), "second_try", {
        dueOn: addDays(today(), 2),
      });
      const tryAt = (daysAhead: number) =>
        debitPart(week, {
          tryNumber: 2,
          tryKind: "second_try",
          requestedAt: new Date(Date.now() + daysAhead * DAY_MS),
        });
      expect(await postgresErrorCodeOf(tryAt(1))).toBe(CHECK_VIOLATION);
      expect(await postgresErrorCodeOf(tryAt(10))).toBe(CHECK_VIOLATION);
      await markMade(retryId, await tryAt(2));
    });

    it("refuses a re-send once Stripe turns out to have had the first debit and the bank bounced it", async () => {
      const week = await addRentWeek();
      const unsent = await failedFirstTry(week, NOT_SENT);
      await book(unsent, "resend");
      // Found at Stripe after all, and failed there: no longer a debit that never left us.
      await change(operatorAId, unsent, { failureCode: BOUNCED });
      expect(await postgresErrorCodeOf(debitPart(week, { tryNumber: 2, tryKind: "resend" }))).toBe(
        CHECK_VIOLATION,
      );
    });

    it("is marked made only by a debit of this kind for the failed debit's own parts", async () => {
      const week = await addRentWeek();
      const bounced = await failedFirstTry(week);
      const retryId = await book(bounced);
      // Another week's first debit: not a try at this failed debit's part.
      const otherWeek = await debitPart(await addRentWeek());
      expect(await postgresErrorCodeOf(markMade(retryId, otherWeek))).toBe(CHECK_VIOLATION);
      // A debit with no parts recorded.
      const rental = rentalOf[operatorAId]!;
      const [empty] = await as(operatorAId, (tx) =>
        tx
          .insert(schema.payments)
          .values({
            operatorId: operatorAId,
            renterId: rental.renterId,
            rentalId: rental.rentalId,
            purpose: "one_off_debit",
            method: "becs_debit",
            amountCents: RENT_CENTS,
            status: "pending",
            mandateId: rental.mandateId,
            requestedAt: new Date(),
          })
          .returning({ id: schema.payments.id }),
      );
      expect(await postgresErrorCodeOf(markMade(retryId, empty!.id))).toBe(CHECK_VIOLATION);
      // The failed debit itself.
      expect(await postgresErrorCodeOf(markMade(retryId, bounced))).toBe(CHECK_VIOLATION);
      // Its own second try, but already at Stripe: marked as it is reserved, never later.
      const madeId = await debitPart(week, { tryNumber: 2, tryKind: "second_try" });
      await change(operatorAId, madeId, { stripePaymentIntentId: stripeId("pi") });
      expect(await postgresErrorCodeOf(markMade(retryId, madeId))).toBe(CHECK_VIOLATION);
    });

    it("says made only with its debit, and why only when it lapsed or was stopped", async () => {
      const retryId = await book(await failedFirstTry(await addRentWeek()));
      const endedAt = new Date();
      for (const values of [
        { state: "made" as const, endedAt },
        { state: "lapsed" as const, endedAt },
        { state: "stopped" as const, endedAt },
        { state: "nothing_owing" as const, reason: "paused" as const, endedAt },
        { state: "lapsed" as const, reason: "paused" as const },
      ]) {
        expect(await postgresErrorCodeOf(setRetry(retryId, values))).toBe(CHECK_VIOLATION);
      }
      await setRetry(retryId, { state: "lapsed", reason: "paused", endedAt });
      expect(await retryOf(retryId)).toMatchObject({ state: "lapsed", reason: "paused" });
    });
  });

  describe("a one-off charge's part of a second try", () => {
    /** A one-off charge whose own debit bounced, with a second try booked and left as time would leave it. */
    async function bouncedCharge(toldDaysAgo: number | null) {
      const charge = await addNoticedCharge();
      const retryId = await book(await failedFirstTry(charge), "second_try", {
        dueOn: addDays(today(), 3),
      });
      await age(retryId, {
        dueOn: today(),
        ...(toldDaysAgo === null
          ? {}
          : { renterToldAt: new Date(Date.now() - toldDaysAgo * DAY_MS) }),
      });
      return {
        retryId,
        tryAgain: () => debitPart(charge, { tryNumber: 2, tryKind: "second_try" }),
      };
    }

    it("is taken when the Renter was emailed the day at least the notice days before it", async () => {
      const { retryId, tryAgain } = await bouncedCharge(3);
      await markMade(retryId, await tryAgain());
    });

    it("is never dated ahead of the clock, so a fast clock cannot take it early", async () => {
      const charge = await addNoticedCharge();
      const retryId = await book(await failedFirstTry(charge), "second_try", {
        dueOn: addDays(today(), 3),
      });
      await setRetry(retryId, { renterToldAt: new Date() });
      expect(
        await postgresErrorCodeOf(
          debitPart(charge, {
            tryNumber: 2,
            tryKind: "second_try",
            requestedAt: new Date(Date.now() + 3 * DAY_MS),
          }),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it("is refused when the Renter was never emailed the day, or too late", async () => {
      expect(await postgresErrorCodeOf((await bouncedCharge(null)).tryAgain())).toBe(
        CHECK_VIOLATION,
      );
      expect(await postgresErrorCodeOf((await bouncedCharge(2)).tryAgain())).toBe(CHECK_VIOLATION);
    });

    it("goes by the rental's own notice days when they are longer than the least allowed", async () => {
      const LONGER_NOTICE_DAYS = 5;
      const { rentalId } = rentalOf[operatorAId]!;
      const setNoticeDays = (days: number | null) =>
        superuser.db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx.execute(
            days === null
              ? sql`update rentals set settings_snapshot = settings_snapshot - 'oneOffNoticeDays'
                  where id = ${rentalId}`
              : sql`update rentals set settings_snapshot = jsonb_set(settings_snapshot,
                  '{oneOffNoticeDays}', to_jsonb(${days}::int)) where id = ${rentalId}`,
          );
        });
      const [before] = await as(operatorAId, (tx) =>
        tx
          .select({ days: sql<number | null>`(settings_snapshot ->> 'oneOffNoticeDays')::int` })
          .from(schema.rentals)
          .where(eq(schema.rentals.id, rentalId)),
      );
      await setNoticeDays(LONGER_NOTICE_DAYS);
      try {
        // Told 4 days before: enough for the least allowed, not for this rental's 5.
        expect(
          await postgresErrorCodeOf((await bouncedCharge(LONGER_NOTICE_DAYS - 1)).tryAgain()),
        ).toBe(CHECK_VIOLATION);
        const inTime = await bouncedCharge(LONGER_NOTICE_DAYS);
        await markMade(inTime.retryId, await inTime.tryAgain());
      } finally {
        await setNoticeDays(before?.days ?? null);
      }
    });

    it("keeps a re-send to the notice the Renter was emailed for the charge itself", async () => {
      const charge = await addNoticedCharge();
      const unsent = await failedFirstTry(charge, NOT_SENT);
      await book(unsent, "resend");
      // Inside the charge's own notice (its day came today): sent again.
      await debitPart(charge, { tryNumber: 2, tryKind: "resend" });

      const lapsed = await addNoticedCharge();
      await book(await failedFirstTry(lapsed, NOT_SENT), "resend");
      // The charge's notice ran out before the re-send: nothing is taken without a new one.
      await superuser.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`
          update debit_notices set notice_date = notice_date - 8
          where id = (select notice_id from debit_plans where ledger_line_id = ${lapsed.lineId})`);
      });
      expect(
        await postgresErrorCodeOf(debitPart(lapsed, { tryNumber: 2, tryKind: "resend" })),
      ).toBe(CHECK_VIOLATION);
    });
  });

  describe("kept to its business, and kept", () => {
    it("cannot be booked for, read or changed by another business", async () => {
      const bounced = await failedFirstTry(await addRentWeek());
      // Business B naming A's failed debit: it cannot see it, so nothing allows the try.
      expect(
        await postgresErrorCodeOf(
          as(operatorBId, (tx) =>
            tx.insert(schema.debitRetries).values({
              operatorId: operatorBId,
              rentalId: rentalOf[operatorBId]!.rentalId,
              paymentId: bounced,
              kind: "second_try",
              dueOn: today(),
            }),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      // Business B writing a row as A's: refused the same way, before anything is written.
      expect(
        await postgresErrorCodeOf(
          as(operatorBId, (tx) =>
            tx.insert(schema.debitRetries).values({
              operatorId: operatorAId,
              rentalId: rentalOf[operatorAId]!.rentalId,
              paymentId: bounced,
              kind: "second_try",
              dueOn: today(),
            }),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      const retryId = await book(bounced);
      expect(await retryOf(retryId, operatorBId)).toBeUndefined();
      const changed = await setRetry(
        retryId,
        { state: "stopped", reason: "superseded", endedAt: new Date() },
        operatorBId,
      );
      expect(changed).toEqual([]);
      expect((await retryOf(retryId))!.state).toBe("booked");
    });

    it("gives the admin logins nothing", async () => {
      expect(await postgresErrorCodeOf(admin.db.select().from(schema.debitRetries).limit(1))).toBe(
        PERMISSION_DENIED,
      );
    });

    it("is never removed", async () => {
      const retryId = await book(await failedFirstTry(await addRentWeek()));
      expect(
        await postgresErrorCodeOf(
          as(operatorAId, (tx) =>
            tx.delete(schema.debitRetries).where(eq(schema.debitRetries.id, retryId)),
          ),
        ),
      ).toBe(PERMISSION_DENIED);
      expect(
        await postgresErrorCodeOf(
          superuser.db.delete(schema.debitRetries).where(eq(schema.debitRetries.id, retryId)),
        ),
      ).toBeDefined();
      expect(await retryOf(retryId)).toBeDefined();
    });
  });

  describe("the nightly run's list of businesses", () => {
    const debitsDue = async (): Promise<string[]> => {
      const result = (await web.db.execute(
        sql`SELECT app.operators_with_debits_due() AS id`,
      )) as unknown as { rows: { id: string }[] };
      return result.rows.map((row) => row.id);
    };

    it("names a business with a try whose day has come, until that try has ended", async () => {
      // Business B has no Stripe account here: only a try due can put it on the list.
      expect(await debitsDue()).not.toContain(operatorBId);
      const bounced = await debitPart(await addRentWeek(operatorBId), {}, operatorBId);
      await fail(bounced, BOUNCED, operatorBId);
      const retryId = await book(
        bounced,
        "second_try",
        { dueOn: addDays(today(), 1) },
        operatorBId,
      );
      expect(await debitsDue()).not.toContain(operatorBId);
      await age(retryId, { dueOn: today() });
      expect(await debitsDue()).toContain(operatorBId);
      await setRetry(
        retryId,
        { state: "lapsed", reason: "not_made", endedAt: new Date() },
        operatorBId,
      );
      expect(await debitsDue()).not.toContain(operatorBId);
    });

    it("never names an archived business", async () => {
      const bounced = await debitPart(await addRentWeek(operatorBId), {}, operatorBId);
      await fail(bounced, BOUNCED, operatorBId);
      const retryId = await book(bounced, "second_try", {}, operatorBId);
      expect(await debitsDue()).toContain(operatorBId);
      const archive = (archivedAt: Date | null) =>
        superuser.db
          .update(schema.operators)
          .set({ archivedAt })
          .where(eq(schema.operators.id, operatorBId));
      await archive(new Date());
      try {
        expect(await debitsDue()).not.toContain(operatorBId);
      } finally {
        await archive(null);
        await setRetry(
          retryId,
          { state: "lapsed", reason: "not_made", endedAt: new Date() },
          operatorBId,
        );
      }
    });

    it("keeps the list to the web app's own login", async () => {
      expect(
        await postgresErrorCodeOf(admin.db.execute(sql`SELECT app.operators_with_debits_due()`)),
      ).toBe(PERMISSION_DENIED);
      const seen = await as(operatorBId, (tx) =>
        tx
          .select({ id: schema.debitRetries.id })
          .from(schema.debitRetries)
          .where(and(eq(schema.debitRetries.operatorId, operatorAId))),
      );
      expect(seen).toEqual([]);
    });
  });
});
