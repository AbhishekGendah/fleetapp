import {
  type DebitFailureSource,
  DEBIT_NOT_SENT_CODE,
  MILLISECONDS_PER_DAY,
  OVER_LIMIT_REMINDER_DAYS,
  paymentAccountState,
  storedAccountStatus,
  type PaymentPurpose,
  type PaymentStatus,
  STRIPE_LIMIT_FAILURE_CODES,
} from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import {
  activityLog,
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  debitItems,
  ledgerLines,
  operators,
  paymentMandates,
  payments,
  rentals,
  renterStripeCustomers,
  stripeAccounts,
  vehicles,
} from "@fleetapp/db/schema";
import { qualified } from "@fleetapp/db/qualified";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, desc, eq, gte, inArray, isNull, lte, ne, sql, sum } from "drizzle-orm";

import type { ClearedDebit } from "./last-cleared-text";

/** The Renter's direct debit that can be debited now: active, its bank account still attached. */
export interface UsableMandate {
  id: string;
  stripePaymentMethodId: string;
  stripeMandateId: string;
}

/** A direct debit that can be debited now: active, its bank account still attached. */
export const IS_USABLE_MANDATE = and(
  eq(paymentMandates.status, "active"),
  isNull(paymentMandates.detachedAt),
);

export async function usableMandateOf(
  tx: AnyTransaction,
  operatorId: string,
  renterId: string,
): Promise<UsableMandate | null> {
  const [mandate] = await tx
    .select({
      id: paymentMandates.id,
      stripePaymentMethodId: paymentMandates.stripePaymentMethodId,
      stripeMandateId: paymentMandates.stripeMandateId,
    })
    .from(paymentMandates)
    .where(
      and(
        eq(paymentMandates.operatorId, operatorId),
        eq(paymentMandates.renterId, renterId),
        IS_USABLE_MANDATE,
      ),
    );
  return mandate ?? null;
}

/** The Renter as a customer on the business's Stripe account, if made. */
export async function stripeCustomerOf(
  tx: AnyTransaction,
  operatorId: string,
  renterId: string,
): Promise<string | null> {
  const [customer] = await tx
    .select({ id: renterStripeCustomers.stripeCustomerId })
    .from(renterStripeCustomers)
    .where(
      and(
        eq(renterStripeCustomers.operatorId, operatorId),
        eq(renterStripeCustomers.renterId, renterId),
      ),
    );
  return customer?.id ?? null;
}

/** Only payments the app debits itself (never a bond on Stripe's page). */
export const IS_DEBIT = ne(payments.purpose, "bond");

/**
 * Whether a business may make new debits, or tell a Renter of one: not
 * suspended (decision 4) or archived (leftover W8), its Stripe account
 * ready. One rule for the debit run and the notice run, so a Renter is
 * never told of a debit that would not go.
 */
export function canMakeNewDebits(
  operator: { suspendedAt: Date | null; archivedAt: Date | null },
  account: { state: string } | null,
): boolean {
  return (
    operator.suspendedAt === null && operator.archivedAt === null && account?.state === "ready"
  );
}

/** Whether the business may make new debits now (`canMakeNewDebits`), read inside the caller's transaction. */
export async function canBusinessDebitNow(
  tx: AnyTransaction,
  operatorId: string,
): Promise<boolean> {
  const [operator] = await tx
    .select({ suspendedAt: operators.suspendedAt, archivedAt: operators.archivedAt })
    .from(operators)
    .where(eq(operators.id, operatorId));
  const [account] = await tx
    .select()
    .from(stripeAccounts)
    .where(eq(stripeAccounts.operatorId, operatorId));
  return (
    operator !== undefined &&
    canMakeNewDebits(
      operator,
      account ? { state: paymentAccountState(storedAccountStatus(account)) } : null,
    )
  );
}

/** Join condition: a payment's rental, inside the payment's business. */
export const RENTAL_OF_PAYMENT = and(
  eq(rentals.id, payments.rentalId),
  eq(rentals.operatorId, payments.operatorId),
);

/** Join condition: a rental's car, inside the rental's business. */
export const VEHICLE_OF_RENTAL = and(
  eq(vehicles.id, rentals.vehicleId),
  eq(vehicles.operatorId, rentals.operatorId),
);

