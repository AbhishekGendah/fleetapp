import { randomUUID } from "node:crypto";

import { todayInTimeZone } from "@fleetapp/core";
import { activityLog, ledgerLines, paymentChecks, payments } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { recordBondReceived } from "../src/lib/bonds/bond-records";
import { debitsForOperator } from "../src/lib/debits/debit-run";
import { loadRentalLedger } from "../src/lib/ledger/ledger-queries";
import { recordPayment, reverseLine, type RentalPayment } from "../src/lib/ledger/ledger-records";
import { PAID_IN_STRIPE } from "../src/lib/money/closed-payment-input";
import {
  loadDisconnectedPayments,
  markPaymentChecked,
} from "../src/lib/payments/disconnected-payments";
import {
  handlePaymentEvent,
  loadPaymentAccount,
  type PaymentDependencies,
} from "../src/lib/payments/payment-accounts";
import { loadPaymentStandings } from "../src/lib/payments/payment-checks";
import { loadRecordChoices } from "../src/lib/payments/record-choices";
import {
  createStandInPayments,
  type SignedEvent,
  type StandInPayments,
} from "../src/lib/payments/stand-in-provider";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit } from "./debit-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";

/** The test booking's weekly rent (attemptTestBooking). */
const RENT_CENTS = 350_00;
const TODAY = todayInTimeZone(new Date(), "Australia/Perth");
const NOT_RECORDABLE = { status: "payment_not_recordable" };

/**
 * "Record this payment" and "Checked" for a debit that failed or was closed
 * (docs/plans/phase-4-slice-6.md, step 6b part 2): the entry made by hand
 * is tied to the debit, so it is recorded once, only for the business's own
 * failed debit of that rental; money found in Stripe keeps the debit's own
 * method and amount; and either takes it off "Payments to check", until the
 * entry is reversed.
 */
