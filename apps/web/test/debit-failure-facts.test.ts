import { addDays, type DebitProblem, todayInTimeZone } from "@fleetapp/core";
import { activityLog, debitItems, payments } from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { lockPaymentRental } from "../src/lib/bonds/bond-records";
import { setDebitsPaused } from "../src/lib/debits/debit-pause";
import { loadRentalDebits, wasRefusedOverLimitRecently } from "../src/lib/debits/debit-queries";
import { reserveNoticedOwnDebits } from "../src/lib/debits/debit-reserve";
import { debitsForOperator } from "../src/lib/debits/debit-run";
import { listChargeTypes } from "../src/lib/ledger/charge-types";
import { loadRentalLedger } from "../src/lib/ledger/ledger-queries";
import { addCharge } from "../src/lib/ledger/ledger-records";
import { handlePaymentEvent, type PaymentDependencies } from "../src/lib/payments/payment-accounts";
import {
  createStandInPayments,
  STAND_IN_BOUNCE_CODE,
  type SignedEvent,
  type StandInPayments,
} from "../src/lib/payments/stand-in-provider";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit, noticeTestKit } from "./debit-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const PERTH = "Australia/Perth";
/** The test booking's weekly rent (attemptTestBooking). */
const RENT_CENTS = 350_00;
/** Stripe's two refusals for a debit over the business's direct-debit limits. */
const OVER_SOURCE_LIMIT = "charge_exceeds_source_limit";
const OVER_TRANSACTION_LIMIT = "charge_exceeds_transaction_limit";

/**
 * What is kept about a debit's outcome (docs/plans/phase-4-slice-6.md,
 * step 6a) against Stripe's stand-in: how a failure arrived and its code,
 * in the record and the activity log; the day a payment cleared as Stripe
 * says, not the day the app noticed; and a debit "not sent" that must be
 * final before anything could try again, and follows Stripe if Stripe has
 * it after all.
 */
