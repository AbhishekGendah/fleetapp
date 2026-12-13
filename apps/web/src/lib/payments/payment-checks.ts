import { DEBIT_NOT_SENT_CODE, MANUAL_PAYMENT_METHODS, type PaymentMethod } from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import { qualified } from "@fleetapp/db/qualified";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  bondMovements,
  ledgerLines,
  paymentChecks,
  payments,
  stripeCheckouts,
  users,
} from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, ne, sql, type SQL } from "drizzle-orm";

import { recordUserChange, type ActingUser } from "../acting-user";

/**
 * What the business said of a failed payment or a cut-off Stripe page
 * (docs/plans/phase-4-slice-6.md, step 6b part 2): a plain "Checked", or
 * the entry it made by hand for the payment. An entry reversed since no
 * longer stands for its payment (the reversal is how an entry is taken
 * back, rule 11), so the payment is to deal with again.
 */

/**
 * A check's own entry by hand still stands: none (a plain "Checked"), or one
 * not reversed. The look-ups that use it name the rental as well as the
 * payment, so they are served by the table's rental index.
 */
const CHECK_STANDS = sql`(
  (checked.ledger_line_id is null and checked.bond_movement_id is null)
  or exists (
    select 1 from ${ledgerLines} as entry
    where entry.operator_id = checked.operator_id and entry.id = checked.ledger_line_id
      and not exists (
        select 1 from ${ledgerLines} as undone
        where undone.operator_id = entry.operator_id and undone.reverses_id = entry.id
      )
  )
  or exists (
    select 1 from ${bondMovements} as entry
    where entry.operator_id = checked.operator_id and entry.id = checked.bond_movement_id
      and not exists (
        select 1 from ${bondMovements} as undone
        where undone.operator_id = entry.operator_id and undone.reverses_id = entry.id
      )
  )
)`;

/**
 * Whether the business has dealt with the payment of the row being read:
 * said "Checked" of it, or recorded it by hand in an entry that still
 * stands. For a query on `payments`.
 */
export const IS_PAYMENT_DEALT_WITH: SQL = sql`exists (
  select 1 from ${paymentChecks} as checked
  where checked.operator_id = ${qualified(payments.operatorId)}
    and checked.rental_id = ${qualified(payments.rentalId)}
    and checked.payment_id = ${qualified(payments.id)}
    and ${CHECK_STANDS}
)`;

/** Whether the payment of the row being read is recorded by hand in an entry that still stands. */
const IS_PAYMENT_RECORDED: SQL = sql`exists (
  select 1 from ${paymentChecks} as checked
  where checked.operator_id = ${qualified(payments.operatorId)}
    and checked.rental_id = ${qualified(payments.rentalId)}
    and checked.payment_id = ${qualified(payments.id)}
    and (checked.ledger_line_id is not null or checked.bond_movement_id is not null)
    and ${CHECK_STANDS}
)`;

/** Whether the business has said "Checked" of the Stripe page of the row being read. For a query on `stripe_checkouts`. */
export const IS_PAGE_CHECKED: SQL = sql`exists (
  select 1 from ${paymentChecks} as checked
  where checked.operator_id = ${qualified(stripeCheckouts.operatorId)}
    and checked.checkout_id = ${qualified(stripeCheckouts.id)}
)`;

/** Where a failed payment stands with the business, as the rental's page says it. */
export interface PaymentStanding {
  /** Said "Checked": when, and by whom. */
  checked: { at: Date; byName: string } | null;
  /**
   * Recorded by hand in an entry that still stands: when, by whom, and
   * whether the entry says the money was found in Stripe (it keeps the
   * payment's own method) and not that it came another way.
   */
  recorded: { at: Date; byName: string; wasFoundInStripe: boolean } | null;
}

/** Whether an entry's method is one money comes by outside Stripe. */
function isByHandMethod(method: PaymentMethod | null): boolean {
  return method !== null && (MANUAL_PAYMENT_METHODS as readonly PaymentMethod[]).includes(method);
}

