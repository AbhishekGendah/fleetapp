import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  pgTable,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { bondMovements } from "./bonds";
import { primaryKeyColumn } from "./columns";
import { ledgerLineLink } from "./ledger";
import { operatorIdColumn } from "./operators";
import { payments, stripeCheckouts } from "./payments";
import { rentalLink } from "./rentals";
import { users } from "./users";

/**
 * What a person at the business said of a payment through Stripe that
 * failed, or of a Stripe page cut off, once they had looked into it
 * (docs/plans/phase-4-slice-6.md, step 6b part 2). Either a plain
 * "Checked" (nothing more to do about it), or the entry they made by hand
 * for it: the ledger line of a debit recorded as paid, or the bond entry
 * of a bond payment. Added to, never changed (rule 11's spirit: the hand
 * entry is corrected by its own reversal, and a reversed entry no longer
 * stands for the payment). Who and when are kept; nothing else.
 */
export const paymentChecks = pgTable(
  "payment_checks",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    /** The failed payment looked into; none for a Stripe page. */
    paymentId: uuid("payment_id"),
    /** The Stripe page cut off, with no payment known for it; none for a payment. */
    checkoutId: uuid("checkout_id"),
    /** The payment line entered by hand for a debit; none for a plain "Checked". */
    ledgerLineId: uuid("ledger_line_id"),
    /** The bond entry made by hand for a bond payment; none for a plain "Checked". */
    bondMovementId: uuid("bond_movement_id"),
    checkedByUserId: uuid("checked_by_user_id")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    rentalLink("payment_checks", table),
    foreignKey({
      name: "payment_checks_payment_fk",
      columns: [table.paymentId, table.operatorId, table.rentalId],
      foreignColumns: [payments.id, payments.operatorId, payments.rentalId],
    }),
    foreignKey({
      name: "payment_checks_checkout_fk",
      columns: [table.checkoutId, table.operatorId, table.rentalId],
      foreignColumns: [stripeCheckouts.id, stripeCheckouts.operatorId, stripeCheckouts.rentalId],
    }),
    ledgerLineLink("payment_checks_ledger_line_fk", table.ledgerLineId, table),
    foreignKey({
      name: "payment_checks_bond_movement_fk",
      columns: [table.bondMovementId, table.operatorId, table.rentalId],
      foreignColumns: [bondMovements.id, bondMovements.operatorId, bondMovements.rentalId],
    }),
    check(
      "payment_checks_one_subject",
      sql`(${table.paymentId} is null) <> (${table.checkoutId} is null)`,
    ),
    // An entry by hand stands for a payment, never for a page: nobody is known to have paid on a page.
    check(
      "payment_checks_one_entry",
      sql`(${table.ledgerLineId} is null or ${table.bondMovementId} is null)
        and (${table.paymentId} is not null
          or (${table.ledgerLineId} is null and ${table.bondMovementId} is null))`,
    ),
    // A plain "Checked" is said once of each payment and page.
    uniqueIndex("payment_checks_checked_once_per_payment")
      .on(table.paymentId)
      .where(sql`${table.ledgerLineId} is null and ${table.bondMovementId} is null`),
    uniqueIndex("payment_checks_checked_once_per_checkout").on(table.checkoutId),
    // An entry by hand stands for one payment.
    unique("payment_checks_ledger_line_once").on(table.ledgerLineId),
    unique("payment_checks_bond_movement_once").on(table.bondMovementId),
    index("payment_checks_rental_idx").on(table.operatorId, table.rentalId),
  ],
);
