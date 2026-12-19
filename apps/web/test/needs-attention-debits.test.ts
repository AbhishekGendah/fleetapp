import { todayInTimeZone } from "@fleetapp/core";
import { paymentMandates, payments } from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { loadDirectDebitsEnded } from "../src/lib/dashboard/direct-debits-ended";
import { MOST_OF_A_KIND } from "../src/lib/dashboard/fleet-overview";
import { loadOverdueRentals } from "../src/lib/dashboard/overdue-rentals";
import { setDebitsPaused } from "../src/lib/debits/debit-pause";
import { debitsForOperator } from "../src/lib/debits/debit-run";
import { recordPayment } from "../src/lib/ledger/ledger-records";
import { handlePaymentEvent, type PaymentDependencies } from "../src/lib/payments/payment-accounts";
import { applyMandateStatus } from "../src/lib/payments/renter-payment-records";
import { createStandInPayments, type StandInPayments } from "../src/lib/payments/stand-in-provider";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit } from "./debit-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";

const PERTH = "Australia/Perth";
const GRACE_DAYS = 2;
/** The test booking's weekly rent (attemptTestBooking), owing twice: the first week and the debited one. */
const RENT_CENTS = 350_00;
const OVER_LIMIT_CODE = "charge_exceeds_source_limit";
const ACCOUNT_CLOSED_CODE = "account_closed";

/**
 * What Needs attention reads about debits that failed and direct debits
 * that ended (docs/plans/phase-4-slice-6.md, step 6b), against Stripe's
 * stand-in, one business at a time (rules 1 to 3).
 */
