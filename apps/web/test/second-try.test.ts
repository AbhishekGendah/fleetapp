import {
  addDays,
  addWorkingDays,
  type DebitCollectionPlan,
  type DebitProblem,
  todayInTimeZone,
} from "@fleetapp/core";
import {
  activityLog,
  debitItems,
  debitRetries,
  operators,
  paymentMandates,
  payments,
} from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { loadOverdueRentals } from "../src/lib/dashboard/overdue-rentals";
import { setDebitsPaused } from "../src/lib/debits/debit-pause";
import { selectRetries } from "../src/lib/debits/debit-retry-records";
import { DEBITS_DUE, debitsForOperator } from "../src/lib/debits/debit-run";
import { loadRentalDebitState } from "../src/lib/debits/rental-debits";
import { findDueOperators } from "../src/lib/jobs/due-operators";
import { listChargeTypes } from "../src/lib/ledger/charge-types";
import { loadRentalLedger } from "../src/lib/ledger/ledger-queries";
import { addCharge, recordPayment, reverseLine } from "../src/lib/ledger/ledger-records";
import { handlePaymentEvent, type PaymentDependencies } from "../src/lib/payments/payment-accounts";
import {
  createStandInPayments,
  STAND_IN_BOUNCE_CODE,
  type SignedEvent,
  type StandInPayments,
} from "../src/lib/payments/stand-in-provider";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit, HOUR_MS, noticeTestKit } from "./debit-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";

const PERTH = "Australia/Perth";
const SYDNEY = "Australia/Sydney";
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** The test booking's weekly rent (attemptTestBooking). */
const RENT_CENTS = 350_00;
const CLEANING_CENTS = 120_00;
const ACCOUNT_CLOSED_CODE = "account_closed";
const LIMIT_CODE = "charge_exceeds_source_limit";

/**
 * Trying a failed debit again (docs/plans/phase-4-slice-6c.md) against
 * Stripe's stand-in: one second try booked with the bank's failure and made
 * on its night as a debit of its own, sized afresh and never for more than
 * was first asked; one re-send of a debit that never left us; each waiting,
 * lapsing or stopping as the plan says; never a third try; and each
 * business's own (rule 3).
 */
