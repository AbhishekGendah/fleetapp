import { randomUUID } from "node:crypto";

import { addDays, type DebitProblem, debitDescription, todayInTimeZone } from "@fleetapp/core";
import {
  activityLog,
  debitItems,
  operators,
  paymentLedgerLines,
  paymentMandates,
  payments,
  stripeCheckouts,
} from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { setDebitsPaused } from "../src/lib/debits/debit-pause";
import { changeDebitPlan } from "../src/lib/debits/debit-plans";
import { loadRentalDebits, wasRefusedOverLimitRecently } from "../src/lib/debits/debit-queries";
import {
  debitsForOperator,
  followUpForOperator,
  runDebitFollowUp,
  runDebitJob,
} from "../src/lib/debits/debit-run";
import {
  closeDisconnectedPayments,
  loadDisconnectedPayments,
} from "../src/lib/payments/disconnected-payments";
import { loadRentalDebitState } from "../src/lib/debits/rental-debits";
import { listChargeTypes } from "../src/lib/ledger/charge-types";
import { loadRentalLedger } from "../src/lib/ledger/ledger-queries";
import { addCharge, recordPayment, reverseLine } from "../src/lib/ledger/ledger-records";
import { PAID_IN_STRIPE } from "../src/lib/money/closed-payment-input";
import {
  handlePaymentEvent,
  loadPaymentAccount,
  type PaymentDependencies,
} from "../src/lib/payments/payment-accounts";
import {
  createStandInPayments,
  STAND_IN_BOUNCE_CODE,
  type SignedEvent,
  type StandInPayments,
} from "../src/lib/payments/stand-in-provider";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit, noticeTestKit, OUT_FOR_MS } from "./debit-fixtures";
import { oneAfterTheOther } from "./lock-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";
import { addTestRenter } from "./rental-fixtures";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The test booking's weekly rent (attemptTestBooking). */
const RENT_CENTS = 350_00;
const LOCK_RENTAL = "select id from rentals where id = $1 for no key update";

function stripeId(prefix: string): string {
  return `${prefix}_standin${randomUUID().replaceAll("-", "")}`;
}

/**
 * Weekly debits (docs/plans/phase-4-slice-5.md) against Stripe's stand-in:
 * the week's rent asked for once, counted only once Stripe says it cleared,
 * capped at what is owing, recovered after a crash without a second debit,
 * refunds and disputes as new ledger lines, one-off charges as the business
 * chose, kept to the business (rule 3) and safe against the rental's other
 * changes (the lock order).
 */
