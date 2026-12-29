import {
  DEBIT_LOOKUP_CLOCK_MARGIN_MS,
  DEBIT_NOT_SENT_CODE,
  DEBIT_REREAD_AFTER_MS,
  debitRecoveryStep,
  isDebitLookUpFinal,
  type debitWorkLeft,
  describeErrorForLog,
  isRentalOpenForDebit,
  isRentalOpenForRetry,
  OWN_DEBIT_RENTAL_STATUSES,
  todayInTimeZone,
} from "@fleetapp/core";
import {
  debitItems,
  debitNotices,
  debitPlans,
  debitRetries,
  ledgerLines,
  operators,
  paymentMandates,
  payments,
  rentals,
  renterStripeCustomers,
} from "@fleetapp/db/schema";
import { qualified } from "@fleetapp/db/qualified";
import type { AnyTransaction } from "@fleetapp/db/client";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import { lockPaymentRental } from "../bonds/bond-records";
import {
  findDueOperators,
  forEachOperator,
  type OperatorRun,
  OperatorWorkFailed,
} from "../jobs/due-operators";
import { loadPaymentAccount, type PaymentDependencies } from "../payments/payment-accounts";
import type { DebitRead } from "../payments/payments-provider";
import { NOTICE_OF_PLAN, PARTS_DEALT_WITH } from "./plan-notices";
import {
  applyDebitRead,
  type DebitFailure,
  failNotSentAsUnmatched,
  failReservedDebit,
  markNotSentFinal,
  NOT_SENT_FOR_GOOD,
  NOT_SENT_FOR_NOW,
  UNMATCHED,
} from "./debit-outcome";
import { stripeOutcomeTimeOf } from "./debit-outcome-time";
import { canMakeNewDebits, IS_DEBIT, stripeCustomerOf } from "./debit-queries";
import { businessDayOf } from "../payments/business-day";
import { closeDisconnectedPayments } from "../payments/disconnected-payments";
import { reserveNoticedOwnDebits, reserveWeeklyDebit, type ReservedDebit } from "./debit-reserve";
import { type DueRetry, selectRetriesDue, settleRetry } from "./debit-retries";
import { debitRoomOf } from "./debit-room";
import { sendReservedDebit } from "./debit-send";

/** A debit of ours earlier runs left unfinished, as recovery, the re-read and the look-up see it. */
interface UnfinishedDebit extends ReservedDebit {
  renterId: string;
  requestedAt: Date;
  stripePaymentIntentId: string | null;
  /** Marked "not sent", and not final yet. */
  isNotSent: boolean;
}

/** A debit "not sent" whose look-up has not yet made it final (leftover W13). */
const IS_NOT_SENT_OPEN = and(
  eq(payments.status, "failed"),
  eq(payments.failureCode, DEBIT_NOT_SENT_CODE),
  isNull(payments.notSentFinalAt),
);

/**
 * The business's debits earlier runs left unfinished: still pending
 * (reserved with no answer saved, or sent and not yet settled), or marked
 * "not sent" and not final yet.
 */
