import {
  bondHeldCents,
  bondOwingCents,
  reversibleBondMovementIds,
  type BondMovementKind,
  type PaymentMethod,
} from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import { bondMovements } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
  bondOnItsWayCents,
  bondUnconfirmedAtDisconnect,
  type BondUnconfirmedAtDisconnect,
} from "./bond-on-its-way";

/** Bond can be taken until the rental is closed or cancelled. */
export const BOND_OPEN_STATUSES: ReadonlySet<string> = new Set([
  "draft",
  "booked",
  "active",
  "returned",
]);

/** One entry on a rental's bond account, as its page lists it. */
export interface BondMovementRow {
  id: string;
  kind: BondMovementKind;
  amountCents: number;
  method: PaymentMethod | null;
  reference: string | null;
  occurredOn: string;
  note: string | null;
  reversesId: string | null;
  /** It came in or went back through Stripe, so only Stripe can put it right (review A5-3). */
  isFromStripe: boolean;
  /** The Stripe payment it came in by, or went back out of. */
  paymentId: string | null;
  /** The Stripe refund or dispute it came from. */
  stripeObjectId: string | null;
  /** Whether that was a refund or a dispute. */
  stripeObjectKind: string | null;
  createdAt: Date;
}

/**
 * A rental's bond: every entry, oldest first, what is held and still owing,
 * and what can be corrected. With it, what was being paid through Stripe
 * when its account was disconnected, so we never heard how it ended: the
 * business's to check, counted as nothing here.
 */
export interface BondAccount extends BondUnconfirmedAtDisconnect {
  movements: BondMovementRow[];
  heldCents: number;
  owingCents: number;
  /** Paid through Stripe but not in yet (a bank debit clearing): never counted as held. */
  onItsWayCents: number;
  /** What can still be recorded by hand: owing, less what is on its way (review A5-2). */
  toReceiveByHandCents: number;
  reversibleIds: ReadonlySet<string>;
}

/** Each bond entry of these rentals, just what adding up what is held needs, oldest first. */
export async function selectBondAmounts(
  tx: AnyTransaction,
  operatorId: string,
  rentalIds: readonly string[],
): Promise<
  {
    id: string;
    rentalId: string;
    kind: BondMovementKind;
    amountCents: number;
    reversesId: string | null;
  }[]
> {
  if (rentalIds.length === 0) {
    return [];
  }
  return tx
    .select({
      id: bondMovements.id,
      rentalId: bondMovements.rentalId,
      kind: bondMovements.kind,
      amountCents: bondMovements.amountCents,
      reversesId: bondMovements.reversesId,
    })
    .from(bondMovements)
    .where(
      and(
        eq(bondMovements.operatorId, operatorId),
        inArray(bondMovements.rentalId, [...rentalIds]),
      ),
    )
    .orderBy(asc(bondMovements.createdAt));
}

export async function selectBondMovements(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<BondMovementRow[]> {
  return tx
    .select({
      id: bondMovements.id,
      kind: bondMovements.kind,
      amountCents: bondMovements.amountCents,
      method: bondMovements.method,
      reference: bondMovements.reference,
      occurredOn: bondMovements.occurredOn,
      note: bondMovements.note,
      reversesId: bondMovements.reversesId,
      isFromStripe: sql<boolean>`(${bondMovements.paymentId} is not null or ${bondMovements.stripeObjectId} is not null)`,
      paymentId: bondMovements.paymentId,
      stripeObjectId: bondMovements.stripeObjectId,
      stripeObjectKind: bondMovements.stripeObjectKind,
      createdAt: bondMovements.createdAt,
    })
    .from(bondMovements)
    .where(and(eq(bondMovements.operatorId, operatorId), eq(bondMovements.rentalId, rentalId)))
    .orderBy(asc(bondMovements.occurredOn), asc(bondMovements.createdAt));
}

/** What Stripe has of a rental's bond that is not on the bond itself: on its way, or never confirmed. */
interface BondViaStripe extends BondUnconfirmedAtDisconnect {
  onItsWayCents: number;
}
const NOTHING_VIA_STRIPE: BondViaStripe = {
  onItsWayCents: 0,
  unconfirmedCents: 0,
  unconfirmedPageCents: 0,
  unconfirmedPageExpiresAt: null,
};

/** Works out what is held and owing from the entries (rule 11's approach): never stored. */
export function bondAccountOf(
  movements: BondMovementRow[],
  requiredCents: number,
  viaStripe: BondViaStripe = NOTHING_VIA_STRIPE,
): BondAccount {
  const heldCents = bondHeldCents(movements);
  const owingCents = bondOwingCents(requiredCents, heldCents);
  return {
    movements,
    heldCents,
    owingCents,
    ...viaStripe,
    toReceiveByHandCents: Math.max(owingCents - viaStripe.onItsWayCents, 0),
    reversibleIds: reversibleBondMovementIds(movements),
  };
}

/** The rental's bond with what is on its way through Stripe, read in one transaction. */
export async function bondAccountIn(
  tx: AnyTransaction,
  operatorId: string,
  rental: { id: string; bondCents: number },
): Promise<BondAccount> {
  const [movements, onItsWayCents, unconfirmed] = await Promise.all([
    selectBondMovements(tx, operatorId, rental.id),
    bondOnItsWayCents(tx, operatorId, rental.id),
    bondUnconfirmedAtDisconnect(tx, operatorId, rental.id),
  ]);
  return bondAccountOf(movements, rental.bondCents, { onItsWayCents, ...unconfirmed });
}

export async function loadBondAccount(
  database: AnyDatabase,
  operatorId: string,
  rental: { id: string; bondCents: number },
): Promise<BondAccount> {
  return withTenant(database, operatorId, (tx) => bondAccountIn(tx, operatorId, rental));
}