/** Where each of a rental's payments stands with the business; only those anything was said of. */
export async function selectPaymentStandings(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<Map<string, PaymentStanding>> {
  const rows = await tx
    .select({
      paymentId: paymentChecks.paymentId,
      at: paymentChecks.createdAt,
      byName: users.fullName,
      isEntry: sql<boolean>`(${paymentChecks.ledgerLineId} is not null or ${paymentChecks.bondMovementId} is not null)`,
      entryMethod: sql<PaymentMethod | null>`coalesce(
        (select entry.method from ${ledgerLines} as entry
          where entry.operator_id = ${qualified(paymentChecks.operatorId)}
            and entry.id = ${qualified(paymentChecks.ledgerLineId)}),
        (select entry.method from ${bondMovements} as entry
          where entry.operator_id = ${qualified(paymentChecks.operatorId)}
            and entry.id = ${qualified(paymentChecks.bondMovementId)})
      )`,
      doesStand: sql<boolean>`(
        (${paymentChecks.ledgerLineId} is null or not exists (
          select 1 from ${ledgerLines} as undone
          where undone.operator_id = ${qualified(paymentChecks.operatorId)}
            and undone.reverses_id = ${qualified(paymentChecks.ledgerLineId)}
        ))
        and (${paymentChecks.bondMovementId} is null or not exists (
          select 1 from ${bondMovements} as undone
          where undone.operator_id = ${qualified(paymentChecks.operatorId)}
            and undone.reverses_id = ${qualified(paymentChecks.bondMovementId)}
        ))
      )`,
    })
    .from(paymentChecks)
    .innerJoin(
      users,
      and(
        eq(users.id, paymentChecks.checkedByUserId),
        eq(users.operatorId, paymentChecks.operatorId),
      ),
    )
    .where(and(eq(paymentChecks.operatorId, operatorId), eq(paymentChecks.rentalId, rentalId)))
    .orderBy(paymentChecks.createdAt);
  const standings = new Map<string, PaymentStanding>();
  for (const row of rows) {
    if (row.paymentId === null || !row.doesStand) {
      continue;
    }
    const before = standings.get(row.paymentId) ?? { checked: null, recorded: null };
    const said = { at: row.at, byName: row.byName };
    standings.set(
      row.paymentId,
      row.isEntry
        ? { ...before, recorded: { ...said, wasFoundInStripe: !isByHandMethod(row.entryMethod) } }
        : { ...before, checked: said },
    );
  }
  return standings;
}

/** Where each of a rental's payments stands with the business, for its page. */
export function loadPaymentStandings(
  database: AnyDatabase,
  operatorId: string,
  rentalId: string,
): Promise<Map<string, PaymentStanding>> {
  return withTenant(database, operatorId, (tx) => selectPaymentStandings(tx, operatorId, rentalId));
}

/** A failed payment an entry by hand can be made for. */
export interface PaymentToRecord {
  id: string;
  method: PaymentMethod;
  amountCents: number;
  failureCode: string | null;
}

/**
 * The rental's failed payment an entry by hand is about to be made for,
 * read under the rental's lock (the caller holds it): this business's own,
 * of this rental (rule 1), of the kind the entry is for (a bond payment
 * for a bond entry, a debit for a payment line), and not already recorded
 * by an entry that still stands. Never a debit we have no record of
 * sending: it is the one failed payment Stripe's news can still turn into
 * a paid one, which is then recorded by itself, so an entry by hand tied
 * to it would count the money twice (review of step 6b part 2, finding
 * B1). None otherwise: the ID came from a form.
 */
export async function findPaymentToRecord(
  tx: AnyTransaction,
  operatorId: string,
  target: { rentalId: string; paymentId: string; isBond: boolean },
): Promise<PaymentToRecord | null> {
  const [payment] = await tx
    .select({
      id: payments.id,
      method: payments.method,
      amountCents: payments.amountCents,
      failureCode: payments.failureCode,
    })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, operatorId),
        eq(payments.rentalId, target.rentalId),
        eq(payments.id, target.paymentId),
        eq(payments.status, "failed"),
        // "Distinct from", not "not equal": a failure with no code is still one to record.
        sql`${payments.failureCode} is distinct from ${DEBIT_NOT_SENT_CODE}`,
        target.isBond ? eq(payments.purpose, "bond") : ne(payments.purpose, "bond"),
        sql`not ${IS_PAYMENT_RECORDED}`,
      ),
    );
  return payment ?? null;
}

/**
 * Ties the entry just made by hand to the failed payment it is for, and
 * logs it against the payment (IDs only, rule 7). In the transaction that
 * made the entry, the rental locked.
 */
export async function linkHandRecord(
  tx: AnyTransaction,
  actor: ActingUser,
  record: { rentalId: string; paymentId: string } & (
    { ledgerLineId: string } | { bondMovementId: string }
  ),
): Promise<void> {
  await tx.insert(paymentChecks).values({
    operatorId: actor.operatorId,
    checkedByUserId: actor.userId,
    ...record,
  });
  const { rentalId: _rentalId, paymentId, ...entry } = record;
  await recordUserChange(tx, actor, {
    entityType: ACTIVITY_ENTITY_TYPES.payment,
    entityId: paymentId,
    action: ACTIVITY_ACTIONS.recordedByHand,
    valuesAfter: entry,
  });
}