describe("Needs attention: failed debits and ended direct debits", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let stripe: StandInPayments;
  let businessCount = 0;
  const kit = paymentsTestKit(() => ({ web, stripe }));
  const debitKit = debitTestKit(() => ({ web, superuser }));

  const deps = (): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => new Date(),
  });
  const today = () => todayInTimeZone(new Date(), PERTH);

  async function newBusiness(isStripeConnected = true): Promise<ActingUser> {
    businessCount += 1;
    const owner = await seedOperatorWithUser(admin, `Attention Debits ${businessCount} Pty Ltd`);
    if (isStripeConnected) {
      await kit.connectStripe(owner);
    }
    return owner;
  }

  /** A rental out whose week's debit the bank (or Stripe) answered as given. */
  async function debitAnswered(owner: ActingUser, failureCode: string | null) {
    const rental = await debitKit.rentalOut(owner);
    await debitsForOperator(deps(), owner.operatorId);
    const [debit] = await withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select({ intentId: payments.stripePaymentIntentId })
        .from(payments)
        .where(
          and(
            eq(payments.operatorId, owner.operatorId),
            eq(payments.rentalId, rental.rentalId),
            eq(payments.status, "pending"),
          ),
        ),
    );
    const event = stripe.settleDebit(
      debit!.intentId!,
      failureCode === null,
      failureCode === null ? undefined : { failureCode },
    );
    await handlePaymentEvent(deps(), event.payload, event.signature);
    return rental;
  }

  const overdueOf = (owner: ActingUser) =>
    loadOverdueRentals(web.db, owner.operatorId, {
      today: today(),
      graceDays: GRACE_DAYS,
      limit: MOST_OF_A_KIND,
    });

  const endedOf = (owner: ActingUser, limit = MOST_OF_A_KIND) =>
    loadDirectDebitsEnded(web.db, owner.operatorId, limit);

  /** The Renter's bank (or the Renter) ends their working direct debit, as Stripe's news records it. */
  async function endDirectDebit(owner: ActingUser, renterId: string, now = new Date()) {
    await withTenant(web.db, owner.operatorId, async (tx) => {
      const [mandate] = await tx
        .select({ stripeMandateId: paymentMandates.stripeMandateId })
        .from(paymentMandates)
        .where(
          and(
            eq(paymentMandates.operatorId, owner.operatorId),
            eq(paymentMandates.renterId, renterId),
            eq(paymentMandates.status, "active"),
          ),
        );
      await applyMandateStatus(
        tx,
        owner.operatorId,
        { mandateId: mandate!.stripeMandateId, stripeStatus: "inactive" },
        now,
      );
    });
  }

  /** The Renter sets up a new direct debit (their Stripe customer is already there). */
  async function addNewDirectDebit(owner: ActingUser, renterId: string, status: string) {
    await superuser.db.execute(sql`
      insert into payment_mandates (operator_id, renter_id, method, status,
        stripe_setup_intent_id, stripe_payment_method_id, stripe_mandate_id, set_up_at, activated_at)
      values (${owner.operatorId}, ${renterId}, 'becs_debit', ${status},
        'seti_new' || md5(random()::text), 'pm_new' || md5(random()::text),
        'mandate_new' || md5(random()::text), now(),
        ${status === "active" ? sql`now()` : sql`null`})`);
  }

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  describe("an overdue rental", () => {
    it("carries why its debit failed", async () => {
      const owner = await newBusiness();
      const { rentalId } = await debitAnswered(owner, ACCOUNT_CLOSED_CODE);

      const found = await overdueOf(owner);

      expect(found.items.map((rental) => [rental.rentalId, rental.failedDebit])).toEqual([
        [
          rentalId,
          // The account is closed: no second try is booked after it.
          {
            failureCode: ACCOUNT_CLOSED_CODE,
            failureSource: "bank",
            retry: null,
            wasSecondTry: false,
            isPaused: false,
          },
        ],
      ]);
      expect(found.overLimit).toBeNull();
    });

    it("carries no reason when no debit failed for the overdue money", async () => {
      const owner = await newBusiness();
      // The week's debit is paid; the first week, never paid, is the overdue money.
      const { rentalId } = await debitAnswered(owner, null);

      const found = await overdueOf(owner);

      expect(found.items.map((rental) => [rental.rentalId, rental.failedDebit])).toEqual([
        [rentalId, null],
      ]);
    });

    it("counts the debits refused over the Stripe limit, each once, until they are paid", async () => {
      const owner = await newBusiness();
      const first = await debitAnswered(owner, OVER_LIMIT_CODE);
      await debitAnswered(owner, OVER_LIMIT_CODE);
      await debitAnswered(owner, ACCOUNT_CLOSED_CODE);

      const found = await overdueOf(owner);
      expect(found.overLimit?.count).toBe(2);
      expect(found.overLimit!.since.getTime()).toBeLessThanOrEqual(Date.now());
      // Counted over every overdue rental, not only the ones shown.
      const firstOnly = await loadOverdueRentals(web.db, owner.operatorId, {
        today: today(),
        graceDays: GRACE_DAYS,
        limit: 1,
      });
      expect(firstOnly.items).toHaveLength(1);
      expect(firstOnly.overLimit?.count).toBe(2);

      await recordPayment(web.db, owner, first.rentalId, {
        amountCents: 2 * RENT_CENTS,
        method: "cash",
        reference: null,
        occurredOn: today(),
      });
      expect((await overdueOf(owner)).overLimit?.count).toBe(1);
    });

    it("never reads another business's failed debits", async () => {
      const owner = await newBusiness();
      const other = await newBusiness();
      await debitAnswered(owner, OVER_LIMIT_CODE);

      expect(await overdueOf(other)).toEqual({ total: 0, items: [], overLimit: null });
    });
  });

  describe("direct debits ended", () => {
    it("lists a Renter with a car out whose direct debit ended, longest ended first", async () => {
      const owner = await newBusiness();
      const later = await debitKit.rentalOut(owner);
      const earlier = await debitKit.rentalOut(owner);
      await debitKit.rentalOut(owner);
      const earlierEnd = new Date(Date.now() - 60_000);
      await endDirectDebit(owner, later.renterId);
      await endDirectDebit(owner, earlier.renterId, earlierEnd);

      const found = await endedOf(owner);

      expect(found.total).toBe(2);
      expect(found.items.map((ended) => ended.rentalId)).toEqual([
        earlier.rentalId,
        later.rentalId,
      ]);
      expect(found.items[0]).toMatchObject({
        renterId: earlier.renterId,
        vehicleId: earlier.vehicleId,
        endedAt: earlierEnd,
      });
      expect(await endedOf(owner, 1)).toMatchObject({
        total: 2,
        items: [{ rentalId: earlier.rentalId }],
      });
    });

    it("is one line for a Renter with two cars out, naming the one out longest", async () => {
      const owner = await newBusiness();
      const first = await debitKit.rentalOut(owner, {
        handedOverAt: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000),
      });
      await debitKit.rentalOut(owner, { renterId: first.renterId });
      await endDirectDebit(owner, first.renterId);

      const found = await endedOf(owner);

      expect(found.items.map((ended) => ended.rentalId)).toEqual([first.rentalId]);
    });

    it("leaves out a Renter with a new direct debit working or being checked", async () => {
      const owner = await newBusiness();
      const working = await debitKit.rentalOut(owner);
      const checking = await debitKit.rentalOut(owner);
      await endDirectDebit(owner, working.renterId);
      await endDirectDebit(owner, checking.renterId);
      await addNewDirectDebit(owner, working.renterId, "active");
      await addNewDirectDebit(owner, checking.renterId, "waiting");

      expect(await endedOf(owner)).toEqual({ total: 0, items: [] });
    });

    it("leaves out a rental whose debits the business has paused, and one that is not out", async () => {
      const owner = await newBusiness();
      const paused = await debitKit.rentalOut(owner);
      const back = await debitKit.rentalOut(owner);
      await endDirectDebit(owner, paused.renterId);
      await endDirectDebit(owner, back.renterId);
      expect((await endedOf(owner)).total).toBe(2);

      await setDebitsPaused(web.db, owner, paused.rentalId, { reason: "Pays by transfer" });
      await superuser.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(
          sql`update rentals set status = 'closed', returned_at = now() where id = ${back.rentalId}`,
        );
      });

      expect(await endedOf(owner)).toEqual({ total: 0, items: [] });
    });

    it("shows nothing while the business can't take payments by Stripe", async () => {
      const owner = await newBusiness(false);
      const { renterId } = await debitKit.rentalOut(owner);
      await endDirectDebit(owner, renterId);

      expect(await endedOf(owner)).toEqual({ total: 0, items: [] });
    });

    it("never reads another business's Renters", async () => {
      const owner = await newBusiness();
      const other = await newBusiness();
      const { renterId } = await debitKit.rentalOut(owner);
      await endDirectDebit(owner, renterId);

      expect((await endedOf(owner)).total).toBe(1);
      expect(await endedOf(other)).toEqual({ total: 0, items: [] });
    });
  });
});