describe("the second try and the re-send", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let stripe: StandInPayments;
  let businesses = 0;
  const kit = paymentsTestKit(() => ({ web, stripe }));
  const debitKit = debitTestKit(() => ({ web, superuser }));
  const notices = noticeTestKit(() => ({ superuser }));
  const today = () => todayInTimeZone(new Date(), PERTH);

  const depsAt = (now: Date): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => now,
  });
  const runAt = (owner: ActingUser, now = new Date()) =>
    debitsForOperator(depsAt(now), owner.operatorId);
  const deliver = (event: SignedEvent, now = new Date()) =>
    handlePaymentEvent(depsAt(now), event.payload, event.signature);
  /** What a run or a message needs, with every problem it reports for a person kept. */
  function collecting(now = new Date(), stripeAs: StandInPayments = stripe) {
    const problems: DebitProblem[] = [];
    const deps: PaymentDependencies = {
      ...depsAt(now),
      payments: stripeAs,
      reportDebitProblem: (problem) => void problems.push(problem),
    };
    return { deps, problems };
  }

  /** A business of its own for each test: a night's run looks at every try the business has. */
  async function newBusiness(): Promise<ActingUser> {
    businesses += 1;
    const owner = await seedOperatorWithUser(admin, `Second Try ${businesses} Pty Ltd`);
    await kit.connectStripe(owner);
    return owner;
  }

  async function debitsOf(owner: ActingUser, rentalId: string) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(payments)
        .where(and(eq(payments.operatorId, owner.operatorId), eq(payments.rentalId, rentalId)))
        .orderBy(asc(payments.attempt), asc(payments.createdAt)),
    );
  }

  async function partsOf(owner: ActingUser, paymentId: string) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select({
          ledgerLineId: debitItems.ledgerLineId,
          amountCents: debitItems.amountCents,
          tryNumber: debitItems.tryNumber,
          tryKind: debitItems.tryKind,
        })
        .from(debitItems)
        .where(
          and(eq(debitItems.operatorId, owner.operatorId), eq(debitItems.paymentId, paymentId)),
        )
        .orderBy(desc(debitItems.amountCents)),
    );
  }

  async function retriesOf(owner: ActingUser, rentalId: string) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(debitRetries)
        .where(
          and(eq(debitRetries.operatorId, owner.operatorId), eq(debitRetries.rentalId, rentalId)),
        )
        .orderBy(asc(debitRetries.createdAt)),
    );
  }

  async function onlyRetry(owner: ActingUser, rentalId: string) {
    const all = await retriesOf(owner, rentalId);
    expect(all).toHaveLength(1);
    return all[0]!;
  }

  /** Leaves rows as time passing would, on the superuser's connection with the rules skipped. */
  async function asTimeWould(query: ReturnType<typeof sql>): Promise<void> {
    await superuser.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(query);
    });
  }

  /** The rental's booked try with its day come `daysAgo` days ago, the Renter's email still to go. */
  async function bringDay(rentalId: string, daysAgo = 0) {
    await asTimeWould(sql`update debit_retries set due_on = ${addDays(today(), -daysAgo)}::date
      where rental_id = ${rentalId} and state = 'booked'`);
  }

  /**
   * The Renter's emails about the rental's failed debits as ended: gone, or
   * ended unsent in the state given. A try waits for that (its email is
   * sent by the follow-up job, proven in the notice tests).
   */
  async function emailEnded(rentalId: string, state: "sent" | "no_address" = "sent") {
    const sent =
      state === "sent" ? sql`now(), wording_version = 1` : sql`null, wording_version = null`;
    await asTimeWould(sql`update debit_failure_notices
      set state = ${state}::notice_state, sent_at = ${sent}
      where rental_id = ${rentalId} and reader = 'renter' and state = 'waiting'`);
  }

  /**
   * The rental's booked try with its day come `daysAgo` days ago and the
   * Renter's email about the failure ended: gone `toldDaysAgo` days ago
   * when that is given, otherwise never sent (no address), as a try never
   * told to its Renter really stands.
   */
  async function makeDue(rentalId: string, daysAgo = 0, toldDaysAgo: number | null = null) {
    const told =
      toldDaysAgo === null ? sql`renter_told_at` : sql`now() - ${toldDaysAgo} * interval '1 day'`;
    await asTimeWould(sql`update debit_retries
      set due_on = ${addDays(today(), -daysAgo)}::date, renter_told_at = ${told}
      where rental_id = ${rentalId} and state = 'booked'`);
    await emailEnded(rentalId, toldDaysAgo === null ? "no_address" : "sent");
  }

  /** The rental's own copy of the second-try setting (rule 14), as made with that setting. */
  async function setSecondTryDays(rentalId: string, days: number) {
    await asTimeWould(sql`update rentals
      set settings_snapshot = settings_snapshot || ${JSON.stringify({ secondTryWorkingDays: days })}::jsonb
      where id = ${rentalId}`);
  }

  /** A rental out whose second week's debit was made tonight and is on its way. */
  async function weekOnItsWay(owner: ActingUser, options: { handedOverAt?: Date } = {}) {
    const rental = await debitKit.rentalOut(owner, options);
    await runAt(owner);
    const [debit] = await debitsOf(owner, rental.rentalId);
    return { ...rental, debit: debit! };
  }

  const bounce = (debit: { stripePaymentIntentId: string | null }, failureCode?: string) =>
    deliver(
      stripe.settleDebit(debit.stripePaymentIntentId!, false, failureCode ? { failureCode } : {}),
    );

  /** A rental out whose second week's debit the Renter's bank did not pay. */
  async function bouncedWeek(owner: ActingUser, failureCode = STAND_IN_BOUNCE_CODE) {
    const out = await weekOnItsWay(owner);
    await bounce(out.debit, failureCode);
    return out;
  }

  /** Cash against the oldest charge first: the first week, then the second. */
  async function payCash(owner: ActingUser, rentalId: string, amountCents: number) {
    const paid = await recordPayment(web.db, owner, rentalId, {
      amountCents,
      method: "cash",
      reference: null,
      occurredOn: today(),
    });
    expect(paid.status).toBe("saved");
  }

  /** A cleaning charge collected as planned, with its notice's day come today. */
  async function addNoticedCleaning(
    owner: ActingUser,
    rentalId: string,
    plan: Extract<DebitCollectionPlan, "next_debit" | "own_debit">,
  ): Promise<string> {
    const types = await listChargeTypes(web.db, owner.operatorId);
    const added = await addCharge(web.db, owner, rentalId, {
      chargeTypeId: types.find((type) => type.label === "Cleaning")!.id,
      amountCents: CLEANING_CENTS,
      description: "Interior cleaning",
      effectiveOn: today(),
      collection: { plan, weeks: null, isStripeReady: true },
    });
    if (added.status !== "saved") {
      throw new Error(added.status);
    }
    await notices.giveNotice(owner, added.lineId, today());
    return added.lineId;
  }

  /** Runs with the console's error log kept quiet, for a step that is meant to log one. */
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
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  describe("booking a second try", () => {
    it("books one, three working days after the day the bank's failure was recorded, however often Stripe says so", async () => {
      const owner = await newBusiness();
      const { rentalId, debit } = await weekOnItsWay(owner);
      const bounced = stripe.settleDebit(debit.stripePaymentIntentId!, false);
      expect(await deliver(bounced)).toBe("handled");
      expect(await deliver(bounced)).toBe("repeat");

      const retry = await onlyRetry(owner, rentalId);
      expect(retry).toMatchObject({
        paymentId: debit.id,
        kind: "second_try",
        state: "booked",
        dueOn: addWorkingDays(today(), 3),
        madePaymentId: null,
        renterToldAt: null,
      });
      const logged = await withTenant(web.db, owner.operatorId, (tx) =>
        tx
          .select({ actorType: activityLog.actorType, action: activityLog.action })
          .from(activityLog)
          .where(
            and(eq(activityLog.entityType, "debit_retry"), eq(activityLog.entityId, retry.id)),
          ),
      );
      expect(logged).toEqual([{ actorType: "system", action: "created" }]);
    });

    it("follows the rental's own copy of the setting, and books none when that is 0", async () => {
      const owner = await newBusiness();
      const longer = await weekOnItsWay(owner);
      await setSecondTryDays(longer.rentalId, 5);
      await bounce(longer.debit);
      expect((await onlyRetry(owner, longer.rentalId)).dueOn).toBe(addWorkingDays(today(), 5));

      const off = await weekOnItsWay(owner);
      await setSecondTryDays(off.rentalId, 0);
      await bounce(off.debit);
      expect(await retriesOf(owner, off.rentalId)).toEqual([]);
    });

    it("books none after a failure that allows none: an account closed, or Stripe's limit", async () => {
      const owner = await newBusiness();
      const closed = await bouncedWeek(owner, ACCOUNT_CLOSED_CODE);
      expect(await retriesOf(owner, closed.rentalId)).toEqual([]);

      const refused = await debitKit.rentalOut(owner);
      stripe.refuseNextDebits(1, LIMIT_CODE);
      await runAt(owner);
      expect(await debitsOf(owner, refused.rentalId)).toMatchObject([
        { status: "failed", failureCode: LIMIT_CODE },
      ]);
      expect(await retriesOf(owner, refused.rentalId)).toEqual([]);
    });

    it("still records the failure when the database refuses the booking", async () => {
      const owner = await newBusiness();
      const { rentalId, debit } = await weekOnItsWay(owner);
      // A clock a month ahead asks for a day the database will not book.
      const bounced = stripe.settleDebit(debit.stripePaymentIntentId!, false);
      await quietly(() => deliver(bounced, new Date(Date.now() + 30 * DAY_MS)));
      expect(await debitsOf(owner, rentalId)).toMatchObject([
        { status: "failed", failureCode: STAND_IN_BOUNCE_CODE },
      ]);
      expect(await retriesOf(owner, rentalId)).toEqual([]);
    });
  });

  describe("making a second try", () => {
    it("is made on its night as a new debit of its own for the same week, once", async () => {
      const owner = await newBusiness();
      const { rentalId, debit } = await bouncedWeek(owner);
      // Not before its day.
      await runAt(owner);
      expect(await debitsOf(owner, rentalId)).toHaveLength(1);

      await makeDue(rentalId);
      await runAt(owner);
      await runAt(owner);

      const [first, second, ...more] = await debitsOf(owner, rentalId);
      expect(more).toEqual([]);
      expect(first).toMatchObject({ id: debit.id, status: "failed", attempt: 1 });
      expect(second).toMatchObject({
        purpose: "scheduled_debit",
        status: "pending",
        attempt: 2,
        amountCents: RENT_CENTS,
        periodStartsAt: debit.periodStartsAt,
        mandateId: debit.mandateId,
      });
      // Its own reference at Stripe: the old debit is never sent again.
      const made = stripe.debitsMade().filter((each) => each.request.paymentId === second!.id);
      expect(made).toHaveLength(1);
      expect(second!.stripePaymentIntentId).toBe(made[0]!.read.paymentIntentId);
      expect(
        stripe.debitsMade().filter((each) => each.request.paymentId === debit.id),
      ).toHaveLength(1);
      const [firstPart] = await partsOf(owner, debit.id);
      expect(await partsOf(owner, second!.id)).toEqual([
        {
          ledgerLineId: firstPart!.ledgerLineId,
          amountCents: RENT_CENTS,
          tryNumber: 2,
          tryKind: "second_try",
        },
      ]);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        state: "made",
        madePaymentId: second!.id,
        reason: null,
      });
    });

    it("counts the money once it clears, and the week is then no longer a failed one", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      await makeDue(rentalId);
      await runAt(owner);
      const [, second] = await debitsOf(owner, rentalId);
      await deliver(stripe.settleDebit(second!.stripePaymentIntentId!, true));

      const ledger = await loadRentalLedger(web.db, owner.operatorId, rentalId);
      expect(ledger.balanceCents).toBe(RENT_CENTS);
      const overdue = await loadOverdueRentals(web.db, owner.operatorId, {
        today: today(),
        graceDays: 30,
        limit: 10,
      });
      expect(overdue.items).toEqual([]);
    });

    it("takes $250 after $100 cash for that week, and nothing once the week is paid", async () => {
      const owner = await newBusiness();
      const part = await bouncedWeek(owner);
      // The first week in full, then $100 of the week that bounced.
      await payCash(owner, part.rentalId, RENT_CENTS + 100_00);
      const paid = await bouncedWeek(owner);
      await payCash(owner, paid.rentalId, 2 * RENT_CENTS);
      await makeDue(part.rentalId);
      await makeDue(paid.rentalId);
      await runAt(owner);

      const [, second] = await debitsOf(owner, part.rentalId);
      expect(second).toMatchObject({ status: "pending", amountCents: 250_00 });
      expect(await debitsOf(owner, paid.rentalId)).toHaveLength(1);
      expect(await onlyRetry(owner, paid.rentalId)).toMatchObject({
        state: "nothing_owing",
        reason: null,
        madePaymentId: null,
      });
    });

    it("never takes more than the failed debit asked for, whatever is owing by then", async () => {
      const owner = await newBusiness();
      const rental = await debitKit.rentalOut(owner);
      // All but $100 of the two weeks paid in cash: the week's debit asks for $100.
      await payCash(owner, rental.rentalId, 2 * RENT_CENTS - 100_00);
      await runAt(owner);
      const [debit] = await debitsOf(owner, rental.rentalId);
      expect(debit!.amountCents).toBe(100_00);
      await bounce(debit!);
      // The cash is then reversed: the whole week is owing again.
      const ledger = await loadRentalLedger(web.db, owner.operatorId, rental.rentalId);
      const cash = ledger.lines.find((line) => line.kind === "payment")!;
      const reversed = await reverseLine(
        web.db,
        owner,
        { rentalId: rental.rentalId, lineId: cash.id },
        { note: "Counted twice" },
        today(),
      );
      expect(reversed.status).toBe("saved");

      await makeDue(rental.rentalId);
      await runAt(owner);
      const [, second] = await debitsOf(owner, rental.rentalId);
      expect(second!.amountCents).toBe(100_00);
    });

    it("uses the Renter's working direct debit that night, and is stopped at once without one", async () => {
      const owner = await newBusiness();
      const { rentalId, renterId } = await bouncedWeek(owner);
      await asTimeWould(sql`update payment_mandates set status = 'inactive', ended_at = now(),
        end_reason = 'cancelled' where renter_id = ${renterId}`);
      await makeDue(rentalId);
      await runAt(owner);
      expect(await debitsOf(owner, rentalId)).toHaveLength(1);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        state: "stopped",
        reason: "no_direct_debit",
      });

      // A Renter who set up a new direct debit in the meantime is debited on the new one.
      const replaced = await bouncedWeek(owner);
      await asTimeWould(sql`update payment_mandates set status = 'inactive', ended_at = now(),
        end_reason = 'replaced' where renter_id = ${replaced.renterId}`);
      const [newMandate] = await withTenant(web.db, owner.operatorId, (tx) =>
        tx
          .insert(paymentMandates)
          .values({
            operatorId: owner.operatorId,
            renterId: replaced.renterId,
            method: "becs_debit",
            status: "active",
            stripeSetupIntentId: `seti_standin${businesses}new`,
            stripePaymentMethodId: `pm_standin${businesses}new`,
            stripeMandateId: `mandate_standin${businesses}new`,
            setUpAt: new Date(),
            activatedAt: new Date(),
          })
          .returning({ id: paymentMandates.id }),
      );
      await makeDue(replaced.rentalId);
      await runAt(owner);
      const [, second] = await debitsOf(owner, replaced.rentalId);
      expect(second).toMatchObject({ status: "pending", mandateId: newMandate!.id });
    });

    it("is still made once the car is back, and waits then lapses on a rental that is closed", async () => {
      const owner = await newBusiness();
      const back = await bouncedWeek(owner);
      const closed = await bouncedWeek(owner);
      await asTimeWould(sql`update rentals set status = 'returned', returned_at = now()
        where id = ${back.rentalId}`);
      await asTimeWould(sql`update rentals set status = 'closed', returned_at = now()
        where id = ${closed.rentalId}`);
      await makeDue(back.rentalId);
      await makeDue(closed.rentalId);
      await runAt(owner);
      expect(await debitsOf(owner, back.rentalId)).toHaveLength(2);
      expect((await onlyRetry(owner, back.rentalId)).state).toBe("made");
      expect((await onlyRetry(owner, closed.rentalId)).state).toBe("booked");

      await makeDue(closed.rentalId, 8);
      await runAt(owner);
      expect(await debitsOf(owner, closed.rentalId)).toHaveLength(1);
      expect(await onlyRetry(owner, closed.rentalId)).toMatchObject({
        state: "lapsed",
        reason: "rental_closed",
      });
    });

    it("waits while debits are paused, is made if they are resumed within its 7 days, and lapses after", async () => {
      const owner = await newBusiness();
      const resumed = await bouncedWeek(owner);
      const left = await bouncedWeek(owner);
      for (const { rentalId } of [resumed, left]) {
        await setDebitsPaused(web.db, owner, rentalId, { reason: "Payment arrangement" });
        await makeDue(rentalId);
      }
      await runAt(owner);
      expect((await onlyRetry(owner, resumed.rentalId)).state).toBe("booked");
      expect(await debitsOf(owner, resumed.rentalId)).toHaveLength(1);

      // The last of its 7 days: still made once the business turns debits back on.
      await setDebitsPaused(web.db, owner, resumed.rentalId, null);
      await makeDue(resumed.rentalId, 7);
      await makeDue(left.rentalId, 8);
      await runAt(owner);
      expect((await onlyRetry(owner, resumed.rentalId)).state).toBe("made");
      expect(await debitsOf(owner, resumed.rentalId)).toHaveLength(2);
      expect(await onlyRetry(owner, left.rentalId)).toMatchObject({
        state: "lapsed",
        reason: "paused",
      });
      // It never fires late: resumed after its days, nothing more is debited for that week.
      await setDebitsPaused(web.db, owner, left.rentalId, null);
      await runAt(owner);
      expect(await debitsOf(owner, left.rentalId)).toHaveLength(1);
    });

    it("waits while the business is suspended and lapses then, without a debit and without an error", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      const suspend = (suspendedAt: Date | null) =>
        superuser.db
          .update(operators)
          .set({ suspendedAt })
          .where(eq(operators.id, owner.operatorId));
      await suspend(new Date());
      await makeDue(rentalId);
      expect(await runAt(owner)).toEqual({ done: 0, isCutShort: false });
      expect((await onlyRetry(owner, rentalId)).state).toBe("booked");

      await makeDue(rentalId, 8);
      await runAt(owner);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        state: "lapsed",
        reason: "business_cannot_debit",
      });
      await suspend(null);
      await runAt(owner);
      expect(await debitsOf(owner, rentalId)).toHaveLength(1);
    });

    it("waits for the Renter's email about the failure, and is made the first night after it has gone (Abhi, 29 Dec 2026)", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      // Its day has come, but the Renter has not heard of the failure yet (a short setting,
      // a failure late in the day): they could not have put money in for it.
      await bringDay(rentalId);

      await runAt(owner);
      await runAt(owner, new Date(Date.now() + HOUR_MS));
      expect(await debitsOf(owner, rentalId)).toHaveLength(1);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({ state: "booked", reason: null });

      await emailEnded(rentalId);
      await runAt(owner);
      const [, second] = await debitsOf(owner, rentalId);
      expect(second).toMatchObject({ status: "pending", amountCents: RENT_CENTS });
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        state: "made",
        madePaymentId: second!.id,
      });
    });

    it("is not held up by an email that will never go: no address ends the wait", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      await bringDay(rentalId);
      await emailEnded(rentalId, "no_address");

      await runAt(owner);

      expect(await debitsOf(owner, rentalId)).toHaveLength(2);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({ state: "made" });
    });

    it("still lapses after its 7 days if the Renter's email never went or ended", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      await bringDay(rentalId, 8);

      await runAt(owner);

      expect(await debitsOf(owner, rentalId)).toHaveLength(1);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        state: "lapsed",
        reason: "not_made",
      });
    });

    it("goes from a real booking to its real day: not the night before, then on its night", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      await emailEnded(rentalId);
      const { dueOn } = await onlyRetry(owner, rentalId);
      // 2am Perth on its day, as the nightly run comes, and the same hour the night before.
      const itsNight = new Date(`${dueOn}T02:00:00+08:00`);

      await runAt(owner, new Date(itsNight.getTime() - DAY_MS));
      expect(await onlyRetry(owner, rentalId)).toMatchObject({ state: "booked" });

      await runAt(owner, itsNight);
      const made = await onlyRetry(owner, rentalId);
      expect(made).toMatchObject({ state: "made", endedAt: itsNight });
      const debits = await debitsOf(owner, rentalId);
      expect(debits.find((debit) => debit.id === made.madePaymentId)).toMatchObject({
        status: "pending",
        amountCents: RENT_CENTS,
        requestedAt: itsNight,
      });
    });

    it("goes by the business's own calendar: a Sydney business's try is made after its own midnight", async () => {
      const owner = await newBusiness();
      await asTimeWould(
        sql`update operators set timezone = ${SYDNEY} where id = ${owner.operatorId}`,
      );
      const { rentalId } = await bouncedWeek(owner);
      expect((await onlyRetry(owner, rentalId)).dueOn).toBe(
        addWorkingDays(todayInTimeZone(new Date(), SYDNEY), 3),
      );
      // The next noon UTC: late evening in Sydney. Two hours on it is past Sydney's midnight,
      // while Perth and UTC are still on the day before.
      const lateEvening = new Date(Date.now() + HOUR_MS);
      lateEvening.setUTCMinutes(0, 0, 0);
      while (lateEvening.getUTCHours() !== 12) {
        lateEvening.setTime(lateEvening.getTime() + HOUR_MS);
      }
      const pastMidnight = new Date(lateEvening.getTime() + 2 * HOUR_MS);
      const itsDay = todayInTimeZone(pastMidnight, SYDNEY);
      expect(todayInTimeZone(lateEvening, SYDNEY)).toBe(addDays(itsDay, -1));
      expect(todayInTimeZone(pastMidnight, PERTH)).toBe(addDays(itsDay, -1));
      await asTimeWould(
        sql`update debit_retries set due_on = ${itsDay}::date where rental_id = ${rentalId}`,
      );
      await emailEnded(rentalId);

      await runAt(owner, lateEvening);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({ state: "booked" });
      await runAt(owner, pastMidnight);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        state: "made",
        endedAt: pastMidnight,
      });
    });

    it("is stopped when Stripe later says the failed debit was paid, or is on its way again (review finding A1)", async () => {
      for (const news of ["succeeded", "processing"] as const) {
        const owner = await newBusiness();
        const { rentalId, debit } = await bouncedWeek(owner);
        const { dueOn } = await onlyRetry(owner, rentalId);
        // Someone asked Stripe for the same debit again: the app never does.
        const message = stripe.settleDebit(debit.stripePaymentIntentId!, true);
        const stripeNow: StandInPayments =
          news === "succeeded"
            ? stripe
            : {
                ...stripe,
                readDebit: async (accountId, paymentIntentId) => ({
                  ...(await stripe.readDebit(accountId, paymentIntentId)),
                  status: "processing",
                }),
              };
        const { deps, problems } = collecting(new Date(), stripeNow);

        await quietly(() => handlePaymentEvent(deps, message.payload, message.signature));

        expect(problems, news).toEqual([
          {
            kind: news === "succeeded" ? "paid_after_failed" : "moving_after_failed",
            operatorId: owner.operatorId,
            id: debit.id,
          },
        ]);
        expect(await onlyRetry(owner, rentalId), news).toMatchObject({
          state: "stopped",
          reason: "superseded",
        });
        // Its night comes, the Renter's email long gone: nothing takes the week a second time.
        await emailEnded(rentalId);
        await runAt(owner, new Date(`${dueOn}T02:00:00+08:00`));
        const ofThatWeek = (await debitsOf(owner, rentalId)).filter(
          (each) => each.periodStartsAt?.getTime() === debit.periodStartsAt?.getTime(),
        );
        expect(
          ofThatWeek.map((each) => each.id),
          news,
        ).toEqual([debit.id]);
      }
    });

    it("is made once when two runs come at once, and booked once when Stripe says so twice at once", async () => {
      const owner = await newBusiness();
      const { rentalId, debit } = await weekOnItsWay(owner);
      const failedTwice = () => stripe.settleDebit(debit.stripePaymentIntentId!, false);
      await Promise.all([deliver(failedTwice()), deliver(failedTwice())]);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({ state: "booked" });

      await makeDue(rentalId);
      await Promise.all([runAt(owner), runAt(owner)]);

      const debits = await debitsOf(owner, rentalId);
      expect(debits.map((each) => each.status)).toEqual(["failed", "pending"]);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        state: "made",
        madePaymentId: debits[1]!.id,
      });
      // Stripe was asked for each of the two once.
      const askedFor = stripe.debitsMade().map((each) => each.request.paymentId);
      expect(debits.map((each) => askedFor.filter((id) => id === each.id).length)).toEqual([1, 1]);
    });

    it("books no third try when the second is not paid either", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      await makeDue(rentalId);
      await runAt(owner);
      const [, second] = await debitsOf(owner, rentalId);
      await bounce(second!);

      expect(await retriesOf(owner, rentalId)).toHaveLength(1);
      await runAt(owner, new Date(Date.now() + DAY_MS));
      expect(await debitsOf(owner, rentalId)).toHaveLength(2);
      const state = await loadRentalDebitState(
        web.db,
        owner.operatorId,
        {
          id: rentalId,
          renterId: (await debitsOf(owner, rentalId))[0]!.renterId,
          status: "active",
          settingsSnapshot: {},
        },
        { now: new Date(), timeZone: PERTH },
      );
      const shown = state.debits.find((debit) => debit.id === second!.id)!;
      expect(shown).toMatchObject({ madeAs: "second_try", wasSecondTry: true, retry: null });
    });

    it("asks Stripe again for a second try whose answer was lost, as the same request", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      // Back by then: a second try is still asked for again, as it is still made.
      await asTimeWould(sql`update rentals set status = 'returned', returned_at = now()
        where id = ${rentalId}`);
      await makeDue(rentalId);
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await quietly(() => runAt(owner, now));
      const [, reserved] = await debitsOf(owner, rentalId);
      expect(reserved).toMatchObject({ status: "pending", stripePaymentIntentId: null });

      await runAt(owner, new Date(now.getTime() + 20 * MINUTE_MS));
      const [, recovered, ...more] = await debitsOf(owner, rentalId);
      expect(more).toEqual([]);
      const made = stripe.debitsMade().filter((each) => each.request.paymentId === reserved!.id);
      expect(made).toHaveLength(1);
      expect(recovered!.stripePaymentIntentId).toBe(made[0]!.read.paymentIntentId);
    });
  });

  describe("a one-off charge in the failed debit", () => {
    /** A week's debit carrying the week's rent and a cleaning charge, bounced by the bank. */
    async function bouncedWeekWithCleaning(owner: ActingUser) {
      const rental = await debitKit.rentalOut(owner);
      const cleaningLineId = await addNoticedCleaning(owner, rental.rentalId, "next_debit");
      await runAt(owner);
      const [debit] = await debitsOf(owner, rental.rentalId);
      expect(debit!.amountCents).toBe(RENT_CENTS + CLEANING_CENTS);
      await bounce(debit!);
      return { ...rental, debit: debit!, cleaningLineId };
    }

    it("is taken with the rent when the Renter was emailed the day at least the notice days before", async () => {
      const owner = await newBusiness();
      const { rentalId, cleaningLineId } = await bouncedWeekWithCleaning(owner);
      await makeDue(rentalId, 0, 3);
      await runAt(owner);
      const [, second] = await debitsOf(owner, rentalId);
      expect(second!.amountCents).toBe(RENT_CENTS + CLEANING_CENTS);
      expect(await partsOf(owner, second!.id)).toMatchObject([
        { amountCents: RENT_CENTS, tryNumber: 2, tryKind: "second_try" },
        { ledgerLineId: cleaningLineId, amountCents: CLEANING_CENTS, tryKind: "second_try" },
      ]);
    });

    it("is left out when the Renter was not emailed in time: the rent alone is tried again, and the page says so", async () => {
      const owner = await newBusiness();
      const never = await bouncedWeekWithCleaning(owner);
      const late = await bouncedWeekWithCleaning(owner);
      await makeDue(never.rentalId);
      await makeDue(late.rentalId, 0, 2);
      await runAt(owner);

      for (const { rentalId, renterId, debit, cleaningLineId } of [never, late]) {
        const [, second] = await debitsOf(owner, rentalId);
        expect(second!.amountCents).toBe(RENT_CENTS);
        expect(await partsOf(owner, second!.id)).toHaveLength(1);
        const state = await loadRentalDebitState(
          web.db,
          owner.operatorId,
          { id: rentalId, renterId, status: "active", settingsSnapshot: {} },
          { now: new Date(), timeZone: PERTH },
        );
        const failed = state.debits.find((each) => each.id === debit.id)!;
        expect(failed.retry).toMatchObject({ kind: "second_try", state: "made", endedOn: today() });
        expect(failed.leftLineIds).toEqual([cleaningLineId]);
      }
    });

    it("still tries the rent again alone when the database refuses the charge's part (review finding A4)", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeekWithCleaning(owner);
      await makeDue(rentalId, 0, 3);
      // The app's clock 10 minutes fast: the database dates a one-off part by its own clock.
      const { deps, problems } = collecting(new Date(Date.now() + 10 * MINUTE_MS));

      await quietly(() => debitsForOperator(deps, owner.operatorId));

      const [, second] = await debitsOf(owner, rentalId);
      expect(second).toMatchObject({ status: "pending", amountCents: RENT_CENTS });
      expect(await partsOf(owner, second!.id)).toMatchObject([
        { amountCents: RENT_CENTS, tryKind: "second_try" },
      ]);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({ state: "made" });
      expect(problems).toContainEqual({
        kind: "one_off_refused",
        operatorId: owner.operatorId,
        id: rentalId,
      });
    });

    /** A rental whose week is paid and whose cleaning charge's own debit the bank did not pay. */
    async function bouncedOwnDebit(owner: ActingUser) {
      const rental = await debitKit.rentalOut(owner);
      await payCash(owner, rental.rentalId, 2 * RENT_CENTS);
      await addNoticedCleaning(owner, rental.rentalId, "own_debit");
      await runAt(owner);
      const [own] = await debitsOf(owner, rental.rentalId);
      expect(own).toMatchObject({ purpose: "one_off_debit", amountCents: CLEANING_CENTS });
      await bounce(own!);
      return rental;
    }

    it("makes a charge's own second try on a rental not yet picked up, as its first try was (review finding A3)", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedOwnDebit(owner);
      await makeDue(rentalId, 0, 3);
      // As a rental still to be picked up stands: its charge's first debit was made so too.
      await asTimeWould(
        sql`update rentals set status = 'booked', handed_over_at = null where id = ${rentalId}`,
      );

      await runAt(owner);

      const [, second] = await debitsOf(owner, rentalId);
      expect(second).toMatchObject({
        purpose: "one_off_debit",
        status: "pending",
        amountCents: CLEANING_CENTS,
      });
      expect(await onlyRetry(owner, rentalId)).toMatchObject({ state: "made" });
    });

    it("books no second try of a charge's own debit whose day would come before its notice could run", async () => {
      const owner = await newBusiness();
      const rental = await debitKit.rentalOut(owner);
      await setSecondTryDays(rental.rentalId, 1);
      await asTimeWould(sql`update rentals
        set settings_snapshot = settings_snapshot || '{"oneOffNoticeDays": 7}'::jsonb
        where id = ${rental.rentalId}`);
      await payCash(owner, rental.rentalId, 2 * RENT_CENTS);
      await addNoticedCleaning(owner, rental.rentalId, "own_debit");
      await runAt(owner);
      const [own] = await debitsOf(owner, rental.rentalId);
      await bounce(own!);
      // 1 working day ahead is never 7 days' notice: nothing is booked, so no day is told.
      expect(await retriesOf(owner, rental.rentalId)).toEqual([]);
    });

    it("stops the second try of a charge's own debit when the Renter was not emailed in time", async () => {
      const owner = await newBusiness();
      const rental = await bouncedOwnDebit(owner);

      await makeDue(rental.rentalId);
      await runAt(owner);
      expect(await debitsOf(owner, rental.rentalId)).toHaveLength(1);
      expect(await onlyRetry(owner, rental.rentalId)).toMatchObject({
        state: "stopped",
        reason: "no_notice",
      });
    });
  });

  describe("a debit that never left us", () => {
    /** A rental whose week's debit never reached Stripe, with that made final a day later. */
    async function neverSent(owner: ActingUser, options: { handedOverAt?: Date } = {}) {
      const rental = await debitKit.rentalOut(owner, options);
      const now = new Date();
      stripe.failNextDebitRequests(1);
      await quietly(() => runAt(owner, now));
      const [unsent] = await debitsOf(owner, rental.rentalId);
      await quietly(() => runAt(owner, new Date(now.getTime() + 24 * HOUR_MS)));
      return { ...rental, unsent: unsent! };
    }

    it("is sent again once, the night that is final, as a new debit, and the Renter is not told", async () => {
      const owner = await newBusiness();
      const { rentalId, unsent } = await neverSent(owner);

      const [first, again, ...more] = await debitsOf(owner, rentalId);
      expect(more).toEqual([]);
      expect(first).toMatchObject({ id: unsent.id, status: "failed", failureCode: "not_sent" });
      expect(again).toMatchObject({
        status: "pending",
        attempt: 2,
        amountCents: RENT_CENTS,
        periodStartsAt: unsent.periodStartsAt,
      });
      expect(await partsOf(owner, again!.id)).toMatchObject([
        { amountCents: RENT_CENTS, tryNumber: 2, tryKind: "resend" },
      ]);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        kind: "resend",
        state: "made",
        madePaymentId: again!.id,
        renterToldAt: null,
      });
      expect(stripe.debitsMade().filter((each) => each.request.paymentId === unsent.id)).toEqual(
        [],
      );
    });

    it("gets its second try if the bank then does not pay the debit sent again, and no second re-send", async () => {
      const owner = await newBusiness();
      const { rentalId } = await neverSent(owner);
      const [, again] = await debitsOf(owner, rentalId);
      await bounce(again!);

      const booked = await retriesOf(owner, rentalId);
      expect(booked).toHaveLength(2);
      const resend = booked.find((retry) => retry.kind === "resend");
      const secondTry = booked.find((retry) => retry.kind === "second_try");
      expect(resend).toMatchObject({ kind: "resend", state: "made" });
      expect(secondTry).toMatchObject({
        kind: "second_try",
        state: "booked",
        paymentId: again!.id,
      });
      await makeDue(rentalId);
      await runAt(owner);
      const third = (await debitsOf(owner, rentalId)).at(-1)!;
      expect(third).toMatchObject({ status: "pending", attempt: 3 });
      expect(await partsOf(owner, third.id)).toMatchObject([
        { tryNumber: 3, tryKind: "second_try" },
      ]);
    });

    it("is not sent again once its week is more than 7 days old", async () => {
      const owner = await newBusiness();
      // The second week began 6.5 days ago: inside its 7 days tonight, past them a day later.
      const { rentalId } = await neverSent(owner, {
        handedOverAt: new Date(Date.now() - 13 * DAY_MS - 12 * HOUR_MS),
      });
      expect(await debitsOf(owner, rentalId)).toHaveLength(1);
      expect(await onlyRetry(owner, rentalId)).toMatchObject({
        kind: "resend",
        state: "lapsed",
        reason: "out_of_window",
      });
    });

    it("is never sent again once Stripe turns out to have had it", async () => {
      const owner = await newBusiness();
      const rental = await debitKit.rentalOut(owner);
      // Paused, so the re-send booked when "not sent" becomes final waits.
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await quietly(() => runAt(owner, now));
      const [lost] = await debitsOf(owner, rental.rentalId);
      await setDebitsPaused(web.db, owner, rental.rentalId, { reason: "Arrangement" });
      // Stripe has it, but the look-up cannot see it yet: marked not sent, and final a day on.
      const hidden: StandInPayments = { ...stripe, findDebitByReference: async () => null };
      const later = new Date(now.getTime() + 24 * HOUR_MS);
      await quietly(() =>
        debitsForOperator(
          { database: web.db, payments: hidden, now: () => later },
          owner.operatorId,
        ),
      );
      expect(await onlyRetry(owner, rental.rentalId)).toMatchObject({
        kind: "resend",
        state: "booked",
      });

      // Then Stripe's own news of the first debit arrives: it bounced at the bank.
      const made = stripe.debitsMade().find((each) => each.request.paymentId === lost!.id)!;
      await quietly(() => deliver(stripe.settleDebit(made.read.paymentIntentId, false)));

      const booked = await retriesOf(owner, rental.rentalId);
      expect(booked).toHaveLength(2);
      const resend = booked.find((retry) => retry.kind === "resend");
      const secondTry = booked.find((retry) => retry.kind === "second_try");
      expect(resend).toMatchObject({ kind: "resend", state: "stopped", reason: "superseded" });
      // Now a debit the bank did not pay: it gets the second try instead.
      expect(secondTry).toMatchObject({ kind: "second_try", state: "booked" });
    });
  });

  describe("a debit sent again that Stripe had after all", () => {
    it("names the debit sent again for a person to refund when the first was paid too (review finding A2)", async () => {
      const owner = await newBusiness();
      const rental = await debitKit.rentalOut(owner);
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await quietly(() => runAt(owner, now));
      const [lost] = await debitsOf(owner, rental.rentalId);
      // Stripe has it, but its look-up cannot see it: not sent, final a day on, and sent again.
      const hidden: StandInPayments = { ...stripe, findDebitByReference: async () => null };
      await quietly(() =>
        debitsForOperator(
          { ...depsAt(new Date(now.getTime() + 24 * HOUR_MS)), payments: hidden },
          owner.operatorId,
        ),
      );
      const resend = await onlyRetry(owner, rental.rentalId);
      expect(resend).toMatchObject({ kind: "resend", state: "made" });

      // Then Stripe's news of the first: the bank paid it. Both are now at the Renter's bank.
      const first = stripe.debitsMade().find((each) => each.request.paymentId === lost!.id)!;
      const message = stripe.settleDebit(first.read.paymentIntentId, true);
      const { deps, problems } = collecting();
      await quietly(() => handlePaymentEvent(deps, message.payload, message.signature));

      expect(problems).toEqual([
        { kind: "sent_again_then_found", operatorId: owner.operatorId, id: resend.madePaymentId },
      ]);
      const debits = await debitsOf(owner, rental.rentalId);
      expect(debits.find((debit) => debit.id === lost!.id)).toMatchObject({ status: "succeeded" });
      expect(debits.find((debit) => debit.id === resend.madePaymentId)).toMatchObject({
        status: "pending",
      });
    });

    it("names the first debit itself when it turns out to have bounced: the one sent again stands alone", async () => {
      const owner = await newBusiness();
      const rental = await debitKit.rentalOut(owner);
      const now = new Date();
      stripe.loseNextDebitAnswers(1);
      await quietly(() => runAt(owner, now));
      const [lost] = await debitsOf(owner, rental.rentalId);
      const hidden: StandInPayments = { ...stripe, findDebitByReference: async () => null };
      await quietly(() =>
        debitsForOperator(
          { ...depsAt(new Date(now.getTime() + 24 * HOUR_MS)), payments: hidden },
          owner.operatorId,
        ),
      );
      const first = stripe.debitsMade().find((each) => each.request.paymentId === lost!.id)!;
      const message = stripe.settleDebit(first.read.paymentIntentId, false);
      const { deps, problems } = collecting();
      await quietly(() => handlePaymentEvent(deps, message.payload, message.signature));

      expect(problems).toEqual([
        { kind: "found_after_final", operatorId: owner.operatorId, id: lost!.id },
      ]);
    });
  });

  describe("what the screens read", () => {
    it("gives the rental's page and the Overdue line the day of the second try", async () => {
      const owner = await newBusiness();
      const { rentalId, renterId, debit } = await bouncedWeek(owner);
      const dueOn = addWorkingDays(today(), 3);

      const state = await loadRentalDebitState(
        web.db,
        owner.operatorId,
        { id: rentalId, renterId, status: "active", settingsSnapshot: {} },
        { now: new Date(), timeZone: PERTH },
      );
      expect(state.debits).toMatchObject([
        {
          id: debit.id,
          madeAs: null,
          wasSecondTry: false,
          retry: { kind: "second_try", state: "booked", dueOn, endedOn: null, toldOn: null },
          leftLineIds: [],
        },
      ]);
      const overdue = await loadOverdueRentals(web.db, owner.operatorId, {
        today: today(),
        graceDays: 30,
        limit: 10,
      });
      expect(overdue.items.map((rental) => rental.failedDebit)).toMatchObject([
        { failureCode: STAND_IN_BOUNCE_CODE, wasSecondTry: false, retry: { dueOn } },
      ]);
    });
  });

  describe("kept to each business (rule 3)", () => {
    it("never looks at another business's booked try, in its run or in what it reads", async () => {
      const owner = await newBusiness();
      const other = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      await makeDue(rentalId);

      await runAt(other);
      expect((await onlyRetry(owner, rentalId)).state).toBe("booked");
      expect(await debitsOf(owner, rentalId)).toHaveLength(1);
      const seenByOther = await withTenant(web.db, other.operatorId, (tx) =>
        selectRetries(tx, other.operatorId, { rentalIds: [rentalId] }),
      );
      expect(seenByOther).toEqual([]);
    });

    it("puts the business on the night's own list, and is made in that business's context", async () => {
      const owner = await newBusiness();
      const { rentalId } = await bouncedWeek(owner);
      await asTimeWould(sql`update rentals set status = 'returned', returned_at = now()
        where id = ${rentalId}`);
      const dueNow = () => findDueOperators(web.db, DEBITS_DUE);
      // Back, so nothing but a booked try whose day has come can put it on the list.
      expect(await dueNow()).not.toContain(owner.operatorId);
      await makeDue(rentalId);
      expect(await dueNow()).toContain(owner.operatorId);

      // The night then works each business on its list by itself. Only this one is run here:
      // the test files share one database, and a run over every business would make debits
      // in the businesses other files are using, with this file's own stand-in for Stripe.
      await runAt(owner);
      expect((await onlyRetry(owner, rentalId)).state).toBe("made");
      expect(await debitsOf(owner, rentalId)).toHaveLength(2);
    });
  });
});
