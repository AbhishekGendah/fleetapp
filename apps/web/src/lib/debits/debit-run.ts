import {
  DEBIT_LOOKUP_CLOCK_MARGIN_MS,
  DEBIT_REREAD_AFTER_MS,
  debitRecoveryStep,
  describeErrorForLog,
  todayInTimeZone,
} from "@fleetapp/core";
import {
  debitItems,
  debitNotices,
  debitPlans,
  ledgerLines,
  operators,
  paymentMandates,
  payments,
  rentals,
  renterStripeCustomers,
} from "@fleetapp/db/schema";
import { qualified } from "@fleetapp/db/qualified";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";

import { lockPaymentRental } from "../bonds/bond-records";
import { findDueOperators, forEachOperator, type OperatorRun } from "../jobs/due-operators";
import { loadPaymentAccount, type PaymentDependencies } from "../payments/payment-accounts";
import type { DebitRead } from "../payments/payments-provider";
import { NOTICE_OF_PLAN } from "./plan-notices";
import { applyDebitRead, failReservedDebit, NOT_SENT } from "./debit-outcome";
import { IS_DEBIT, stripeCustomerOf } from "./debit-queries";
import { reserveNoticedOwnDebits, reserveWeeklyDebit, type ReservedDebit } from "./debit-reserve";
import { sendReservedDebit } from "./debit-send";

/** A debit of ours still pending, as recovery and the re-read look at it. */
interface PendingDebit extends ReservedDebit {
  renterId: string;
  requestedAt: Date;
  stripePaymentIntentId: string | null;
}

