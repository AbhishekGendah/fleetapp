import {
  BUILT_IN_CHARGE_TYPES,
  DEFAULT_GST_TREATMENT,
  GST_TREATMENTS,
  LEDGER_LINE_KINDS,
} from "@fleetapp/core";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  foreignKey,
  type ForeignKeyBuilder,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { paymentMethodEnum } from "./enums";
import { primaryKeyColumn, timestampColumns } from "./columns";
import { damageRecords } from "./damage";
import { operatorIdColumn } from "./operators";
import { rentalLink } from "./rentals";
import { users } from "./users";

export const builtInChargeTypeEnum = pgEnum("built_in_charge_type", BUILT_IN_CHARGE_TYPES);
export const gstTreatmentEnum = pgEnum("gst_treatment", GST_TREATMENTS);
export const ledgerLineKindEnum = pgEnum("ledger_line_kind", LEDGER_LINE_KINDS);

/**
 * What a charge is for, with its GST treatment (rule 9): the built-in types
 * every business has (one row each, made when first needed) and the
 * business's own. A change of treatment applies to new lines only, as each
 * line stores its own GST. Archived, never deleted (rule 13).
 */
export const chargeTypes = pgTable(
  "charge_types",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    /** Set for a built-in type; its name comes from the app. */
    builtIn: builtInChargeTypeEnum("built_in"),
    /** The business's own type's name; none for a built-in one. */
    name: text("name"),
    gstTreatment: gstTreatmentEnum("gst_treatment").notNull().default(DEFAULT_GST_TREATMENT),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    ...timestampColumns,
  },
  (table) => [
    unique("charge_types_id_operator_unique").on(table.id, table.operatorId),
    uniqueIndex("charge_types_one_built_in")
      .on(table.operatorId, table.builtIn)
      .where(sql`${table.builtIn} is not null`),
    check(
      "charge_types_named",
      sql`(${table.builtIn} is null) = (${table.name} is not null and length(trim(${table.name})) > 0)`,
    ),
  ],
);

/**
 * One line on a Renter's ledger (docs/design/06), tied to one of their
 * rentals. Only ever added (rule 11): the database refuses any change or
 * removal, and a correction is a reversal of exactly one line. The balance
 * is always the sum of the lines, never stored. Amounts and GST are
 * positive cents; the kind says which way the line moves the balance.
 */
