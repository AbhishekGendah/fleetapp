import {
  DEBIT_DISCONNECTED_CODE,
  describeErrorForLog,
  type PaymentPurpose,
  renterShownName,
} from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";
import { payments, rentals, renters, stripeAccounts, vehicles } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, count, desc, eq, isNotNull, type SQL } from "drizzle-orm";

import type { PaymentDependencies } from "../payments/payment-accounts";
import { failDisconnectedDebit } from "./debit-outcome";
import { IS_DEBIT, RENTAL_OF_PAYMENT, VEHICLE_OF_RENTAL } from "./debit-queries";

/** The business's debits still waiting, when its Stripe account is disconnected; none otherwise. */
async function waitingDebitsOfDisconnected(
  database: AnyDatabase,
  operatorId: string,
): Promise<{ id: string; rentalId: string }[]> {
  return withTenant(database, operatorId, (tx) =>
    tx
      .select({ id: payments.id, rentalId: payments.rentalId })
      .from(payments)
      .innerJoin(
        stripeAccounts,
        and(
          eq(stripeAccounts.operatorId, payments.operatorId),
          isNotNull(stripeAccounts.disconnectedAt),
        ),
      )
      .where(and(eq(payments.operatorId, operatorId), IS_DEBIT, eq(payments.status, "pending")))
      .orderBy(payments.rentalId, payments.requestedAt, payments.id),
  );
}

/**
 * Closes each debit still waiting on a business whose Stripe account was
 * disconnected (docs/plans/money-fixes-before-slice-6.md, part 4; money
 * review leftover W5): we will never hear how it ended, so it becomes
 * failed with our own reason, for the business to check in Stripe and
 * record by hand if it was paid. One debit at a time, its rental locked
 * first, so one that can't be closed never stops the rest. AGS is told of
 * each closed. Safe to run again: a debit is closed once. Gives back how
 * many it closed; throws once all are tried if any could not be.
 */
export async function closeDisconnectedDebits(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<number> {
  let closed = 0;
  let failed = 0;
  for (const debit of await waitingDebitsOfDisconnected(deps.database, operatorId)) {
    try {
      const isClosed = await withTenant(deps.database, operatorId, (tx) =>
        failDisconnectedDebit(tx, operatorId, debit, deps.now()),
      );
      if (isClosed) {
        closed += 1;
        deps.reportDebitProblem?.({ kind: "closed_on_disconnect", operatorId, id: debit.id });
      }
    } catch (error) {
      failed += 1;
      console.error("A disconnected account's debit could not be closed", {
        operatorId,
        paymentId: debit.id,
        ...describeErrorForLog(error),
      });
    }
  }
  if (failed > 0) {
    throw new Error(`${failed} debits of a disconnected account could not be closed`);
  }
  return closed;
}

/** A debit closed because Stripe was disconnected, as Settings → Payments lists it. */
export interface DisconnectedDebitRow {
  id: string;
  rentalId: string;
  rego: string;
  renterName: string;
  purpose: PaymentPurpose;
  amountCents: number;
  periodStartsAt: Date | null;
  requestedAt: Date | null;
}

/** The most the page lists; it says how many there are in all when there are more. */
export const DISCONNECTED_DEBITS_SHOWN = 50;

/** The debits closed because Stripe was disconnected: the newest, and how many there are in all. */
export interface DisconnectedDebits {
  debits: DisconnectedDebitRow[];
  total: number;
}

/** A business's debits that were closed because its Stripe account was disconnected. */
function isClosedOnDisconnect(operatorId: string): SQL | undefined {
  return and(
    eq(payments.operatorId, operatorId),
    IS_DEBIT,
    eq(payments.status, "failed"),
    eq(payments.failureCode, DEBIT_DISCONNECTED_CODE),
  );
}

/**
 * The business's debits that were closed because its Stripe account was
 * disconnected, newest first, for it to check each in Stripe. Never bank
 * details.
 */
export async function loadDisconnectedDebits(
  database: AnyDatabase,
  operatorId: string,
): Promise<DisconnectedDebits> {
  const { rows, total } = await withTenant(database, operatorId, async (tx) => ({
    total: await tx
      .select({ total: count() })
      .from(payments)
      .where(isClosedOnDisconnect(operatorId))
      .then(([row]) => row?.total ?? 0),
    rows: await tx
      .select({
        id: payments.id,
        rentalId: payments.rentalId,
        rego: vehicles.rego,
        renterKind: renters.kind,
        fullName: renters.fullName,
        preferredName: renters.preferredName,
        tradingName: renters.tradingName,
        purpose: payments.purpose,
        amountCents: payments.amountCents,
        periodStartsAt: payments.periodStartsAt,
        requestedAt: payments.requestedAt,
      })
      .from(payments)
      .innerJoin(rentals, RENTAL_OF_PAYMENT)
      .innerJoin(vehicles, VEHICLE_OF_RENTAL)
      .innerJoin(
        renters,
        and(eq(renters.id, payments.renterId), eq(renters.operatorId, payments.operatorId)),
      )
      .where(isClosedOnDisconnect(operatorId))
      .orderBy(desc(payments.requestedAt), desc(payments.id))
      .limit(DISCONNECTED_DEBITS_SHOWN),
  }));
  const debits = rows.map(({ renterKind, fullName, preferredName, tradingName, ...row }) => ({
    ...row,
    renterName: renterShownName({ kind: renterKind, fullName, preferredName, tradingName }),
  }));
  return { debits, total };
}