/** What the rental's debits still on their way at the bank add up to. */
export async function pendingDebitCents(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<number> {
  const [row] = await tx
    .select({ cents: sum(payments.amountCents).mapWith(Number) })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, operatorId),
        eq(payments.rentalId, rentalId),
        eq(payments.status, "pending"),
        IS_DEBIT,
      ),
    );
  return row?.cents ?? 0;
}

/**
 * When the rental's automatic debits were last resumed, if ever: from the
 * resume's own entry in the activity log, written in the same transaction
 * as the resume (rule 19). Weeks begun before it, while paused, are not
 * debited later.
 */
export async function debitsResumedAt(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<Date | null> {
  const [entry] = await tx
    .select({ at: activityLog.occurredAt })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.operatorId, operatorId),
        eq(activityLog.entityType, ACTIVITY_ENTITY_TYPES.rental),
        eq(activityLog.entityId, rentalId),
        eq(activityLog.action, ACTIVITY_ACTIONS.debitsResumed),
      ),
    )
    .orderBy(desc(activityLog.occurredAt))
    .limit(1);
  return entry?.at ?? null;
}

/**
 * When a payment cleared or failed: Stripe's own time when Stripe gave
 * one, otherwise when the app recorded it (money review A-04). Which of
 * the two it is goes with it (`IS_STRIPE_OUTCOME_TIME`), so a screen never
 * calls the time the app noticed the time it cleared.
 */
export const OUTCOME_AT = sql<Date | null>`coalesce(${qualified(payments.stripeOutcomeAt)},
  ${qualified(payments.settledAt)})`.mapWith(payments.settledAt);
export const IS_STRIPE_OUTCOME_TIME = sql<boolean>`${qualified(payments.stripeOutcomeAt)} is not null`;

/** A debit on a rental, as its page lists it. Never bank details. */
export interface RentalDebitRow {
  id: string;
  purpose: PaymentPurpose;
  amountCents: number;
  status: PaymentStatus;
  failureCode: string | null;
  failureSource: DebitFailureSource | null;
  feeCents: number | null;
  periodStartsAt: Date | null;
  requestedAt: Date;
  /** When it cleared or failed (`OUTCOME_AT`), and whether that is Stripe's own time or only ours. */
  outcomeAt: Date | null;
  isStripeOutcomeTime: boolean;
  /** A week's debit that takes no rent (the rent was paid another way): one-off charges only. */
  isChargesOnly: boolean;
  /** Marked "not sent" and still being checked with Stripe: not final yet. */
  isNotSentOpen: boolean;
}

/** The debit's recorded parts, and those of them that are rent (their charge is for a week). */
const PARTS_OF_DEBIT = sql`select 1 from ${debitItems}
  where ${qualified(debitItems.paymentId)} = ${qualified(payments.id)}
    and ${qualified(debitItems.operatorId)} = ${qualified(payments.operatorId)}`;
const RENT_PARTS_OF_DEBIT = sql`${PARTS_OF_DEBIT} and exists (select 1 from ${ledgerLines}
  where ${qualified(ledgerLines.id)} = ${qualified(debitItems.ledgerLineId)}
    and ${qualified(ledgerLines.operatorId)} = ${qualified(debitItems.operatorId)}
    and ${qualified(ledgerLines.periodStartsAt)} is not null)`;

export async function loadRentalDebits(
  database: AnyDatabase,
  operatorId: string,
  rentalId: string,
): Promise<RentalDebitRow[]> {
  const rows = await withTenant(database, operatorId, (tx) =>
    tx
      .select({
        id: payments.id,
        purpose: payments.purpose,
        amountCents: payments.amountCents,
        status: payments.status,
        failureCode: payments.failureCode,
        failureSource: payments.failureSource,
        feeCents: payments.stripeFeeCents,
        periodStartsAt: payments.periodStartsAt,
        requestedAt: payments.requestedAt,
        outcomeAt: OUTCOME_AT,
        isStripeOutcomeTime: IS_STRIPE_OUTCOME_TIME,
        isChargesOnly: sql<boolean>`${qualified(payments.periodStartsAt)} is not null
          and exists (${PARTS_OF_DEBIT}) and not exists (${RENT_PARTS_OF_DEBIT})`,
        isNotSentOpen: sql<boolean>`${qualified(payments.status)} = 'failed'
          and ${qualified(payments.failureCode)} = ${DEBIT_NOT_SENT_CODE}
          and ${qualified(payments.notSentFinalAt)} is null`,
      })
      .from(payments)
      .where(and(eq(payments.operatorId, operatorId), eq(payments.rentalId, rentalId), IS_DEBIT))
      .orderBy(desc(payments.requestedAt)),
  );
  // A debit always has its request time (payments_purpose_details).
  return rows.map((row) => ({ ...row, requestedAt: row.requestedAt ?? new Date(0) }));
}

