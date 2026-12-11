import { addDays, todayInTimeZone } from "@fleetapp/core";
import { operators, payments } from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { MOST_OF_A_KIND } from "../src/lib/dashboard/fleet-overview";
import { loadOverdueRentals } from "../src/lib/dashboard/overdue-rentals";
import { selectDebitFacts } from "../src/lib/debits/debit-facts";
import { setDebitsPaused } from "../src/lib/debits/debit-pause";
import { debitsForOperator } from "../src/lib/debits/debit-run";
import { loadRenterStandings } from "../src/lib/debits/debit-standing";
import { listChargeTypes } from "../src/lib/ledger/charge-types";
import { loadRentalLedger, loadRenterLedger } from "../src/lib/ledger/ledger-queries";
import { addCharge, recordPayment } from "../src/lib/ledger/ledger-records";
import { handlePaymentEvent, type PaymentDependencies } from "../src/lib/payments/payment-accounts";
import { createStandInPayments, type StandInPayments } from "../src/lib/payments/stand-in-provider";
import { longestLateRental } from "../src/lib/renters/renter-list-status";
import { loadRenterMoney } from "../src/lib/renters/renter-money";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit, noticeTestKit, OUT_FOR_MS } from "./debit-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** The test booking's weekly rent (attemptTestBooking). */
const RENT_CENTS = 350_00;
const GRACE_DAYS = 2;
const PERTH = "Australia/Perth";
const INVOICE_ONLY = { plan: "not_debited", weeks: null, isStripeReady: true } as const;

/**
 * Overdue that knows about direct debits (docs/plans/overdue-and-direct-debits.md,
 * money review B-03 and B-05), against Stripe's stand-in: money on its way
 * or booked for a debit is not overdue, a failed debit is overdue at once,
 * and the missed week is the unpaid one. The dashboard, the Renters list
 * and the Renter's page read one answer, one business at a time (rule 3).
 *
 * A rental is out for eight and a half days, so its second rent week began
 * a day and a half ago (inside two days' grace today). "Some days on" is
 * the same data read on a later day: nothing changes at the bank meanwhile.
 */
