import { STRIPE_DISCONNECTED_CODE, type BondUnconfirmed } from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { payments } from "@fleetapp/db/schema";
import { and, eq, sql, sum, type SQL } from "drizzle-orm";

import { IS_PAYMENT_DEALT_WITH } from "../payments/payment-checks";
import { cutOffBondPages, unrecordedBondCents } from "../payments/stripe-checkouts";

/** The total of a rental's bond payments through Stripe that are in one state. */
async function bondPaymentCents(
  tx: AnyTransaction,
  rental: { operatorId: string; rentalId: string },
  state: SQL | undefined,
): Promise<number> {
  const [row] = await tx
    .select({ cents: sum(payments.amountCents).mapWith(Number) })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, rental.operatorId),
        eq(payments.rentalId, rental.rentalId),
        eq(payments.purpose, "bond"),
        state,
      ),
    );
  return row?.cents ?? 0;
}

/**
 * Bond paid through Stripe that hasn't arrived yet: bank debits still
 * clearing, and finished Stripe pages not recorded yet. Named wherever the
 * bond is shown, never counted as held (review A5-2).
 */
export async function bondOnItsWayCents(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<number> {
  const [pendingCents, unrecordedCents] = await Promise.all([
    bondPaymentCents(tx, { operatorId, rentalId }, eq(payments.status, "pending")),
    unrecordedBondCents(tx, operatorId, rentalId),
  ]);
  return pendingCents + unrecordedCents;
}

/** Bond never confirmed after a disconnect, and until when a cut-off page of it lasts at Stripe. */
export interface BondUnconfirmedAtDisconnect extends BondUnconfirmed {
  /** The latest time a cut-off page lasts at Stripe: the Renter may be able to pay on it until then. */
  unconfirmedPageExpiresAt: Date | null;
}

/**
 * Bond that was being paid through Stripe when the business's Stripe
 * account was disconnected (docs/plans/bond-at-stripe-disconnect.md): bank
 * debits closed unheard, and pages cut off. Never held and never on its
 * way: the business checks it in Stripe and records it by hand if it was
 * paid. The pages' part is kept apart: there we don't know anyone paid.
 * What the business has dealt with ("Checked", or recorded by hand from the
 * payment) is no longer counted (docs/plans/phase-4-slice-6.md, step 6b
 * part 2).
 */
export async function bondUnconfirmedAtDisconnect(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<BondUnconfirmedAtDisconnect> {
  const [closedCents, cutOff] = await Promise.all([
    bondPaymentCents(
      tx,
      { operatorId, rentalId },
      and(
        eq(payments.status, "failed"),
        eq(payments.failureCode, STRIPE_DISCONNECTED_CODE),
        // Said "Checked" of, or recorded by hand: dealt with, so no longer unconfirmed.
        sql`not ${IS_PAYMENT_DEALT_WITH}`,
      ),
    ),
    cutOffBondPages(tx, operatorId, rentalId),
  ]);
  return {
    unconfirmedCents: closedCents + cutOff.cents,
    unconfirmedPageCents: cutOff.cents,
    unconfirmedPageExpiresAt: cutOff.lastExpiresAt,
  };
}