/** A business's debits across its cars: what is on its way, and the last one that cleared. */
export interface RenterDebitSummary {
  pendingCents: number;
  pendingCars: number;
  lastCleared: ClearedDebit | null;
}

export async function loadRenterDebitSummary(
  database: AnyDatabase,
  operatorId: string,
  renterId: string,
): Promise<RenterDebitSummary> {
  return withTenant(database, operatorId, async (tx) => {
    const ofRenter = and(
      eq(payments.operatorId, operatorId),
      eq(payments.renterId, renterId),
      IS_DEBIT,
    );
    const [pending] = await tx
      .select({
        cents: sum(payments.amountCents).mapWith(Number),
        cars: sql<number>`count(distinct ${rentals.vehicleId})`.mapWith(Number),
      })
      .from(payments)
      .innerJoin(
        rentals,
        and(eq(rentals.id, payments.rentalId), eq(rentals.operatorId, payments.operatorId)),
      )
      .where(and(ofRenter, eq(payments.status, "pending")));
    const [cleared] = await tx
      .select({
        amountCents: payments.amountCents,
        clearedAt: OUTCOME_AT,
        isStripeOutcomeTime: IS_STRIPE_OUTCOME_TIME,
      })
      .from(payments)
      .where(and(ofRenter, inArray(payments.status, ["succeeded", "refunded"])))
      .orderBy(desc(OUTCOME_AT))
      .limit(1);
    return {
      pendingCents: pending?.cents ?? 0,
      pendingCars: pending?.cars ?? 0,
      lastCleared: cleared?.clearedAt
        ? {
            amountCents: cleared.amountCents,
            at: cleared.clearedAt,
            isStripeTime: cleared.isStripeOutcomeTime,
          }
        : null,
    };
  });
}

/** Whether Stripe refused a debit over the business's BECS limit in the last 30 days. */
export async function wasRefusedOverLimitRecently(
  database: AnyDatabase,
  operatorId: string,
  now: Date,
): Promise<boolean> {
  const since = new Date(now.getTime() - OVER_LIMIT_REMINDER_DAYS * MILLISECONDS_PER_DAY);
  const [refused] = await withTenant(database, operatorId, (tx) =>
    tx
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.operatorId, operatorId),
          eq(payments.status, "failed"),
          inArray(payments.failureCode, [...STRIPE_LIMIT_FAILURE_CODES]),
          gte(payments.settledAt, since),
        ),
      )
      .limit(1),
  );
  return refused !== undefined;
}

/**
 * Whether a debit of this business may still be on its way to being
 * recorded: one reserved before `reservedBefore` whose Stripe ID isn't
 * saved yet. A refund or dispute about a payment we don't know waits for
 * it, as one waits for a bond payment (isBondPaymentAwaited).
 */
export async function isDebitAwaited(
  tx: AnyTransaction,
  operatorId: string,
  reservedBefore: Date,
): Promise<boolean> {
  const [awaited] = await tx
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, operatorId),
        IS_DEBIT,
        isNull(payments.stripePaymentIntentId),
        eq(payments.status, "pending"),
        lte(payments.requestedAt, reservedBefore),
      ),
    )
    .limit(1);
  return awaited !== undefined;
}

/** Whether the Renter pays by a working direct debit now (for a page, outside any change). */
export async function hasUsableMandateFor(
  database: AnyDatabase,
  operatorId: string,
  renterId: string,
): Promise<boolean> {
  const mandate = await withTenant(database, operatorId, (tx) =>
    usableMandateOf(tx, operatorId, renterId),
  );
  return mandate !== null;
}