describe("what is kept about a debit's outcome", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let stripe: StandInPayments;
  let actor: ActingUser;
  const kit = paymentsTestKit(() => ({ web, stripe }));
  const debitKit = debitTestKit(() => ({ web, superuser }));
  const notices = noticeTestKit(() => ({ superuser }));

  const depsAt = (now: Date): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => now,
  });
  /** The payments code keeping each debit problem it meets. */
  function collectingAt(now: Date): { deps: PaymentDependencies; problems: DebitProblem[] } {
    const problems: DebitProblem[] = [];
    return {
      deps: { ...depsAt(now), reportDebitProblem: (problem) => void problems.push(problem) },
      problems,
    };
  }
  const runAt = (now: Date, owner: ActingUser = actor) =>
    debitsForOperator(depsAt(now), owner.operatorId);
  const deliver = (event: SignedEvent, now = new Date()) =>
    handlePaymentEvent(depsAt(now), event.payload, event.signature);
  const rentalOut = (owner: ActingUser = actor) => debitKit.rentalOut(owner);
  const perthDay = (moment: Date) => todayInTimeZone(moment, PERTH);

  async function debitsOf(rentalId: string, owner: ActingUser = actor) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(payments)
        .where(and(eq(payments.operatorId, owner.operatorId), eq(payments.rentalId, rentalId))),
    );
  }

  async function onlyDebit(rentalId: string, owner: ActingUser = actor) {
    const all = await debitsOf(rentalId, owner);
    expect(all).toHaveLength(1);
    return all[0]!;
  }

  /** What the activity log says of the payment's changes, oldest first. */
  async function loggedFor(paymentId: string, owner: ActingUser = actor) {
    const rows = await withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select({ action: activityLog.action, valuesAfter: activityLog.valuesAfter })
        .from(activityLog)
        .where(
          and(eq(activityLog.operatorId, owner.operatorId), eq(activityLog.entityId, paymentId)),
        )
        .orderBy(activityLog.occurredAt),
    );
    return rows.filter((row) => row.action !== "created").map((row) => row.valuesAfter);
  }

  async function paymentLinesOf(rentalId: string, owner: ActingUser = actor) {
    const ledger = await loadRentalLedger(web.db, owner.operatorId, rentalId);
    return ledger.lines.filter((line) => line.kind === "payment");
  }

  function madeFor(paymentId: string) {
    return stripe.debitsMade().filter((debit) => debit.request.paymentId === paymentId);
  }

  /** A rental whose week's debit is on its way at the bank. */
  async function debitOnItsWay(now = new Date(), owner: ActingUser = actor) {
    const { rentalId } = await rentalOut(owner);
    await runAt(now, owner);
    const debit = await onlyDebit(rentalId, owner);
    return { rentalId, debit, paymentIntentId: debit.stripePaymentIntentId! };
  }

  /**
   * A rental whose week's debit was reserved with no answer from Stripe and
   * then looked up 20 minutes later, its rental paused meanwhile (so it is
   * not asked again): Stripe has none, so it is "not sent", for now.
   */
  async function notSentForNow(now: Date) {
    const { rentalId } = await rentalOut();
    stripe.failNextDebitRequests(1);
    await runAt(now);
    await setDebitsPaused(web.db, actor, rentalId, { reason: "Arrangement" });
    await runAt(new Date(now.getTime() + 20 * MINUTE_MS));
    const debit = await onlyDebit(rentalId);
    expect(debit).toMatchObject({ status: "failed", failureCode: "not_sent" });
    return { rentalId, debit };
  }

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

  /** Runs with the console's error log kept quiet, for a run that is meant to log one. */
  async function quietly<Result>(work: () => Promise<Result>): Promise<Result> {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      return await work();
    } finally {
      logged.mockRestore();
    }
  }

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
    actor = await seedOperatorWithUser(admin, "Failure Facts Pty Ltd");
    await kit.connectStripe(actor);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  describe("how a failure arrived (A-03) and its code (A-07)", () => {
    it("records a bounce the bank reported, with Stripe's code and time, in the log too", async () => {
      const { rentalId, debit, paymentIntentId } = await debitOnItsWay();
      const bouncedAt = new Date(Date.now() - 2 * HOUR_MS);
      await deliver(stripe.settleDebit(paymentIntentId, false, { occurredAt: bouncedAt }));

      const failed = await onlyDebit(rentalId);
      expect(failed).toMatchObject({
        status: "failed",
        failureCode: STAND_IN_BOUNCE_CODE,
        failureSource: "bank",
        stripeOutcomeAt: bouncedAt,
        notSentFinalAt: null,
      });
      // Our own time of recording it is kept beside Stripe's, each under its own name.
      expect(failed.settledAt!.getTime()).toBeGreaterThan(bouncedAt.getTime());
      expect(await loggedFor(debit.id)).toEqual([
        {
          status: "failed",
          amountCents: RENT_CENTS,
          failureCode: STAND_IN_BOUNCE_CODE,
          failureSource: "bank",
          stripeOutcomeAt: bouncedAt.toISOString(),
        },
      ]);
      const [shown] = await loadRentalDebits(web.db, actor.operatorId, rentalId);
      expect(shown).toMatchObject({
        failureSource: "bank",
        outcomeAt: bouncedAt,
        isStripeOutcomeTime: true,
      });
    });

    it("records one of Stripe's limit refusals as Stripe's even when it is reported later", async () => {
      for (const failureCode of [OVER_SOURCE_LIMIT, OVER_TRANSACTION_LIMIT]) {
        const { rentalId, paymentIntentId } = await debitOnItsWay();
        await deliver(stripe.settleDebit(paymentIntentId, false, { failureCode }));
        // Never "the bank": the bank was not the one that said no.
        expect(await onlyDebit(rentalId)).toMatchObject({
          status: "failed",
          failureCode,
          failureSource: "stripe_refused",
        });
      }
    });

    it("records a debit Stripe refused when asked as refused by Stripe, with no Stripe time", async () => {
      const { rentalId } = await rentalOut();
      stripe.refuseNextDebits(1, OVER_SOURCE_LIMIT);
      await runAt(new Date());

      const refused = await onlyDebit(rentalId);
      expect(refused).toMatchObject({
        status: "failed",
        failureCode: OVER_SOURCE_LIMIT,
        failureSource: "stripe_refused",
        stripeOutcomeAt: null,
      });
      expect(await loggedFor(refused.id)).toEqual([
        { status: "failed", failureCode: OVER_SOURCE_LIMIT, failureSource: "stripe_refused" },
      ]);
    });

    it("does not guess how a failure arrived for a debit whose answer never reached us", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await runAt(now);
      const reserved = await onlyDebit(rentalId);
      const [made] = madeFor(reserved.id);
      stripe.settleDebit(made!.read.paymentIntentId, false);
      // Paused, so it is looked up, not asked again. Found failed by our reference: refused
      // at once or bounced later, it cannot be told.
      await setDebitsPaused(web.db, actor, rentalId, { reason: "Arrangement" });
      await runAt(new Date(now.getTime() + 20 * MINUTE_MS));

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: STAND_IN_BOUNCE_CODE,
        failureSource: null,
        stripePaymentIntentId: made!.read.paymentIntentId,
      });
    });

    it("keeps only a code in Stripe's shape: free text is never saved or logged", async () => {
      const { rentalId, debit, paymentIntentId } = await debitOnItsWay();
      await deliver(
        stripe.settleDebit(paymentIntentId, false, { failureCode: "Account of J. Citizen closed" }),
      );

      // With no reason kept, who failed it is not known (a debit cancelled in the business's own
      // Stripe account reads the same), so it is not put on the bank.
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: null,
        failureSource: null,
      });
      const [logged] = await loggedFor(debit.id);
      expect(logged).toMatchObject({ failureCode: null, failureSource: null });
      expect(JSON.stringify(logged)).not.toContain("Citizen");
    });

    it("says a debit never made at Stripe is ours", async () => {
      const { debit } = await notSentForNow(new Date());
      expect(debit.failureSource).toBe("ours");
      expect(await loggedFor(debit.id)).toEqual([
        { status: "failed", failureCode: "not_sent", failureSource: "ours" },
      ]);
    });
  });

  describe("Stripe's two limit refusals and the reminder in Settings → Payments (S6-01)", () => {
    it("shows the reminder for each of Stripe's limit codes, and for no other code", async () => {
      const refusedWith = async (name: string, failureCode: string) => {
        const business = await seedOperatorWithUser(admin, name);
        await kit.connectStripe(business);
        const { rentalId } = await rentalOut(business);
        stripe.refuseNextDebits(1, failureCode);
        await runAt(new Date(), business);
        expect(await onlyDebit(rentalId, business)).toMatchObject({
          status: "failed",
          failureCode,
        });
        return wasRefusedOverLimitRecently(web.db, business.operatorId, new Date());
      };

      expect(await refusedWith("Over Source Limit Pty Ltd", OVER_SOURCE_LIMIT)).toBe(true);
      expect(await refusedWith("Over Transaction Limit Pty Ltd", OVER_TRANSACTION_LIMIT)).toBe(
        true,
      );
      // The codes guessed before Stripe's own were looked up are no longer read as a limit.
      expect(await refusedWith("Guessed Code Pty Ltd", "amount_too_large")).toBe(false);
      expect(await refusedWith("Bank Refusal Pty Ltd", STAND_IN_BOUNCE_CODE)).toBe(false);
    });
  });

  describe("the day a payment cleared (A-04)", () => {
    it("dates the payment the day Stripe says it cleared, not the day its message arrived", async () => {
      const now = new Date();
      const { rentalId, paymentIntentId } = await debitOnItsWay(now);
      const clearedAt = new Date(now.getTime() - 2 * DAY_MS);
      const arrivedAt = new Date(now.getTime() + 3 * DAY_MS);
      await deliver(
        stripe.settleDebit(paymentIntentId, true, { occurredAt: clearedAt }),
        arrivedAt,
      );

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "succeeded",
        stripeOutcomeAt: clearedAt,
        settledAt: arrivedAt,
        failureSource: null,
      });
      const [line] = await paymentLinesOf(rentalId);
      expect(line!.effectiveOn).toBe(perthDay(clearedAt));
      expect(line!.effectiveOn).not.toBe(perthDay(arrivedAt));
      const [shown] = await loadRentalDebits(web.db, actor.operatorId, rentalId);
      expect(shown!.outcomeAt).toEqual(clearedAt);
    });

    it("asks Stripe when it cleared for a debit whose message was lost, read again after 7 days", async () => {
      const now = new Date();
      const { rentalId, paymentIntentId } = await debitOnItsWay(now);
      const clearedAt = new Date(now.getTime() + 3 * DAY_MS);
      // Cleared at the bank; the message never arrives.
      stripe.settleDebit(paymentIntentId, true, { occurredAt: clearedAt });
      const readAt = new Date(now.getTime() + 8 * DAY_MS);
      await runAt(readAt);

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "succeeded",
        stripeOutcomeAt: clearedAt,
        settledAt: readAt,
      });
      const [line] = await paymentLinesOf(rentalId);
      expect(line!.effectiveOn).toBe(perthDay(clearedAt));
    });

    it("dates it the day the app learned of it when Stripe no longer has the time", async () => {
      const now = new Date();
      const { rentalId, paymentIntentId } = await debitOnItsWay(now);
      stripe.settleDebit(paymentIntentId, true, { occurredAt: new Date(now.getTime() + DAY_MS) });
      stripe.forgetDebitOutcomeTime(paymentIntentId);
      const readAt = new Date(now.getTime() + 8 * DAY_MS);
      await runAt(readAt);

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "succeeded",
        stripeOutcomeAt: null,
        settledAt: readAt,
      });
      const [line] = await paymentLinesOf(rentalId);
      expect(line!.effectiveOn).toBe(perthDay(readAt));
      const [shown] = await loadRentalDebits(web.db, actor.operatorId, rentalId);
      // The page is told this is only our own time, so it never says "cleared on" for it.
      expect(shown).toMatchObject({ outcomeAt: readAt, isStripeOutcomeTime: false });
    });

    it("records a cleared debit with our own time when Stripe cannot be asked for its time", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const now = new Date();
        const { rentalId, paymentIntentId } = await debitOnItsWay(now);
        stripe.settleDebit(paymentIntentId, true, { occurredAt: new Date(now.getTime() + DAY_MS) });
        // The message is lost, and the night it is read again Stripe's list of events is down.
        stripe.failNextOutcomeTimeLookUps(1);
        const readAt = new Date(now.getTime() + 8 * DAY_MS);
        await runAt(readAt);

        // The money is on the ledger all the same: its date is worth having, never worth the payment.
        expect(await onlyDebit(rentalId)).toMatchObject({
          status: "succeeded",
          stripeOutcomeAt: null,
          settledAt: readAt,
        });
        const [line] = await paymentLinesOf(rentalId);
        expect(line).toMatchObject({ amountCents: RENT_CENTS, effectiveOn: perthDay(readAt) });
        expect(logged).toHaveBeenCalledWith(
          "Stripe's time of a debit's outcome could not be read: recorded with our own",
          expect.objectContaining({ errorType: "Error" }),
        );
      } finally {
        logged.mockRestore();
      }
    });

    it("still handles a late message when Stripe cannot be asked for the time of what it finds", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const now = new Date();
        const { rentalId, debit, paymentIntentId } = await debitOnItsWay(now);
        const [made] = madeFor(debit.id);
        stripe.settleDebit(paymentIntentId, true, { occurredAt: new Date(now.getTime() + DAY_MS) });
        const late = stripe.signedEvent({
          id: `evt_late_down_${debit.id}`,
          type: "v1.payment_intent.processing",
          accountId: made!.accountId,
          objectId: paymentIntentId,
          occurredAt: now,
        });
        stripe.failNextOutcomeTimeLookUps(1);
        expect(await deliver(late, new Date(now.getTime() + 2 * DAY_MS))).toBe("handled");
        expect(await onlyDebit(rentalId)).toMatchObject({
          status: "succeeded",
          stripeOutcomeAt: null,
        });
        expect(await paymentLinesOf(rentalId)).toHaveLength(1);
      } finally {
        logged.mockRestore();
      }
    });

    it("does not take a late message's own time for an outcome it does not tell of", async () => {
      const now = new Date();
      const { rentalId, debit, paymentIntentId } = await debitOnItsWay(now);
      const [made] = madeFor(debit.id);
      const clearedAt = new Date(now.getTime() + 2 * DAY_MS);
      stripe.settleDebit(paymentIntentId, true, { occurredAt: clearedAt });
      // "On its way", sent when the debit was made, delivered only after it had cleared.
      const late = stripe.signedEvent({
        id: `evt_late_${debit.id}`,
        type: "v1.payment_intent.processing",
        accountId: made!.accountId,
        objectId: paymentIntentId,
        occurredAt: now,
      });
      await deliver(late, new Date(now.getTime() + 4 * DAY_MS));

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "succeeded",
        stripeOutcomeAt: clearedAt,
      });
      const [line] = await paymentLinesOf(rentalId);
      expect(line!.effectiveOn).toBe(perthDay(clearedAt));
    });
  });

  describe("a debit not sent is final before anything tries again (W13)", () => {
    it("is not final while its request could still be made, and becomes final once Stripe has none after that", async () => {
      const now = new Date();
      const { rentalId, debit } = await notSentForNow(now);
      expect(debit.notSentFinalAt).toBeNull();

      // 22 hours on, Stripe could still honour the first request: nothing is decided.
      await runAt(new Date(now.getTime() + 22 * HOUR_MS));
      expect((await onlyDebit(rentalId)).notSentFinalAt).toBeNull();

      const finalAt = new Date(now.getTime() + 24 * HOUR_MS);
      await runAt(finalAt);
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: "not_sent",
        failureSource: "ours",
        notSentFinalAt: finalAt,
      });
      expect(await loggedFor(debit.id)).toEqual([
        { status: "failed", failureCode: "not_sent", failureSource: "ours" },
        { failureCode: "not_sent", isNotSentFinal: true },
      ]);
      // Decided once: a later run changes and logs nothing more.
      await runAt(new Date(now.getTime() + 30 * HOUR_MS));
      expect((await onlyDebit(rentalId)).notSentFinalAt).toEqual(finalAt);
      expect(await loggedFor(debit.id)).toHaveLength(2);
      expect(madeFor(debit.id)).toEqual([]);
    });

    it("is final at once when it is first looked up after its request can no longer be made", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.failNextDebitRequests(1);
      await runAt(now);
      const finalAt = new Date(now.getTime() + 24 * HOUR_MS);
      await runAt(finalAt);

      // Final at once, so it was also sent again that night (step 6c): the first try is read here.
      const unsent = (await debitsOf(rentalId)).find((debit) => debit.attempt === 1)!;
      expect(unsent).toMatchObject({
        status: "failed",
        failureCode: "not_sent",
        notSentFinalAt: finalAt,
      });
      expect(await loggedFor(unsent.id)).toEqual([
        { status: "failed", failureCode: "not_sent", failureSource: "ours", isNotSentFinal: true },
      ]);
    });

    it("judges that by when Stripe was asked, never by when Stripe answered", async () => {
      const { rentalId } = await rentalOut();
      const now = new Date();
      stripe.failNextDebitRequests(1);
      await runAt(now);
      // Asked a minute before the request can surely no longer be made; the answer takes two.
      const askedAt = new Date(now.getTime() + 23 * HOUR_MS + 14 * MINUTE_MS);
      let clock = askedAt;
      const slowStripe: StandInPayments = {
        ...stripe,
        findDebitByReference: async (accountId, reference) => {
          const found = await stripe.findDebitByReference(accountId, reference);
          clock = new Date(askedAt.getTime() + 2 * MINUTE_MS);
          return found;
        },
      };
      await debitsForOperator(
        { database: web.db, payments: slowStripe, now: () => clock },
        actor.operatorId,
      );

      // "None there" from a look-up made that early proves nothing yet: it is looked up again.
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: "not_sent",
        notSentFinalAt: null,
      });
    });

    it("goes back to waiting when Stripe has it after all, on its way, and is then counted once it clears", async () => {
      const now = new Date();
      const { rentalId, debit } = await notSentForNow(now);
      const paymentIntentId = await makeAtStripeLate(debit.id);
      const { deps, problems } = collectingAt(new Date(now.getTime() + 24 * HOUR_MS));
      await debitsForOperator(deps, actor.operatorId);

      // Not final yet, so nothing can have tried again: recorded as Stripe says, no alarm.
      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "pending",
        failureCode: null,
        failureSource: null,
        notSentFinalAt: null,
        settledAt: null,
        stripePaymentIntentId: paymentIntentId,
      });
      expect(problems.filter((problem) => problem.id === debit.id)).toEqual([]);
      expect((await loggedFor(debit.id)).at(-1)).toEqual({
        status: "pending",
        amountCents: RENT_CENTS,
        wasMarked: "not_sent",
      });

      await deliver(stripe.settleDebit(paymentIntentId, true));
      expect((await onlyDebit(rentalId)).status).toBe("succeeded");
      expect(await paymentLinesOf(rentalId)).toHaveLength(1);
    });

    it("takes Stripe's own reason when Stripe has it after all and it failed", async () => {
      const now = new Date();
      const { rentalId, debit } = await notSentForNow(now);
      const paymentIntentId = await makeAtStripeLate(debit.id);
      stripe.settleDebit(paymentIntentId, false);
      await runAt(new Date(now.getTime() + 24 * HOUR_MS));

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: STAND_IN_BOUNCE_CODE,
        // Its answer never reached us: how it failed is not guessed.
        failureSource: null,
        notSentFinalAt: null,
        stripePaymentIntentId: paymentIntentId,
      });
      expect(await paymentLinesOf(rentalId)).toEqual([]);
    });

    it("follows Stripe even after it was final, and tells AGS to check nothing was debited twice", async () => {
      const now = new Date();
      const { rentalId, debit } = await notSentForNow(now);
      await runAt(new Date(now.getTime() + 24 * HOUR_MS));
      expect((await onlyDebit(rentalId)).notSentFinalAt).not.toBeNull();

      const paymentIntentId = await makeAtStripeLate(debit.id);
      const { deps, problems } = collectingAt(new Date(now.getTime() + 26 * HOUR_MS));
      const message = stripe.settleDebit(paymentIntentId, true);
      await quietly(() => handlePaymentEvent(deps, message.payload, message.signature));

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "succeeded",
        failureCode: null,
        failureSource: null,
        notSentFinalAt: null,
        stripePaymentIntentId: paymentIntentId,
      });
      // The money really moved: it is on the ledger, once.
      expect(await paymentLinesOf(rentalId)).toHaveLength(1);
      expect(problems).toEqual([
        { kind: "found_after_final", operatorId: actor.operatorId, id: debit.id },
      ]);
    });

    it("closes one Stripe has under our reference that does not match ours, for a person to check", async () => {
      const now = new Date();
      const { rentalId, debit } = await notSentForNow(now);
      await makeAtStripeLate(debit.id, RENT_CENTS + 1);
      const { deps, problems } = collectingAt(new Date(now.getTime() + 24 * HOUR_MS));
      await quietly(() => debitsForOperator(deps, actor.operatorId));

      expect(await onlyDebit(rentalId)).toMatchObject({
        status: "failed",
        failureCode: "unmatched",
        failureSource: "ours",
        notSentFinalAt: null,
        stripePaymentIntentId: null,
      });
      expect(problems).toContainEqual({
        kind: "unmatched",
        operatorId: actor.operatorId,
        id: debit.id,
      });
      // Never taken as final or looked at again.
      await runAt(new Date(now.getTime() + 30 * HOUR_MS));
      expect((await onlyDebit(rentalId)).failureCode).toBe("unmatched");
    });
  });

  describe("how a debit and its parts are recorded", () => {
    it("records each part as its first try, and the debit as attempt 1", async () => {
      const { rentalId, debit } = await debitOnItsWay();
      expect(debit.attempt).toBe(1);
      const parts = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ tryNumber: debitItems.tryNumber, tryKind: debitItems.tryKind })
          .from(debitItems)
          .where(eq(debitItems.rentalId, rentalId)),
      );
      expect(parts).toEqual([{ tryNumber: 1, tryKind: "first" }]);
    });

    it("makes no one-off debit for a rental closed since the night's list was made", async () => {
      const { rentalId, renterId } = await rentalOut();
      const cleaning = (await listChargeTypes(web.db, actor.operatorId)).find(
        (type) => type.label === "Cleaning",
      )!;
      const today = todayInTimeZone(new Date(), PERTH);
      const added = await addCharge(web.db, actor, rentalId, {
        chargeTypeId: cleaning.id,
        amountCents: 120_00,
        description: "Interior cleaning",
        effectiveOn: today,
        collection: { plan: "own_debit", weeks: null, isStripeReady: true },
      });
      if (added.status !== "saved") {
        throw new Error(added.status);
      }
      await notices.giveNotice(actor, added.lineId, addDays(today, 0));
      const reserve = () =>
        withTenant(web.db, actor.operatorId, async (tx) => {
          const rental = await lockPaymentRental(tx, actor.operatorId, rentalId);
          return reserveNoticedOwnDebits(
            tx,
            actor.operatorId,
            { id: rental!.id, renterId },
            { now: new Date(), today },
          );
        });
      const setStatus = (status: "closed" | "active") =>
        superuser.db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx.execute(
            sql`update rentals set status = ${status},
              returned_at = ${status === "closed" ? sql`now()` : sql`null`} where id = ${rentalId}`,
          );
        });

      // Closed after the list named it: read again under its lock, it gets no debit.
      await setStatus("closed");
      expect(await reserve()).toEqual([]);
      expect(await debitsOf(rentalId)).toEqual([]);
      // Open, the same call makes the debit: it was the rental's state that stopped it.
      await setStatus("active");
      expect(await reserve()).toHaveLength(1);
    });
  });
});