async function unfinishedDebits(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<UnfinishedDebit[]> {
  const rows = await withTenant(deps.database, operatorId, (tx) =>
    tx
      .select({
        id: payments.id,
        rentalId: payments.rentalId,
        renterId: payments.renterId,
        requestedAt: payments.requestedAt,
        stripePaymentIntentId: payments.stripePaymentIntentId,
        status: payments.status,
      })
      .from(payments)
      .where(
        and(
          eq(payments.operatorId, operatorId),
          IS_DEBIT,
          or(eq(payments.status, "pending"), IS_NOT_SENT_OPEN),
          isNotNull(payments.requestedAt),
        ),
      )
      .orderBy(payments.requestedAt, payments.id),
  );
  return rows.flatMap(({ status, requestedAt, ...row }) =>
    requestedAt ? [{ ...row, requestedAt, isNotSent: status === "failed" }] : [],
  );
}

/** The debit Stripe made for ours, looked up by our reference; null when there is none. */
async function lookUpAtStripe(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
  debit: UnfinishedDebit,
): Promise<{ hasCustomer: boolean; found: DebitRead | null }> {
  const customerId = await withTenant(deps.database, operatorId, (tx) =>
    stripeCustomerOf(tx, operatorId, debit.renterId),
  );
  if (!customerId) {
    return { hasCustomer: false, found: null };
  }
  const found = await deps.payments.findDebitByReference(accountId, {
    customerId,
    paymentId: debit.id,
    createdSince: new Date(debit.requestedAt.getTime() - DEBIT_LOOKUP_CLOCK_MARGIN_MS),
  });
  return { hasCustomer: true, found };
}

/**
 * A reserved debit whose answer was never saved (a crash, a timeout), once
 * over 15 minutes old so it never races a request still under way: within
 * 23 hours asked again with the same key (Stripe gives back its first
 * answer), but only while it could still be made now, by everything the
 * first ask checked (`canStillBeMade`). Otherwise, or after that, looked up
 * among the Renter's Stripe debits since it was reserved, by our ID in the
 * metadata, and if none is found marked "not sent" and never sent again
 * (never sent blind once the key may be gone). One held back only by the
 * business itself for now (suspended, Stripe not ready) is looked up but
 * not given up on while it can still be asked again: a later follow-up may
 * send it (review of the fix).
 */
async function recoverReserved(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
  debit: UnfinishedDebit,
): Promise<void> {
  const step = debitRecoveryStep(debit.requestedAt, deps.now());
  if (step === "wait") {
    return;
  }
  const remake = step === "ask_again" ? await canStillBeMade(deps, operatorId, debit) : "no";
  if (remake === "yes") {
    await sendReservedDebit(deps, operatorId, debit);
    return;
  }
  // Read before Stripe is asked: "none there" is only final for a look-up made late enough.
  const lookedUpAt = deps.now();
  const { hasCustomer, found } = await lookUpAtStripe(deps, operatorId, accountId, debit);
  if (!found && remake === "not_now") {
    return;
  }
  // Final at once when Stripe was never asked (a debit is only ever asked for with the Renter's
  // customer at Stripe, and those are never removed), or its request can no longer be made.
  const isFinal = !hasCustomer || isDebitLookUpFinal(debit.requestedAt, lookedUpAt);
  const whenNone = isFinal ? NOT_SENT_FOR_GOOD : NOT_SENT_FOR_NOW;
  await applyRead(deps, operatorId, accountId, debit, found, whenNone);
}

/**
 * A debit "not sent" that is not final yet (leftover W13), once its
 * request can no longer be made: looked up at Stripe by our reference one
 * more time. None there makes it final, and only then may anything try
 * again; one there after all is applied as Stripe says, so money taken or
 * being taken is recorded.
 */
async function confirmNotSent(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
  debit: UnfinishedDebit,
): Promise<void> {
  if (!isDebitLookUpFinal(debit.requestedAt, deps.now())) {
    return;
  }
  const { found } = await lookUpAtStripe(deps, operatorId, accountId, debit);
  if (found) {
    await applyRead(deps, operatorId, accountId, debit, found, NOT_SENT_FOR_GOOD);
    return;
  }
  await withTenant(deps.database, operatorId, (tx) =>
    markNotSentFinal(tx, operatorId, debit, deps.now()),
  );
}

/** The reserved debit with what its first ask checked about its rental, direct debit and Renter. */
async function reservedDebitFacts(tx: AnyTransaction, operatorId: string, paymentId: string) {
  const [debit] = await tx
    .select({
      purpose: payments.purpose,
      pausedAt: rentals.debitsPausedAt,
      rentalStatus: rentals.status,
      rentModel: rentals.rentModel,
      isLongTerm: rentals.isLongTerm,
      mandateStatus: paymentMandates.status,
      mandateDetachedAt: paymentMandates.detachedAt,
      customerId: renterStripeCustomers.stripeCustomerId,
      // The booked try this debit was made from, if it is a second try or a re-send.
      retryKind: debitRetries.kind,
    })
    .from(payments)
    .innerJoin(
      rentals,
      and(eq(rentals.id, payments.rentalId), eq(rentals.operatorId, payments.operatorId)),
    )
    .leftJoin(
      debitRetries,
      and(
        eq(debitRetries.madePaymentId, payments.id),
        eq(debitRetries.operatorId, payments.operatorId),
      ),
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
    .where(and(eq(payments.operatorId, operatorId), eq(payments.id, paymentId)));
  return debit;
}

/**
 * Whether what the reserved debit was to take is all still owing, read
 * under the rental's lock: every charge it names still stands and is not
 * paid another way, and no more is on its way for the rental than is
 * owing. Otherwise asking again would take money for a charge reversed or
 * paid since (review of the fix).
 */
async function isStillOwing(
  tx: AnyTransaction,
  operatorId: string,
  debit: { id: string; rentalId: string },
): Promise<boolean> {
  if (!(await lockPaymentRental(tx, operatorId, debit.rentalId))) {
    return false;
  }
  const parts = await tx
    .select({ ledgerLineId: debitItems.ledgerLineId })
    .from(debitItems)
    .where(and(eq(debitItems.operatorId, operatorId), eq(debitItems.paymentId, debit.id)));
  const room = await debitRoomOf(tx, operatorId, debit.rentalId);
  return room.isOnItsWayStillOwing(parts.map((part) => part.ledgerLineId));
}

/**
 * Whether a reserved debit could still be asked for now, by everything its
 * first ask checked (docs/plans/money-fixes-before-slice-6.md, part 2).
 * "no", for good: the rental's debits are paused, the car is no longer out
 * for a week's debit (the rental closed for a one-off), the direct debit
 * it was reserved on has stopped working or its Renter is no longer a
 * customer on the business's Stripe account, or what it was to take is no
 * longer owing. "not_now": only the business can't debit at the moment
 * (suspended, its Stripe account not ready), which may pass.
 */
async function canStillBeMade(
  deps: PaymentDependencies,
  operatorId: string,
  debit: { id: string; rentalId: string },
): Promise<"yes" | "not_now" | "no"> {
  const isForGood = await withTenant(deps.database, operatorId, async (tx) => {
    const facts = await reservedDebitFacts(tx, operatorId, debit.id);
    if (!facts || facts.pausedAt !== null || facts.customerId === null) {
      return true;
    }
    const rental = {
      status: facts.rentalStatus,
      rentModel: facts.rentModel,
      isLongTerm: facts.isLongTerm,
    };
    // A second try is still made once the car is back, so it is still asked for again then.
    const isRentalOpen = facts.retryKind
      ? isRentalOpenForRetry({ kind: facts.retryKind, purpose: facts.purpose }, rental)
      : isRentalOpenForDebit(
          facts.purpose === "scheduled_debit" ? "scheduled_debit" : "one_off_debit",
          rental,
        );
    const isMandateWorking = facts.mandateStatus === "active" && facts.mandateDetachedAt === null;
    return !isRentalOpen || !isMandateWorking || !(await isStillOwing(tx, operatorId, debit));
  });
  if (isForGood) {
    return "no";
  }
  return (await canDebitNow(deps, operatorId)) ? "yes" : "not_now";
}

/**
 * Stripe's read applied as its event would be, dated by Stripe's own time
 * of the outcome (asked of Stripe before the transaction, money review
 * A-04), or the debit marked not sent (`whenNone`) when there is none. One
 * found at Stripe under our ID that does not match our record is never
 * applied: ours is closed as unmatched for a person to check (leftover
 * W10), so it stops counting as on its way. AGS is told of each of these.
 */
async function applyRead(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
  debit: UnfinishedDebit,
  read: DebitRead | null,
  whenNone: DebitFailure,
): Promise<void> {
  const now = deps.now();
  const stripeOutcomeAt = read
    ? await stripeOutcomeTimeOf(deps.payments, accountId, read, debit.requestedAt)
    : null;
  const applied = await withTenant(deps.database, operatorId, async (tx) => {
    if (!read) {
      await failReservedDebit(tx, operatorId, debit, whenNone, now);
      return null;
    }
    const result = await applyDebitRead(tx, operatorId, read, { now, stripeOutcomeAt });
    if (result.problem?.kind === "unmatched") {
      await (debit.isNotSent
        ? failNotSentAsUnmatched(tx, operatorId, debit, now)
        : failReservedDebit(tx, operatorId, debit, UNMATCHED, now));
    }
    return result;
  });
  if (!applied) {
    deps.reportDebitProblem?.({ kind: "not_sent", operatorId, id: debit.id });
    return;
  }
  if (applied.problem) {
    deps.reportDebitProblem?.({
      kind: applied.problem.kind,
      operatorId,
      id: applied.problem.paymentId,
    });
  }
  if (applied.rentalWithLine) {
    await deps.afterLedgerLines?.(operatorId, applied.rentalWithLine);
  }
}

/** What finishing a business's earlier debits came to. */
interface EarlierDebits {
  /** Debits found with no answer saved. */
  unanswered: number;
  /** Debits that could not be finished. */
  failed: number;
  /** The run's time ran out before every one was looked at. */
  isCutShort: boolean;
}

/**
 * One unfinished debit, by what it still needs: a "not sent" one its
 * look-up, a reserved one with no answer saved its recovery, and one
 * pending over 7 days a read from Stripe in case its message was lost
 * (applied through the same code as the message, so a cleared debit is
 * never put on the ledger twice).
 */
async function finishDebit(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
  debit: UnfinishedDebit,
): Promise<void> {
  if (debit.isNotSent) {
    await confirmNotSent(deps, operatorId, accountId, debit);
  } else if (!debit.stripePaymentIntentId) {
    await recoverReserved(deps, operatorId, accountId, debit);
  } else if (debit.requestedAt.getTime() <= deps.now().getTime() - DEBIT_REREAD_AFTER_MS) {
    const read = await deps.payments.readDebit(accountId, debit.stripePaymentIntentId);
    await applyRead(deps, operatorId, accountId, debit, read, NOT_SENT_FOR_NOW);
  }
}

/**
 * Finishes what earlier runs left (`finishDebit`). One debit that can't be
 * read (Stripe not answering for it) never stops the others: it is logged
 * by our IDs, counted and told to AGS. The run's clock is checked before
 * each debit, so one slow answer can't carry the run past its time.
 */
async function finishEarlierDebits(
  deps: PaymentDependencies,
  operatorId: string,
  accountId: string,
  isOutOfTime: () => boolean,
): Promise<EarlierDebits> {
  const earlier: EarlierDebits = { unanswered: 0, failed: 0, isCutShort: false };
  for (const debit of await unfinishedDebits(deps, operatorId)) {
    if (isOutOfTime()) {
      return { ...earlier, isCutShort: true };
    }
    try {
      if (!debit.isNotSent && !debit.stripePaymentIntentId) {
        earlier.unanswered += 1;
      }
      await finishDebit(deps, operatorId, accountId, debit);
    } catch (error) {
      earlier.failed += 1;
      deps.reportDebitProblem?.({ kind: "unreadable", operatorId, id: debit.id });
      console.error("One earlier debit could not be finished", {
        operatorId,
        paymentId: debit.id,
        ...describeErrorForLog(error),
      });
    }
  }
  return earlier;
}

/**
 * The business's own day, when new debits can be made: not suspended
 * (decision 4) or archived (leftover W8), its Stripe account ready. Null
 * when they can't.
 */
async function debitDayNow(deps: PaymentDependencies, operatorId: string): Promise<string | null> {
  const [operator] = await withTenant(deps.database, operatorId, (tx) =>
    tx
      .select({
        suspendedAt: operators.suspendedAt,
        archivedAt: operators.archivedAt,
        timezone: operators.timezone,
      })
      .from(operators)
      .where(eq(operators.id, operatorId)),
  );
  const account = await loadPaymentAccount(deps.database, operatorId);
  return operator && canMakeNewDebits(operator, account)
    ? todayInTimeZone(deps.now(), operator.timezone)
    : null;
}

/** Whether new debits can be made: not suspended (decision 4) or archived, its Stripe account ready. */
async function canDebitNow(deps: PaymentDependencies, operatorId: string): Promise<boolean> {
  return (await debitDayNow(deps, operatorId)) !== null;
}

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
          inArray(rentals.status, [...OWN_DEBIT_RENTAL_STATUSES]),
          isNull(rentals.debitsPausedAt),
          sql`${PARTS_DEALT_WITH} = 0`,
          sql`not exists (select 1 from ${ledgerLines} reversal
            where reversal.reverses_id = ${qualified(debitPlans.ledgerLineId)})`,
        ),
      )),
  ]);
  return [...new Set(rows.map((row) => row.id))];
}