describe("weekly debits", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let superuserClient: Client;
  let stripe: StandInPayments;
  let actor: ActingUser;
  let otherActor: ActingUser;
  const kit = paymentsTestKit(() => ({ web, stripe }));

  const depsAt = (now: Date): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => now,
  });
  const runAt = (now: Date, owner: ActingUser = actor) =>
    debitsForOperator(depsAt(now), owner.operatorId);
  /** The payments code keeping each debit problem it meets, as a run or Stripe's message does. */
  function collectingAt(now: Date): { deps: PaymentDependencies; problems: DebitProblem[] } {
    const problems: DebitProblem[] = [];
    return {
      deps: { ...depsAt(now), reportDebitProblem: (problem) => void problems.push(problem) },
      problems,
    };
  }
  const deliver = (event: SignedEvent, now = new Date()) =>
    handlePaymentEvent(depsAt(now), event.payload, event.signature);

  const debitKit = debitTestKit(() => ({ web, superuser }));
  const { addDirectDebit } = debitKit;
  const rentalOut = (
    owner: ActingUser = actor,
    options: { renterId?: string; handedOverAt?: Date } = {},
  ) => debitKit.rentalOut(owner, options);

  async function debitsOf(rentalId: string, owner: ActingUser = actor) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(payments)
        .where(and(eq(payments.operatorId, owner.operatorId), eq(payments.rentalId, rentalId))),
    );
  }

  /** The rental's debit parts: each in a debit, or left out of one (no debit, nothing taken). */
  async function partsOf(rentalId: string) {
    return withTenant(web.db, actor.operatorId, (tx) =>
      tx
        .select({
          ledgerLineId: debitItems.ledgerLineId,
          paymentId: debitItems.paymentId,
          instalment: debitItems.instalment,
          amountCents: debitItems.amountCents,
          leftOutReason: debitItems.leftOutReason,
        })
        .from(debitItems)
        .where(eq(debitItems.rentalId, rentalId))
        .orderBy(debitItems.createdAt, debitItems.instalment),
    );
  }

  async function payCash(rentalId: string, amountCents: number) {
    await recordPayment(web.db, actor, rentalId, {
      amountCents,
      method: "cash",
      reference: null,
      occurredOn: "2026-11-09",
    });
  }

  const INVOICE_ONLY = { plan: "not_debited", weeks: null, isStripeReady: true } as const;

  async function onlyDebit(rentalId: string) {
    const all = await debitsOf(rentalId);
    expect(all).toHaveLength(1);
    return all[0]!;
  }

  /** The rental's one first try, whatever was sent again or tried again after it (step 6c). */
  async function firstTry(rentalId: string) {
    const firsts = (await debitsOf(rentalId)).filter((debit) => debit.attempt === 1);
    expect(firsts).toHaveLength(1);
    return firsts[0]!;
  }

  async function ledgerOf(rentalId: string) {
    return loadRentalLedger(web.db, actor.operatorId, rentalId);
  }

  function madeFor(paymentId: string) {
    return stripe.debitsMade().filter((debit) => debit.request.paymentId === paymentId);
  }

  async function typeId(label: string, owner: ActingUser = actor): Promise<string> {
    return (await listChargeTypes(web.db, owner.operatorId)).find((type) => type.label === label)!
      .id;
  }

  async function addCleaning(
    rentalId: string,
    collection: Parameters<typeof addCharge>[3]["collection"],
    amountCents = 120_00,
    owner: ActingUser = actor,
  ) {
    const added = await addCharge(web.db, owner, rentalId, {
      chargeTypeId: await typeId("Cleaning", owner),
      amountCents,
      description: "Interior cleaning",
      effectiveOn: todayInTimeZone(new Date(), "Australia/Perth"),
      collection,
    });
    if (added.status !== "saved") {
      throw new Error(added.status);
    }
    return added.lineId;
  }

  /**
   * As the charge's invoice email leaves it (docs/plans/one-off-charge-notice.md):
   * its plan's first debit day, `days` from today on the business's (Perth) clock.
   */
  const notices = noticeTestKit(() => ({ superuser }));
  async function giveNotice(ledgerLineId: string, days = 0, owner: ActingUser = actor) {
    const noticeDate = addDays(todayInTimeZone(new Date(), "Australia/Perth"), days);
    await notices.giveNotice(owner, ledgerLineId, noticeDate);
  }

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    superuserClient = new Client({ connectionString: inject("superuserUrl") });
    await superuserClient.connect();
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
    actor = await seedOperatorWithUser(admin, "Weekly Debits Pty Ltd");
    otherActor = await seedOperatorWithUser(admin, "Other Debits Pty Ltd");
    await kit.connectStripe(actor);
    await kit.connectStripe(otherActor);
  });

  afterAll(async () => {
    await superuserClient.end();
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  describe("the week's debit", () => {
    it("asks Stripe for the second week's rent once, by car and week, never the first week", async () => {
      const { rentalId, vehicleId, handedOverAt } = await rentalOut();
      const now = new Date();

      await runAt(now);
      await runAt(now);
      const debit = await onlyDebit(rentalId);
      expect(debit).toMatchObject({
        purpose: "scheduled_debit",
        amountCents: RENT_CENTS,
        status: "pending",
        periodStartsAt: new Date(handedOverAt.getTime() + 7 * DAY_MS),
      });
      const [made] = madeFor(debit.id);
      expect(
        stripe.debitsMade().filter((each) => each.request.paymentId === debit.id),
      ).toHaveLength(1);
      expect(made!.read.paymentIntentId).toBe(debit.stripePaymentIntentId);
      const [car] = await superuser.db
        .execute<{ rego: string }>(sql`select rego from vehicles where id = ${vehicleId}`)
        .then((result) => result.rows);
      expect(made!.request.description).toBe(
        debitDescription(
          { kind: "rent", weekStartsAt: debit.periodStartsAt! },
          car!.rego,
          "Australia/Perth",
        ),
      );
      expect(made!.request.description).not.toContain("Sam");
      // Pending is never counted as paid (decision 2).
      expect((await ledgerOf(rentalId)).balanceCents).toBe(2 * RENT_CENTS);
    });

    it("runs two at once and still asks once", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      await Promise.all([runAt(now), runAt(now)]);
      const debit = await onlyDebit(rentalId);
      expect(madeFor(debit.id)).toHaveLength(1);
    });

    it("counts the money only once Stripe says it cleared, once however often it is told", async () => {
      const { rentalId } = await rentalOut();
      await runAt(new Date());
      const debit = await onlyDebit(rentalId);
      const cleared = stripe.settleDebit(debit.stripePaymentIntentId!, true, { feeCents: 2_10 });

      expect(await deliver(cleared)).toBe("handled");
      expect(await deliver(cleared)).toBe("repeat");
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "succeeded",
        stripeFeeCents: 2_10,
      });
      const ledger = await ledgerOf(rentalId);
      const paid = ledger.lines.filter((line) => line.kind === "payment");
      expect(paid).toEqual([
        expect.objectContaining({
          amountCents: RENT_CENTS,
          method: "becs_debit",
          isFromStripe: true,
        }),
      ]);
      expect(ledger.balanceCents).toBe(RENT_CENTS);
      // Stripe's line is never offered for reversal, and refused if tried (decision 8).
      expect(ledger.reversibleIds.has(paid[0]!.id)).toBe(false);
      const reversed = await reverseLine(
        web.db,
        actor,
        { rentalId, lineId: paid[0]!.id },
        { note: "Wrong" },
        "2026-11-10",
      );
      expect(reversed.status).toBe("not_reversible");
    });

    it("adds no line when the bank bounces it, and keeps Stripe's reason", async () => {
      const { rentalId } = await rentalOut();
      await runAt(new Date());
      const debit = await onlyDebit(rentalId);
      await deliver(stripe.settleDebit(debit.stripePaymentIntentId!, false));
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: STAND_IN_BOUNCE_CODE,
        failureSource: "bank",
      });
      expect((await ledgerOf(rentalId)).lines.some((line) => line.kind === "payment")).toBe(false);
    });

    it("takes no more than is owing less what is pending, and nothing under 50c or in credit", async () => {
      const capped = await rentalOut();
      await recordPayment(web.db, actor, capped.rentalId, {
        amountCents: 2 * RENT_CENTS - 100_00,
        method: "cash",
        reference: null,
        occurredOn: "2026-11-09",
      });
      await runAt(new Date());
      expect((await onlyDebit(capped.rentalId)).amountCents).toBe(100_00);

      const tiny = await rentalOut();
      await recordPayment(web.db, actor, tiny.rentalId, {
        amountCents: 2 * RENT_CENTS - 49,
        method: "cash",
        reference: null,
        occurredOn: "2026-11-09",
      });
      const inCredit = await rentalOut();
      await recordPayment(web.db, actor, inCredit.rentalId, {
        amountCents: 3 * RENT_CENTS,
        method: "cash",
        reference: null,
        occurredOn: "2026-11-09",
      });
      await runAt(new Date());
      expect(await debitsOf(tiny.rentalId)).toEqual([]);
      expect(await debitsOf(inCredit.rentalId)).toEqual([]);
    });

    it("closes a week with nothing left to take, so a charge added later is never debited as rent (review A-05)", async () => {
      const { rentalId } = await rentalOut();
      await payCash(rentalId, 2 * RENT_CENTS);
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toEqual([]);
      const [week, ...others] = await partsOf(rentalId);
      expect(others).toEqual([]);
      expect(week).toMatchObject({
        paymentId: null,
        instalment: 1,
        amountCents: 0,
        leftOutReason: "nothing_owing",
      });
      const logged = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ actorType: activityLog.actorType, entityType: activityLog.entityType })
          .from(activityLog)
          .where(
            and(
              eq(activityLog.entityId, week!.ledgerLineId),
              eq(activityLog.action, "left_out_of_debit"),
            ),
          ),
      );
      expect(logged).toEqual([{ actorType: "system", entityType: "ledger_line" }]);

      // An invoice-only charge added while the week is still inside its 7 days.
      await addCleaning(rentalId, INVOICE_ONLY);
      await runAt(new Date());
      await runAt(new Date(Date.now() + DAY_MS));
      expect(await debitsOf(rentalId)).toEqual([]);
      expect(await partsOf(rentalId)).toHaveLength(1);
    });

    it("takes only what is owing for the week itself when a later charge is owing too", async () => {
      const { rentalId } = await rentalOut();
      await payCash(rentalId, 2 * RENT_CENTS - 100_00);
      await addCleaning(rentalId, INVOICE_ONLY);
      await runAt(new Date());
      const debit = await onlyDebit(rentalId);
      expect(debit.amountCents).toBe(100_00);
      expect(await partsOf(rentalId)).toEqual([
        expect.objectContaining({ paymentId: debit.id, amountCents: 100_00 }),
      ]);
    });

    it("counts what was paid against the oldest charge first, so an older charge leaves the week owing", async () => {
      const { rentalId } = await rentalOut();
      const added = await addCharge(web.db, actor, rentalId, {
        chargeTypeId: await typeId("Cleaning"),
        amountCents: 120_00,
        description: "Interior cleaning",
        // Before the second week began, a day and a half ago.
        effectiveOn: addDays(todayInTimeZone(new Date(), "Australia/Perth"), -5),
        collection: INVOICE_ONLY,
      });
      expect(added.status).toBe("saved");
      await payCash(rentalId, 2 * RENT_CENTS);
      await runAt(new Date());
      expect((await onlyDebit(rentalId)).amountCents).toBe(120_00);
    });

    it("leaves a week over 7 days old owing", async () => {
      const { rentalId } = await rentalOut(actor, {
        handedOverAt: new Date(Date.now() - 14 * DAY_MS - HOUR_MS),
      });
      // Weeks 2 and 3 are charged; only week 3 started in the last 7 days.
      await runAt(new Date());
      const debit = await onlyDebit(rentalId);
      expect(debit.periodStartsAt!.getTime()).toBeGreaterThan(Date.now() - 7 * DAY_MS);
    });

    it("skips a paused rental, and never debits later a week that began while paused", async () => {
      const { rentalId } = await rentalOut();
      expect(
        await setDebitsPaused(web.db, actor, rentalId, { reason: "Payment arrangement" }),
      ).toBe("done");
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toEqual([]);
      expect(await setDebitsPaused(web.db, actor, rentalId, null)).toBe("done");
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toEqual([]);
    });

    it("reserves nothing for a direct debit whose Renter is not a Stripe customer", async () => {
      const renterId = await addTestRenter(web, actor);
      await withTenant(web.db, actor.operatorId, (tx) =>
        tx.insert(paymentMandates).values({
          operatorId: actor.operatorId,
          renterId,
          method: "becs_debit",
          status: "active",
          stripeSetupIntentId: stripeId("seti"),
          stripePaymentMethodId: stripeId("pm"),
          stripeMandateId: stripeId("mandate"),
          setUpAt: new Date(),
          activatedAt: new Date(),
        }),
      );
      const { rentalId } = await rentalOut(actor, { renterId });
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toEqual([]);
    });

    it("skips a suspended business, and one whose Stripe can't take debits", async () => {
      const business = await seedOperatorWithUser(admin, "Suspended Debits Pty Ltd");
      await kit.connectStripe(business);
      const { rentalId } = await rentalOut(business);
      await superuser.db.execute(
        sql`update operators set suspended_at = now() where id = ${business.operatorId}`,
      );
      expect(await runAt(new Date(), business)).toEqual({ done: 0, isCutShort: false });
      expect(await debitsOf(rentalId, business)).toEqual([]);
    });

    it("shows a debit refused over the BECS limit as failed, and the reminder again", async () => {
      const { rentalId } = await rentalOut();
      stripe.refuseNextDebits(1, "charge_exceeds_source_limit");
      await runAt(new Date());
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: "charge_exceeds_source_limit",
        failureSource: "stripe_refused",
      });
      expect(await wasRefusedOverLimitRecently(web.db, actor.operatorId, new Date())).toBe(true);
    });

    it("gives one Renter's three cars three debits on its one direct debit, a credit on one lowering none", async () => {
      // As a business pays for its cars: one direct debit, a debit per car (business Renters decision 6).
      const businessId = await addTestRenter(web, actor, "Acme Rides Pty Ltd");
      await addDirectDebit(actor, businessId);
      const cars = [
        await rentalOut(actor, { renterId: businessId }),
        await rentalOut(actor, { renterId: businessId }),
        await rentalOut(actor, { renterId: businessId }),
      ];
      await recordPayment(web.db, actor, cars[0]!.rentalId, {
        amountCents: 5 * RENT_CENTS,
        method: "cash",
        reference: null,
        occurredOn: "2026-11-09",
      });
      await runAt(new Date());
      expect(await debitsOf(cars[0]!.rentalId)).toEqual([]);
      for (const car of cars.slice(1)) {
        expect((await onlyDebit(car.rentalId)).amountCents).toBe(RENT_CENTS);
      }
      const mandates = new Set(
        (await Promise.all(cars.slice(1).map((car) => onlyDebit(car.rentalId)))).map(
          (debit) => debit.mandateId,
        ),
      );
      expect(mandates.size).toBe(1);
    });
  });

  describe("when something goes wrong part way", () => {
    it("asks again with the same key after a lost answer, leaving one under 15 minutes alone", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await runAt(now);
      const reserved = await onlyDebit(rentalId);
      expect(reserved.stripePaymentIntentId).toBeNull();

      await runAt(new Date(now.getTime() + 10 * MINUTE_MS));
      expect((await onlyDebit(rentalId)).stripePaymentIntentId).toBeNull();
      await runAt(new Date(now.getTime() + 20 * MINUTE_MS));
      const recovered = await onlyDebit(rentalId);
      expect(madeFor(reserved.id)).toHaveLength(1);
      expect(recovered.stripePaymentIntentId).toBe(madeFor(reserved.id)[0]!.read.paymentIntentId);
    });

    it("after 23 hours finds the debit Stripe made by our ID, or marks it not sent and sends it again once, as a new debit", async () => {
      const found = await rentalOut();
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await runAt(now);
      const lost = await onlyDebit(found.rentalId);
      await runAt(new Date(now.getTime() + 24 * HOUR_MS));
      expect((await onlyDebit(found.rentalId)).stripePaymentIntentId).toBe(
        madeFor(lost.id)[0]!.read.paymentIntentId,
      );

      const never = await rentalOut();
      stripe.failNextDebitRequests(1);
      await runAt(now);
      const unsent = await onlyDebit(never.rentalId);
      await runAt(new Date(now.getTime() + 24 * HOUR_MS));
      expect(await firstTry(never.rentalId)).toMatchObject({
        status: "failed",
        failureCode: "not_sent",
      });
      // Final now, so it is sent again that night (step 6c): a debit of its own, never the old one.
      const again = (await debitsOf(never.rentalId)).find((debit) => debit.attempt === 2);
      expect(again).toMatchObject({
        status: "pending",
        amountCents: unsent.amountCents,
        periodStartsAt: unsent.periodStartsAt,
      });
      await runAt(new Date(now.getTime() + 25 * HOUR_MS));
      expect(madeFor(unsent.id)).toEqual([]);
      expect(madeFor(again!.id)).toHaveLength(1);
      expect(await debitsOf(never.rentalId)).toHaveLength(2);
    });

    /** What Stripe would have been asked for this debit, made at the stand-in only now. */
    async function makeAtStripeLate(paymentId: string, amountCents?: number) {
      const [row] = (
        await superuser.db.execute<{
          account: string;
          customer: string;
          method: string;
          mandate: string;
          amount: number;
        }>(sql`select a.stripe_account_id as account, c.stripe_customer_id as customer,
            m.stripe_payment_method_id as method, m.stripe_mandate_id as mandate,
            p.amount_cents as amount
          from payments p
          join stripe_accounts a on a.operator_id = p.operator_id
          join renter_stripe_customers c on c.renter_id = p.renter_id
          join payment_mandates m on m.id = p.mandate_id
          where p.id = ${paymentId}`)
      ).rows;
      const answer = await stripe.createDebit(row!.account, {
        paymentId,
        customerId: row!.customer,
        paymentMethodId: row!.method,
        mandateId: row!.mandate,
        amountCents: amountCents ?? row!.amount,
        description: "Made late",
      });
      if (answer.status !== "sent") {
        throw new Error("The stand-in refused it.");
      }
      return answer.debit.paymentIntentId;
    }

    it("records a debit marked not sent that Stripe says succeeded, with its payment line", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.failNextDebitRequests(1);
      await runAt(now);
      await runAt(new Date(now.getTime() + 24 * HOUR_MS));
      const unsent = await firstTry(rentalId);
      expect(unsent).toMatchObject({ status: "failed", failureCode: "not_sent" });
      const paymentIntentId = await makeAtStripeLate(unsent.id);

      expect(await deliver(stripe.settleDebit(paymentIntentId, true))).toBe("handled");
      expect(await firstTry(rentalId)).toMatchObject({
        status: "succeeded",
        failureCode: null,
        stripePaymentIntentId: paymentIntentId,
      });
      expect((await ledgerOf(rentalId)).balanceCents).toBe(RENT_CENTS);
    });

    // Review of step 6b part 2, finding B1: tied to an entry by hand, Stripe's later news of
    // the same debit would put its money on the ledger a second time.
    it("never ties an entry by hand to a debit marked not sent, so Stripe's later news is counted once", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.failNextDebitRequests(1);
      await runAt(now);
      await runAt(new Date(now.getTime() + 24 * HOUR_MS));
      const unsent = await firstTry(rentalId);
      expect(unsent).toMatchObject({ status: "failed", failureCode: "not_sent" });

      expect(
        await recordPayment(web.db, actor, rentalId, {
          amountCents: unsent.amountCents,
          method: PAID_IN_STRIPE,
          reference: null,
          occurredOn: todayInTimeZone(now, "Australia/Perth"),
          forPaymentId: unsent.id,
        }),
      ).toEqual({ status: "payment_not_recordable" });
      const paymentLines = async () =>
        (await ledgerOf(rentalId)).lines.filter((line) => line.kind === "payment");
      const before = await paymentLines();

      const paymentIntentId = await makeAtStripeLate(unsent.id);
      expect(await deliver(stripe.settleDebit(paymentIntentId, true))).toBe("handled");
      const added = (await paymentLines()).slice(before.length);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ amountCents: unsent.amountCents, isFromStripe: true });
    });

    it("alerts AGS when a debit Stripe refused later says it succeeded", async () => {
      const { rentalId } = await rentalOut();
      stripe.refuseNextDebits(1, "charge_exceeds_transaction_limit");
      await runAt(new Date());
      const refused = await onlyDebit(rentalId);
      // Stripe answers the same request as before for 24 hours, a refusal too; after that a debit
      // can exist under our ID all the same (asked again, or made in the business's own account).
      stripe.forgetDebitRequests();
      const paymentIntentId = await makeAtStripeLate(refused.id);
      const message = stripe.settleDebit(paymentIntentId, true);
      const { deps, problems } = collectingAt(new Date());
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await handlePaymentEvent(deps, message.payload, message.signature);
        expect(logged).toHaveBeenCalledWith(
          expect.stringContaining("marked failed is no longer failed at Stripe"),
          { operatorId: actor.operatorId, paymentId: refused.id, kind: "paid_after_failed" },
        );
      } finally {
        logged.mockRestore();
      }
      expect(problems).toEqual([
        { kind: "paid_after_failed", operatorId: actor.operatorId, id: refused.id },
      ]);
      expect((await onlyDebit(rentalId)).status).toBe("failed");
    });

    it("tells AGS of a debit with no answer, then of it marked not sent (review A-02)", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.failNextDebitRequests(1);
      const first = collectingAt(now);
      await debitsForOperator(first.deps, actor.operatorId);
      const debit = await onlyDebit(rentalId);
      expect(first.problems).toContainEqual({
        kind: "no_answer",
        operatorId: actor.operatorId,
        id: debit.id,
      });

      const later = collectingAt(new Date(now.getTime() + 24 * HOUR_MS));
      await debitsForOperator(later.deps, actor.operatorId);
      expect(later.problems).toContainEqual({
        kind: "not_sent",
        operatorId: actor.operatorId,
        id: debit.id,
      });
    });

    it("closes a debit found at Stripe that does not match ours, for a person to check (leftover W10)", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.failNextDebitRequests(1);
      await runAt(now);
      const reserved = await onlyDebit(rentalId);
      // Under our ID at Stripe, but not for the amount we reserved.
      await makeAtStripeLate(reserved.id, RENT_CENTS + 1);

      const { deps, problems } = collectingAt(new Date(now.getTime() + 24 * HOUR_MS));
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await debitsForOperator(deps, actor.operatorId);
      } finally {
        logged.mockRestore();
      }
      expect(problems).toContainEqual({
        kind: "unmatched",
        operatorId: actor.operatorId,
        id: reserved.id,
      });
      // Closed, so it no longer counts as money on its way; never applied to the ledger.
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: "unmatched",
        stripePaymentIntentId: null,
      });
      expect((await ledgerOf(rentalId)).lines.filter((line) => line.kind === "payment")).toEqual(
        [],
      );
    });

    it("looks a reserved debit up instead of asking again once its rental is paused", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.failNextDebitRequests(1);
      await runAt(now);
      const reserved = await onlyDebit(rentalId);
      await setDebitsPaused(web.db, actor, rentalId, { reason: "Arrangement" });
      await runAt(new Date(now.getTime() + 20 * MINUTE_MS));
      expect(madeFor(reserved.id)).toEqual([]);
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: "not_sent",
      });
    });

    it("matches Stripe's message before its ID was saved, by our ID, amount, customer and mandate", async () => {
      const { rentalId } = await rentalOut();
      stripe.loseNextDebitAnswers(1);
      await runAt(new Date());
      const reserved = await onlyDebit(rentalId);
      const [made] = madeFor(reserved.id);
      expect(await deliver(stripe.settleDebit(made!.read.paymentIntentId, true))).toBe("handled");
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "succeeded",
        stripePaymentIntentId: made!.read.paymentIntentId,
      });
      expect((await ledgerOf(rentalId)).balanceCents).toBe(RENT_CENTS);
    });

    it("reads again a debit pending over 7 days, and with its late message adds one line", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      await runAt(now);
      const debit = await onlyDebit(rentalId);
      const message = stripe.settleDebit(debit.stripePaymentIntentId!, true);
      await runAt(new Date(now.getTime() + 8 * DAY_MS));
      expect(await deliver(message)).toBe("handled");
      const ledger = await ledgerOf(rentalId);
      expect(ledger.lines.filter((line) => line.kind === "payment")).toHaveLength(1);
      expect((await onlyDebit(rentalId)).status).toBe("succeeded");
    });
  });

  describe("the follow-up between nightly runs", () => {
    const followUpAt = (now: Date) => runDebitFollowUp(depsAt(now));

    /** A debit reserved by the nightly run at `now`, with no answer from Stripe saved. */
    async function unansweredDebit(now: Date, owner: ActingUser = actor) {
      const { rentalId } = await rentalOut(owner);
      stripe.failNextDebitRequests(1);
      await runAt(now, owner).catch(() => undefined);
      const [reserved] = await debitsOf(rentalId, owner);
      expect(reserved).toMatchObject({ status: "pending", stripePaymentIntentId: null });
      return { rentalId, paymentId: reserved!.id };
    }

    /** Sets a rental or direct debit as time would leave it, its rules skipped. */
    async function setAsLeft(statement: ReturnType<typeof sql>) {
      await superuser.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(statement);
      });
    }

    it("asks Stripe again an hour later for a debit it never answered, once (review A-01)", async () => {
      const now = new Date();
      const { rentalId, paymentId } = await unansweredDebit(now);
      // Too soon: the first request may still be under way.
      await followUpAt(new Date(now.getTime() + 10 * MINUTE_MS));
      expect(madeFor(paymentId)).toEqual([]);
      await followUpAt(new Date(now.getTime() + HOUR_MS));
      await followUpAt(new Date(now.getTime() + 2 * HOUR_MS));
      const [made, ...others] = madeFor(paymentId);
      expect(others).toEqual([]);
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "pending",
        stripePaymentIntentId: made!.read.paymentIntentId,
      });
    });

    it("saves the answer that was lost for a debit Stripe did make, and never makes a second", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await runAt(now);
      const reserved = await onlyDebit(rentalId);
      expect(reserved.stripePaymentIntentId).toBeNull();
      await followUpAt(new Date(now.getTime() + HOUR_MS));
      const [made, ...others] = madeFor(reserved.id);
      expect(others).toEqual([]);
      expect((await onlyDebit(rentalId)).stripePaymentIntentId).toBe(made!.read.paymentIntentId);
    });

    it("only looks a debit up, never asks again, once the car is back or the direct debit has ended", async () => {
      const now = new Date();
      const back = await unansweredDebit(now);
      await setAsLeft(
        sql`update rentals set status = 'returned', returned_at = now() where id = ${back.rentalId}`,
      );
      const ended = await unansweredDebit(now);
      await setAsLeft(sql`update payment_mandates set status = 'inactive', ended_at = now(),
        end_reason = 'cancelled'
        where id = (select mandate_id from payments where id = ${ended.paymentId})`);
      await followUpAt(new Date(now.getTime() + HOUR_MS));
      for (const debit of [back, ended]) {
        expect(madeFor(debit.paymentId)).toEqual([]);
        expect(await onlyDebit(debit.rentalId)).toMatchObject({
          status: "failed",
          failureCode: "not_sent",
        });
      }
    });

    it("never asks again for a charge reversed or paid since the first ask (review of the fix)", async () => {
      const now = new Date();
      const anHourOn = new Date(now.getTime() + HOUR_MS);
      // A week's rent, then paid in cash before the follow-up.
      const paid = await unansweredDebit(now);
      await payCash(paid.rentalId, 2 * RENT_CENTS);
      // A one-off charge with its own debit, then reversed before the follow-up.
      const { rentalId } = await rentalOut();
      const lineId = await addCleaning(rentalId, {
        plan: "own_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(lineId);
      stripe.failNextDebitRequests(2);
      await runAt(now).catch(() => undefined);
      const reserved = await debitsOf(rentalId);
      const ownDebit = reserved.find((debit) => debit.purpose !== "scheduled_debit")!;
      const weekDebit = reserved.find((debit) => debit.purpose === "scheduled_debit")!;
      expect(ownDebit).toMatchObject({ status: "pending", stripePaymentIntentId: null });
      const reversed = await reverseLine(
        web.db,
        actor,
        { rentalId, lineId },
        { note: "Charged by mistake" },
        todayInTimeZone(new Date(), "Australia/Perth"),
      );
      expect(reversed.status).toBe("saved");

      await followUpAt(anHourOn);
      // Neither is made at Stripe; each ends as not sent. The week's rent still owing is asked again.
      for (const paymentId of [paid.paymentId, ownDebit.id]) {
        expect(madeFor(paymentId)).toEqual([]);
      }
      expect(await onlyDebit(paid.rentalId)).toMatchObject({
        status: "failed",
        failureCode: "not_sent",
      });
      const after = await debitsOf(rentalId);
      expect(after.find((debit) => debit.id === ownDebit.id)).toMatchObject({
        status: "failed",
        failureCode: "not_sent",
      });
      expect(madeFor(weekDebit.id)).toHaveLength(1);
    });

    it("keeps a debit for a later follow-up while only the business can't debit for now (review of the fix)", async () => {
      const business = await seedOperatorWithUser(admin, "Briefly Suspended Pty Ltd");
      await kit.connectStripe(business);
      const now = new Date();
      const { rentalId, paymentId } = await unansweredDebit(now, business);
      const setSuspended = (isSuspended: boolean) =>
        superuser.db.execute(
          sql`update operators set suspended_at = ${isSuspended ? sql`now()` : sql`null`}
            where id = ${business.operatorId}`,
        );
      await setSuspended(true);
      await followUpForOperator(depsAt(new Date(now.getTime() + HOUR_MS)), business.operatorId);
      // Looked up only (Stripe has none), and not given up on.
      expect(madeFor(paymentId)).toEqual([]);
      const [waiting] = await debitsOf(rentalId, business);
      expect(waiting).toMatchObject({ status: "pending", stripePaymentIntentId: null });

      await setSuspended(false);
      await followUpForOperator(depsAt(new Date(now.getTime() + 2 * HOUR_MS)), business.operatorId);
      expect(madeFor(paymentId)).toHaveLength(1);

      // Still suspended a day on, it is marked not sent as before.
      const other = await unansweredDebit(now, business);
      await setSuspended(true);
      await followUpForOperator(
        depsAt(new Date(now.getTime() + 24 * HOUR_MS)),
        business.operatorId,
      );
      const [given] = await debitsOf(other.rentalId, business);
      expect(given).toMatchObject({ status: "failed", failureCode: "not_sent" });
      await setSuspended(false);
    });

    it("says a business was also cut short when one of its debits failed first (review of the fix)", async () => {
      const business = await seedOperatorWithUser(admin, "Failed And Cut Short Pty Ltd");
      await kit.connectStripe(business);
      const now = new Date();
      // Two debits to look up (their rentals paused), with Stripe down for the look-ups.
      for (const debit of [
        await unansweredDebit(now, business),
        await unansweredDebit(now, business),
      ]) {
        await setDebitsPaused(web.db, business, debit.rentalId, { reason: "Arrangement" });
      }
      const lookUp = vi
        .spyOn(stripe, "findDebitByReference")
        .mockRejectedValue(new Error("The stand-in's Stripe is down."));
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        // Time runs out after the first, so the second is never reached: failed and unfinished.
        await expect(
          followUpForOperator(
            depsAt(new Date(now.getTime() + HOUR_MS)),
            business.operatorId,
            () => lookUp.mock.calls.length > 0,
          ),
        ).rejects.toMatchObject({ name: "OperatorWorkFailed", isCutShort: true });
        expect(lookUp).toHaveBeenCalledTimes(1);
      } finally {
        lookUp.mockRestore();
        logged.mockRestore();
      }
    });

    it("carries on with a business's other debits when one can't be read, and reports the business", async () => {
      const business = await seedOperatorWithUser(admin, "Follow-up Debits Pty Ltd");
      await kit.connectStripe(business);
      const now = new Date();
      const unreadable = await unansweredDebit(now, business);
      const other = await unansweredDebit(now, business);
      // The first is looked up, not asked again (its rental paused), and Stripe is down for that.
      await setDebitsPaused(web.db, business, unreadable.rentalId, { reason: "Arrangement" });
      const collected = collectingAt(new Date(now.getTime() + HOUR_MS));
      const lookUp = vi
        .spyOn(stripe, "findDebitByReference")
        .mockRejectedValueOnce(new Error("The stand-in's Stripe is down."));
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await expect(followUpForOperator(collected.deps, business.operatorId)).rejects.toThrow(
          "1 earlier debits could not be finished",
        );
        expect(logged).toHaveBeenCalledWith(
          "One earlier debit could not be finished",
          expect.objectContaining({ paymentId: unreadable.paymentId }),
        );
      } finally {
        lookUp.mockRestore();
        logged.mockRestore();
      }
      expect(collected.problems).toEqual([
        { kind: "unreadable", operatorId: business.operatorId, id: unreadable.paymentId },
      ]);
      expect(madeFor(other.paymentId)).toHaveLength(1);
      const [left] = await debitsOf(unreadable.rentalId, business);
      expect(left).toMatchObject({ status: "pending", stripePaymentIntentId: null });
    });
  });

  describe("a run that runs out of time (review A-02)", () => {
    it("stops between rentals when its time is up, and the follow-up finishes the business", async () => {
      const business = await seedOperatorWithUser(admin, "Slow Stripe Pty Ltd");
      await kit.connectStripe(business);
      const rentalIds = [
        (await rentalOut(business)).rentalId,
        (await rentalOut(business)).rentalId,
      ];
      const debitCount = async () =>
        (await Promise.all(rentalIds.map((rentalId) => debitsOf(rentalId, business)))).flat()
          .length;
      const now = new Date();
      // The first answer from Stripe takes the whole of the run's time.
      let isOutOfTime = false;
      const createDebit = stripe.createDebit.bind(stripe);
      const slow = vi.spyOn(stripe, "createDebit").mockImplementationOnce((...request) => {
        isOutOfTime = true;
        return createDebit(...request);
      });
      try {
        expect(
          await debitsForOperator(depsAt(now), business.operatorId, () => isOutOfTime),
        ).toEqual({ done: 1, isCutShort: true });
      } finally {
        slow.mockRestore();
      }
      expect(await debitCount()).toBe(1);

      // The follow-up, told by the run's record which business was left, does the rest once.
      const left = { kind: "operators", operatorIds: [business.operatorId] } as const;
      const finished = await runDebitFollowUp(depsAt(now), undefined, left);
      expect(finished.unfinishedOperatorIds).not.toContain(business.operatorId);
      await runDebitFollowUp(depsAt(now), undefined, left);
      expect(await debitCount()).toBe(2);
      for (const rentalId of rentalIds) {
        expect(await debitsOf(rentalId, business)).toHaveLength(1);
      }
    });

    it("finishes every business with debits due after a nightly run that was cut off", async () => {
      const business = await seedOperatorWithUser(admin, "Cut Off Run Pty Ltd");
      await kit.connectStripe(business);
      const { rentalId } = await rentalOut(business);
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await runDebitFollowUp(depsAt(new Date()), undefined, { kind: "all" });
      } finally {
        logged.mockRestore();
      }
      expect(await debitsOf(rentalId, business)).toHaveLength(1);
    });

    it("stops between earlier debits too, and says the business is not finished", async () => {
      const business = await seedOperatorWithUser(admin, "Slow Follow-up Pty Ltd");
      await kit.connectStripe(business);
      const now = new Date();
      const rentalIds = [
        (await rentalOut(business)).rentalId,
        (await rentalOut(business)).rentalId,
      ];
      stripe.failNextDebitRequests(2);
      await runAt(now, business);
      const calls = stripe.debitsMade().length;
      expect(
        await followUpForOperator(
          depsAt(new Date(now.getTime() + HOUR_MS)),
          business.operatorId,
          () => stripe.debitsMade().length > calls,
        ),
      ).toEqual({ done: 1, isCutShort: true });
      const debits = (
        await Promise.all(rentalIds.map((rentalId) => debitsOf(rentalId, business)))
      ).flat();
      expect(debits.filter((debit) => debit.stripePaymentIntentId !== null)).toHaveLength(1);
    });
  });

  describe("a disconnected Stripe account (leftover W5)", () => {
    /** A business with one debit at the bank and one reserved with no answer, then disconnected. */
    async function businessWithWaitingDebits(name: string) {
      const business = await seedOperatorWithUser(admin, name);
      await kit.connectStripe(business);
      const sent = await rentalOut(business);
      await runAt(new Date(), business);
      const unanswered = await rentalOut(business);
      stripe.failNextDebitRequests(1);
      await runAt(new Date(), business);
      const account = (await loadPaymentAccount(web.db, business.operatorId))!;
      const disconnect = stripe.signedEvent({
        id: `evt_test_disconnect_${randomUUID()}`,
        type: "v1.account.application.deauthorized",
        accountId: account.stripeAccountId,
      });
      return { business, rentalIds: [sent.rentalId, unanswered.rentalId], disconnect };
    }

    async function waitingOf(business: ActingUser, rentalIds: readonly string[]) {
      return (await Promise.all(rentalIds.map((rentalId) => debitsOf(rentalId, business)))).flat();
    }

    it("closes its debits still waiting as failed for the business to check, and tells AGS", async () => {
      const { business, rentalIds, disconnect } =
        await businessWithWaitingDebits("Disconnected Pty Ltd");
      const before = await waitingOf(business, rentalIds);
      expect(before.map((debit) => debit.status)).toEqual(["pending", "pending"]);

      const { deps, problems } = collectingAt(new Date());
      expect(await handlePaymentEvent(deps, disconnect.payload, disconnect.signature)).toBe(
        "handled",
      );
      const after = await waitingOf(business, rentalIds);
      for (const debit of after) {
        expect(debit).toMatchObject({ status: "failed", failureCode: "stripe_disconnected" });
        expect(debit.settledAt).toBeInstanceOf(Date);
      }
      // Stripe's ID for the one it had made is kept; nothing went on the ledger.
      expect(after.map((debit) => debit.stripePaymentIntentId)).toEqual(
        before.map((debit) => debit.stripePaymentIntentId),
      );
      const ledgerLinks = await withTenant(web.db, business.operatorId, (tx) =>
        tx
          .select({ id: paymentLedgerLines.id })
          .from(paymentLedgerLines)
          .where(inArray(paymentLedgerLines.rentalId, [...rentalIds])),
      );
      expect(ledgerLinks).toEqual([]);
      expect(problems).toHaveLength(2);
      expect(problems).toEqual(
        expect.arrayContaining(
          after.map((debit) => ({
            kind: "closed_on_disconnect",
            operatorId: business.operatorId,
            id: debit.id,
          })),
        ),
      );
      // Each change is in the activity log once, as the system's (rule 19).
      const closingsLogged = async () =>
        Promise.all(
          after.map(async (debit) =>
            (
              await withTenant(web.db, business.operatorId, (tx) =>
                tx
                  .select({
                    actorType: activityLog.actorType,
                    valuesAfter: activityLog.valuesAfter,
                  })
                  .from(activityLog)
                  .where(
                    and(
                      eq(activityLog.operatorId, business.operatorId),
                      eq(activityLog.entityId, debit.id),
                    ),
                  ),
              )
            ).filter(
              (entry) =>
                (entry.valuesAfter as { failureCode?: string } | null)?.failureCode ===
                "stripe_disconnected",
            ),
          ),
        );
      // What it was and for how much is logged too, for checking in Stripe (review B-4).
      const CLOSED_ONCE = [
        {
          actorType: "system",
          valuesAfter: {
            status: "failed",
            failureCode: "stripe_disconnected",
            failureSource: "ours",
            purpose: "scheduled_debit",
            amountCents: RENT_CENTS,
          },
        },
      ];
      expect(await closingsLogged()).toEqual([CLOSED_ONCE, CLOSED_ONCE]);
      // The business sees them in Settings → Payments, by car and Renter, never bank details.
      const listed = await loadDisconnectedPayments(web.db, business.operatorId, {
        requestedPage: 1,
        now: new Date(),
      });
      expect(listed.total).toBe(2);
      expect(listed.payments.map((debit) => debit.id).sort()).toEqual(
        after.map((debit) => debit.id).sort(),
      );
      expect(listed.payments[0]).toMatchObject({
        amountCents: RENT_CENTS,
        purpose: "scheduled_debit",
      });
      expect(
        await loadDisconnectedPayments(web.db, otherActor.operatorId, {
          requestedPage: 1,
          now: new Date(),
        }),
      ).toEqual({
        payments: [],
        total: 0,
        page: 1,
        pageCount: 1,
      });

      // Done once (rule 20): the follow-up closes nothing more, logs nothing more, reports nothing.
      const again = collectingAt(new Date());
      await runDebitFollowUp(again.deps);
      expect(
        again.problems.filter((problem) => problem.operatorId === business.operatorId),
      ).toEqual([]);
      expect(await closingsLogged()).toEqual([CLOSED_ONCE, CLOSED_ONCE]);
    });

    it("is caught by the follow-up when closing them was missed at the time", async () => {
      const { business, rentalIds } = await businessWithWaitingDebits("Missed Disconnect Pty Ltd");
      await markDisconnected(business);
      expect((await waitingOf(business, rentalIds)).map((debit) => debit.status)).toEqual([
        "pending",
        "pending",
      ]);
      const { deps, problems } = collectingAt(new Date());
      await runDebitFollowUp(deps);
      expect((await waitingOf(business, rentalIds)).map((debit) => debit.failureCode)).toEqual([
        "stripe_disconnected",
        "stripe_disconnected",
      ]);
      expect(problems.filter((problem) => problem.operatorId === business.operatorId)).toHaveLength(
        2,
      );
    });

    /** Disconnected, as an account read finds it, with nothing closed at the time. */
    function markDisconnected(business: ActingUser) {
      return superuser.db.execute(
        sql`update stripe_accounts set disconnected_at = now() where operator_id = ${business.operatorId}`,
      );
    }

    /** A new business on Stripe whose Renter has opened Stripe's bond page for a booked rental. */
    async function businessWithBondPage(name: string) {
      const business = await seedOperatorWithUser(admin, name);
      await kit.connectStripe(business);
      const rental = await kit.bookedRental(business);
      const visit = await kit.openedPaymentsLink(business, rental.rentalId);
      const sessionId = await kit.visitStripe(visit, "bond");
      return { business, rentalId: rental.rentalId, sessionId };
    }

    /** The follow-up for every business, and what it told AGS about this one. */
    async function followUpTold(business: ActingUser): Promise<DebitProblem[]> {
      const { deps, problems } = collectingAt(new Date());
      await runDebitFollowUp(deps);
      return problems.filter((problem) => problem.operatorId === business.operatorId);
    }

    // The bond cases live here, not in bond-at-disconnect.test.ts: only this file
    // runs the follow-up for every business (the files share one database).
    it("is caught by the follow-up for a business with only a bond payment still clearing", async () => {
      const { business, rentalId, sessionId } = await businessWithBondPage("Bond Missed Pty Ltd");
      expect(await kit.deliver(stripe.finishCheckout(sessionId, "becs_debit"))).toBe("handled");
      await markDisconnected(business);

      const told = await followUpTold(business);

      const [payment] = await debitsOf(rentalId, business);
      expect(payment).toMatchObject({
        purpose: "bond",
        status: "failed",
        failureCode: "stripe_disconnected",
      });
      expect(told).toEqual([
        { kind: "bond_closed_on_disconnect", operatorId: business.operatorId, id: payment!.id },
      ]);
      expect(await followUpTold(business)).toEqual([]);
    });

    it("is caught by the follow-up for a business with only a bond page not settled", async () => {
      const { business, sessionId } = await businessWithBondPage("Bond Page Missed Pty Ltd");
      await markDisconnected(business);

      const told = await followUpTold(business);

      const [page] = await withTenant(web.db, business.operatorId, (tx) =>
        tx
          .select({ id: stripeCheckouts.id, status: stripeCheckouts.status })
          .from(stripeCheckouts)
          .where(eq(stripeCheckouts.stripeCheckoutSessionId, sessionId)),
      );
      expect(page!.status).toBe("disconnected");
      // Its own kind: the ID is of our record of the page, not of a payment.
      expect(told).toEqual([
        { kind: "bond_page_closed_on_disconnect", operatorId: business.operatorId, id: page!.id },
      ]);
      expect(await followUpTold(business)).toEqual([]);
    });

    it("closes the rest when one cannot be closed, says so, and closes that one the next time", async () => {
      const { business, rentalIds } = await businessWithWaitingDebits("Half Closed Pty Ltd");
      await markDisconnected(business);
      const { deps, problems } = collectingAt(new Date());
      let isFirst = true;
      const failingOnce: PaymentDependencies = {
        ...deps,
        now: () => {
          if (isFirst) {
            isFirst = false;
            throw new Error("the first one cannot be closed");
          }
          return deps.now();
        },
      };
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await expect(closeDisconnectedPayments(failingOnce, business.operatorId)).rejects.toThrow(
          "1 payments of a disconnected account could not be closed",
        );
        expect(logged).toHaveBeenCalledTimes(1);
      } finally {
        logged.mockRestore();
      }
      // One is closed and reported; the one that failed is still waiting, with nothing half-done.
      expect((await waitingOf(business, rentalIds)).map((debit) => debit.status).sort()).toEqual([
        "failed",
        "pending",
      ]);
      expect(problems).toHaveLength(1);

      expect(await closeDisconnectedPayments(deps, business.operatorId)).toBe(1);
      expect((await waitingOf(business, rentalIds)).map((debit) => debit.failureCode)).toEqual([
        "stripe_disconnected",
        "stripe_disconnected",
      ]);
      expect(problems).toHaveLength(2);
    });

    /** The payments code with the business's Stripe account disconnected straight after its next debit is made. */
    function disconnectingAfterNextDebit(business: ActingUser) {
      const { deps, problems } = collectingAt(new Date());
      let isDone = false;
      const createDebit: PaymentDependencies["payments"]["createDebit"] = async (...request) => {
        const answer = await stripe.createDebit(...request);
        if (!isDone) {
          isDone = true;
          await superuser.db.execute(
            sql`update stripe_accounts set disconnected_at = now() where operator_id = ${business.operatorId}`,
          );
        }
        return answer;
      };
      return { deps: { ...deps, payments: { ...stripe, createDebit } }, problems };
    }

    it("makes no further debit once the account is disconnected part-way through a run (review of the fix)", async () => {
      const business = await seedOperatorWithUser(admin, "Mid Run Disconnect Pty Ltd");
      await kit.connectStripe(business);
      const rentalIds = [
        (await rentalOut(business)).rentalId,
        (await rentalOut(business)).rentalId,
      ];
      const { deps } = disconnectingAfterNextDebit(business);
      await debitsForOperator(deps, business.operatorId);
      // One rental's debit went before the disconnect; the other's was never reserved.
      const debits = await waitingOf(business, rentalIds);
      expect(debits).toHaveLength(1);
      expect(debits[0]!.stripePaymentIntentId).not.toBeNull();
    });

    it("marks a debit reserved just before the disconnect as not sent, never as one to check in Stripe (review of the fix)", async () => {
      const business = await seedOperatorWithUser(admin, "Reserved Then Disconnected Pty Ltd");
      await kit.connectStripe(business);
      const { rentalId } = await rentalOut(business);
      // A second debit in the same rental's turn: a "Debit on [date]" charge whose day has come.
      const lineId = await addCleaning(
        rentalId,
        { plan: "own_debit", weeks: null, isStripeReady: true },
        120_00,
        business,
      );
      await giveNotice(lineId, 0, business);
      const { deps, problems } = disconnectingAfterNextDebit(business);
      await debitsForOperator(deps, business.operatorId);

      const debits = await debitsOf(rentalId, business);
      expect(debits).toHaveLength(2);
      const unsent = debits.filter((debit) => debit.stripePaymentIntentId === null);
      expect(unsent).toHaveLength(1);
      expect(unsent[0]).toMatchObject({ status: "failed", failureCode: "not_sent" });
      expect(problems).toContainEqual({
        kind: "not_sent",
        operatorId: business.operatorId,
        id: unsent[0]!.id,
      });
      // The close-out then closes only the one Stripe did make.
      await closeDisconnectedPayments(depsAt(new Date()), business.operatorId);
      const listed = await loadDisconnectedPayments(web.db, business.operatorId, {
        requestedPage: 1,
        now: new Date(),
      });
      expect(listed.payments.map((debit) => debit.id)).toEqual(
        debits.filter((debit) => debit.stripePaymentIntentId !== null).map((debit) => debit.id),
      );
    });

    it("never closes a debit of a business still connected", async () => {
      const { rentalId } = await rentalOut();
      await runAt(new Date());
      expect(await closeDisconnectedPayments(depsAt(new Date()), actor.operatorId)).toBe(0);
      expect((await onlyDebit(rentalId)).status).toBe("pending");
    });
  });

  describe("an archived business (leftover W8)", () => {
    it("gets no new debit, like a suspended one", async () => {
      const business = await seedOperatorWithUser(admin, "Archived Debits Pty Ltd");
      await kit.connectStripe(business);
      const { rentalId } = await rentalOut(business);
      await superuser.db.execute(
        sql`update operators set archived_at = now() where id = ${business.operatorId}`,
      );
      expect(await runAt(new Date(), business)).toEqual({ done: 0, isCutShort: false });
      expect(await debitsOf(rentalId, business)).toEqual([]);
    });
  });

  describe("refunds and disputes of a debit", () => {
    async function clearedDebit() {
      const { rentalId } = await rentalOut();
      await runAt(new Date());
      const debit = await onlyDebit(rentalId);
      await deliver(stripe.settleDebit(debit.stripePaymentIntentId!, true));
      return { rentalId, paymentIntentId: debit.stripePaymentIntentId! };
    }

    it("adds a refund line, and reverses it if the refund fails", async () => {
      const { rentalId, paymentIntentId } = await clearedDebit();
      const { event, objectId } = stripe.takeBackDebit(paymentIntentId, {
        kind: "refund",
        amountCents: 50_00,
      });
      expect(await deliver(event)).toBe("handled");
      expect((await ledgerOf(rentalId)).balanceCents).toBe(RENT_CENTS + 50_00);
      expect(await deliver(stripe.settleTakeBack(objectId, "failed"))).toBe("handled");
      expect((await ledgerOf(rentalId)).balanceCents).toBe(RENT_CENTS);
    });

    it("adds a refund line of what the bank took after a part refund, and a payment line when won", async () => {
      const { rentalId, paymentIntentId } = await clearedDebit();
      await deliver(
        stripe.takeBackDebit(paymentIntentId, { kind: "refund", amountCents: 50_00 }).event,
      );
      const dispute = stripe.takeBackDebit(paymentIntentId, {
        kind: "dispute",
        amountCents: 300_00,
      });
      expect(await deliver(dispute.event)).toBe("handled");
      expect(await deliver(dispute.event)).toBe("repeat");
      expect((await ledgerOf(rentalId)).balanceCents).toBe(RENT_CENTS + 350_00);
      await deliver(stripe.settleTakeBack(dispute.objectId, "returned"));
      const ledger = await ledgerOf(rentalId);
      expect(ledger.balanceCents).toBe(RENT_CENTS + 50_00);
      const links = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ reason: paymentLedgerLines.reason })
          .from(paymentLedgerLines)
          .where(eq(paymentLedgerLines.rentalId, rentalId)),
      );
      expect(links.map((link) => link.reason).sort()).toEqual([
        "dispute_lost",
        "dispute_won",
        "refund",
        "settled",
      ]);
    });
  });

  describe("one-off charges", () => {
    it("takes a noticed charge planned for the next weekly debit with the week's rent", async () => {
      const { rentalId } = await rentalOut();
      const lineId = await addCleaning(rentalId, {
        plan: "next_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(lineId);
      await runAt(new Date());
      expect((await onlyDebit(rentalId)).amountCents).toBe(RENT_CENTS + 120_00);
    });

    it("leaves a charge out of the week's debit before its notice date, and after it lapsed", async () => {
      for (const days of [1, -8]) {
        const { rentalId } = await rentalOut();
        const lineId = await addCleaning(rentalId, {
          plan: "next_debit",
          weeks: null,
          isStripeReady: true,
        });
        await giveNotice(lineId, days);
        await runAt(new Date());
        expect((await onlyDebit(rentalId)).amountCents).toBe(RENT_CENTS);
        const items = await withTenant(web.db, actor.operatorId, (tx) =>
          tx.select().from(debitItems).where(eq(debitItems.ledgerLineId, lineId)),
        );
        expect(items).toEqual([]);
      }
    });

    it("still debits the week's rent when a one-off part is refused, as by a clock running ahead", async () => {
      const { rentalId } = await rentalOut();
      const weekly = await addCleaning(rentalId, {
        plan: "next_debit",
        weeks: null,
        isStripeReady: true,
      });
      const own = await addCleaning(rentalId, {
        plan: "own_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(weekly);
      await giveNotice(own);
      // The server's clock ten minutes ahead of the database's: past the 5-minute margin.
      const { deps, problems } = collectingAt(new Date(Date.now() + 10 * MINUTE_MS));
      await debitsForOperator(deps, actor.operatorId);
      expect((await debitsOf(rentalId)).map((debit) => [debit.purpose, debit.amountCents])).toEqual(
        [["scheduled_debit", RENT_CENTS]],
      );
      // Told to AGS once for the rental, never only logged (leftover N1).
      expect(problems.filter((problem) => problem.id === rentalId)).toEqual([
        { kind: "one_off_refused", operatorId: actor.operatorId, id: rentalId },
      ]);
    });

    it("never debits a charge whose invoice wasn't emailed: no email, no debit", async () => {
      const { rentalId } = await rentalOut();
      await addCleaning(rentalId, { plan: "next_debit", weeks: null, isStripeReady: true });
      await addCleaning(rentalId, { plan: "own_debit", weeks: null, isStripeReady: true });
      const later = new Date(Date.now() + 5 * DAY_MS);
      await runAt(later);
      expect((await onlyDebit(rentalId)).amountCents).toBe(RENT_CENTS);
    });

    it("splits a charge over weekly debits to the cent, and keeps the plan once a part is debited", async () => {
      const { rentalId } = await rentalOut();
      const lineId = await addCleaning(
        rentalId,
        { plan: "split", weeks: 3, isStripeReady: true },
        100_00,
      );
      await giveNotice(lineId);
      await runAt(new Date());
      expect((await onlyDebit(rentalId)).amountCents).toBe(RENT_CENTS + 33_34);
      const items = await withTenant(web.db, actor.operatorId, (tx) =>
        tx.select().from(debitItems).where(eq(debitItems.ledgerLineId, lineId)),
      );
      expect(items).toEqual([expect.objectContaining({ instalment: 1, amountCents: 33_34 })]);
      expect(
        await changeDebitPlan(
          web.db,
          actor,
          { rentalId, ledgerLineId: lineId },
          { plan: "not_debited", weeks: null },
        ),
      ).toBe("already_dealt_with");
    });

    it("records each part at what it takes, and closes a week's rent paid another way", async () => {
      const { rentalId, vehicleId } = await rentalOut();
      const lineId = await addCleaning(
        rentalId,
        { plan: "split", weeks: 3, isStripeReady: true },
        100_00,
      );
      await giveNotice(lineId);
      // Both weeks' rent and all but $20 of the charge are paid in cash.
      await payCash(rentalId, 2 * RENT_CENTS + 80_00);
      await runAt(new Date());
      const debit = await onlyDebit(rentalId);
      expect(debit).toMatchObject({ purpose: "scheduled_debit", amountCents: 20_00 });
      // It takes no rent, so the Renter's bank statement says charges, not rent.
      const [car] = await superuser.db
        .execute<{ rego: string }>(sql`select rego from vehicles where id = ${vehicleId}`)
        .then((result) => result.rows);
      expect(madeFor(debit.id)[0]!.request.description).toBe(
        debitDescription(
          { kind: "one_off", requestedAt: debit.requestedAt! },
          car!.rego,
          "Australia/Perth",
        ),
      );
      const parts = await partsOf(rentalId);
      expect(parts.filter((part) => part.ledgerLineId === lineId)).toEqual([
        expect.objectContaining({ paymentId: debit.id, instalment: 1, amountCents: 20_00 }),
      ]);
      expect(parts.filter((part) => part.ledgerLineId !== lineId)).toEqual([
        expect.objectContaining({ paymentId: null, instalment: 1, amountCents: 0 }),
      ]);
      // The rental's page says so too, and an ordinary week's debit does not.
      expect(await loadRentalDebits(web.db, actor.operatorId, rentalId)).toEqual([
        expect.objectContaining({ id: debit.id, isChargesOnly: true }),
      ]);
      const ordinary = await rentalOut();
      await runAt(new Date());
      expect(await loadRentalDebits(web.db, actor.operatorId, ordinary.rentalId)).toEqual([
        expect.objectContaining({ amountCents: RENT_CENTS, isChargesOnly: false }),
      ]);
    });

    it("counts a one-off part with nothing left to take as done, whatever is charged later", async () => {
      const { rentalId, renterId } = await rentalOut();
      const split = await addCleaning(
        rentalId,
        { plan: "split", weeks: 3, isStripeReady: true },
        100_00,
      );
      const own = await addCleaning(rentalId, {
        plan: "own_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(split);
      await giveNotice(own);
      await payCash(rentalId, 2 * RENT_CENTS + 100_00 + 120_00);
      await runAt(new Date());
      await addCleaning(rentalId, INVOICE_ONLY);
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toEqual([]);
      const parts = await partsOf(rentalId);
      expect(parts).toHaveLength(3);
      expect(parts.every((part) => part.paymentId === null && part.amountCents === 0)).toBe(true);
      const state = await loadRentalDebitState(
        web.db,
        actor.operatorId,
        { id: rentalId, renterId, status: "active", settingsSnapshot: {} },
        { now: new Date(), timeZone: "Australia/Perth" },
      );
      expect(
        state.plans
          .filter((plan) => plan.plan !== "not_debited")
          .map((plan) => [plan.plan, plan.partsDealtWith])
          .sort(),
      ).toEqual([
        ["own_debit", 1],
        ["split", 1],
      ]);
      expect(
        await changeDebitPlan(
          web.db,
          actor,
          { rentalId, ledgerLineId: own },
          { plan: "not_debited", weeks: null },
        ),
      ).toBe("already_dealt_with");
    });

    it("leaves an invoice-only charge, and drops one reversed before it is debited", async () => {
      const { rentalId } = await rentalOut();
      await addCleaning(rentalId, { plan: "not_debited", weeks: null, isStripeReady: true });
      const reversedId = await addCleaning(rentalId, {
        plan: "next_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(reversedId);
      await reverseLine(
        web.db,
        actor,
        { rentalId, lineId: reversedId },
        { note: "Not owed" },
        "2026-11-10",
      );
      await runAt(new Date());
      expect((await onlyDebit(rentalId)).amountCents).toBe(RENT_CENTS);
    });

    it('debits a "Debit on [date]" charge on its own on its date, once, never before, as the system', async () => {
      const { rentalId } = await rentalOut();
      const lineId = await addCleaning(rentalId, {
        plan: "own_debit",
        weeks: null,
        isStripeReady: true,
      });
      const ownDebits = async () =>
        (await debitsOf(rentalId)).filter((debit) => debit.purpose === "one_off_debit");
      await giveNotice(lineId, 1);
      await runAt(new Date());
      expect(await ownDebits()).toEqual([]);
      // A day later (the notice emailed a day earlier), on its date.
      await notices.ageNotice(lineId, 1);
      await runAt(new Date());
      await runAt(new Date());
      const [debit, ...others] = await ownDebits();
      expect(others).toEqual([]);
      expect(debit).toMatchObject({ amountCents: 120_00, periodStartsAt: null });
      expect(madeFor(debit!.id)).toHaveLength(1);
      const [entry] = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ actorType: activityLog.actorType, actorId: activityLog.actorId })
          .from(activityLog)
          .where(and(eq(activityLog.entityId, debit!.id), eq(activityLog.action, "created"))),
      );
      expect(entry).toEqual({ actorType: "system", actorId: null });
    });

    it('debits a "Debit on [date]" charge after the car is back, but not while debits are paused', async () => {
      const { rentalId } = await rentalOut();
      const lineId = await addCleaning(rentalId, {
        plan: "own_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(lineId);
      await setDebitsPaused(web.db, actor, rentalId, { reason: "Talking it over" });
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toEqual([]);
      await setDebitsPaused(web.db, actor, rentalId, null);
      await superuser.db.execute(
        sql`update rentals set status = 'returned', returned_at = now() where id = ${rentalId}`,
      );
      await runAt(new Date());
      expect((await debitsOf(rentalId)).map((debit) => [debit.purpose, debit.amountCents])).toEqual(
        [["one_off_debit", 120_00]],
      );
    });

    it("never debits, nor changes the plan of, a charge that was reversed", async () => {
      const { rentalId } = await rentalOut();
      const lineId = await addCleaning(rentalId, {
        plan: "own_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(lineId);
      await reverseLine(web.db, actor, { rentalId, lineId }, { note: "Not owed" }, "2026-11-10");
      const target = { rentalId, ledgerLineId: lineId };
      expect(
        await changeDebitPlan(web.db, actor, target, { plan: "next_debit", weeks: null }),
      ).toBe("reversed");
      await runAt(new Date());
      expect((await debitsOf(rentalId)).map((debit) => debit.purpose)).toEqual(["scheduled_debit"]);
    });

    it("counts only a charge's own parts debited, so another's debit never locks its plan", async () => {
      // Fixed in the one-off notice slice: the count read every debit item of the business.
      const debited = await rentalOut();
      const splitId = await addCleaning(
        debited.rentalId,
        { plan: "split", weeks: 3, isStripeReady: true },
        90_00,
      );
      await giveNotice(splitId);
      await runAt(new Date());
      const { rentalId, renterId } = await rentalOut();
      const lineId = await addCleaning(rentalId, {
        plan: "next_debit",
        weeks: null,
        isStripeReady: true,
      });
      const clock = { now: new Date(), timeZone: "Australia/Perth" };
      const rental = { id: rentalId, renterId, status: "active" as const, settingsSnapshot: {} };
      const state = await loadRentalDebitState(web.db, actor.operatorId, rental, clock);
      expect(state.plans.find((plan) => plan.ledgerLineId === lineId)?.partsDealtWith).toBe(0);
      const other = await loadRentalDebitState(
        web.db,
        actor.operatorId,
        { ...rental, id: debited.rentalId, renterId: debited.renterId },
        clock,
      );
      expect(other.plans.find((plan) => plan.ledgerLineId === splitId)?.partsDealtWith).toBe(1);
    });

    it("offers no weekly plan once the car is back, and none without a direct debit", async () => {
      const noDebit = await addTestRenter(web, actor);
      const { rentalId } = await rentalOut(actor, { renterId: noDebit });
      const refused = await addCharge(web.db, actor, rentalId, {
        chargeTypeId: await typeId("Cleaning"),
        amountCents: 10_00,
        description: "Cleaning",
        effectiveOn: "2026-11-09",
        collection: { plan: "own_debit", weeks: null, isStripeReady: true },
      });
      expect(refused.status).toBe("collection_not_offered");
    });
  });

  describe("what was paid, charge by charge (review of the A-05 fix)", () => {
    const WEEK_MS = 7 * DAY_MS;
    const NEXT_DEBIT = { plan: "next_debit", weeks: null, isStripeReady: true } as const;
    const aWeekAgo = () => new Date(Date.now() - WEEK_MS);
    const soon = () => new Date(Date.now() + MINUTE_MS);
    /** Out for fifteen and a half days: week 2 began eight and a half days ago, week 3 a day and a half ago. */
    const outForThreeWeeks = () =>
      rentalOut(actor, { handedOverAt: new Date(Date.now() - WEEK_MS - OUT_FOR_MS) });

    /** A cleaning charge dated ten days ago: after the first week's rent, before the second's. */
    async function addOldCleaning(
      rentalId: string,
      collection: Parameters<typeof addCharge>[3]["collection"],
      amountCents: number,
    ) {
      const added = await addCharge(web.db, actor, rentalId, {
        chargeTypeId: await typeId("Cleaning"),
        amountCents,
        description: "Interior cleaning",
        effectiveOn: addDays(todayInTimeZone(new Date(), "Australia/Perth"), -10),
        collection,
      });
      if (added.status !== "saved") {
        throw new Error(added.status);
      }
      return added.lineId;
    }

    /** Week 2's debit as the run made it a week ago. */
    async function debitWeekTwo(rentalId: string) {
      await runAt(aWeekAgo());
      return onlyDebit(rentalId);
    }

    const partsFor = async (rentalId: string, ledgerLineId: string) =>
      (await partsOf(rentalId)).filter((part) => part.ledgerLineId === ledgerLineId);

    it("keeps the rest of a split owing once its first part's debit cleared", async () => {
      const { rentalId } = await outForThreeWeeks();
      // The first week was paid by hand; an older $100 charge is split over three weekly debits.
      await payCash(rentalId, RENT_CENTS);
      const lineId = await addOldCleaning(
        rentalId,
        { plan: "split", weeks: 3, isStripeReady: true },
        100_00,
      );
      await giveNotice(lineId, -7);
      const first = await debitWeekTwo(rentalId);
      expect(first.amountCents).toBe(RENT_CENTS + 33_34);
      await deliver(stripe.settleDebit(first.stripePaymentIntentId!, true));

      // Its money is for week 2 and the first part, not for the oldest charge on the ledger.
      await runAt(new Date());
      const debits = await debitsOf(rentalId);
      expect(debits.map((debit) => debit.amountCents).sort()).toEqual([
        RENT_CENTS + 33_33,
        RENT_CENTS + 33_34,
      ]);
      expect(await partsFor(rentalId, lineId)).toEqual([
        expect.objectContaining({ paymentId: first.id, instalment: 1, amountCents: 33_34 }),
        expect.objectContaining({ instalment: 2, amountCents: 33_33, leftOutReason: null }),
      ]);
    });

    it("still takes a charge waiting for the next weekly debit after an earlier week's debit cleared", async () => {
      const { rentalId } = await outForThreeWeeks();
      await payCash(rentalId, RENT_CENTS);
      const lineId = await addOldCleaning(rentalId, NEXT_DEBIT, 120_00);
      const second = await debitWeekTwo(rentalId);
      expect(second.amountCents).toBe(RENT_CENTS);
      await deliver(stripe.settleDebit(second.stripePaymentIntentId!, true));
      await giveNotice(lineId);
      await runAt(new Date());
      expect(await partsFor(rentalId, lineId)).toEqual([
        expect.objectContaining({ instalment: 1, amountCents: 120_00, leftOutReason: null }),
      ]);
      expect((await debitsOf(rentalId)).map((debit) => debit.amountCents).sort()).toEqual([
        RENT_CENTS,
        RENT_CENTS + 120_00,
      ]);
    });

    it("leaves a week waiting while money on its way covers it, and debits it if that money bounces", async () => {
      const { rentalId } = await outForThreeWeeks();
      const second = await debitWeekTwo(rentalId);
      // Weeks 1 and 2 are then paid by hand while week 2's debit is still at the bank.
      await payCash(rentalId, 2 * RENT_CENTS);
      await runAt(new Date());
      // $350 owing (week 3) and $350 on its way: nothing is asked for, and week 3 is not closed.
      expect(await debitsOf(rentalId)).toHaveLength(1);
      expect(await partsOf(rentalId)).toHaveLength(1);

      await deliver(stripe.settleDebit(second.stripePaymentIntentId!, false));
      await runAt(soon());
      const debits = await debitsOf(rentalId);
      expect(debits).toHaveLength(2);
      const third = debits.find((debit) => debit.id !== second.id)!;
      expect(third).toMatchObject({ status: "pending", amountCents: RENT_CENTS });
      expect(third.periodStartsAt!.getTime()).toBe(second.periodStartsAt!.getTime() + WEEK_MS);
    });

    it("never takes a week short while money on its way half covers it (review of the fix)", async () => {
      const bounced = await outForThreeWeeks();
      const cleared = await outForThreeWeeks();
      for (const { rentalId } of [bounced, cleared]) {
        await debitWeekTwo(rentalId);
        // Week 1 and all but $50 of week 2 are paid by hand while week 2's debit is at the bank.
        await payCash(rentalId, 2 * RENT_CENTS - 50_00);
      }
      await runAt(new Date());
      // $400 owing and $350 on its way: $50 of room. Week 3 is not taken at $50 and closed; it waits.
      for (const { rentalId } of [bounced, cleared]) {
        expect(await debitsOf(rentalId)).toHaveLength(1);
        expect(await partsOf(rentalId)).toHaveLength(1);
      }
      const weekTwoOf = async (rentalId: string) =>
        (await onlyDebit(rentalId)).stripePaymentIntentId!;
      await deliver(stripe.settleDebit(await weekTwoOf(bounced.rentalId), false));
      await deliver(stripe.settleDebit(await weekTwoOf(cleared.rentalId), true));
      await runAt(soon());
      const weekThreeOf = async (rentalId: string) =>
        (await debitsOf(rentalId)).find((debit) => debit.status === "pending");
      // The money never arrived: the whole week is debited. It arrived: only the $50 left on it.
      expect(await weekThreeOf(bounced.rentalId)).toMatchObject({ amountCents: RENT_CENTS });
      expect(await weekThreeOf(cleared.rentalId)).toMatchObject({ amountCents: 50_00 });
    });

    it("never closes the rest of a split while its first part's debit may still bounce (review of the fix)", async () => {
      const { rentalId } = await outForThreeWeeks();
      await payCash(rentalId, RENT_CENTS);
      const lineId = await addOldCleaning(
        rentalId,
        { plan: "split", weeks: 2, isStripeReady: true },
        200_00,
      );
      await giveNotice(lineId, -7);
      const first = await debitWeekTwo(rentalId);
      expect(first.amountCents).toBe(RENT_CENTS + 100_00);
      // The Renter also pays $100 of the charge by hand: $100 owing on it, $100 on its way for it.
      await payCash(rentalId, 100_00);
      await runAt(new Date());
      // Week 3's rent is debited; the second part waits, it is not closed as "already paid".
      expect(await partsFor(rentalId, lineId)).toEqual([
        expect.objectContaining({ paymentId: first.id, instalment: 1 }),
      ]);
      const weekThree = (await debitsOf(rentalId)).find((debit) => debit.id !== first.id)!;
      expect(weekThree).toMatchObject({ amountCents: RENT_CENTS });
    });

    it("counts a won dispute against the dispute itself, never an older charge (review of the fix)", async () => {
      const { rentalId } = await outForThreeWeeks();
      await payCash(rentalId, RENT_CENTS);
      const lineId = await addOldCleaning(
        rentalId,
        { plan: "split", weeks: 3, isStripeReady: true },
        300_00,
      );
      await giveNotice(lineId, -7);
      const first = await debitWeekTwo(rentalId);
      expect(first.amountCents).toBe(RENT_CENTS + 100_00);
      await deliver(stripe.settleDebit(first.stripePaymentIntentId!, true));
      // The Renter's bank takes the whole debit back, then gives it back when the business wins.
      const dispute = stripe.takeBackDebit(first.stripePaymentIntentId!, {
        kind: "dispute",
        amountCents: first.amountCents,
      });
      await deliver(dispute.event);
      await deliver(stripe.settleTakeBack(dispute.objectId, "returned"));

      await runAt(new Date());
      // The money given back is not read as paying off the rest of the split or week 3's rent.
      expect(await partsFor(rentalId, lineId)).toEqual([
        expect.objectContaining({ paymentId: first.id, instalment: 1, amountCents: 100_00 }),
        expect.objectContaining({ instalment: 2, amountCents: 100_00, leftOutReason: null }),
      ]);
      const weekThree = (await debitsOf(rentalId)).find((debit) => debit.id !== first.id)!;
      expect(weekThree).toMatchObject({ amountCents: RENT_CENTS + 100_00 });
    });

    it("says a part left out after its charge's debit was taken back was taken back, never already paid", async () => {
      const { rentalId, renterId } = await outForThreeWeeks();
      await payCash(rentalId, RENT_CENTS);
      const lineId = await addOldCleaning(
        rentalId,
        { plan: "split", weeks: 2, isStripeReady: true },
        200_00,
      );
      await giveNotice(lineId, -7);
      const first = await debitWeekTwo(rentalId);
      await deliver(stripe.settleDebit(first.stripePaymentIntentId!, true));
      // The bank takes the whole debit back for good; the Renter then pays $100 for the cleaning by hand.
      await deliver(
        stripe.takeBackDebit(first.stripePaymentIntentId!, {
          kind: "dispute",
          amountCents: first.amountCents,
        }).event,
      );
      await recordPayment(web.db, actor, rentalId, {
        amountCents: 100_00,
        method: "cash",
        reference: null,
        occurredOn: "2026-11-09",
        namedLineIds: [lineId],
      });
      await runAt(new Date());
      // The debit run still counts the taken-back debit as paying the first part, so the second is left out.
      expect(await partsFor(rentalId, lineId)).toEqual([
        expect.objectContaining({ paymentId: first.id, instalment: 1 }),
        expect.objectContaining({ paymentId: null, instalment: 2, leftOutReason: "nothing_owing" }),
      ]);
      const state = await loadRentalDebitState(
        web.db,
        actor.operatorId,
        { id: rentalId, renterId, status: "active", settingsSnapshot: {} },
        { now: new Date(), timeZone: "Australia/Perth" },
      );
      expect(state.leftOut).toEqual([
        expect.objectContaining({ reason: "nothing_owing", wasDebitTakenBack: true }),
      ]);
    });

    it("still says already paid of a part left out with no debit taken back", async () => {
      const { rentalId, renterId } = await rentalOut();
      await payCash(rentalId, 2 * RENT_CENTS);
      await runAt(new Date());
      const state = await loadRentalDebitState(
        web.db,
        actor.operatorId,
        { id: rentalId, renterId, status: "active", settingsSnapshot: {} },
        { now: new Date(), timeZone: "Australia/Perth" },
      );
      expect(state.leftOut).toEqual([
        expect.objectContaining({ reason: "nothing_owing", wasDebitTakenBack: false }),
      ]);
    });

    it("closes that week as paid when the money on its way arrives instead", async () => {
      const { rentalId } = await outForThreeWeeks();
      const second = await debitWeekTwo(rentalId);
      await payCash(rentalId, 2 * RENT_CENTS);
      await deliver(stripe.settleDebit(second.stripePaymentIntentId!, true));
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toHaveLength(1);
      expect((await partsOf(rentalId)).at(-1)).toMatchObject({
        paymentId: null,
        amountCents: 0,
        leftOutReason: "nothing_owing",
      });
      expect((await ledgerOf(rentalId)).balanceCents).toBe(0);
    });

    it("keeps a closed week closed when the payment that covered it is taken back", async () => {
      const { rentalId } = await rentalOut();
      await payCash(rentalId, 2 * RENT_CENTS);
      await runAt(new Date());
      expect(await partsOf(rentalId)).toHaveLength(1);
      const cash = (await ledgerOf(rentalId)).lines.find((line) => line.kind === "payment")!;
      const reversed = await reverseLine(
        web.db,
        actor,
        { rentalId, lineId: cash.id },
        { note: "Cheque bounced" },
        "2026-11-10",
      );
      expect(reversed.status).toBe("saved");
      // The week's rent is owing again, and stays owing: its turn has been and gone.
      expect((await ledgerOf(rentalId)).balanceCents).toBe(2 * RENT_CENTS);
      await runAt(soon());
      expect(await debitsOf(rentalId)).toEqual([]);
      expect(await partsOf(rentalId)).toHaveLength(1);
    });

    it("keeps a closed week closed when an older charge is added afterwards", async () => {
      const { rentalId } = await rentalOut();
      await payCash(rentalId, 2 * RENT_CENTS);
      await runAt(new Date());
      // Dated before week 2, so counted oldest first the cash now pays it and leaves the week owing.
      await addOldCleaning(rentalId, INVOICE_ONLY, 120_00);
      await runAt(soon());
      expect(await debitsOf(rentalId)).toEqual([]);
      expect(await partsOf(rentalId)).toHaveLength(1);
    });

    it("closes a week once when two runs meet", async () => {
      const { rentalId } = await rentalOut();
      await payCash(rentalId, 2 * RENT_CENTS);
      const now = new Date();
      await Promise.all([runAt(now), runAt(now)]);
      expect(await debitsOf(rentalId)).toEqual([]);
      expect(await partsOf(rentalId)).toHaveLength(1);
    });

    it("closes a week with under 50c left as too small, not as paid", async () => {
      const { rentalId } = await rentalOut();
      await payCash(rentalId, 2 * RENT_CENTS - 49);
      await runAt(new Date());
      expect(await debitsOf(rentalId)).toEqual([]);
      expect(await partsOf(rentalId)).toEqual([
        expect.objectContaining({ paymentId: null, leftOutReason: "under_minimum" }),
      ]);
    });

    it('never closes a paid "Debit on [date]" charge before its date', async () => {
      const { rentalId } = await rentalOut();
      const own = await addCleaning(rentalId, {
        plan: "own_debit",
        weeks: null,
        isStripeReady: true,
      });
      await giveNotice(own, 1);
      await payCash(rentalId, 2 * RENT_CENTS + 120_00);
      await runAt(new Date());
      expect(await partsFor(rentalId, own)).toEqual([]);
      // Its day comes.
      await notices.ageNotice(own, 1);
      await runAt(soon());
      expect(await partsFor(rentalId, own)).toEqual([
        expect.objectContaining({ paymentId: null, leftOutReason: "nothing_owing" }),
      ]);
      expect(await debitsOf(rentalId)).toEqual([]);
    });

    it("still closes a paid week when its one-off part is refused, as by a clock running ahead", async () => {
      const { rentalId } = await rentalOut();
      const lineId = await addCleaning(rentalId, NEXT_DEBIT);
      await giveNotice(lineId);
      await payCash(rentalId, 2 * RENT_CENTS);
      // Ten minutes ahead of the database: the one-off part is refused, the week is dealt with alone.
      await runAt(new Date(Date.now() + 10 * MINUTE_MS));
      expect(await debitsOf(rentalId)).toEqual([]);
      expect(await partsOf(rentalId)).toEqual([
        expect.objectContaining({ paymentId: null, leftOutReason: "nothing_owing" }),
      ]);
      expect(await partsFor(rentalId, lineId)).toEqual([]);
    });
  });

  describe("tenancy and timezones", () => {
    it("never applies an event on one business's account to another's debit", async () => {
      const theirs = await rentalOut(otherActor);
      await runAt(new Date(), otherActor);
      const [their] = await debitsOf(theirs.rentalId, otherActor);
      const [made] = madeFor(their!.id);
      // A message from A's account that names B's payment in its metadata.
      const forged = stripe.signedEvent({
        id: stripeId("evt"),
        type: "v1.payment_intent.succeeded",
        accountId: (
          await withTenant(web.db, actor.operatorId, (tx) =>
            tx.execute<{ id: string }>(sql`select stripe_account_id as id from stripe_accounts`),
          )
        ).rows[0]!.id,
        objectId: made!.read.paymentIntentId,
      });
      stripe.settleDebit(made!.read.paymentIntentId, true);
      await deliver(forged);
      expect((await debitsOf(theirs.rentalId, otherActor))[0]!.status).toBe("pending");
    });

    it("describes each business's week on its own clock in one run", async () => {
      const sydney = await seedOperatorWithUser(admin, "Sydney Debits Pty Ltd");
      await withTenant(web.db, sydney.operatorId, (tx) =>
        tx
          .update(operators)
          .set({ timezone: "Australia/Sydney" })
          .where(eq(operators.id, sydney.operatorId)),
      );
      await kit.connectStripe(sydney);
      const handedOverAt = new Date(Date.now() - OUT_FOR_MS);
      const perth = await rentalOut(actor, { handedOverAt });
      const east = await rentalOut(sydney, { handedOverAt });
      await runDebitJob(depsAt(new Date()));
      const [perthDebit] = await debitsOf(perth.rentalId);
      const [eastDebit] = await debitsOf(east.rentalId, sydney);
      const weekStart = perthDebit!.periodStartsAt!;
      expect(madeFor(perthDebit!.id)[0]!.request.description).toContain(
        debitDescription({ kind: "rent", weekStartsAt: weekStart }, "", "Australia/Perth").split(
          ", ",
        )[1]!,
      );
      expect(madeFor(eastDebit!.id)[0]!.request.description).toContain(
        debitDescription({ kind: "rent", weekStartsAt: weekStart }, "", "Australia/Sydney").split(
          ", ",
        )[1]!,
      );
    });
  });

  describe("the lock order", () => {
    it("runs the debit and a cash payment one after the other in both orders, no deadlock", async () => {
      for (const isDebitFirst of [true, false]) {
        const { rentalId } = await rentalOut();
        const debit = () => runAt(new Date());
        const cash = () =>
          recordPayment(web.db, actor, rentalId, {
            amountCents: 2 * RENT_CENTS,
            method: "cash",
            reference: null,
            occurredOn: "2026-11-09",
          });
        const held = { operatorId: actor.operatorId, lockQuery: LOCK_RENTAL, id: rentalId };
        await (isDebitFirst
          ? oneAfterTheOther(superuserClient, held, debit, cash)
          : oneAfterTheOther(superuserClient, held, cash, debit));
        // Cash first leaves nothing owing, so no debit; the debit first is reserved.
        expect(await debitsOf(rentalId)).toHaveLength(isDebitFirst ? 1 : 0);
      }
    });

    it("runs the debit and Pause one after the other in both orders", async () => {
      for (const isDebitFirst of [true, false]) {
        const { rentalId } = await rentalOut();
        const debit = () => runAt(new Date());
        const pause = () => setDebitsPaused(web.db, actor, rentalId, { reason: "Arrangement" });
        const held = { operatorId: actor.operatorId, lockQuery: LOCK_RENTAL, id: rentalId };
        await (isDebitFirst
          ? oneAfterTheOther(superuserClient, held, debit, pause)
          : oneAfterTheOther(superuserClient, held, pause, debit));
        expect(await debitsOf(rentalId)).toHaveLength(isDebitFirst ? 1 : 0);
      }
    });

    it("runs the debit and a one-off charge one after the other in both orders", async () => {
      for (const isDebitFirst of [true, false]) {
        const { rentalId } = await rentalOut();
        const debit = () => runAt(new Date());
        const charge = () =>
          addCleaning(rentalId, { plan: "next_debit", weeks: null, isStripeReady: true });
        const held = { operatorId: actor.operatorId, lockQuery: LOCK_RENTAL, id: rentalId };
        await (isDebitFirst
          ? oneAfterTheOther(superuserClient, held, debit, charge)
          : oneAfterTheOther(superuserClient, held, charge, debit));
        // Either way the new charge waits for its invoice's notice (no email yet).
        expect((await onlyDebit(rentalId)).amountCents).toBe(RENT_CENTS);
      }
    });

    it("runs Stripe's message and the run's re-read one after the other in both orders", async () => {
      for (const isMessageFirst of [true, false]) {
        const { rentalId } = await rentalOut();
        const now = new Date();
        await runAt(now);
        const debit = await onlyDebit(rentalId);
        const message = stripe.settleDebit(debit.stripePaymentIntentId!, true);
        const event = () => deliver(message);
        const reread = () => runAt(new Date(now.getTime() + 8 * DAY_MS));
        const held = { operatorId: actor.operatorId, lockQuery: LOCK_RENTAL, id: rentalId };
        await (isMessageFirst
          ? oneAfterTheOther(superuserClient, held, event, reread)
          : oneAfterTheOther(superuserClient, held, reread, event));
        expect(
          (await ledgerOf(rentalId)).lines.filter((line) => line.kind === "payment"),
        ).toHaveLength(1);
      }
    });
  });
});
