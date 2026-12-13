import { randomUUID } from "node:crypto";

import { CHECKOUT_LIFETIME_MS, type DebitProblem } from "@fleetapp/core";
import { activityLog, bondMovements, payments, stripeCheckouts } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { loadBondAccount } from "../src/lib/bonds/bond-account";
import { recordBondReceived, reverseBondMovement } from "../src/lib/bonds/bond-records";
import { followUpForOperator } from "../src/lib/debits/debit-run";
import { recordPayment } from "../src/lib/ledger/ledger-records";
import { PAID_IN_STRIPE } from "../src/lib/money/closed-payment-input";
import {
  closeDisconnectedPayments,
  loadDisconnectedPayments,
  markPaymentChecked,
} from "../src/lib/payments/disconnected-payments";
import {
  handlePaymentEvent,
  loadPaymentAccount,
  type PaymentDependencies,
} from "../src/lib/payments/payment-accounts";
import { loadPaymentStandings } from "../src/lib/payments/payment-checks";
import { loadRentalPayments } from "../src/lib/payments/renter-payment-records";
import {
  createStandInPayments,
  type SignedEvent,
  type StandInPayments,
} from "../src/lib/payments/stand-in-provider";
import { seedOperatorWithUser } from "./car-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";

/** The test rental's bond: $500 (bookTestRental). */
const BOND_CENTS = 500_00;
const DISCONNECTED_CODE = "stripe_disconnected";
/**
 * Disconnected this long from now, a page (it lasts an hour) was over for
 * longer than Stripe keeps sending its news. The disconnect is moved, not
 * the page: the database refuses a change to a page's own times.
 */
const LONG_AFTER_THE_PAGE = sql`interval '4 days'`;
/** What "Checked" answers of something it does not tick off. */
const NOT_LISTED = { status: "not_listed" };

/**
 * A bond payment under way when the business's Stripe account is
 * disconnected (docs/plans/bond-at-stripe-disconnect.md): before, it stayed
 * "on its way" for ever and the bond could not be recorded by hand.
 *
 * The test files share one database, and weekly-debits.test.ts runs the
 * debit follow-up for every business: it may close a business of this file
 * in the moment between its disconnect and its own close, and is then the
 * one told. So this file never runs the follow-up for all, and where it
 * checks who was told it allows for that; weekly-debits.test.ts checks the
 * follow-up and what AGS is told strictly (review B-7).
 */