/**
 * A reserved debit sent to Stripe; one that cannot be sent because the
 * business's Stripe account was disconnected a moment ago is marked "not
 * sent" (`markUnsentOnDisconnect`).
 */
async function sendOrMarkUnsent(
  deps: PaymentDependencies,
  operatorId: string,
  debit: ReservedDebit,
): Promise<void> {
  if ((await sendReservedDebit(deps, operatorId, debit)) === "not_sendable") {
    await markUnsentOnDisconnect(deps, operatorId, debit);
  }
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
  let hasRefusedOneOff = false;
  const clock = {
    now: deps.now(),
    today,
    onOneOffRefused: () => {
      hasRefusedOneOff = true;
    },
  };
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
  if (hasRefusedOneOff) {
    deps.reportDebitProblem?.({ kind: "one_off_refused", operatorId, id: rentalId });
  }
  for (const debit of reserved) {
    await sendOrMarkUnsent(deps, operatorId, debit);
  }
  return reserved.length;
}

/**
 * A debit reserved a moment ago that could not be sent because the
 * business's Stripe account was disconnected in between: it was never
 * made at Stripe, so it is marked "not sent" now. Left reserved, the
 * disconnect's close-out would list it as one to check in Stripe, where
 * it does not exist. AGS is told.
 */
