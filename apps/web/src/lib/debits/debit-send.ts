import { debitDescription, describeErrorForLog } from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import {
  debitItems,
  ledgerLines,
  operators,
  paymentMandates,
  payments,
  rentals,
  renterStripeCustomers,
  vehicles,
} from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq } from "drizzle-orm";

import { loadPaymentAccount, type PaymentDependencies } from "../payments/payment-accounts";
import type { DebitAnswer, DebitRequest } from "../payments/payments-provider";
import { applyDebitRead, failReservedDebit } from "./debit-outcome";
import type { ReservedDebit } from "./debit-reserve";

/** What came of asking Stripe for a debit. */
export type DebitSendResult = "sent" | "refused" | "no_answer" | "not_sendable";

/**
 * Whether a week's debit takes any of the week's rent. One that takes only
 * one-off charges (the rent was already paid) is described to the Renter as
 * charges, never as rent. A debit from before its parts were recorded
 * (none at all) is the week's rent.
 */
async function takesRent(
  tx: AnyTransaction,
  operatorId: string,
  paymentId: string,
): Promise<boolean> {
  const parts = await tx
    .select({ weekStartsAt: ledgerLines.periodStartsAt })
    .from(debitItems)
    .innerJoin(
      ledgerLines,
      and(
        eq(ledgerLines.id, debitItems.ledgerLineId),
        eq(ledgerLines.operatorId, debitItems.operatorId),
      ),
    )
    .where(and(eq(debitItems.operatorId, operatorId), eq(debitItems.paymentId, paymentId)));
  return parts.length === 0 || parts.some((part) => part.weekStartsAt !== null);
}

/**
 * What Stripe is asked for, from our reserved row: the Renter's customer,
 * the direct debit's bank account and mandate, the amount, and a
 * description naming the car and the week, never a person (decision 9).
 */
async function debitRequestOf(
  tx: AnyTransaction,
  operatorId: string,
  paymentId: string,
): Promise<DebitRequest | null> {
  const [row] = await tx
    .select({
      amountCents: payments.amountCents,
      periodStartsAt: payments.periodStartsAt,
      requestedAt: payments.requestedAt,
      paymentMethodId: paymentMandates.stripePaymentMethodId,
      mandateId: paymentMandates.stripeMandateId,
      customerId: renterStripeCustomers.stripeCustomerId,
      rego: vehicles.rego,
      timeZone: operators.timezone,
    })
    .from(payments)
    .innerJoin(paymentMandates, eq(paymentMandates.id, payments.mandateId))
    .innerJoin(
      renterStripeCustomers,
      and(
        eq(renterStripeCustomers.renterId, payments.renterId),
        eq(renterStripeCustomers.operatorId, payments.operatorId),
      ),
    )
    .innerJoin(
      rentals,
      and(eq(rentals.id, payments.rentalId), eq(rentals.operatorId, payments.operatorId)),
    )
    .innerJoin(
      vehicles,
      and(eq(vehicles.id, rentals.vehicleId), eq(vehicles.operatorId, rentals.operatorId)),
    )
    .innerJoin(operators, eq(operators.id, payments.operatorId))
    .where(and(eq(payments.operatorId, operatorId), eq(payments.id, paymentId)));
  if (!row?.requestedAt) {
    return null;
  }
  const debit =
    row.periodStartsAt && (await takesRent(tx, operatorId, paymentId))
      ? ({ kind: "rent", weekStartsAt: row.periodStartsAt } as const)
      : ({ kind: "one_off", requestedAt: row.requestedAt } as const);
  return {
    paymentId,
    customerId: row.customerId,
    paymentMethodId: row.paymentMethodId,
    mandateId: row.mandateId,
    amountCents: row.amountCents,
    description: debitDescription(debit, row.rego, row.timeZone),
  };
}

/** Stripe's answer, or null when none came (logged by our IDs only, rule 7). */
async function askStripe(
  deps: PaymentDependencies,
  accountId: string,
  request: DebitRequest,
  operatorId: string,
): Promise<DebitAnswer | null> {
  try {
    return await deps.payments.createDebit(accountId, request);
  } catch (error) {
    console.error("Stripe gave no answer to a debit request", {
      operatorId,
      paymentId: request.paymentId,
      ...describeErrorForLog(error),
    });
    return null;
  }
}

/**
 * Asks Stripe for a reserved debit, after the transaction that reserved it
 * (Stripe is never waited on with rows locked), with `debit:{paymentId}` as
 * its key, so asking again is the same request. Stripe's answer is saved
 * in a second short transaction, the rental locked first: its ID and
 * pending, or failed with Stripe's reason. No answer leaves the row
 * reserved for the run's recovery; it is never marked failed on a guess,
 * and AGS is told (the follow-up asks again).
 */
export async function sendReservedDebit(
  deps: PaymentDependencies,
  operatorId: string,
  debit: ReservedDebit,
): Promise<DebitSendResult> {
  const account = await loadPaymentAccount(deps.database, operatorId);
  const request = await withTenant(deps.database, operatorId, (tx) =>
    debitRequestOf(tx, operatorId, debit.id),
  );
  if (!account || account.state === "disconnected" || !request) {
    return "not_sendable";
  }
  const sent = await askStripe(deps, account.stripeAccountId, request, operatorId);
  if (!sent) {
    deps.reportDebitProblem?.({ kind: "no_answer", operatorId, id: debit.id });
    return "no_answer";
  }
  const applied = await withTenant(deps.database, operatorId, async (tx) => {
    if (sent.status === "refused") {
      await failReservedDebit(tx, operatorId, debit, sent, deps.now());
      return null;
    }
    return applyDebitRead(tx, operatorId, sent.debit, { now: deps.now(), occurredAt: deps.now() });
  });
  if (applied?.problem) {
    deps.reportDebitProblem?.({
      kind: applied.problem.kind,
      operatorId,
      id: applied.problem.paymentId,
    });
  }
  if (applied?.rentalWithLine) {
    await deps.afterLedgerLines?.(operatorId, applied.rentalWithLine);
  }
  return sent.status;
}