/** The business's debits still pending: reserved with no answer saved, or sent and not yet settled. */
async function pendingDebits(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<PendingDebit[]> {
  const rows = await withTenant(deps.database, operatorId, (tx) =>
    tx
      .select({
        id: payments.id,
        rentalId: payments.rentalId,
        renterId: payments.renterId,
        requestedAt: payments.requestedAt,
        stripePaymentIntentId: payments.stripePaymentIntentId,
      })
      .from(payments)
      .where(
        and(
          eq(payments.operatorId, operatorId),
          IS_DEBIT,
          eq(payments.status, "pending"),
          isNotNull(payments.requestedAt),
        ),
      )
      .orderBy(payments.requestedAt, payments.id),
  );
  return rows.flatMap((row) => (row.requestedAt ? [{ ...row, requestedAt: row.requestedAt }] : []));
}

/**
 * A reserved debit whose answer was never saved (a crash, a timeout), once
 * over 15 minutes old so it never races a request still under way: within
 * 23 hours asked again with the same key (Stripe gives back its first
 * answer), but only while it could still be made now, by everything the
 * first ask checked (`canStillBeMade`). Otherwise, or after that, looked up
 * among the Renter's Stripe debits since it was reserved, by our ID in the
 * metadata, and if none is found marked "not sent" and never sent again
 * (never sent blind once the key may be gone).
 */
async function recoverReserved(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
  debit: PendingDebit,
): Promise<void> {
  const step = debitRecoveryStep(debit.requestedAt, deps.now());
  if (step === "wait") {
    return;
  }
  if (step === "ask_again" && (await canStillBeMade(deps, operatorId, debit.id))) {
    await sendReservedDebit(deps, operatorId, debit);
    return;
  }
  const customerId = await withTenant(deps.database, operatorId, (tx) =>
    stripeCustomerOf(tx, operatorId, debit.renterId),
  );
  const found = customerId
    ? await deps.payments.findDebitByReference(accountId, {
        customerId,
        paymentId: debit.id,
        createdSince: new Date(debit.requestedAt.getTime() - DEBIT_LOOKUP_CLOCK_MARGIN_MS),
      })
    : null;
  await applyRead(deps, operatorId, debit, found);
}

/**
 * Whether a reserved debit could still be asked for now, by everything its
 * first ask checked (docs/plans/money-fixes-before-slice-6.md, part 2): the
 * business can debit, the rental's debits are not paused, the car is still
 * out for a week's debit (the rental still open for a one-off), and the
 * direct debit it was reserved on is still working, its Renter still a
 * customer on the business's Stripe account.
 */
async function canStillBeMade(
  deps: PaymentDependencies,
  operatorId: string,
  paymentId: string,
): Promise<boolean> {
  const [debit] = await withTenant(deps.database, operatorId, (tx) =>
    tx
      .select({
        purpose: payments.purpose,
        pausedAt: rentals.debitsPausedAt,
        rentalStatus: rentals.status,
        isWeeklyRental: sql<boolean>`${qualified(rentals.rentModel)} = 'blocks' and ${qualified(rentals.isLongTerm)}`,
        mandateStatus: paymentMandates.status,
        mandateDetachedAt: paymentMandates.detachedAt,
        customerId: renterStripeCustomers.stripeCustomerId,
      })
      .from(payments)
      .innerJoin(
        rentals,
        and(eq(rentals.id, payments.rentalId), eq(rentals.operatorId, payments.operatorId)),
      )
      .innerJoin(
        paymentMandates,
        and(
          eq(paymentMandates.id, payments.mandateId),
          eq(paymentMandates.operatorId, payments.operatorId),
        ),
      )
      .leftJoin(
        renterStripeCustomers,
        and(
          eq(renterStripeCustomers.renterId, payments.renterId),
          eq(renterStripeCustomers.operatorId, payments.operatorId),
        ),
      )
      .where(and(eq(payments.operatorId, operatorId), eq(payments.id, paymentId))),
  );
  if (!debit || debit.pausedAt !== null || debit.customerId === null) {
    return false;
  }
  const isRentalOpen =
    debit.purpose === "scheduled_debit"
      ? debit.rentalStatus === "active" && debit.isWeeklyRental
      : OWN_DEBIT_STATUSES.some((status) => status === debit.rentalStatus);
  const isMandateWorking = debit.mandateStatus === "active" && debit.mandateDetachedAt === null;
  return isRentalOpen && isMandateWorking && (await canDebitNow(deps, operatorId));
}

/** Stripe's read applied as its event would be, or the debit marked not sent when there is none. */
async function applyRead(
  deps: PaymentDependencies,
  operatorId: string,
  debit: PendingDebit,
  read: DebitRead | null,
): Promise<void> {
  const now = deps.now();
  const rentalWithLine = await withTenant(deps.database, operatorId, async (tx) => {
    if (!read) {
      await failReservedDebit(tx, operatorId, debit, NOT_SENT, now);
      return null;
    }
    return applyDebitRead(tx, operatorId, read, { now, occurredAt: now });
  });
  if (rentalWithLine) {
    await deps.afterLedgerLines?.(operatorId, rentalWithLine);
  }
}

/**
 * Finishes what earlier runs left: recovers reserved debits with no answer
 * saved, and reads again from Stripe any debit pending over 7 days in case
 * its message was lost (applied through the same code as the message, so a
 * cleared debit is never put on the ledger twice). One debit that can't be
 * read (Stripe not answering for it) never stops the others: it is logged
 * by our IDs and counted. Gives back how many had no answer saved, and
 * how many of all of them could not be finished.
 */
async function finishEarlierDebits(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
): Promise<{ unanswered: number; failed: number }> {
  const rereadBefore = deps.now().getTime() - DEBIT_REREAD_AFTER_MS;
  let unanswered = 0;
  let failed = 0;
  for (const debit of await pendingDebits(deps, operatorId)) {
    try {
      if (!debit.stripePaymentIntentId) {
        unanswered += 1;
        await recoverReserved(deps, operatorId, accountId, debit);
      } else if (debit.requestedAt.getTime() <= rereadBefore) {
        await applyRead(
          deps,
          operatorId,
          debit,
          await deps.payments.readDebit(accountId, debit.stripePaymentIntentId),
        );
      }
    } catch (error) {
      failed += 1;
      console.error("One earlier debit could not be finished", {
        operatorId,
        paymentId: debit.id,
        ...describeErrorForLog(error),
      });
    }
  }
  return { unanswered, failed };
}

/**
 * The business's own day, when new debits can be made: not suspended
 * (decision 4), its Stripe account ready. Null when they can't.
 */
async function debitDayNow(deps: PaymentDependencies, operatorId: string): Promise<string | null> {
  const [operator] = await withTenant(deps.database, operatorId, (tx) =>
    tx
      .select({ suspendedAt: operators.suspendedAt, timezone: operators.timezone })
      .from(operators)
      .where(eq(operators.id, operatorId)),
  );
  const account = await loadPaymentAccount(deps.database, operatorId);
  const canDebit =
    operator !== undefined && operator.suspendedAt === null && account?.state === "ready";
  return canDebit ? todayInTimeZone(deps.now(), operator.timezone) : null;
}

/** Whether new debits can be made: not suspended (decision 4), its Stripe account ready. */
async function canDebitNow(deps: PaymentDependencies, operatorId: string): Promise<boolean> {
  return (await debitDayNow(deps, operatorId)) !== null;
}

/** The rentals a one-off charge can still be debited on (as "Debit on [date]" allows). */
const OWN_DEBIT_STATUSES = ["booked", "active", "returned"] as const;

/**
 * The business's rentals to look at tonight, automatic debits not paused:
 * its long-term rentals out (the week's debit), and any rental with a
 * "Debit on [date]" charge whose day has come by `today`.
 */
async function rentalsToDebit(
  deps: PaymentDependencies,
  operatorId: string,
  today: string,
): Promise<string[]> {
  const rows = await withTenant(deps.database, operatorId, async (tx) => [
    ...(await tx
      .select({ id: rentals.id })
      .from(rentals)
      .where(
        and(
          eq(rentals.operatorId, operatorId),
          eq(rentals.status, "active"),
          eq(rentals.rentModel, "blocks"),
          eq(rentals.isLongTerm, true),
          isNull(rentals.debitsPausedAt),
        ),
      )),
    ...(await tx
      .selectDistinct({ id: rentals.id })
      .from(debitPlans)
      .innerJoin(debitNotices, NOTICE_OF_PLAN)
      .innerJoin(
        rentals,
        and(eq(rentals.id, debitPlans.rentalId), eq(rentals.operatorId, debitPlans.operatorId)),
      )
      .where(
        and(
          eq(debitPlans.operatorId, operatorId),
          eq(debitPlans.plan, "own_debit"),
          lte(debitNotices.noticeDate, today),
          inArray(rentals.status, [...OWN_DEBIT_STATUSES]),
          isNull(rentals.debitsPausedAt),
          sql`not exists (select 1 from ${debitItems}
            where ${qualified(debitItems.ledgerLineId)} = ${qualified(debitPlans.ledgerLineId)})`,
          sql`not exists (select 1 from ${ledgerLines} reversal
            where reversal.reverses_id = ${qualified(debitPlans.ledgerLineId)})`,
        ),
      )),
  ]);
  return [...new Set(rows.map((row) => row.id))];
}

/**
 * One rental's debits for the night, reserved in its own short transaction
 * with the rental locked first (then sent, each after it): the week's
 * debit, and each "Debit on [date]" charge whose day has come.
 */
async function debitRental(
  deps: PaymentDependencies,
  operatorId: string,
  rentalId: string,
  today: string,
): Promise<number> {
  const clock = { now: deps.now(), today };
  const reserved = await withTenant(deps.database, operatorId, async (tx) => {
    const rental = await lockPaymentRental(tx, operatorId, rentalId);
    const [paused] = rental
      ? await tx
          .select({ at: rentals.debitsPausedAt })
          .from(rentals)
          .where(and(eq(rentals.id, rentalId), eq(rentals.operatorId, operatorId)))
      : [];
    if (!rental || paused?.at) {
      return [];
    }
    const weekly = await reserveWeeklyDebit(tx, operatorId, rentalId, clock);
    const own = await reserveNoticedOwnDebits(tx, operatorId, rental, clock);
    return weekly ? [weekly, ...own] : own;
  });
  for (const debit of reserved) {
    await sendReservedDebit(deps, operatorId, debit);
  }
  return reserved.length;
}

/**
 * Tonight's new debits for the business's rentals, one rental at a time so
 * one failure never stops the rest. Gives back the debits asked for and
 * the rentals that failed.
 */
async function debitRentals(
  deps: PaymentDependencies,
  operatorId: string,
  today: string,
): Promise<{ asked: number; failed: number }> {
  let asked = 0;
  let failed = 0;
  for (const rentalId of await rentalsToDebit(deps, operatorId, today)) {
    try {
      asked += await debitRental(deps, operatorId, rentalId, today);
    } catch (error) {
      failed += 1;
      console.error("One rental's debits failed", {
        operatorId,
        rentalId,
        ...describeErrorForLog(error),
      });
    }
  }
  return { asked, failed };
}

/**
 * What earlier runs left, finished for a business whose Stripe account is
 * still connected; null when it has none, or it was disconnected (Stripe
 * no longer answers for it).
 */
async function earlierDebitsFinished(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<{ unanswered: number; failed: number } | null> {
  const account = await loadPaymentAccount(deps.database, operatorId);
  if (!account || account.state === "disconnected") {
    return null;
  }
  return finishEarlierDebits(deps, operatorId, account.stripeAccountId);
}

/**
 * One business's debits for the night (docs/plans/phase-4-slice-5.md):
 * what earlier runs left finished first, then each rental's debits (none
 * while the business is suspended or its Stripe account not ready). Safe
 * to run again: nothing is debited twice (rule 20). Gives back the debits
 * asked for; throws once all is tried if anything could not be finished,
 * so the run reports the business.
 */
export async function debitsForOperator(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<number> {
  const earlier = await earlierDebitsFinished(deps, operatorId);
  if (!earlier) {
    return 0;
  }
  const today = await debitDayNow(deps, operatorId);
  const tonight = today ? await debitRentals(deps, operatorId, today) : { asked: 0, failed: 0 };
  const failed = earlier.failed + tonight.failed;
  if (failed > 0) {
    throw new Error(`${failed} rentals or earlier debits could not be finished`);
  }
  return tonight.asked;
}

/**
 * The nightly debit run: asks which businesses have debits to do (the one
 * place IDs cross businesses, rule 3), then works each in its own tenant
 * context. One business failing never stops the others.
 */
export async function runDebitJob(
  deps: PaymentDependencies,
  isOutOfTime: () => boolean = () => false,
): Promise<OperatorRun> {
  const operatorIds = await findDueOperators(
    deps.database,
    sql`SELECT operator_id FROM app.operators_with_debits_due() AS operator_id`,
  );
  return forEachOperator(
    operatorIds,
    "Weekly debits",
    (operatorId) => debitsForOperator(deps, operatorId),
    isOutOfTime,
  );
}

/**
 * One business's follow-up between the nightly runs: only what earlier
 * runs left (never a new debit). Gives back how many debits it found with
 * no answer saved; throws when one could not be finished, so the run
 * reports the business.
 */
export async function followUpForOperator(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<number> {
  const earlier = await earlierDebitsFinished(deps, operatorId);
  if (earlier && earlier.failed > 0) {
    throw new Error(`${earlier.failed} earlier debits could not be finished`);
  }
  return earlier?.unanswered ?? 0;
}

/**
 * The debit follow-up (docs/plans/money-fixes-before-slice-6.md, part 2):
 * between the nightly runs, asks Stripe again for each debit saved but not
 * answered, while its request's key still makes that the same request (15
 * minutes to 23 hours old), so a lost answer no longer ends as "not sent".
 * It visits only the businesses with such a debit, so most times it does
 * nothing. Safe to run at any time and again: nothing is debited twice
 * (rule 20).
 */
export async function runDebitFollowUp(
  deps: PaymentDependencies,
  isOutOfTime: () => boolean = () => false,
): Promise<OperatorRun> {
  const operatorIds = await findDueOperators(
    deps.database,
    sql`SELECT operator_id FROM app.operators_with_debits_unanswered() AS operator_id`,
  );
  return forEachOperator(
    operatorIds,
    "The debit follow-up",
    (operatorId) => followUpForOperator(deps, operatorId),
    isOutOfTime,
  );
}
