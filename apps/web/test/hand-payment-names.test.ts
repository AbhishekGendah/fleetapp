import { addDays, todayInTimeZone } from "@fleetapp/core";
import { activityLog, handPaymentNamedLines, ledgerLines, payments } from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { MOST_OF_A_KIND } from "../src/lib/dashboard/fleet-overview";
import { loadOverdueRentals } from "../src/lib/dashboard/overdue-rentals";
import {
  chargeRoomOf,
  owingByCharge,
  selectDebitFacts,
  selectRentalDebitFacts,
} from "../src/lib/debits/debit-facts";
import { debitsForOperator, followUpForOperator } from "../src/lib/debits/debit-run";
import { loadRentalOwingLines } from "../src/lib/debits/debit-standing";
import { listChargeTypes } from "../src/lib/ledger/charge-types";
import { loadRentalLedger } from "../src/lib/ledger/ledger-queries";
import { addCharge, recordPayment, reverseLine } from "../src/lib/ledger/ledger-records";
import { paidForText } from "../src/lib/ledger/paid-for";
import { handlePaymentEvent, type PaymentDependencies } from "../src/lib/payments/payment-accounts";
import { createStandInPayments, type StandInPayments } from "../src/lib/payments/stand-in-provider";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit, HOUR_MS, noticeTestKit, OUT_FOR_MS } from "./debit-fixtures";
import { PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";

/** The test booking's weekly rent (attemptTestBooking). */
const RENT_CENTS = 350_00;
const TOLL_CENTS = 80_00;
const REPRICED_CENTS = 150_00;
/** Cash with nothing ticked that leaves the list showing LISTED_TOLL_CENTS on the toll. */
const UNTICKED_CENTS = 250_00;
const LISTED_TOLL_CENTS = 30_00;
const GRACE_DAYS = 2;
const PERTH = "Australia/Perth";
const INVOICE_ONLY = { plan: "not_debited", weeks: null, isStripeReady: true } as const;
const SPLIT_IN_FOUR = { plan: "split", weeks: 4, isStripeReady: true } as const;
const OWN_DEBIT = { plan: "own_debit", weeks: null, isStripeReady: true } as const;

/**
 * A payment entered by hand that says what it is for
 * (docs/plans/hand-payment-names-its-charge.md), against Stripe's stand-in:
 * its money pays the lines it named, so the debit run takes what it was
 * meant to and a paid invoice is not called overdue; a payment that names
 * nothing pays the oldest charge first, as before. What is named comes
 * from a form, so it is checked against the rental's own owing lines.
 *
 * A rental is out for eight and a half days with its first week paid: its
 * second week's rent was charged a day and a half ago and not yet debited.
 */
describe("a hand payment that says what it is for", () => {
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
  const deps = (): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => new Date(),
  });
  const runDebits = (owner: ActingUser = actor) => debitsForOperator(deps(), owner.operatorId);
  const deliver = (event: { payload: string; signature: string }) =>
    handlePaymentEvent(deps(), event.payload, event.signature);

  /** The rental's debits in this state: what each asks for, and Stripe's own name for it. */
  async function debitsOf(rentalId: string, status: "pending" | "succeeded" | "failed") {
    return withTenant(web.db, actor.operatorId, (tx) =>
      tx
        .select({ amountCents: payments.amountCents, intentId: payments.stripePaymentIntentId })
        .from(payments)
        .where(
          and(
            eq(payments.operatorId, actor.operatorId),
            eq(payments.rentalId, rentalId),
            eq(payments.status, status),
          ),
        ),
    );
  }

  /** The bank pays the rental's debit still on its way, as Stripe's message brings it. */
  async function bankPays(rentalId: string) {
    const [debit] = await debitsOf(rentalId, "pending");
    await deliver(stripe.settleDebit(debit!.intentId!, true));
  }

  function payCash(
    rentalId: string,
    amountCents: number,
    namedLineIds: readonly string[] = [],
    owner: ActingUser = actor,
  ) {
    return recordPayment(web.db, owner, rentalId, {
      amountCents,
      method: "cash",
      reference: null,
      occurredOn: today(),
      namedLineIds,
    });
  }

  /** A rental out with its first week paid by hand, as at handover, and its second week owing. */
  async function rentalWithFirstWeekPaid(owner: ActingUser = actor) {
    const rental = await debitKit.rentalOut(owner, {
      handedOverAt: new Date(Date.now() - OUT_FOR_MS),
    });
    await payCash(rental.rentalId, RENT_CENTS, [], owner);
    return rental;
  }

  /** A charge of this type, collected as chosen, dated `effectiveOn`. */
  async function addChargeOf(
    rentalId: string,
    charge: {
      type?: string;
      amountCents: number;
      collection?: Parameters<typeof addCharge>[3]["collection"];
      effectiveOn?: string;
    },
    owner: ActingUser = actor,
  ) {
    const types = await listChargeTypes(web.db, owner.operatorId);
    const label = charge.type ?? "Toll";
    const added = await addCharge(web.db, owner, rentalId, {
      chargeTypeId: types.find((type) => type.label === label)!.id,
      amountCents: charge.amountCents,
      description: `A ${label.toLowerCase()}`,
      effectiveOn: charge.effectiveOn ?? today(),
      collection: charge.collection ?? INVOICE_ONLY,
    });
    if (added.status !== "saved") {
      throw new Error(added.status);
    }
    return added.lineId;
  }

  /**
   * A rent week re-priced after the fact, as the rent job writes it: one
   * more line of that week, dearer (a charge) or cheaper (a credit).
   */
  async function repriceWeek(rentalId: string, weekLineId: string, kind: "charge" | "credit") {
    await withTenant(web.db, actor.operatorId, async (tx) => {
      const [week] = await tx.select().from(ledgerLines).where(eq(ledgerLines.id, weekLineId));
      await tx.insert(ledgerLines).values({
        operatorId: actor.operatorId,
        rentalId,
        kind,
        chargeTypeId: week!.chargeTypeId,
        amountCents: REPRICED_CENTS,
        gstCents: 0,
        description: "Rent: correction",
        effectiveOn: today(),
        periodStartsAt: week!.periodStartsAt,
        periodEndsAt: week!.periodEndsAt,
        isCorrection: true,
      });
    });
  }

  async function debitFactsOf(rentalId: string) {
    return withTenant(web.db, actor.operatorId, (tx) =>
      selectRentalDebitFacts(tx, actor.operatorId, rentalId),
    );
  }

  /** What a debit may take for a charge now. */
  async function debitMayTake(rentalId: string, lineId: string) {
    return chargeRoomOf(await debitFactsOf(rentalId))(lineId).owingCents;
  }

  /** What the debit run's own reading has owing on a line, before the list's reading caps it. */
  async function runAloneReads(rentalId: string, lineId: string) {
    const owing = owingByCharge(await debitFactsOf(rentalId));
    return owing.find((line) => line.id === lineId)?.owingCents ?? 0;
  }

  /** A week debited, paid and taken back by the bank, beside a toll to be debited on its own day. */
  async function tollBesideATakenBackWeek() {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await runDebits();
    await bankPays(rentalId);
    const [debit] = await debitsOf(rentalId, "succeeded");
    await deliver(
      stripe.takeBackDebit(debit!.intentId!, { kind: "dispute", amountCents: RENT_CENTS }).event,
    );
    const [week] = await owingLines(rentalId);
    const tollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS, collection: OWN_DEBIT });
    return { rentalId, weekLineId: week!.lineId, tollId };
  }

  /**
   * The week re-priced dearer and that waived, then cash that names nothing:
   * the list counts it against the week and then the toll, where the debit
   * run's own reading counts it against the money the bank took back.
   */
  async function repriceThenPayUnticked(rentalId: string, weekLineId: string, tollId: string) {
    await repriceWeek(rentalId, weekLineId, "charge");
    await repriceWeek(rentalId, weekLineId, "credit");
    await payCash(rentalId, UNTICKED_CENTS);
    expect(await owingLines(rentalId)).toContainEqual(
      expect.objectContaining({ lineId: tollId, owingCents: LISTED_TOLL_CENTS }),
    );
  }

  async function overdueOn(rentalId: string, day: string) {
    const found = await loadOverdueRentals(web.db, actor.operatorId, {
      today: day,
      graceDays: GRACE_DAYS,
      limit: MOST_OF_A_KIND,
    });
    return found.items.find((rental) => rental.rentalId === rentalId)?.overdue ?? null;
  }

  async function owingLines(rentalId: string, owner: ActingUser = actor) {
    return loadRentalOwingLines(web.db, owner.operatorId, rentalId, today());
  }

  /** What the rental's payments kept of the lines they named: how much for each, oldest payment first. */
  async function keptWithPayments(rentalId: string) {
    return withTenant(web.db, actor.operatorId, (tx) =>
      tx
        .select({
          namedLineId: handPaymentNamedLines.namedLineId,
          amountCents: handPaymentNamedLines.amountCents,
        })
        .from(handPaymentNamedLines)
        .where(eq(handPaymentNamedLines.rentalId, rentalId))
        .orderBy(asc(handPaymentNamedLines.createdAt), asc(handPaymentNamedLines.amountCents)),
    );
  }

  async function lineCount(rentalId: string) {
    return (await loadRentalLedger(web.db, actor.operatorId, rentalId)).lines.length;
  }

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
    actor = await seedOperatorWithUser(admin, "Named Payments Pty Ltd");
    await kit.connectStripe(actor);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  it("pays the invoice it names, so the week's debit takes the whole rent and nothing is overdue", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const tollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const paid = await payCash(rentalId, TOLL_CENTS, [tollId]);
    expect(paid.status).toBe("saved");

    await runDebits();
    expect(await debitsOf(rentalId, "pending")).toMatchObject([{ amountCents: RENT_CENTS }]);
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();

    await bankPays(rentalId);
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    expect((await loadRentalLedger(web.db, actor.operatorId, rentalId)).balanceCents).toBe(0);
  });

  it("pays the oldest charge first when it names nothing, as before", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    await payCash(rentalId, TOLL_CENTS);

    // The cash went to the week (the older charge): its debit is short by it, and the toll stays owing.
    await runDebits();
    expect(await debitsOf(rentalId, "pending")).toMatchObject([
      { amountCents: RENT_CENTS - TOLL_CENTS },
    ]);
    await bankPays(rentalId);
    expect(await overdueOn(rentalId, daysOn(5))).toMatchObject({ overdueCents: TOLL_CENTS });
  });

  it("leaves a split's later debits alone when it names another charge", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const repairId = await addChargeOf(rentalId, {
      type: "Cleaning",
      amountCents: 400_00,
      collection: SPLIT_IN_FOUR,
    });
    await notices.giveNotice(actor, repairId, today());
    await runDebits();
    await bankPays(rentalId);
    const tollId = await addChargeOf(rentalId, { amountCents: 200_00 });
    await payCash(rentalId, 200_00, [tollId]);

    // $300.00 of the split is still to be debited, in three parts as booked; the toll is paid.
    expect(await debitMayTake(rentalId, repairId)).toBe(300_00);
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
    expect(await owingLines(rentalId)).toEqual([
      { lineId: repairId, owingCents: 300_00, onItsWayCents: 0, bookedCents: 300_00 },
    ]);
  });

  it("pays the oldest charge with what the named ones cannot take, and the oldest named first", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const olderTollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const newerTollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });

    // $100.00 short of both tolls: the older one is paid, the newer has $60.00 of it.
    await payCash(rentalId, 100_00, [newerTollId, olderTollId]);
    expect(await owingLines(rentalId)).toMatchObject([
      { owingCents: RENT_CENTS },
      { lineId: newerTollId, owingCents: 60_00 },
    ]);

    // $100.00 for the $60.00 left: the other $40.00 pays the oldest charge, the week.
    await payCash(rentalId, 100_00, [newerTollId]);
    expect(await owingLines(rentalId)).toMatchObject([{ owingCents: RENT_CENTS - 40_00 }]);
    // Kept with each payment: what it paid of each line, and nothing for the $40.00 that named none.
    expect(await keptWithPayments(rentalId)).toEqual([
      { namedLineId: newerTollId, amountCents: 20_00 },
      { namedLineId: olderTollId, amountCents: TOLL_CENTS },
      { namedLineId: newerTollId, amountCents: 60_00 },
    ]);
    await runDebits();
    expect(await debitsOf(rentalId, "pending")).toMatchObject([
      { amountCents: RENT_CENTS - 40_00 },
    ]);
  });

  it("pays each ticked line what the list showed, after cash that named nothing had part-paid one", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await payCash(rentalId, 100_00);
    const leftAloneId = await addChargeOf(rentalId, { amountCents: 60_00 });
    const tollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const [week, leftAlone, toll] = await owingLines(rentalId);
    expect([week, leftAlone, toll]).toMatchObject([
      { owingCents: RENT_CENTS - 100_00 },
      { lineId: leftAloneId, owingCents: 60_00 },
      { lineId: tollId, owingCents: TOLL_CENTS },
    ]);

    // Exactly what the list shows for the week and the newer toll: both paid, the other untouched.
    await payCash(rentalId, RENT_CENTS - 100_00 + TOLL_CENTS, [tollId, week!.lineId]);
    expect(await owingLines(rentalId)).toMatchObject([{ lineId: leftAloneId, owingCents: 60_00 }]);
    expect(await debitMayTake(rentalId, week!.lineId)).toBe(0);
    expect(await debitMayTake(rentalId, tollId)).toBe(0);
    await runDebits();
    expect(await debitsOf(rentalId, "pending")).toEqual([]);
    expect(await overdueOn(rentalId, daysOn(5))).toMatchObject({ overdueCents: 60_00 });
  });

  it("keeps what it named with the payment: on the ledger, in words, and in the log by ID only", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const tollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const paid = await payCash(rentalId, TOLL_CENTS, [tollId, tollId]);
    if (paid.status !== "saved") {
      throw new Error(paid.status);
    }

    const payment = paid.ledger.lines.find((line) => line.id === paid.lineId)!;
    expect(payment.namedLines).toMatchObject([{ id: tollId, description: "A toll" }]);
    expect(await keptWithPayments(rentalId)).toEqual([
      { namedLineId: tollId, amountCents: TOLL_CENTS },
    ]);
    expect(paidForText(payment)).toMatch(/^A toll, \d/);
    const others = paid.ledger.lines.filter((line) => line.id !== paid.lineId);
    expect(others.every((line) => line.namedLines.length === 0)).toBe(true);
    const [logged] = await withTenant(web.db, actor.operatorId, (tx) =>
      tx
        .select({ valuesAfter: activityLog.valuesAfter })
        .from(activityLog)
        .where(eq(activityLog.entityId, paid.lineId)),
    );
    expect(logged!.valuesAfter).toEqual({
      kind: "payment",
      amountCents: TOLL_CENTS,
      gstCents: 0,
      namedLineIds: [tollId],
    });
  });

  it("keeps nothing for a ticked line its money did not reach, and says only what it paid", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const olderTollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const newerTollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const paid = await payCash(rentalId, 50_00, [olderTollId, newerTollId]);
    if (paid.status !== "saved") {
      throw new Error(paid.status);
    }

    expect(await keptWithPayments(rentalId)).toEqual([
      { namedLineId: olderTollId, amountCents: 50_00 },
    ]);
    const payment = paid.ledger.lines.find((line) => line.id === paid.lineId)!;
    expect(payment.namedLines.map((line) => line.id)).toEqual([olderTollId]);
    expect(await owingLines(rentalId)).toMatchObject([
      { owingCents: RENT_CENTS },
      { lineId: olderTollId, owingCents: TOLL_CENTS - 50_00 },
      { lineId: newerTollId, owingCents: TOLL_CENTS },
    ]);
  });

  it("refuses a line that is not owing on this rental, and saves nothing", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const elsewhere = await rentalWithFirstWeekPaid();
    const elsewhereTollId = await addChargeOf(elsewhere.rentalId, { amountCents: TOLL_CENTS });
    const paidTollId = await addChargeOf(rentalId, {
      amountCents: TOLL_CENTS,
      effectiveOn: daysOn(-5),
    });
    await payCash(rentalId, TOLL_CENTS, [paidTollId]);
    const reversedTollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    await reverseLine(
      web.db,
      actor,
      { rentalId, lineId: reversedTollId },
      { note: "Added by mistake" },
      today(),
    );
    const ledger = await loadRentalLedger(web.db, actor.operatorId, rentalId);
    const aPaymentId = ledger.lines.find((line) => line.kind === "payment")!.id;
    const owingTollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const before = await lineCount(rentalId);

    for (const lineId of [elsewhereTollId, paidTollId, reversedTollId, aPaymentId]) {
      // Even beside a line that is owing: one wrong tick refuses the whole payment.
      expect(await payCash(rentalId, TOLL_CENTS, [owingTollId, lineId])).toEqual({
        status: "not_owing",
      });
    }
    expect(await lineCount(rentalId)).toBe(before);
    expect((await payCash(rentalId, TOLL_CENTS, [owingTollId])).status).toBe("saved");
  });

  it("lets its money go to the oldest charge once it, or the charge it named, is reversed", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    const tollId = await addChargeOf(rentalId, { amountCents: TOLL_CENTS });
    const paid = await payCash(rentalId, TOLL_CENTS, [tollId]);
    if (paid.status !== "saved") {
      throw new Error(paid.status);
    }
    const reverse = (lineId: string) =>
      reverseLine(web.db, actor, { rentalId, lineId }, { note: "A mistake" }, today());

    // The toll is taken back: the $80.00 has nothing of its own to pay, so it pays the week.
    await reverse(tollId);
    expect(await owingLines(rentalId)).toMatchObject([{ owingCents: RENT_CENTS - TOLL_CENTS }]);

    // The payment is taken back too: what it named counts for nothing now.
    await reverse(paid.lineId);
    expect(await owingLines(rentalId)).toMatchObject([{ owingCents: RENT_CENTS }]);
  });

  it("pays the same debt in the debit run's reading and Overdue's after the bank took a debit back", async () => {
    // A $400.00 charge older than the week, split in four. The week and its first $100.00 are
    // debited together and paid, then the bank takes the whole $450.00 back.
    const { rentalId } = await rentalWithFirstWeekPaid();
    const repairId = await addChargeOf(rentalId, {
      type: "Cleaning",
      amountCents: 400_00,
      collection: SPLIT_IN_FOUR,
      effectiveOn: daysOn(-5),
    });
    await notices.giveNotice(actor, repairId, today());
    await runDebits();
    await bankPays(rentalId);
    const [debit] = await debitsOf(rentalId, "succeeded");
    await deliver(
      stripe.takeBackDebit(debit!.intentId!, { kind: "dispute", amountCents: 450_00 }).event,
    );
    const weekId = (await owingLines(rentalId)).find(
      (line) => line.owingCents === RENT_CENTS,
    )!.lineId;

    // The Renter pays the week again in cash. Sent oldest first, that cash would pay down the
    // older split in the debit run's reading and stop its last debits.
    await payCash(rentalId, RENT_CENTS, [weekId]);

    expect(await debitMayTake(rentalId, repairId)).toBe(300_00);
    expect(await owingLines(rentalId)).toEqual([
      { lineId: repairId, owingCents: 400_00, onItsWayCents: 0, bookedCents: 300_00 },
    ]);
    // What is late is the split's first part, whose debit the bank took back: not the week.
    expect(await overdueOn(rentalId, today())).toMatchObject({
      overdueCents: 100_00,
      oldestDueOn: daysOn(-5),
    });
  });

  it("does not debit a ticked, paid charge after the bank took a debit back, though the debit run's own reading is short on it", async () => {
    const { rentalId, weekLineId, tollId } = await tollBesideATakenBackWeek();
    await repriceThenPayUnticked(rentalId, weekLineId, tollId);
    expect(await debitMayTake(rentalId, tollId)).toBe(LISTED_TOLL_CENTS);

    // The business ticks the toll and pays what the list shows for it.
    expect((await payCash(rentalId, LISTED_TOLL_CENTS, [tollId])).status).toBe("saved");
    expect((await owingLines(rentalId)).map((line) => line.lineId)).not.toContain(tollId);
    // The run's own reading still has the toll short: it counted the cash against the debit taken back.
    expect(await runAloneReads(rentalId, tollId)).toBe(TOLL_CENTS - LISTED_TOLL_CENTS);

    // The toll's debit day: nothing is taken for it.
    await notices.giveNotice(actor, tollId, today());
    await runDebits();
    expect(await debitMayTake(rentalId, tollId)).toBe(0);
    expect(await debitsOf(rentalId, "pending")).toEqual([]);
    // What is still owed is where the business is shown it: on the week.
    const ledger = await loadRentalLedger(web.db, actor.operatorId, rentalId);
    expect(ledger.balanceCents).toBe(REPRICED_CENTS);
  });

  it("does not ask again for a debit that never reached the bank once the list shows less than it", async () => {
    const { rentalId, weekLineId, tollId } = await tollBesideATakenBackWeek();
    // The toll's debit is recorded for the whole toll, but the request never reaches the bank.
    await notices.giveNotice(actor, tollId, today());
    stripe.failNextDebitRequests(1);
    await runDebits();
    expect(await debitsOf(rentalId, "pending")).toEqual([
      { amountCents: TOLL_CENTS, intentId: null },
    ]);

    await repriceThenPayUnticked(rentalId, weekLineId, tollId);
    // The run's own reading would still ask for the whole toll; the list shows less.
    expect(await runAloneReads(rentalId, tollId)).toBe(TOLL_CENTS);

    await followUpForOperator(
      { ...deps(), now: () => new Date(Date.now() + HOUR_MS) },
      actor.operatorId,
    );
    // Its amount cannot be changed, so it is given up, never sent for more than the list shows.
    expect(await debitsOf(rentalId, "pending")).toEqual([]);
    expect(await debitsOf(rentalId, "failed")).toEqual([
      { amountCents: TOLL_CENTS, intentId: null },
    ]);
    // What the list shows on the toll is left to be collected by hand, and is late at once.
    expect(await owingLines(rentalId)).toContainEqual(
      expect.objectContaining({ lineId: tollId, owingCents: LISTED_TOLL_CENTS, onItsWayCents: 0 }),
    );
    expect(await overdueOn(rentalId, today())).toMatchObject({ overdueCents: LISTED_TOLL_CENTS });
  });

  it("says what is on its way for an owing line, so paying it twice is seen first", async () => {
    const { rentalId } = await rentalWithFirstWeekPaid();
    await runDebits();
    const [week] = await owingLines(rentalId);
    expect(week).toMatchObject({ owingCents: RENT_CENTS, onItsWayCents: RENT_CENTS });

    // Paid by hand as well: the week is paid now, and the debit's money becomes credit.
    await payCash(rentalId, RENT_CENTS, [week!.lineId]);
    expect(await owingLines(rentalId)).toEqual([]);
    expect(await debitMayTake(rentalId, week!.lineId)).toBe(0);
    await bankPays(rentalId);
    expect((await loadRentalLedger(web.db, actor.operatorId, rentalId)).balanceCents).toBe(
      -RENT_CENTS,
    );
    // Paid twice over: nothing is owing, overdue or left for the debit run in either reading.
    expect(await owingLines(rentalId)).toEqual([]);
    expect(await debitMayTake(rentalId, week!.lineId)).toBe(0);
    expect(await overdueOn(rentalId, daysOn(5))).toBeNull();
  });

  it("keeps each business's named lines to itself (tenant isolation)", async () => {
    const other = await seedOperatorWithUser(admin, "Other Named Payments Pty Ltd");
    await kit.connectStripe(other);
    const ours = await rentalWithFirstWeekPaid();
    const theirs = await rentalWithFirstWeekPaid(other);
    const ourTollId = await addChargeOf(ours.rentalId, { amountCents: TOLL_CENTS });
    await payCash(ours.rentalId, TOLL_CENTS, [ourTollId]);

    // Another business cannot name our line, on its own rental or on ours.
    expect(await payCash(theirs.rentalId, TOLL_CENTS, [ourTollId], other)).toEqual({
      status: "not_owing",
    });
    expect(await payCash(ours.rentalId, TOLL_CENTS, [ourTollId], other)).toEqual({
      status: "not_found",
    });
    // Nor read what we named: not in a list, and not when asking for our rental by name.
    const seenByThem = await withTenant(web.db, other.operatorId, async (tx) => ({
      rows: await tx.select().from(handPaymentNamedLines),
      facts: await selectDebitFacts(tx, other.operatorId, [ours.rentalId]),
    }));
    expect(seenByThem.rows).toEqual([]);
    expect(seenByThem.facts.size).toBe(0);
    expect(await owingLines(ours.rentalId, other)).toEqual([]);
  });
});