describe("a bond payment under way when Stripe is disconnected", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let stripe: StandInPayments;
  const kit = paymentsTestKit(() => ({ web, stripe }));

  beforeAll(() => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  /** The payments code, collecting what it would tell AGS. */
  function collecting(): { deps: PaymentDependencies; problems: DebitProblem[] } {
    const problems: DebitProblem[] = [];
    return {
      deps: {
        database: web.db,
        payments: stripe,
        now: () => new Date(),
        reportDebitProblem: (problem) => problems.push(problem),
      },
      problems,
    };
  }

  /** Told of exactly this, unless another file's follow-up closed it in the same moment (see above). */
  function expectTold(problems: DebitProblem[], expected: DebitProblem): void {
    expect([[], [expected]]).toContainEqual(problems);
  }

  /** A new business on Stripe with a booked rental whose Renter has opened Stripe's bond page. */
  async function businessWithBondPage(name: string) {
    const business = await seedOperatorWithUser(admin, name);
    await kit.connectStripe(business);
    const rental = await kit.bookedRental(business);
    const visit = await kit.openedPaymentsLink(business, rental.rentalId);
    const sessionId = await kit.visitStripe(visit, "bond");
    return { business, rentalId: rental.rentalId, sessionId };
  }

  /** The same, with the bond paid by bank debit and still clearing. */
  async function businessWithBondClearing(name: string) {
    const started = await businessWithBondPage(name);
    expect(await kit.deliver(stripe.finishCheckout(started.sessionId, "becs_debit"))).toBe(
      "handled",
    );
    return started;
  }

  /** The same, the page finished at Stripe but no payment recorded for it yet. */
  async function businessWithPageFinishedUnrecorded(name: string) {
    const started = await businessWithBondPage(name);
    await superuser.db.execute(
      sql`update stripe_checkouts set status = 'complete'
        where stripe_checkout_session_id = ${started.sessionId}`,
    );
    return started;
  }

  /** Stripe's news that the business's account was disconnected from us. */
  async function disconnectEvent(business: ActingUser): Promise<SignedEvent> {
    const account = (await loadPaymentAccount(web.db, business.operatorId))!;
    return stripe.signedEvent({
      id: `evt_test_disconnect_${randomUUID()}`,
      type: "v1.account.application.deauthorized",
      accountId: account.stripeAccountId,
    });
  }

  async function disconnect(business: ActingUser): Promise<DebitProblem[]> {
    const { deps, problems } = collecting();
    const event = await disconnectEvent(business);
    expect(await handlePaymentEvent(deps, event.payload, event.signature)).toBe("handled");
    return problems;
  }

  /** Disconnected as an account read finds it, with nothing closed at the time; now, or this long from now. */
  function markDisconnected(business: ActingUser, fromNow: SQL = sql`interval '0'`) {
    return superuser.db.execute(
      sql`update stripe_accounts set disconnected_at = now() + ${fromNow}
        where operator_id = ${business.operatorId}`,
    );
  }

  /**
   * Runs `work` with the business's account not marked disconnected, then
   * marks it again: how Stripe's news lands when it was read just before
   * the disconnect was saved and applied just after.
   */
  async function reconnectedWhile(business: ActingUser, work: () => Promise<void>): Promise<void> {
    await superuser.db.execute(
      sql`update stripe_accounts set disconnected_at = null where operator_id = ${business.operatorId}`,
    );
    try {
      await work();
    } finally {
      await markDisconnected(business);
    }
  }

  function bondOf(business: ActingUser, rentalId: string) {
    return loadBondAccount(web.db, business.operatorId, { id: rentalId, bondCents: BOND_CENTS });
  }

  function bondPaymentsOf(business: ActingUser, rentalId: string) {
    return withTenant(web.db, business.operatorId, (tx) =>
      tx
        .select({
          id: payments.id,
          status: payments.status,
          failureCode: payments.failureCode,
          settledAt: payments.settledAt,
        })
        .from(payments)
        .where(and(eq(payments.operatorId, business.operatorId), eq(payments.rentalId, rentalId))),
    );
  }

  function pageOf(business: ActingUser, sessionId: string) {
    return withTenant(web.db, business.operatorId, async (tx) => {
      const [page] = await tx
        .select({ id: stripeCheckouts.id, status: stripeCheckouts.status })
        .from(stripeCheckouts)
        .where(eq(stripeCheckouts.stripeCheckoutSessionId, sessionId));
      return page!;
    });
  }

  function bondEntriesOf(business: ActingUser, rentalId: string) {
    return withTenant(web.db, business.operatorId, (tx) =>
      tx
        .select({ id: bondMovements.id })
        .from(bondMovements)
        .where(
          and(
            eq(bondMovements.operatorId, business.operatorId),
            eq(bondMovements.rentalId, rentalId),
          ),
        ),
    );
  }

  /** The activity log's entries about one thing, as the system wrote them. */
  function loggedFor(business: ActingUser, entityId: string, action: string) {
    return withTenant(web.db, business.operatorId, (tx) =>
      tx
        .select({
          actorType: activityLog.actorType,
          valuesBefore: activityLog.valuesBefore,
          valuesAfter: activityLog.valuesAfter,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.operatorId, business.operatorId),
            eq(activityLog.entityId, entityId),
            eq(activityLog.action, action),
          ),
        ),
    );
  }

  function receivedByHand(business: ActingUser, rentalId: string) {
    return recordBondReceived(web.db, business, rentalId, {
      amountCents: BOND_CENTS,
      method: "cash",
      reference: null,
      occurredOn: "2026-12-10",
    });
  }

  describe("a bank debit still clearing", () => {
    it("is refused a hand entry while it is on its way, and accepted once the disconnect closes it", async () => {
      const { business, rentalId } = await businessWithBondClearing("Bond Clearing Pty Ltd");
      expect(await bondOf(business, rentalId)).toMatchObject({
        onItsWayCents: BOND_CENTS,
        toReceiveByHandCents: 0,
        unconfirmedCents: 0,
      });
      expect((await receivedByHand(business, rentalId)).status).toBe("on_its_way");

      const problems = await disconnect(business);

      const [payment] = await bondPaymentsOf(business, rentalId);
      expect(payment).toMatchObject({ status: "failed", failureCode: DISCONNECTED_CODE });
      expect(payment!.settledAt).toBeInstanceOf(Date);
      expectTold(problems, {
        kind: "bond_closed_on_disconnect",
        operatorId: business.operatorId,
        id: payment!.id,
      });
      // Nothing was put on the bond by the close: it is the business's to check.
      expect(await bondEntriesOf(business, rentalId)).toEqual([]);
      expect(await bondOf(business, rentalId)).toMatchObject({
        heldCents: 0,
        onItsWayCents: 0,
        unconfirmedCents: BOND_CENTS,
        // A payment we know was made, not a page that may never have been paid.
        unconfirmedPageCents: 0,
        toReceiveByHandCents: BOND_CENTS,
      });
      // What it was and for how much is in the log, for checking in Stripe (review B-4).
      expect(await loggedFor(business, payment!.id, "status_changed")).toContainEqual({
        actorType: "system",
        valuesBefore: null,
        valuesAfter: {
          status: "failed",
          failureCode: DISCONNECTED_CODE,
          failureSource: "ours",
          purpose: "bond",
          amountCents: BOND_CENTS,
        },
      });

      // The bug: the bond can now be recorded by hand.
      expect((await receivedByHand(business, rentalId)).status).toBe("saved");
      expect((await bondOf(business, rentalId)).heldCents).toBe(BOND_CENTS);
    });

    it("tells the Renter's page it was never confirmed, not that it is on its way", async () => {
      const { business, rentalId } = await businessWithBondClearing("Bond Renter Page Pty Ltd");
      const rental = { id: rentalId, renterId: await renterOf(business, rentalId) };
      const bondShown = async () =>
        (
          await loadRentalPayments(web.db, business.operatorId, {
            ...rental,
            bondCents: BOND_CENTS,
          })
        ).bond;
      expect(await bondShown()).toMatchObject({ pendingCents: BOND_CENTS, unconfirmedCents: 0 });
      await disconnect(business);
      expect(await bondShown()).toMatchObject({
        pendingCents: 0,
        unconfirmedCents: BOND_CENTS,
        unconfirmedPageCents: 0,
        toCollectCents: BOND_CENTS,
      });
    });

    it("ignores Stripe's late news that it cleared, so the bond is never held twice", async () => {
      const { business, rentalId, sessionId } =
        await businessWithBondClearing("Bond Late News Pty Ltd");
      await disconnect(business);
      expect((await receivedByHand(business, rentalId)).status).toBe("saved");

      expect(await kit.deliver(stripe.settlePayment(sessionId, true))).toBe("ignored");
      const [payment] = await bondPaymentsOf(business, rentalId);
      expect(payment).toMatchObject({ status: "failed", failureCode: DISCONNECTED_CODE });
      expect((await bondOf(business, rentalId)).heldCents).toBe(BOND_CENTS);
      expect(await bondEntriesOf(business, rentalId)).toHaveLength(1);
    });

    it("never records that it cleared after it was closed, even news that passed the disconnect check first", async () => {
      const { business, rentalId, sessionId } = await businessWithBondClearing(
        "Bond Payment Race Pty Ltd",
      );
      await markDisconnected(business);
      await closeDisconnectedPayments(collecting().deps, business.operatorId);
      expect((await receivedByHand(business, rentalId)).status).toBe("saved");

      // The news as it would land had it been read just before the disconnect was saved.
      await reconnectedWhile(business, async () => {
        expect(await kit.deliver(stripe.settlePayment(sessionId, true))).toBe("handled");
      });
      const [payment] = await bondPaymentsOf(business, rentalId);
      expect(payment).toMatchObject({ status: "failed", failureCode: DISCONNECTED_CODE });
      expect(await bondEntriesOf(business, rentalId)).toHaveLength(1);
      expect((await bondOf(business, rentalId)).heldCents).toBe(BOND_CENTS);
    });

    it("is left alone when it cleared before the disconnect", async () => {
      const { business, rentalId, sessionId } = await businessWithBondClearing(
        "Bond Cleared First Pty Ltd",
      );
      expect(await kit.deliver(stripe.settlePayment(sessionId, true))).toBe("handled");
      expect(await disconnect(business)).toEqual([]);
      expect(await bondOf(business, rentalId)).toMatchObject({
        heldCents: BOND_CENTS,
        unconfirmedCents: 0,
      });
      expect(
        (
          await loadDisconnectedPayments(web.db, business.operatorId, {
            requestedPage: 1,
            now: new Date(),
          })
        ).total,
      ).toBe(0);
    });
  });

  describe("a Stripe page not settled", () => {
    it("closes a finished page with no payment recorded, logged once against the rental", async () => {
      const { business, rentalId, sessionId } = await businessWithPageFinishedUnrecorded(
        "Bond Page Finished Pty Ltd",
      );
      expect((await bondOf(business, rentalId)).onItsWayCents).toBe(BOND_CENTS);
      expect((await receivedByHand(business, rentalId)).status).toBe("on_its_way");

      const problems = await disconnect(business);

      const page = await pageOf(business, sessionId);
      expect(page.status).toBe("disconnected");
      // Its own kind: the ID is of our record of the page, not of a payment (review B-6).
      expectTold(problems, {
        kind: "bond_page_closed_on_disconnect",
        operatorId: business.operatorId,
        id: page.id,
      });
      expect(await bondOf(business, rentalId)).toMatchObject({
        onItsWayCents: 0,
        unconfirmedCents: BOND_CENTS,
        unconfirmedPageCents: BOND_CENTS,
        toReceiveByHandCents: BOND_CENTS,
      });
      // The log says the Renter had finished the page, so a payment is likely (review B-2).
      const CLOSED_ONCE = [
        {
          actorType: "system",
          // No "before": the rental's Log would list it as the rental's own fields changing.
          valuesBefore: null,
          valuesAfter: { purpose: "bond", amountCents: BOND_CENTS, pageWas: "complete" },
        },
      ];
      expect(await loggedFor(business, rentalId, "checkout_cut_off")).toEqual(CLOSED_ONCE);

      // Done once (rule 20): run again, nothing more is closed, logged or reported.
      const again = collecting();
      expect(await closeDisconnectedPayments(again.deps, business.operatorId)).toBe(0);
      await followUpForOperator(again.deps, business.operatorId);
      expect(again.problems).toEqual([]);
      expect(await loggedFor(business, rentalId, "checkout_cut_off")).toEqual(CLOSED_ONCE);
      expect((await receivedByHand(business, rentalId)).status).toBe("saved");
    });

    it("closes a page still open, which the Renter may have been paying, and says it was only open", async () => {
      const { business, rentalId, sessionId } =
        await businessWithBondPage("Bond Page Open Pty Ltd");
      const before = new Date();
      await disconnect(business);
      expect((await pageOf(business, sessionId)).status).toBe("disconnected");
      const bond = await bondOf(business, rentalId);
      expect(bond).toMatchObject({
        unconfirmedCents: BOND_CENTS,
        unconfirmedPageCents: BOND_CENTS,
      });
      // The page lasts a while yet at Stripe: the Bond card says to check after then.
      expect(bond.unconfirmedPageExpiresAt!.getTime()).toBeGreaterThan(before.getTime());
      expect(await loggedFor(business, rentalId, "checkout_cut_off")).toEqual([
        {
          actorType: "system",
          valuesBefore: null,
          valuesAfter: { purpose: "bond", amountCents: BOND_CENTS, pageWas: "open" },
        },
      ]);
    });

    it("closes and lists a page still open long past its time: its news was lost, so a payment may have been too", async () => {
      const { business, rentalId, sessionId } = await businessWithBondPage(
        "Bond Page Long Over Pty Ltd",
      );
      await markDisconnected(business, LONG_AFTER_THE_PAGE);
      await closeDisconnectedPayments(collecting().deps, business.operatorId);

      expect((await pageOf(business, sessionId)).status).toBe("disconnected");
      expect(await bondOf(business, rentalId)).toMatchObject({
        unconfirmedCents: BOND_CENTS,
        unconfirmedPageCents: BOND_CENTS,
      });
      expect(
        (
          await loadDisconnectedPayments(web.db, business.operatorId, {
            requestedPage: 1,
            now: new Date(),
          })
        ).total,
      ).toBe(1);
    });

    it("closes a page the Renter finished long ago with nothing recorded, never leaving it on its way", async () => {
      const { business, rentalId, sessionId } = await businessWithPageFinishedUnrecorded(
        "Bond Page Finished Long Ago Pty Ltd",
      );
      await markDisconnected(business, LONG_AFTER_THE_PAGE);
      await closeDisconnectedPayments(collecting().deps, business.operatorId);

      expect((await pageOf(business, sessionId)).status).toBe("disconnected");
      expect(await bondOf(business, rentalId)).toMatchObject({
        onItsWayCents: 0,
        unconfirmedPageCents: BOND_CENTS,
      });
    });

    it("never records news of a page it closed, even news that passed the disconnect check first", async () => {
      const { business, rentalId, sessionId } =
        await businessWithBondPage("Bond Page Race Pty Ltd");
      const paid = stripe.finishCheckout(sessionId, "card");
      await markDisconnected(business);
      await closeDisconnectedPayments(collecting().deps, business.operatorId);
      expect((await receivedByHand(business, rentalId)).status).toBe("saved");

      // The news as it would land had it been read just before the disconnect was saved.
      await reconnectedWhile(business, async () => {
        expect(await kit.deliver(paid)).toBe("handled");
      });
      expect(await bondPaymentsOf(business, rentalId)).toEqual([]);
      expect(await bondEntriesOf(business, rentalId)).toHaveLength(1);
      expect((await bondOf(business, rentalId)).heldCents).toBe(BOND_CENTS);
    });
  });

  describe("the list, and a business still connected", () => {
    it("lists each for the business in Settings, marked as bond, and never another business's", async () => {
      const clearing = await businessWithBondClearing("Bond Listed Pty Ltd");
      const other = await businessWithBondClearing("Bond Other Business Pty Ltd");
      // A second rental of the same business with a page cut off.
      const second = await kit.bookedRental(clearing.business);
      const visit = await kit.openedPaymentsLink(clearing.business, second.rentalId);
      await kit.visitStripe(visit, "bond");

      await disconnect(clearing.business);

      const listed = await loadDisconnectedPayments(web.db, clearing.business.operatorId, {
        requestedPage: 1,
        now: new Date(),
      });
      expect(listed.total).toBe(2);
      expect(listed.payments.map((row) => row.rentalId).sort()).toEqual(
        [clearing.rentalId, second.rentalId].sort(),
      );
      for (const row of listed.payments) {
        expect(row).toMatchObject({ purpose: "bond", amountCents: BOND_CENTS });
        expect(row.startedAt).toBeInstanceOf(Date);
        // The page is marked as one: it may never have been paid (review B-2).
        expect(row.isStripePage).toBe(row.rentalId === second.rentalId);
      }
      // The other business is still connected: nothing of its was closed, and it sees none of these.
      expect(await bondOf(other.business, other.rentalId)).toMatchObject({
        onItsWayCents: BOND_CENTS,
        unconfirmedCents: 0,
      });
      expect(
        await loadDisconnectedPayments(web.db, other.business.operatorId, {
          requestedPage: 1,
          now: new Date(),
        }),
      ).toEqual({
        payments: [],
        total: 0,
        page: 1,
        pageCount: 1,
      });
      // Read as the other business, the first one's rental shows nothing unconfirmed.
      expect((await bondOf(other.business, clearing.rentalId)).unconfirmedCents).toBe(0);
    });

    it("never closes a bond payment of a business still connected", async () => {
      const { business, rentalId } = await businessWithBondClearing("Bond Connected Pty Ltd");
      expect(await closeDisconnectedPayments(collecting().deps, business.operatorId)).toBe(0);
      expect((await bondOf(business, rentalId)).onItsWayCents).toBe(BOND_CENTS);
    });
  });

  /**
   * "Record this payment" and "Checked" for the bond
   * (docs/plans/phase-4-slice-6.md, step 6b part 2): either ends the "never
   * confirmed" note on the rental and on the Renter's page and takes it off
   * the list; an entry by hand is tied to the closed payment and keeps its
   * method when the money was found in Stripe.
   */
  describe("once the business has dealt with it", () => {
    const TODAY = "2026-12-10";
    const listedIds = async (business: ActingUser) =>
      (
        await loadDisconnectedPayments(web.db, business.operatorId, {
          requestedPage: 1,
          now: new Date(),
        })
      ).payments.map((row) => row.id);
    const recordedFor = (
      business: ActingUser,
      rentalId: string,
      changes: Partial<Parameters<typeof recordBondReceived>[3]>,
    ) =>
      recordBondReceived(web.db, business, rentalId, {
        amountCents: BOND_CENTS,
        method: PAID_IN_STRIPE,
        reference: null,
        occurredOn: TODAY,
        ...changes,
      });

    /** A business disconnected with its bond payment closed unheard. */
    async function businessWithClosedBond(name: string) {
      const started = await businessWithBondClearing(name);
      await disconnect(started.business);
      const [payment] = await bondPaymentsOf(started.business, started.rentalId);
      return { ...started, paymentId: payment!.id };
    }

    it("records a bond found in Stripe under the payment's own method, tied to it, and still correctable", async () => {
      const { business, rentalId, paymentId } = await businessWithClosedBond(
        "Bond Found In Stripe Pty Ltd",
      );
      // Money found in Stripe is that payment: only for its own amount.
      expect(
        await recordedFor(business, rentalId, { forPaymentId: paymentId, amountCents: 100_00 }),
      ).toEqual({ status: "amount_differs", amountCents: BOND_CENTS });
      expect(await bondEntriesOf(business, rentalId)).toEqual([]);

      const saved = await recordedFor(business, rentalId, { forPaymentId: paymentId });
      expect(saved.status).toBe("saved");
      const account = await bondOf(business, rentalId);
      expect(account).toMatchObject({ heldCents: BOND_CENTS, unconfirmedCents: 0 });
      const [entry] = account.movements;
      // The payment's own method, but the business's own entry: never read as one from Stripe.
      expect(entry).toMatchObject({ kind: "received", method: "becs_debit", isFromStripe: false });
      expect(account.reversibleIds.has(entry!.id)).toBe(true);
      expect(await listedIds(business)).toEqual([]);
      expect(await loggedFor(business, paymentId, "recorded_by_hand")).toEqual([
        { actorType: "user", valuesBefore: null, valuesAfter: { bondMovementId: entry!.id } },
      ]);
      const standing = (await loadPaymentStandings(web.db, business.operatorId, rentalId)).get(
        paymentId,
      );
      expect(standing?.recorded).toMatchObject({ byName: "Jo Citizen" });

      // Recorded once: a second entry for it is refused.
      expect(await recordedFor(business, rentalId, { forPaymentId: paymentId })).toEqual({
        status: "payment_not_recordable",
      });

      // Corrected, it is the business's to check again.
      expect(
        (
          await reverseBondMovement(
            web.db,
            business,
            { rentalId, movementId: entry!.id },
            { note: "Wrong rental" },
            TODAY,
          )
        ).status,
      ).toBe("saved");
      expect(await bondOf(business, rentalId)).toMatchObject({
        heldCents: 0,
        unconfirmedCents: BOND_CENTS,
      });
      expect(await listedIds(business)).toEqual([paymentId]);
    });

    it("ends the never-confirmed note on the rental and the Renter's page once Checked", async () => {
      const { business, rentalId, paymentId } =
        await businessWithClosedBond("Bond Checked Pty Ltd");
      const renterId = await renterOf(business, rentalId);
      const bondShown = async () =>
        (
          await loadRentalPayments(web.db, business.operatorId, {
            id: rentalId,
            renterId,
            bondCents: BOND_CENTS,
          })
        ).bond;
      expect((await bondShown()).unconfirmedCents).toBe(BOND_CENTS);

      expect(
        await markPaymentChecked(web.db, business, { kind: "payment", id: paymentId }, new Date()),
      ).toEqual({ status: "checked", rentalId });
      // Still to pay, and no longer "never confirmed": the Renter is offered to pay as usual.
      expect(await bondShown()).toMatchObject({ unconfirmedCents: 0, toCollectCents: BOND_CENTS });
      expect(await bondOf(business, rentalId)).toMatchObject({
        heldCents: 0,
        unconfirmedCents: 0,
        toReceiveByHandCents: BOND_CENTS,
      });
      expect(await listedIds(business)).toEqual([]);
      expect(await bondEntriesOf(business, rentalId)).toEqual([]);
    });

    it("ticks off a Stripe page cut off, logged against its rental, once", async () => {
      const { business, rentalId, sessionId } = await businessWithBondPage(
        "Bond Page Checked Pty Ltd",
      );
      await disconnect(business);
      const page = await pageOf(business, sessionId);
      expect(await listedIds(business)).toEqual([page.id]);
      expect((await bondOf(business, rentalId)).unconfirmedPageCents).toBe(BOND_CENTS);

      // Review of step 6b part 2, finding B2: Stripe's page lasts an hour, and the Renter may
      // still pay on it, so it is listed with that time and cannot be ticked off before it.
      const cutOffAt = new Date();
      const listed = await loadDisconnectedPayments(web.db, business.operatorId, {
        requestedPage: 1,
        now: cutOffAt,
      });
      expect(listed.payments[0]?.payableUntil?.getTime()).toBeGreaterThan(cutOffAt.getTime());
      const tick = { kind: "page", id: page.id } as const;
      expect(await markPaymentChecked(web.db, business, tick, cutOffAt)).toEqual(NOT_LISTED);
      expect(await listedIds(business)).toEqual([page.id]);

      const afterItsTime = new Date(cutOffAt.getTime() + 2 * CHECKOUT_LIFETIME_MS);
      const listedLater = await loadDisconnectedPayments(web.db, business.operatorId, {
        requestedPage: 1,
        now: afterItsTime,
      });
      expect(listedLater.payments[0]?.payableUntil).toBeNull();
      // Named as a payment it is not found: a page is ticked off as a page.
      expect(
        await markPaymentChecked(web.db, business, { kind: "payment", id: page.id }, afterItsTime),
      ).toEqual(NOT_LISTED);
      // Another business's page is not its to tick (rule 1).
      const other = await seedOperatorWithUser(admin, "Bond Page Other Pty Ltd");
      expect(await markPaymentChecked(web.db, other, tick, afterItsTime)).toEqual(NOT_LISTED);
      expect(await markPaymentChecked(web.db, business, tick, afterItsTime)).toEqual({
        status: "checked",
        rentalId,
      });
      expect(await markPaymentChecked(web.db, business, tick, afterItsTime)).toEqual(NOT_LISTED);
      expect(await listedIds(business)).toEqual([]);
      expect(await bondOf(business, rentalId)).toMatchObject({
        unconfirmedCents: 0,
        unconfirmedPageCents: 0,
      });
      expect(await loggedFor(business, rentalId, "marked_checked")).toEqual([
        {
          actorType: "user",
          valuesBefore: null,
          valuesAfter: {
            purpose: "bond",
            amountCents: BOND_CENTS,
            wasStripePage: true,
            checkoutId: page.id,
          },
        },
      ]);
    });

    it("never ties a bond entry to a debit, another rental's payment or another business's", async () => {
      const closed = await businessWithClosedBond("Bond Tie Pty Ltd");
      const other = await businessWithClosedBond("Bond Tie Other Pty Ltd");
      const second = await kit.bookedRental(closed.business);
      const refused = { status: "payment_not_recordable" };

      // Another rental of the same business.
      expect(
        await recordedFor(closed.business, second.rentalId, { forPaymentId: closed.paymentId }),
      ).toEqual(refused);
      // Another business's payment (rule 1), and its tick.
      expect(
        await recordedFor(closed.business, closed.rentalId, { forPaymentId: other.paymentId }),
      ).toEqual(refused);
      expect(
        await markPaymentChecked(
          web.db,
          closed.business,
          { kind: "payment", id: other.paymentId },
          new Date(),
        ),
      ).toEqual({ status: "not_listed" });
      // Found in Stripe with no payment named.
      expect(await recordedFor(closed.business, closed.rentalId, {})).toEqual(refused);
      // A bond payment is never recorded as a payment on the ledger (finding C10).
      expect(
        await recordPayment(web.db, closed.business, closed.rentalId, {
          amountCents: BOND_CENTS,
          method: "cash",
          reference: null,
          occurredOn: TODAY,
          forPaymentId: closed.paymentId,
        }),
      ).toEqual(refused);
      expect(await bondEntriesOf(closed.business, closed.rentalId)).toEqual([]);
      expect(await bondEntriesOf(closed.business, second.rentalId)).toEqual([]);
      expect(await listedIds(other.business)).toEqual([other.paymentId]);
    });
  });

  async function renterOf(business: ActingUser, rentalId: string): Promise<string> {
    const [payment] = await withTenant(web.db, business.operatorId, (tx) =>
      tx
        .select({ renterId: payments.renterId })
        .from(payments)
        .where(and(eq(payments.operatorId, business.operatorId), eq(payments.rentalId, rentalId))),
    );
    return payment!.renterId;
  }
});