async function markUnsentOnDisconnect(
  deps: PaymentDependencies,
  operatorId: string,
  debit: { id: string; rentalId: string },
): Promise<void> {
  const account = await loadPaymentAccount(deps.database, operatorId);
  if (account?.state !== "disconnected") {
    return;
  }
  const isMarked = await withTenant(deps.database, operatorId, (tx) =>
    // Stripe was never asked for it: final at once.
    failReservedDebit(tx, operatorId, debit, NOT_SENT_FOR_GOOD, deps.now()),
  );
  // Not when the disconnect's own close-out got to it first: that reports it.
  if (isMarked) {
    deps.reportDebitProblem?.({ kind: "not_sent", operatorId, id: debit.id });
  }
}

/** What a business's new debits for the night came to. */
interface NewDebits {
  asked: number;
  /** Rentals (or booked tries) whose debits failed. */
  failed: number;
  /** The run's time ran out before every rental was looked at. */
  isCutShort: boolean;
}

/**
 * The business's booked tries whose day has come by its own day now; null
 * if the list cannot be read. None is then looked at tonight and the
 * business is counted as not finished, but its ordinary debits still run:
 * a fault here must never cost a night's weekly debits (finding A8).
 */
async function retriesDue(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<DueRetry[] | null> {
  try {
    return await withTenant(deps.database, operatorId, async (tx) =>
      selectRetriesDue(tx, operatorId, await businessDayOf(tx, operatorId, deps.now())),
    );
  } catch (error) {
    console.error("The booked tries due could not be read", {
      operatorId,
      ...describeErrorForLog(error),
    });
    return null;
  }
}

/**
 * The second tries and re-sends booked after failed debits whose day has
 * come (docs/plans/phase-4-slice-6c.md), before the night's ordinary
 * debits: each in its own short transaction with its rental locked, then
 * sent. One that cannot be made tonight waits or is ended there
 * (`settleRetry`); a business that cannot debit at all is still looked at,
 * so a try whose days have passed is recorded as lapsed. One failure never
 * stops the rest, and the run's clock is checked before each.
 */
async function settleRetries(
  deps: PaymentDependencies,
  operatorId: string,
  isOutOfTime: () => boolean,
): Promise<NewDebits> {
  const tonight: NewDebits = { asked: 0, failed: 0, isCutShort: false };
  const due = await retriesDue(deps, operatorId);
  if (!due) {
    return { ...tonight, failed: 1 };
  }
  for (const retry of due) {
    if (isOutOfTime()) {
      return { ...tonight, isCutShort: true };
    }
    try {
      const clock = {
        now: deps.now(),
        canBusinessDebit: await canDebitNow(deps, operatorId),
        onOneOffRefused: () =>
          deps.reportDebitProblem?.({ kind: "one_off_refused", operatorId, id: retry.rentalId }),
      };
      const reserved = await withTenant(deps.database, operatorId, (tx) =>
        settleRetry(tx, operatorId, retry, clock),
      );
      if (reserved) {
        tonight.asked += 1;
        await sendOrMarkUnsent(deps, operatorId, reserved);
      }
    } catch (error) {
      tonight.failed += 1;
      console.error("One booked try could not be looked at", {
        operatorId,
        retryId: retry.id,
        ...describeErrorForLog(error),
      });
    }
  }
  return tonight;
}

/**
 * Tonight's new debits for the business's rentals, one rental at a time so
 * one failure never stops the rest. The run's clock is checked before each
 * rental (money review A-02): a business with many rentals, or a slow
 * answer from Stripe, stops cleanly and is finished by the follow-up. So
 * is whether the business can still debit: one suspended, archived or
 * disconnected from Stripe part-way through gets no further debit.
 */
async function debitRentals(
  deps: PaymentDependencies,
  operatorId: string,
  today: string,
  isOutOfTime: () => boolean,
): Promise<NewDebits> {
  const tonight: NewDebits = { asked: 0, failed: 0, isCutShort: false };
  for (const rentalId of await rentalsToDebit(deps, operatorId, today)) {
    if (isOutOfTime()) {
      return { ...tonight, isCutShort: true };
    }
    // Suspended or disconnected since the run reached this business: no more new debits.
    if (!(await canDebitNow(deps, operatorId))) {
      return tonight;
    }
    try {
      tonight.asked += await debitRental(deps, operatorId, rentalId, today);
    } catch (error) {
      tonight.failed += 1;
      console.error("One rental's debits failed", {
        operatorId,
        rentalId,
        ...describeErrorForLog(error),
      });
    }
  }
  return tonight;
}

/**
 * What earlier runs left, finished for a business whose Stripe account is
 * still connected; null when it has none, or it was disconnected: Stripe
 * no longer answers for it, so its debits and bond payments still waiting
 * are closed for the business to check (part 4 of the money fixes;
 * docs/plans/bond-at-stripe-disconnect.md).
 */
async function earlierDebitsFinished(
  deps: PaymentDependencies,
  operatorId: string,
  isOutOfTime: () => boolean,
): Promise<EarlierDebits | null> {
  const account = await loadPaymentAccount(deps.database, operatorId);
  if (account?.state === "disconnected") {
    await closeDisconnectedPayments(deps, operatorId);
  }
  if (!account || account.state === "disconnected") {
    return null;
  }
  return finishEarlierDebits(deps, operatorId, account.stripeAccountId, isOutOfTime);
}

const NEVER_OUT_OF_TIME = (): boolean => false;
const NO_NEW_DEBITS: NewDebits = { asked: 0, failed: 0, isCutShort: false };

/**
 * One business's debits for the night (docs/plans/phase-4-slice-5.md):
 * what earlier runs left finished first, then the second tries and
 * re-sends whose day has come, then each rental's debits (none while the
 * business is suspended or its Stripe account not ready; a booked try is
 * still looked at then, to wait or lapse). Safe to run again: nothing is
 * debited twice (rule 20). Gives back the debits asked for, and whether
 * the run's time ran out before the business was finished; throws once all
 * is tried if anything could not be finished, so the run reports the
 * business.
 */
export async function debitsForOperator(
  deps: PaymentDependencies,
  operatorId: string,
  isOutOfTime: () => boolean = NEVER_OUT_OF_TIME,
): Promise<{ done: number; isCutShort: boolean }> {
  const earlier = await earlierDebitsFinished(deps, operatorId, isOutOfTime);
  const isEarlierCutShort = earlier?.isCutShort ?? false;
  const retries = isEarlierCutShort
    ? NO_NEW_DEBITS
    : await settleRetries(deps, operatorId, isOutOfTime);
  const today =
    !earlier || isEarlierCutShort || retries.isCutShort
      ? null
      : await debitDayNow(deps, operatorId);
  const tonight = today ? await debitRentals(deps, operatorId, today, isOutOfTime) : NO_NEW_DEBITS;
  const failed = (earlier?.failed ?? 0) + retries.failed + tonight.failed;
  const isCutShort = isEarlierCutShort || retries.isCutShort || tonight.isCutShort;
  if (failed > 0) {
    throw new OperatorWorkFailed(
      `${failed} rentals, booked tries or earlier debits could not be finished`,
      isCutShort,
    );
  }
  return { done: retries.asked + tonight.asked, isCutShort };
}

/** The night's list of businesses with debits to do: weeks due, and booked tries whose day has come. */
export const DEBITS_DUE = sql`SELECT operator_id FROM app.operators_with_debits_due() AS operator_id`;

/**
 * The nightly debit run: asks which businesses have debits to do (the one
 * place IDs cross businesses, rule 3), then works each in its own tenant
 * context. One business failing never stops the others.
 */
export async function runDebitJob(
  deps: PaymentDependencies,
  isOutOfTime: () => boolean = NEVER_OUT_OF_TIME,
): Promise<OperatorRun> {
  return forEachOperator(
    await findDueOperators(deps.database, DEBITS_DUE),
    "Weekly debits",
    (operatorId) => debitsForOperator(deps, operatorId, isOutOfTime),
    isOutOfTime,
  );
}

/**
 * One business's follow-up between the nightly runs: only what earlier
 * runs left (never a new debit). Gives back how many debits it found with
 * no answer saved, and whether time ran out first; throws when one could
 * not be finished, so the run reports the business.
 */
export async function followUpForOperator(
  deps: PaymentDependencies,
  operatorId: string,
  isOutOfTime: () => boolean = NEVER_OUT_OF_TIME,
): Promise<{ done: number; isCutShort: boolean }> {
  const earlier = await earlierDebitsFinished(deps, operatorId, isOutOfTime);
  if (earlier && earlier.failed > 0) {
    throw new OperatorWorkFailed(
      `${earlier.failed} earlier debits could not be finished`,
      earlier.isCutShort,
    );
  }
  return { done: earlier?.unanswered ?? 0, isCutShort: earlier?.isCutShort ?? false };
}

/**
 * The debit follow-up (docs/plans/money-fixes-before-slice-6.md, parts 2
 * and 3), between the nightly runs:
 * - asks Stripe again for each debit saved but not answered, while its
 *   request's key still makes that the same request (15 minutes to 23
 *   hours old), so a lost answer no longer ends as "not sent";
 * - finishes the whole night's debits of each business a debit run did not
 *   finish (`left`, from the recorded runs: the businesses the latest one
 *   named, or every business with debits due when a nightly run was cut off
 *   before it could say);
 * - closes the debits and bond payments still waiting on a Stripe account
 *   that was disconnected, in case one was missed when it happened.
 * Most times it has nothing to do. Safe to run at any time and again:
 * nothing is debited twice (rule 20).
 */
export async function runDebitFollowUp(
  deps: PaymentDependencies,
  isOutOfTime: () => boolean = NEVER_OUT_OF_TIME,
  left: ReturnType<typeof debitWorkLeft> = { kind: "operators", operatorIds: [] },
): Promise<OperatorRun> {
  const toFinish = new Set(
    left.kind === "all" ? await findDueOperators(deps.database, DEBITS_DUE) : left.operatorIds,
  );
  const unanswered = await findDueOperators(
    deps.database,
    sql`SELECT operator_id FROM app.operators_with_debits_unanswered() AS operator_id`,
  );
  const disconnected = await findDueOperators(
    deps.database,
    sql`SELECT operator_id FROM app.operators_with_debits_to_close() AS operator_id`,
  );
  return forEachOperator(
    [...new Set([...toFinish, ...unanswered, ...disconnected])],
    "The debit follow-up",
    (operatorId) =>
      toFinish.has(operatorId)
        ? debitsForOperator(deps, operatorId, isOutOfTime)
        : followUpForOperator(deps, operatorId, isOutOfTime),
    isOutOfTime,
  );
}