export const ledgerLines = pgTable(
  "ledger_lines",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    kind: ledgerLineKindEnum("kind").notNull(),
    /** What a charge or credit is for. */
    chargeTypeId: uuid("charge_type_id"),
    amountCents: integer("amount_cents").notNull(),
    /** Worked out when the line is added and stored for good (rule 9). */
    gstCents: integer("gst_cents").notNull(),
    description: text("description").notNull(),
    /** The day it counts from, on the Operator's calendar. */
    effectiveOn: date("effective_on").notNull(),
    /** For rent and its credit: the days it covers, from the first to the day after the last. */
    periodStart: date("period_start"),
    periodEnd: date("period_end"),
    /** For block rent: the exact span it covers, from the first block's start to the last's end. */
    periodStartsAt: timestamp("period_starts_at", { withTimezone: true }),
    periodEndsAt: timestamp("period_ends_at", { withTimezone: true }),
    /** A correction to a block period already charged (a return, re-pricing or waiver). */
    isCorrection: boolean("is_correction").notNull().default(false),
    /** How a payment or refund moved (a type, never its details; rule 16). */
    method: paymentMethodEnum("method"),
    /** A bank transfer's reference or a receipt number, in capitals. */
    reference: text("reference"),
    /** The line a reversal undoes. */
    reversesId: uuid("reverses_id"),
    /** The damage a charge recovers. */
    damageRecordId: uuid("damage_record_id"),
    /** Who added it; none when the system did (the daily rent job). */
    createdByUserId: uuid("created_by_user_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    rentalLink("ledger_lines", table),
    unique("ledger_lines_id_rental_unique").on(table.id, table.operatorId, table.rentalId),
    foreignKey({
      name: "ledger_lines_charge_type_fk",
      columns: [table.chargeTypeId, table.operatorId],
      foreignColumns: [chargeTypes.id, chargeTypes.operatorId],
    }),
    // A reversal undoes a line of the same rental (and Operator), and each line only once.
    foreignKey({
      name: "ledger_lines_reverses_fk",
      columns: [table.reversesId, table.operatorId, table.rentalId],
      foreignColumns: [table.id, table.operatorId, table.rentalId],
    }),
    unique("ledger_lines_reversed_once").on(table.reversesId),
    foreignKey({
      name: "ledger_lines_damage_fk",
      columns: [table.damageRecordId, table.operatorId],
      foreignColumns: [damageRecords.id, damageRecords.operatorId],
    }),
    index("ledger_lines_rental_idx").on(table.operatorId, table.rentalId),
    // The daily job charging a period twice is refused here (rule 20), and so is a second
    // credit for the same period.
    uniqueIndex("ledger_lines_one_rent_per_period")
      .on(table.operatorId, table.rentalId, table.periodStart)
      .where(sql`${table.kind} = 'charge' and ${table.periodStart} is not null`),
    uniqueIndex("ledger_lines_one_credit_per_period")
      .on(table.operatorId, table.rentalId, table.periodStart)
      .where(sql`${table.kind} = 'credit' and ${table.periodStart} is not null`),
    // One original charge per block period; corrections to it are separate lines (rule 11).
    uniqueIndex("ledger_lines_one_block_rent_per_period")
      .on(table.operatorId, table.rentalId, table.periodStartsAt)
      .where(
        sql`${table.kind} = 'charge' and not ${table.isCorrection} and ${table.periodStartsAt} is not null`,
      ),
    check("ledger_lines_amount", sql`${table.amountCents} > 0`),
    check(
      "ledger_lines_gst",
      sql`${table.gstCents} >= 0 and ${table.gstCents} <= ${table.amountCents}`,
    ),
    check("ledger_lines_description", sql`length(trim(${table.description})) > 0`),
    check(
      "ledger_lines_reversal",
      sql`(${table.kind} = 'reversal') = (${table.reversesId} is not null)`,
    ),
    check(
      "ledger_lines_method",
      sql`(${table.kind} in ('payment', 'refund')) = (${table.method} is not null)`,
    ),
    check(
      "ledger_lines_charge_type",
      sql`(${table.kind} in ('charge', 'credit')) = (${table.chargeTypeId} is not null)`,
    ),
    check(
      "ledger_lines_block_period",
      sql`(${table.periodStartsAt} is null) = (${table.periodEndsAt} is null)
        and (${table.periodStartsAt} is null or (${table.kind} in ('charge', 'credit')
          and ${table.periodStart} is null and ${table.periodEndsAt} > ${table.periodStartsAt}))
        and (not ${table.isCorrection} or ${table.periodStartsAt} is not null)`,
    ),
    check(
      "ledger_lines_period",
      sql`(${table.periodStart} is null) = (${table.periodEnd} is null)
        and (${table.periodStart} is null or (${table.kind} in ('charge', 'credit')
          and ${table.periodEnd} > ${table.periodStart}))`,
    ),
  ],
);

/** A link from one of a row's columns to a ledger line of the same rental (and business). */
export function ledgerLineLink(
  constraintName: string,
  lineId: AnyPgColumn,
  table: { operatorId: AnyPgColumn; rentalId: AnyPgColumn },
): ForeignKeyBuilder {
  return foreignKey({
    name: constraintName,
    columns: [lineId, table.operatorId, table.rentalId],
    foreignColumns: [ledgerLines.id, ledgerLines.operatorId, ledgerLines.rentalId],
  });
}

/**
 * What a payment entered by hand was for
 * (docs/plans/hand-payment-names-its-charge.md): one row per line it paid
 * of those the business ticked on "Record a payment", with how much of the
 * payment was counted against that line when it was saved. That much of the
 * payment's money pays that line; the rest, and a payment with no rows,
 * pays the oldest charge first. The amount is worked out once, under the
 * rental's lock, from the list the business ticked, so what a payment paid
 * never shifts afterwards (Abhi, 12 Dec 2026). The ledger stays the record
 * of the money itself (rule 11); a payment's parts never add up to more
 * than it. Added to, never changed, so the receipt that says what a
 * payment was for stays true (rule 12).
 */
export const handPaymentNamedLines = pgTable(
  "hand_payment_named_lines",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    /** The payment a person entered. */
    paymentLineId: uuid("payment_line_id").notNull(),
    /** A line it was for: a charge, or money handed back that is owed again. */
    namedLineId: uuid("named_line_id").notNull(),
    /** How much of the payment was counted against that line, in cents (rule 9). */
    amountCents: integer("amount_cents").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    rentalLink("hand_payment_named_lines", table),
    ledgerLineLink("hand_payment_named_lines_payment_line_fk", table.paymentLineId, table),
    ledgerLineLink("hand_payment_named_lines_named_line_fk", table.namedLineId, table),
    unique("hand_payment_named_lines_once").on(table.paymentLineId, table.namedLineId),
    check("hand_payment_named_lines_amount", sql`${table.amountCents} > 0`),
    index("hand_payment_named_lines_rental_idx").on(table.operatorId, table.rentalId),
  ],
);