describe("recording a failed debit by hand, and ticking it off", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let stripe: StandInPayments;
  let actor: ActingUser;
  let otherActor: ActingUser;
  const kit = paymentsTestKit(() => ({ web, stripe }));
  const debitKit = debitTestKit(() => ({ web, superuser }));

  const deps = (): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => new Date(),
  });
  const deliver = (event: SignedEvent) =>
    handlePaymentEvent(deps(), event.payload, event.signature);

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
    actor = await seedOperatorWithUser(admin, "Record This Payment Pty Ltd");
    otherActor = await seedOperatorWithUser(admin, "Other Recorder Pty Ltd");
    await kit.connectStripe(actor);
    await kit.connectStripe(otherActor);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  async function debitsOf(rentalId: string, owner: ActingUser) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(payments)
        .where(and(eq(payments.operatorId, owner.operatorId), eq(payments.rentalId, rentalId))),
    );
  }

  /** A rental out whose second week's debit was asked for and is at the bank. */
  async function rentalWithDebit(owner: ActingUser = actor) {
    const { rentalId } = await debitKit.rentalOut(owner);
    await debitsForOperator(deps(), owner.operatorId);
    const [debit] = await debitsOf(rentalId, owner);
    return { rentalId, debit: debit! };
  }

  /** The same, the bank having bounced the debit. */
  async function rentalWithBouncedDebit(owner: ActingUser = actor) {
    const made = await rentalWithDebit(owner);
    expect(await deliver(stripe.settleDebit(made.debit.stripePaymentIntentId!, false))).toBe(
      "handled",
    );
    return made;
  }

  /**
   * A new business with one debit at the bank when its Stripe account is
   * disconnected; `beforeDisconnect` adds anything else to be cut off.
   */
  async function businessWithClosedDebits(
    name: string,
    count = 1,
    beforeDisconnect: (business: ActingUser) => Promise<void> = async () => undefined,
  ) {
    const business = await seedOperatorWithUser(admin, name);
    await kit.connectStripe(business);
    const rentalIds: string[] = [];
    for (let made = 0; made < count; made += 1) {
      rentalIds.push((await debitKit.rentalOut(business)).rentalId);
    }
    await debitsForOperator(deps(), business.operatorId);
    await beforeDisconnect(business);
    const account = (await loadPaymentAccount(web.db, business.operatorId))!;
    const disconnect = stripe.signedEvent({
      id: `evt_test_disconnect_${randomUUID()}`,
      type: "v1.account.application.deauthorized",
      accountId: account.stripeAccountId,
    });
    expect(await deliver(disconnect)).toBe("handled");
    return { business, rentalIds };
  }

  function handPayment(changes: Partial<RentalPayment>): RentalPayment {
    return {
      amountCents: RENT_CENTS,
      method: "cash",
      reference: null,
      occurredOn: TODAY,
      ...changes,
    };
  }

  function paymentLinesOf(rentalId: string, owner: ActingUser = actor) {
    return loadRentalLedger(web.db, owner.operatorId, rentalId).then((ledger) => ({
      lines: ledger.lines.filter((line) => line.kind === "payment"),
      reversibleIds: ledger.reversibleIds,
    }));
  }

  function checksOf(owner: ActingUser, rentalId: string) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select({
          paymentId: paymentChecks.paymentId,
          ledgerLineId: paymentChecks.ledgerLineId,
          checkedByUserId: paymentChecks.checkedByUserId,
        })
        .from(paymentChecks)
        .where(eq(paymentChecks.rentalId, rentalId)),
    );
  }

  function loggedFor(owner: ActingUser, entityId: string, action: string) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select({
          actorType: activityLog.actorType,
          actorId: activityLog.actorId,
          valuesAfter: activityLog.valuesAfter,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.operatorId, owner.operatorId),
            eq(activityLog.entityId, entityId),
            eq(activityLog.action, action),
          ),
        ),
    );
  }

  describe("an entry by hand for a bounced debit", () => {
    it("is tied to the debit, logged, and shown as recorded with who and when", async () => {
      const { rentalId, debit } = await rentalWithBouncedDebit();
      const saved = await recordPayment(
        web.db,
        actor,
        rentalId,
        handPayment({ forPaymentId: debit.id }),
      );
      expect(saved.status).toBe("saved");
      const lineId = saved.status === "saved" ? saved.lineId : "";

      const { lines, reversibleIds } = await paymentLinesOf(rentalId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ id: lineId, method: "cash", amountCents: RENT_CENTS });
      // Still the business's own entry, so it can be reversed here.
      expect(reversibleIds.has(lineId)).toBe(true);
      expect(await checksOf(actor, rentalId)).toEqual([
        { paymentId: debit.id, ledgerLineId: lineId, checkedByUserId: actor.userId },
      ]);
      // IDs only in the log (rule 7).
      expect(await loggedFor(actor, debit.id, "recorded_by_hand")).toEqual([
        { actorType: "user", actorId: actor.userId, valuesAfter: { ledgerLineId: lineId } },
      ]);
      const standing = (await loadPaymentStandings(web.db, actor.operatorId, rentalId)).get(
        debit.id,
      );
      expect(standing?.checked).toBeNull();
      // Cash came another way: not money found in Stripe.
      expect(standing?.recorded).toMatchObject({ byName: "Jo Citizen", wasFoundInStripe: false });
      expect(standing?.recorded?.at).toBeInstanceOf(Date);
      // The debit itself is untouched: still failed, as the bank said.
      expect((await debitsOf(rentalId, actor))[0]).toMatchObject({ status: "failed" });
    });

    it("is refused a second time, and allowed again once the first entry is reversed", async () => {
      const { rentalId, debit } = await rentalWithBouncedDebit();
      const first = await recordPayment(
        web.db,
        actor,
        rentalId,
        handPayment({ forPaymentId: debit.id }),
      );
      expect(first.status).toBe("saved");
      expect(
        await recordPayment(web.db, actor, rentalId, handPayment({ forPaymentId: debit.id })),
      ).toEqual(NOT_RECORDABLE);
      expect((await paymentLinesOf(rentalId)).lines).toHaveLength(1);

      const lineId = first.status === "saved" ? first.lineId : "";
      expect(
        (await reverseLine(web.db, actor, { rentalId, lineId }, { note: "Entered twice" }, TODAY))
          .status,
      ).toBe("saved");
      // Reversed, it no longer stands for the debit.
      expect(
        (await loadPaymentStandings(web.db, actor.operatorId, rentalId)).get(debit.id),
      ).toBeUndefined();
      expect(
        (await recordPayment(web.db, actor, rentalId, handPayment({ forPaymentId: debit.id })))
          .status,
      ).toBe("saved");
      expect(await checksOf(actor, rentalId)).toHaveLength(2);
    });

    // Review of step 6b part 2, finding C10: the rental's lock is the only guard against this.
    it("is recorded once when two people record the same debit at the same moment", async () => {
      const { rentalId, debit } = await rentalWithBouncedDebit();
      const record = () =>
        recordPayment(web.db, actor, rentalId, handPayment({ forPaymentId: debit.id }));

      const answers = await Promise.all([record(), record()]);

      expect(answers.map((answer) => answer.status).sort()).toEqual([
        "payment_not_recordable",
        "saved",
      ]);
      expect((await paymentLinesOf(rentalId)).lines).toHaveLength(1);
      expect(await checksOf(actor, rentalId)).toHaveLength(1);
    });

    it("is never a bond entry: bond received cannot name a debit", async () => {
      const { rentalId, debit } = await rentalWithBouncedDebit();

      expect(
        await recordBondReceived(web.db, actor, rentalId, handPayment({ forPaymentId: debit.id })),
      ).toEqual(NOT_RECORDABLE);
      expect(await checksOf(actor, rentalId)).toEqual([]);
    });

    it("records money found in Stripe under the debit's own method, for exactly its amount", async () => {
      const { rentalId, debit } = await rentalWithBouncedDebit();
      expect(
        await recordPayment(
          web.db,
          actor,
          rentalId,
          handPayment({ forPaymentId: debit.id, method: PAID_IN_STRIPE, amountCents: 100_00 }),
        ),
      ).toEqual({ status: "amount_differs", amountCents: RENT_CENTS });
      expect((await paymentLinesOf(rentalId)).lines).toEqual([]);
      expect(await checksOf(actor, rentalId)).toEqual([]);

      const saved = await recordPayment(
        web.db,
        actor,
        rentalId,
        handPayment({ forPaymentId: debit.id, method: PAID_IN_STRIPE }),
      );
      expect(saved.status).toBe("saved");
      const { lines, reversibleIds } = await paymentLinesOf(rentalId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ method: "becs_debit", amountCents: RENT_CENTS });
      // Under the debit's method, yet the business's own entry: never read as one from Stripe.
      expect(lines[0]!.isFromStripe).toBe(false);
      expect(reversibleIds.has(lines[0]!.id)).toBe(true);
    });

    it("never says found in Stripe of money that names no payment", async () => {
      const { rentalId } = await rentalWithBouncedDebit();
      expect(
        await recordPayment(web.db, actor, rentalId, handPayment({ method: PAID_IN_STRIPE })),
      ).toEqual(NOT_RECORDABLE);
      expect((await paymentLinesOf(rentalId)).lines).toEqual([]);
    });

    it("is refused for a debit not failed, another rental's, another business's, or no debit at all", async () => {
      const pending = await rentalWithDebit();
      const bounced = await rentalWithBouncedDebit();
      const others = await rentalWithBouncedDebit(otherActor);
      const refusedFor = async (rentalId: string, forPaymentId: string) =>
        recordPayment(web.db, actor, rentalId, handPayment({ forPaymentId }));

      // Still at the bank: it may yet clear.
      expect(await refusedFor(pending.rentalId, pending.debit.id)).toEqual(NOT_RECORDABLE);
      // A failed debit, but of another rental of the same business.
      expect(await refusedFor(pending.rentalId, bounced.debit.id)).toEqual(NOT_RECORDABLE);
      // Another business's failed debit (rule 1).
      expect(await refusedFor(bounced.rentalId, others.debit.id)).toEqual(NOT_RECORDABLE);
      expect(await refusedFor(bounced.rentalId, randomUUID())).toEqual(NOT_RECORDABLE);
      for (const rentalId of [pending.rentalId, bounced.rentalId]) {
        expect((await paymentLinesOf(rentalId)).lines).toEqual([]);
        expect(await checksOf(actor, rentalId)).toEqual([]);
      }
      expect(await checksOf(otherActor, others.rentalId)).toEqual([]);
    });

    it("gives the rental's page the debit's charges and what is still owing, to tick", async () => {
      const { rentalId, debit } = await rentalWithBouncedDebit();
      const choices = await loadRecordChoices(
        web.db,
        actor.operatorId,
        { id: rentalId, status: "active" },
        TODAY,
      );
      expect(choices.isRentalOpen).toBe(true);
      const debitLineIds = choices.chargeLineIdsByDebit.get(debit.id) ?? [];
      expect(debitLineIds).toHaveLength(1);
      // The week it was for is still owing, so it is in the list to tick.
      expect(choices.owingChoices.map((choice) => choice.lineId)).toContain(debitLineIds[0]);
      // Read as another business: nothing of this rental.
      const asOther = await loadRecordChoices(
        web.db,
        otherActor.operatorId,
        { id: rentalId, status: "active" },
        TODAY,
      );
      expect(asOther.chargeLineIdsByDebit.size).toBe(0);
      expect(asOther.owingChoices).toEqual([]);
      expect(asOther.standings.size).toBe(0);
      // A closed rental takes no payment, so nothing is offered to tick.
      const closed = await loadRecordChoices(
        web.db,
        actor.operatorId,
        { id: rentalId, status: "closed" },
        TODAY,
      );
      expect(closed).toMatchObject({ isRentalOpen: false, owingChoices: [] });
    });

    // Finding A5: what is owing names a week by its oldest line still owing, here the correction.
    it("still ticks the debit's week when only a later correction of that week is owing", async () => {
      const { rentalId, debit } = await rentalWithBouncedDebit();
      const choicesNow = () =>
        loadRecordChoices(web.db, actor.operatorId, { id: rentalId, status: "active" }, TODAY);
      const [weekLineId] = (await choicesNow()).chargeLineIdsByDebit.get(debit.id) ?? [];
      // The week is re-priced $50 dearer, as the rent job writes it, then its first line is paid.
      await withTenant(web.db, actor.operatorId, async (tx) => {
        const [week] = await tx.select().from(ledgerLines).where(eq(ledgerLines.id, weekLineId!));
        await tx.insert(ledgerLines).values({
          operatorId: actor.operatorId,
          rentalId,
          kind: "charge",
          chargeTypeId: week!.chargeTypeId,
          amountCents: 50_00,
          gstCents: 0,
          description: "Rent: correction",
          effectiveOn: TODAY,
          periodStartsAt: week!.periodStartsAt,
          periodEndsAt: week!.periodEndsAt,
          isCorrection: true,
        });
      });
      expect(
        (await recordPayment(web.db, actor, rentalId, handPayment({ namedLineIds: [weekLineId!] })))
          .status,
      ).toBe("saved");

      const choices = await choicesNow();
      const debitLineIds = choices.chargeLineIdsByDebit.get(debit.id) ?? [];
      const stillOwing = choices.owingChoices.filter((choice) =>
        debitLineIds.includes(choice.lineId),
      );
      expect(stillOwing).toHaveLength(1);
      expect(stillOwing[0]).toMatchObject({ owingCents: 50_00 });
      // The week's own line is paid: it is the correction that stands for the week now.
      expect(stillOwing[0]!.lineId).not.toBe(weekLineId);
    });
  });

  describe("a debit closed when Stripe was disconnected", () => {
    const listedIds = async (business: ActingUser) =>
      (
        await loadDisconnectedPayments(web.db, business.operatorId, {
          requestedPage: 1,
          now: new Date(),
        })
      ).payments.map((row) => row.id);

    it("leaves the list once Checked, logged with who, and a second press changes nothing", async () => {
      const { business, rentalIds } = await businessWithClosedDebits("Tick Off Pty Ltd");
      const rentalId = rentalIds[0]!;
      const [debit] = await debitsOf(rentalId, business);
      expect(await listedIds(business)).toEqual([debit!.id]);

      // Another business cannot tick it off (rule 1).
      expect(
        await markPaymentChecked(
          web.db,
          otherActor,
          { kind: "payment", id: debit!.id },
          new Date(),
        ),
      ).toEqual({ status: "not_listed" });
      expect(await listedIds(business)).toEqual([debit!.id]);

      expect(
        await markPaymentChecked(web.db, business, { kind: "payment", id: debit!.id }, new Date()),
      ).toEqual({ status: "checked", rentalId });
      expect(await listedIds(business)).toEqual([]);
      expect(
        await markPaymentChecked(web.db, business, { kind: "payment", id: debit!.id }, new Date()),
      ).toEqual({ status: "not_listed" });
      expect(await checksOf(business, rentalId)).toEqual([
        { paymentId: debit!.id, ledgerLineId: null, checkedByUserId: business.userId },
      ]);
      expect(await loggedFor(business, debit!.id, "marked_checked")).toEqual([
        {
          actorType: "user",
          actorId: business.userId,
          valuesAfter: { purpose: "scheduled_debit", amountCents: RENT_CENTS },
        },
      ]);
      const standing = (await loadPaymentStandings(web.db, business.operatorId, rentalId)).get(
        debit!.id,
      );
      expect(standing?.checked).toMatchObject({ byName: "Jo Citizen" });
      expect(standing?.recorded).toBeNull();
      // Nothing went on the ledger: a tick is not a payment.
      expect((await paymentLinesOf(rentalId, business)).lines).toEqual([]);
    });

    it("leaves the list once recorded by hand, and comes back if that entry is reversed", async () => {
      const { business, rentalIds } = await businessWithClosedDebits("Record Closed Pty Ltd");
      const rentalId = rentalIds[0]!;
      const [debit] = await debitsOf(rentalId, business);
      const saved = await recordPayment(
        web.db,
        business,
        rentalId,
        handPayment({ forPaymentId: debit!.id, method: PAID_IN_STRIPE }),
      );
      expect(saved.status).toBe("saved");
      expect(await listedIds(business)).toEqual([]);

      const lineId = saved.status === "saved" ? saved.lineId : "";
      await reverseLine(web.db, business, { rentalId, lineId }, { note: "Wrong rental" }, TODAY);
      expect(await listedIds(business)).toEqual([debit!.id]);
    });

    it("can still be recorded after Checked, and is not ticked off by a payment that names no debit", async () => {
      const { business, rentalIds } = await businessWithClosedDebits("Checked Then Paid Pty Ltd");
      const rentalId = rentalIds[0]!;
      const [debit] = await debitsOf(rentalId, business);
      // Cash that names nothing pays the week, but says nothing of the debit: it stays to check.
      expect((await recordPayment(web.db, business, rentalId, handPayment({}))).status).toBe(
        "saved",
      );
      expect(await listedIds(business)).toEqual([debit!.id]);

      await markPaymentChecked(web.db, business, { kind: "payment", id: debit!.id }, new Date());
      expect(
        (
          await recordPayment(
            web.db,
            business,
            rentalId,
            handPayment({ forPaymentId: debit!.id, method: PAID_IN_STRIPE }),
          )
        ).status,
      ).toBe("saved");
      const standing = (await loadPaymentStandings(web.db, business.operatorId, rentalId)).get(
        debit!.id,
      );
      expect(standing?.checked).not.toBeNull();
      expect(standing?.recorded).toMatchObject({ wasFoundInStripe: true });

      // That entry reversed, "Checked" still stands: it does not come back to the list.
      const { lines } = await paymentLinesOf(rentalId, business);
      const found = lines.find((line) => line.method === "becs_debit");
      await reverseLine(
        web.db,
        business,
        { rentalId, lineId: found!.id },
        { note: "Not paid after all" },
        TODAY,
      );
      expect(await listedIds(business)).toEqual([]);
      const after = (await loadPaymentStandings(web.db, business.operatorId, rentalId)).get(
        debit!.id,
      );
      expect(after?.checked).not.toBeNull();
      expect(after?.recorded).toBeNull();
    });

    it("lists 25 to a page, debits and Stripe pages in one order, newest first, and a page past the end shows the last", async () => {
      // 26 debits and one bond page opened after them (finding C10: both kinds over a page).
      const { business } = await businessWithClosedDebits(
        "Many To Check Pty Ltd",
        26,
        async (owner) => {
          const booked = await kit.bookedRental(owner);
          await kit.visitStripe(await kit.openedPaymentsLink(owner, booked.rentalId), "bond");
        },
      );
      const first = await loadDisconnectedPayments(web.db, business.operatorId, {
        requestedPage: 1,
        now: new Date(),
      });
      expect(first).toMatchObject({ total: 27, page: 1, pageCount: 2 });
      expect(first.payments).toHaveLength(25);
      // The page was opened last, so it leads; the debits follow it.
      expect(first.payments.map((row) => row.isStripePage)).toEqual([
        true,
        ...Array<boolean>(24).fill(false),
      ]);
      const second = await loadDisconnectedPayments(web.db, business.operatorId, {
        requestedPage: 2,
        now: new Date(),
      });
      expect(second).toMatchObject({ total: 27, page: 2, pageCount: 2 });
      expect(second.payments).toHaveLength(2);
      // Every one is on exactly one page.
      const ids = [...first.payments, ...second.payments].map((row) => row.id);
      expect(new Set(ids).size).toBe(27);
      const times = ids.map((id) =>
        [...first.payments, ...second.payments].find((row) => row.id === id)!.startedAt!.getTime(),
      );
      expect(times).toEqual([...times].sort((earlier, later) => later - earlier));
      expect(
        await loadDisconnectedPayments(web.db, business.operatorId, {
          requestedPage: 9,
          now: new Date(),
        }),
      ).toMatchObject({
        page: 2,
        pageCount: 2,
      });

      // Ticking one off the first page brings the next one up: no gap, none shown twice.
      await markPaymentChecked(web.db, business, { kind: "payment", id: ids[1]! }, new Date());
      const after = await loadDisconnectedPayments(web.db, business.operatorId, {
        requestedPage: 1,
        now: new Date(),
      });
      expect(after).toMatchObject({ total: 26, pageCount: 2 });
      expect(after.payments.map((row) => row.id)).toEqual([ids[0], ...ids.slice(2, 26)]);
    }, 120_000);
  });
});