describe("overdue with direct debits", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let stripe: StandInPayments;
  let actor: ActingUser;
  const kit = paymentsTestKit(() => ({ web, stripe }));
  const debitKit = debitTestKit(() => ({ web, superuser }));
  const notices = noticeTestKit(() => ({ superuser }));

  const today = () => todayInTimeZone(new Date(), PERTH);
  const daysOn = (days: number) => addDays(today(), days);
  const depsAt = (now: Date): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => now,
  });
  const runDebits = (owner: ActingUser = actor, now = new Date()) =>
    debitsForOperator(depsAt(now), owner.operatorId);

  const deliver = (event: { payload: string; signature: string }) =>
    handlePaymentEvent(depsAt(new Date()), event.payload, event.signature);

  /** Stripe's own names for the rental's debits in this state. */
  async function debitIntentIds(
    rentalId: string,
    status: "pending" | "succeeded",
    owner: ActingUser = actor,
  ) {
    const debits = await withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select({ intentId: payments.stripePaymentIntentId })
        .from(payments)
        .where(
          and(
            eq(payments.operatorId, owner.operatorId),
            eq(payments.rentalId, rentalId),
            eq(payments.status, status),
          ),
        ),
    );
    return debits.map((debit) => debit.intentId!);
  }

  /** The bank's answer to the rental's debit still on its way, as Stripe's message brings it. */
  async function bankAnswers(rentalId: string, isPaid: boolean, owner: ActingUser = actor) {
    const [intentId] = await debitIntentIds(rentalId, "pending", owner);
    await deliver(stripe.settleDebit(intentId!, isPaid));
  }

  async function payCash(rentalId: string, amountCents: number, owner: ActingUser = actor) {
    await recordPayment(web.db, owner, rentalId, {
      amountCents,
      method: "cash",
      reference: null,
      occurredOn: today(),
    });
  }

  /** A rental out with its first week paid by hand, as at handover. */
  async function rentalWithFirstWeekPaid(owner: ActingUser = actor, outForMs = OUT_FOR_MS) {
    const rental = await debitKit.rentalOut(owner, {
      handedOverAt: new Date(Date.now() - outForMs),
    });
    await payCash(rental.rentalId, RENT_CENTS, owner);
    return rental;
  }

  /** A cleaning charge dated today, collected as chosen. */
  async function addCleaning(
    rentalId: string,
    collection: Parameters<typeof addCharge>[3]["collection"],
    amountCents: number,
  ) {
    const types = await listChargeTypes(web.db, actor.operatorId);
    const added = await addCharge(web.db, actor, rentalId, {
      chargeTypeId: types.find((type) => type.label === "Cleaning")!.id,
      amountCents,
      description: "Interior cleaning",
      effectiveOn: today(),
      collection,
    });
    if (added.status !== "saved") {
      throw new Error(added.status);
    }
    return added.lineId;
  }

  /** The rental's line on the dashboard's Overdue list on `day`, if it is there. */
  async function overdueOn(
    rentalId: string,
    day: string,
    owner: ActingUser = actor,
    graceDays = GRACE_DAYS,
  ) {
    const found = await loadOverdueRentals(web.db, owner.operatorId, {
      today: day,
      graceDays,
      limit: MOST_OF_A_KIND,
    });
    return found.items.find((rental) => rental.rentalId === rentalId)?.overdue ?? null;
  }

  /** The Renters list's and the Renter page's answers for the Renter on `day`. */
  async function renterOverdueOn(renterId: string, day: string) {
    const money = await loadRenterMoney(web.db, actor.operatorId, [renterId], {
      today: day,
      graceDays: GRACE_DAYS,
    });
    const standings = await loadRenterStandings(web.db, actor.operatorId, [renterId], day);
    return {
      onList: money.get(renterId)?.overdue ?? null,
      onPage: longestLateRental(standings, day, GRACE_DAYS)?.overdue ?? null,
    };
  }

  /** As time passing would leave things: set on the superuser's connection with the rules skipped. */
  async function setAsLeft(statement: ReturnType<typeof sql>) {
    await superuser.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(statement);
    });
  }

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
    actor = await seedOperatorWithUser(admin, "Overdue Debits Pty Ltd");
    await kit.connectStripe(actor);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  it("is not overdue while the week's debit is on its way, and is the day the bank refuses it (B-03)", async () => {
    const { rentalId, renterId } = await rentalWithFirstWeekPaid();
    await runDebits();

    // Five days on, the week is long past its grace, but its debit is still at the bank.
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    expect(await renterOverdueOn(renterId, daysOn(5))).toEqual({ onList: null, onPage: null });

    await bankAnswers(rentalId, false);

    // Refused: overdue at once, though the week is still inside its grace days today.
    const overdue = await overdueOn(rentalId, today());
    expect(overdue).toMatchObject({ overdueCents: RENT_CENTS });
    expect(overdue!.daysLate).toBeLessThanOrEqual(GRACE_DAYS);
    expect(await overdueOn(rentalId, today(), actor, 7)).toEqual(overdue);
    expect(await renterOverdueOn(renterId, today())).toEqual({ onList: overdue, onPage: overdue });
  });

  it("is not overdue once the debit clears", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await runDebits();
    await bankAnswers(rentalId, true);

    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    expect((await loadRentalLedger(web.db, actor.operatorId, rentalId)).oldestOwingOn).toBeNull();
  });

  it("keeps a debit on its way for its own week when another charge is paid by hand meanwhile (review)", async () => {
    const { rentalId, renterId } = await rentalWithFirstWeekPaid();
    await runDebits();
    await addCleaning(rentalId, INVOICE_ONLY, 200_00);
    await payCash(rentalId, 200_00);

    // $350.00 owing, $350.00 at the bank: oldest-first alone would spend the cash on the week
    // and call the cleaning late.
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    expect(await renterOverdueOn(renterId, daysOn(5))).toEqual({ onList: null, onPage: null });

    await bankAnswers(rentalId, true);
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
  });

  it("makes a week owing again from its own date when the bank takes its debit back, until it is won (review)", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await runDebits();
    await bankAnswers(rentalId, true);
    const [intentId] = await debitIntentIds(rentalId, "succeeded");
    const dispute = stripe.takeBackDebit(intentId!, { kind: "dispute", amountCents: RENT_CENTS });
    await deliver(dispute.event);
    const ledger = await loadRentalLedger(web.db, actor.operatorId, rentalId);
    const weekTwo = ledger.lines.filter((line) => line.kind === "charge")[1]!;

    // The week is the unpaid one again, late from its own date: counted from today (the day
    // the bank took the money) nothing would be overdue two days on.
    expect(weekTwo.effectiveOn < today()).toBe(true);
    expect(ledger.balanceCents).toBe(RENT_CENTS);
    expect(ledger.oldestOwingOn).toBe(weekTwo.effectiveOn);
    expect(await overdueOn(rentalId, daysOn(2))).toMatchObject({
      overdueCents: RENT_CENTS,
      oldestDueOn: weekTwo.effectiveOn,
    });

    // What is debited next is not changed by the dispute: the week is not asked for again.
    await runDebits();
    expect(await debitIntentIds(rentalId, "pending")).toEqual([]);

    await deliver(stripe.settleTakeBack(dispute.objectId, "returned"));
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    expect((await loadRentalLedger(web.db, actor.operatorId, rentalId)).oldestOwingOn).toBeNull();
  });

  it("never counts on a booked debit for more than the debit run will take (review of the fixes)", async () => {
    // $400.00 over four debits. The first $100.00 clears with the week's rent, $100.00 more is
    // paid in cash, then the bank takes the first $100.00 back.
    const { rentalId } = await rentalWithFirstWeekPaid();
    const lineId = await addCleaning(
      rentalId,
      { plan: "split", weeks: 4, isStripeReady: true },
      400_00,
    );
    await notices.giveNotice(actor, lineId, today());
    await runDebits();
    await bankAnswers(rentalId, true);
    await payCash(rentalId, 100_00);
    const [intentId] = await debitIntentIds(rentalId, "succeeded");
    await deliver(stripe.takeBackDebit(intentId!, { kind: "dispute", amountCents: 100_00 }).event);

    // $300.00 is owing and three $100.00 parts are booked, but the debit run reads the cleaning
    // as $200.00 owing and will take only two of them: the other $100.00 is late now.
    expect((await loadRentalLedger(web.db, actor.operatorId, rentalId)).balanceCents).toBe(300_00);
    expect(await overdueOn(rentalId, daysOn(5))).toMatchObject({
      overdueCents: 100_00,
      oldestDueOn: today(),
    });
  });

  it("counts a refund the business made in Stripe as owed from the day of the refund", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await runDebits();
    await bankAnswers(rentalId, true);
    const [intentId] = await debitIntentIds(rentalId, "succeeded");
    await deliver(stripe.takeBackDebit(intentId!, { kind: "refund", amountCents: 50_00 }).event);

    expect(await overdueOn(rentalId, daysOn(GRACE_DAYS))).toBeNull();
    expect(await overdueOn(rentalId, daysOn(GRACE_DAYS + 1))).toEqual({
      overdueCents: 50_00,
      daysLate: GRACE_DAYS + 1,
      oldestDueOn: today(),
    });
  });

  it("names the missed week, not the paid one, after a failed week and a paid week (B-05)", async () => {
    // Out for fifteen and a half days: week 2 began eight and a half days ago, week 3 a day and a half ago.
    const { rentalId, renterId } = await rentalWithFirstWeekPaid(actor, WEEK_MS + OUT_FOR_MS);
    await runDebits(actor, new Date(Date.now() - WEEK_MS));
    await bankAnswers(rentalId, false);
    await runDebits();
    await bankAnswers(rentalId, true);
    const ledger = await loadRentalLedger(web.db, actor.operatorId, rentalId);
    const [, weekTwo, weekThree] = ledger.lines.filter((line) => line.kind === "charge");

    // Week 3's debit paid week 3: week 2 is the one unpaid, over a week late.
    expect(ledger.balanceCents).toBe(RENT_CENTS);
    expect(ledger.oldestOwingOn).toBe(weekTwo!.effectiveOn);
    expect(ledger.oldestOwingOn).not.toBe(weekThree!.effectiveOn);
    const overdue = await overdueOn(rentalId, today());
    expect(overdue).toMatchObject({ overdueCents: RENT_CENTS, oldestDueOn: weekTwo!.effectiveOn });
    expect(overdue!.daysLate).toBeGreaterThan(GRACE_DAYS + 5);
    expect((await loadRenterLedger(web.db, actor.operatorId, renterId)).oldestOwingOn).toBe(
      weekTwo!.effectiveOn,
    );
  });

  it("is not overdue for a split taken as agreed, and is when its debits stop", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const lineId = await addCleaning(
      rentalId,
      { plan: "split", weeks: 4, isStripeReady: true },
      400_00,
    );
    await notices.giveNotice(actor, lineId, today());
    await runDebits();

    // The week and the first $100.00 are on their way; the other $300.00 is booked for later weeks.
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    await bankAnswers(rentalId, true);
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();

    // Paused: the booked parts will not be taken, so what is left is overdue like any charge.
    await setDebitsPaused(web.db, actor, rentalId, { reason: "Payment arrangement" });
    expect(await overdueOn(rentalId, daysOn(5))).toMatchObject({
      overdueCents: 300_00,
      daysLate: 5,
      oldestDueOn: today(),
    });
    expect(await overdueOn(rentalId, daysOn(GRACE_DAYS))).toBeNull();

    await setDebitsPaused(web.db, actor, rentalId, null);
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    // The second part's window (a week after the first, then seven days) passed with nothing taken.
    expect(await overdueOn(rentalId, daysOn(15))).toMatchObject({ overdueCents: 300_00 });
  });

  it("is overdue for only the part of a split that failed", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const lineId = await addCleaning(
      rentalId,
      { plan: "split", weeks: 4, isStripeReady: true },
      400_00,
    );
    await notices.giveNotice(actor, lineId, today());
    await runDebits();
    await bankAnswers(rentalId, false);

    // The week's rent and the first $100.00 bounced together; $300.00 is still booked.
    expect(await overdueOn(rentalId, today())).toMatchObject({
      overdueCents: RENT_CENTS + 100_00,
    });
  });

  it("waits for a charge's own debit day once the Renter was emailed it, never before", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await runDebits();
    await addCleaning(rentalId, { plan: "not_debited", weeks: null, isStripeReady: true }, 80_00);
    const lineId = await addCleaning(
      rentalId,
      { plan: "own_debit", weeks: null, isStripeReady: true },
      120_00,
    );

    // No email yet: no debit is coming for it, so it ages like the invoice-only charge beside it.
    expect(await overdueOn(rentalId, daysOn(3))).toMatchObject({ overdueCents: 200_00 });

    await notices.giveNotice(actor, lineId, daysOn(3));
    expect(await overdueOn(rentalId, daysOn(3))).toMatchObject({ overdueCents: 80_00 });
    // Its window (seven days from its day) passed with nothing debited.
    expect(await overdueOn(rentalId, daysOn(11))).toMatchObject({ overdueCents: 200_00 });
  });

  it("does not count a debit as booked when it would not be made", async () => {
    const business = await seedOperatorWithUser(admin, "Overdue Unbooked Pty Ltd");
    await kit.connectStripe(business);
    const types = await listChargeTypes(web.db, business.operatorId);
    const booked = async () => {
      const rental = await rentalWithFirstWeekPaid(business);
      await payCash(rental.rentalId, RENT_CENTS, business);
      const added = await addCharge(web.db, business, rental.rentalId, {
        chargeTypeId: types.find((type) => type.label === "Cleaning")!.id,
        amountCents: 120_00,
        description: "Interior cleaning",
        effectiveOn: today(),
        collection: { plan: "own_debit", weeks: null, isStripeReady: true },
      });
      if (added.status !== "saved") {
        throw new Error(added.status);
      }
      await notices.giveNotice(business, added.lineId, daysOn(3));
      return rental;
    };
    const [kept, noMandate, closed] = [await booked(), await booked(), await booked()];
    const isOverdue = async (rentalId: string) =>
      (await overdueOn(rentalId, daysOn(3), business)) !== null;
    expect([
      await isOverdue(kept.rentalId),
      await isOverdue(noMandate.rentalId),
      await isOverdue(closed.rentalId),
    ]).toEqual([false, false, false]);

    // The Renter's direct debit ended; the rental was closed: neither debit would go now.
    await setAsLeft(sql`update payment_mandates set status = 'inactive', ended_at = now(),
      end_reason = 'cancelled' where renter_id = ${noMandate.renterId}`);
    await setAsLeft(sql`update rentals set status = 'closed', returned_at = now()
      where id = ${closed.rentalId}`);
    expect([
      await isOverdue(kept.rentalId),
      await isOverdue(noMandate.rentalId),
      await isOverdue(closed.rentalId),
    ]).toEqual([false, true, true]);

    // The business itself can't debit (suspended): nothing is booked for anyone.
    await admin.db
      .update(operators)
      .set({ suspendedAt: new Date() })
      .where(eq(operators.id, business.operatorId));
    expect(await isOverdue(kept.rentalId)).toBe(true);

    // Back in business, then its Stripe account is disconnected: again nothing is booked.
    await admin.db
      .update(operators)
      .set({ suspendedAt: null })
      .where(eq(operators.id, business.operatorId));
    expect(await isOverdue(kept.rentalId)).toBe(false);
    await setAsLeft(sql`update stripe_accounts set disconnected_at = now()
      where operator_id = ${business.operatorId}`);
    expect(await isOverdue(kept.rentalId)).toBe(true);
  });

  it("keeps each business's debits to itself (tenant isolation)", async () => {
    const other = await seedOperatorWithUser(admin, "Other Overdue Debits Pty Ltd");
    await kit.connectStripe(other);
    const ours = await rentalWithFirstWeekPaid();
    const theirs = await rentalWithFirstWeekPaid(other);
    await runDebits();
    await runDebits(other);
    await bankAnswers(theirs.rentalId, false, other);

    // Their refused debit is theirs alone; ours is still on its way.
    expect(await overdueOn(ours.rentalId, daysOn(5))).toBeNull();
    expect(await overdueOn(theirs.rentalId, daysOn(5), other)).not.toBeNull();
    expect(await overdueOn(theirs.rentalId, daysOn(5))).toBeNull();
    // Asked for by name, another business's rental and Renter still give nothing.
    const seen = await withTenant(web.db, actor.operatorId, (tx) =>
      selectDebitFacts(tx, actor.operatorId, [theirs.rentalId]),
    );
    expect(seen.size).toBe(0);
    expect(
      (await loadRenterStandings(web.db, actor.operatorId, [theirs.renterId], today())).size,
    ).toBe(0);
  });
});
