import { randomUUID } from "node:crypto";

import type { DebitProblem } from "@fleetapp/core";
import { activityLog, bondMovements, payments, stripeCheckouts } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { loadBondAccount } from "../src/lib/bonds/bond-account";
import { recordBondReceived } from "../src/lib/bonds/bond-records";
import { followUpForOperator } from "../src/lib/debits/debit-run";
import {
  closeDisconnectedPayments,
  loadDisconnectedPayments,
} from "../src/lib/payments/disconnected-payments";
import {
  handlePaymentEvent,
  loadPaymentAccount,
  type PaymentDependencies,
} from "../src/lib/payments/payment-accounts";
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
 * A page lasts an hour. Disconnected this long from now, the page was over
 * for longer than Stripe keeps sending its news (STRIPE_RETRY_WINDOW_MS, 3
 * days) by then; disconnected a day from now, its news could still have
 * been on its way. The disconnect is moved, not the page: the database
 * refuses a change to a page's own times.
 */
const LONG_AFTER_THE_PAGE = sql`interval '4 days'`;
const SOON_AFTER_THE_PAGE = sql`interval '1 day'`;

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
      expect((await loadDisconnectedPayments(web.db, business.operatorId)).total).toBe(0);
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
          valuesBefore: { status: "complete" },
          valuesAfter: { status: "disconnected", purpose: "bond", amountCents: BOND_CENTS },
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
          valuesBefore: { status: "open" },
          valuesAfter: { status: "disconnected", purpose: "bond", amountCents: BOND_CENTS },
        },
      ]);
    });

    it("marks a page that was over long before the disconnect as expired, with nothing to check", async () => {
      const { business, rentalId, sessionId } = await businessWithBondPage(
        "Bond Page Long Over Pty Ltd",
      );
      // Still "open" only because its "expired" news was lost; a payment would have been heard of.
      await markDisconnected(business, LONG_AFTER_THE_PAGE);
      const { deps, problems } = collecting();
      expect(await closeDisconnectedPayments(deps, business.operatorId)).toBe(0);

      expect(problems).toEqual([]);
      expect((await pageOf(business, sessionId)).status).toBe("expired");
      expect(await bondOf(business, rentalId)).toMatchObject({
        unconfirmedCents: 0,
        unconfirmedPageCents: 0,
        unconfirmedPageExpiresAt: null,
        toReceiveByHandCents: BOND_CENTS,
      });
      expect(await loggedFor(business, rentalId, "checkout_cut_off")).toEqual([]);
      expect((await loadDisconnectedPayments(web.db, business.operatorId)).total).toBe(0);
    });

    it("still closes a page that ran out of time only shortly before the disconnect", async () => {
      const { business, sessionId } = await businessWithBondPage("Bond Page Just Over Pty Ltd");
      await markDisconnected(business, SOON_AFTER_THE_PAGE);
      await closeDisconnectedPayments(collecting().deps, business.operatorId);
      expect((await pageOf(business, sessionId)).status).toBe("disconnected");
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

      const listed = await loadDisconnectedPayments(web.db, clearing.business.operatorId);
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
      expect(await loadDisconnectedPayments(web.db, other.business.operatorId)).toEqual({
        payments: [],
        total: 0,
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
