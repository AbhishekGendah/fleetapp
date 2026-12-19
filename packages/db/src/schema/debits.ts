import {
  DEBIT_COLLECTION_PLANS,
  DEBIT_LEFT_OUT_REASONS,
  DEBIT_RETRY_KINDS,
  DEBIT_RETRY_REASONS,
  DEBIT_RETRY_STATES,
  DEBIT_TRY_KINDS,
  MAXIMUM_SPLIT_WEEKS,
  MINIMUM_SPLIT_WEEKS,
  PAYMENT_LINE_REASONS,
} from "@fleetapp/core";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  date,
  foreignKey,
  type ForeignKeyBuilder,
  index,
  integer,
  pgEnum,
  pgTable,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { primaryKeyColumn, timestampColumns } from "./columns";
import { issuedDocuments } from "./contracts";
import { ledgerLineLink } from "./ledger";
import { operatorIdColumn } from "./operators";
import { payments } from "./payments";
import { rentalLink } from "./rentals";
import { users } from "./users";

export const debitCollectionPlanEnum = pgEnum("debit_collection_plan", DEBIT_COLLECTION_PLANS);
export const paymentLineReasonEnum = pgEnum("payment_line_reason", PAYMENT_LINE_REASONS);
export const debitLeftOutReasonEnum = pgEnum("debit_left_out_reason", DEBIT_LEFT_OUT_REASONS);
export const debitTryKindEnum = pgEnum("debit_try_kind", DEBIT_TRY_KINDS);
export const debitRetryKindEnum = pgEnum("debit_retry_kind", DEBIT_RETRY_KINDS);
export const debitRetryStateEnum = pgEnum("debit_retry_state", DEBIT_RETRY_STATES);
export const debitRetryReasonEnum = pgEnum("debit_retry_reason", DEBIT_RETRY_REASONS);

/** A link from a row to its ledger line, of the same rental (and business). */
function ownLedgerLineLink(
  name: string,
  table: { ledgerLineId: AnyPgColumn; operatorId: AnyPgColumn; rentalId: AnyPgColumn },
): ForeignKeyBuilder {
  return ledgerLineLink(`${name}_ledger_line_fk`, table.ledgerLineId, table);
}

/** A link from a row to a payment of the same rental (and business). */
function paymentLink(
  name: string,
  table: { paymentId: AnyPgColumn; operatorId: AnyPgColumn; rentalId: AnyPgColumn },
) {
  return foreignKey({
    name: `${name}_payment_fk`,
    columns: [table.paymentId, table.operatorId, table.rentalId],
    foreignColumns: [payments.id, payments.operatorId, payments.rentalId],
  });
}

/**
 * How a one-off charge is collected when the Renter pays by direct debit
 * (docs/plans/phase-4-slice-5.md): invoice only (the default), with the
 * next weekly debit, on its own now, or split over 2 to 12 weekly debits.
 * One per charge; the database refuses a change once any part is in a debit,
 * and a debit of any part outside its current notice's window.
 */
export const debitPlans = pgTable(
  "debit_plans",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    ledgerLineId: uuid("ledger_line_id").notNull().unique(),
    plan: debitCollectionPlanEnum("plan").notNull(),
    /** For a split: how many weekly debits. */
    weeks: integer("weeks"),
    chosenByUserId: uuid("chosen_by_user_id").references(() => users.id),
    /**
     * The notice the Renter was last emailed for exactly this plan (its date
     * and how it is taken; docs/plans/one-off-charge-notice.md). None until
     * then, and a plan with none is never debited. The database voids it on
     * any change of plan or weeks (migration 0064); a new email gives a new one.
     */
    noticeId: uuid("notice_id"),
    /**
     * Emails the nightly notice run sent for this plan since its last change,
     * its last notice or the business's last Email again: the run stops at
     * AUTOMATIC_NOTICE_LIMIT and the charge asks the business instead.
     */
    automaticNoticeCount: integer("automatic_notice_count").notNull().default(0),
    ...timestampColumns,
  },
  // Typed by hand: the plan and its notices link to each other.
  (table): PgTableExtraConfigValue[] => [
    unique("debit_plans_id_operator_unique").on(table.id, table.operatorId),
    foreignKey({
      name: "debit_plans_notice_fk",
      columns: [table.noticeId, table.operatorId, table.id],
      foreignColumns: [debitNotices.id, debitNotices.operatorId, debitNotices.debitPlanId],
    }),
    rentalLink("debit_plans", table),
    ownLedgerLineLink("debit_plans", table),
    index("debit_plans_rental_idx").on(table.operatorId, table.rentalId),
    check("debit_plans_automatic_notices", sql`${table.automaticNoticeCount} >= 0`),
    check(
      "debit_plans_weeks",
      sql`(${table.plan} = 'split') = (${table.weeks} is not null)
        and (${table.weeks} is null or ${table.weeks} between ${sql.raw(String(MINIMUM_SPLIT_WEEKS))} and ${sql.raw(String(MAXIMUM_SPLIT_WEEKS))})`,
    ),
  ],
);

/**
 * Each notice of a one-off charge's debit the Renter was emailed
 * (docs/plans/one-off-charge-notice.md, review fixes 13 Nov 2026): the plan
 * and weeks it stated, its first debit day, and how many parts were already
 * debited then. Added to, never changed: a plan points at its current one,
 * and a change of plan or a lapse needs a new one.
 */
export const debitNotices = pgTable(
  "debit_notices",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    debitPlanId: uuid("debit_plan_id").notNull(),
    plan: debitCollectionPlanEnum("plan").notNull(),
    weeks: integer("weeks"),
    noticeDate: date("notice_date").notNull(),
    partsBefore: integer("parts_before").notNull(),
    /** When the email stating it was sent: its notice days count from that day. */
    emailedAt: timestamp("emailed_at", { withTimezone: true }).notNull(),
    /** The invoice whose email stated it. */
    issuedDocumentId: uuid("issued_document_id").notNull(),
    /** Who pressed Email again; none when the app emailed it itself. */
    givenByUserId: uuid("given_by_user_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table): PgTableExtraConfigValue[] => [
    rentalLink("debit_notices", table),
    foreignKey({
      name: "debit_notices_plan_fk",
      columns: [table.debitPlanId, table.operatorId],
      foreignColumns: [debitPlans.id, debitPlans.operatorId],
    }),
    foreignKey({
      name: "debit_notices_document_fk",
      columns: [table.issuedDocumentId, table.operatorId],
      foreignColumns: [issuedDocuments.id, issuedDocuments.operatorId],
    }),
    unique("debit_notices_id_plan_unique").on(table.id, table.operatorId, table.debitPlanId),
    index("debit_notices_plan_idx").on(table.operatorId, table.debitPlanId),
    check("debit_notices_parts_before", sql`${table.partsBefore} >= 0`),
    check(
      "debit_notices_plan",
      sql`${table.plan} <> 'not_debited' and (${table.plan} = 'split') = (${table.weeks} is not null)`,
    ),
  ],
);

/**
 * What each debit takes, part by part: a rent week's charge, or a one-off
 * charge (or one instalment of a split), at the amount asked for it. A part
 * is dealt with once, whatever happens to it: in one debit, or, when its
 * turn came and nothing was left to take for it, left out for good (no
 * debit, nothing taken, and why), so a charge added later is never
 * collected under its name (docs/plans/money-fixes-before-slice-6.md,
 * part 1). Added to, never changed.
 *
 * A part can be tried again (docs/plans/phase-4-slice-6.md, step 6a): each
 * try is its own row, numbered from 1, of a kind. At most one first try,
 * one re-send and one second try per part, any number asked by the
 * business, and a new try only once every earlier one has ended (the
 * part's check, migration 0072). How many parts are dealt with counts
 * parts, never rows.
 */
export const debitItems = pgTable(
  "debit_items",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    /** The debit the part is in; none for a part left out. */
    paymentId: uuid("payment_id"),
    ledgerLineId: uuid("ledger_line_id").notNull(),
    /** 1 for rent and a whole charge; 1 to N for a split's instalments. */
    instalment: integer("instalment").notNull(),
    /** What the debit asks for this part; nothing for a part left out. */
    amountCents: integer("amount_cents").notNull(),
    /** Why a part left out was: only for one with no debit. */
    leftOutReason: debitLeftOutReasonEnum("left_out_reason"),
    /** Which try at the part this is: 1 for its first. */
    tryNumber: integer("try_number").notNull().default(1),
    /** Why the try was made. */
    tryKind: debitTryKindEnum("try_kind").notNull().default("first"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    rentalLink("debit_items", table),
    paymentLink("debit_items", table),
    ownLedgerLineLink("debit_items", table),
    unique("debit_items_one_per_try").on(table.ledgerLineId, table.instalment, table.tryNumber),
    // The app's own tries: one first, one re-send, one second try. The business's have no limit.
    uniqueIndex("debit_items_one_try_of_a_kind")
      .on(table.ledgerLineId, table.instalment, table.tryKind)
      .where(sql`${table.tryKind} <> 'by_business'`),
    index("debit_items_payment_idx").on(table.operatorId, table.paymentId),
    check("debit_items_instalment", sql`${table.instalment} >= 1`),
    check(
      "debit_items_try",
      sql`(${table.tryKind} = 'first' and ${table.tryNumber} = 1)
        or (${table.tryKind} in ('resend', 'second_try') and ${table.tryNumber} > 1)
        or (${table.tryKind} = 'by_business' and ${table.tryNumber} >= 1)`,
    ),
    check(
      "debit_items_amount",
      sql`(${table.paymentId} is null and ${table.amountCents} = 0 and ${table.leftOutReason} is not null)
        or (${table.paymentId} is not null and ${table.amountCents} > 0 and ${table.leftOutReason} is null)`,
    ),
  ],
);

/**
 * Which ledger line came from which Stripe payment, and why: the payment
 * cleared, a refund, a refund that failed, or a dispute lost or won. Keeps
 * Stripe's IDs off the ledger. Each once (rule 20); added to, never changed.
 */
export const paymentLedgerLines = pgTable(
  "payment_ledger_lines",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    ledgerLineId: uuid("ledger_line_id").notNull().unique(),
    reason: paymentLineReasonEnum("reason").notNull(),
    /** Stripe's refund or dispute ID; none for the payment clearing. */
    stripeObjectId: text("stripe_object_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    rentalLink("payment_ledger_lines", table),
    paymentLink("payment_ledger_lines", table),
    ownLedgerLineLink("payment_ledger_lines", table),
    uniqueIndex("payment_ledger_lines_one_settled")
      .on(table.paymentId)
      .where(sql`${table.reason} = 'settled'`),
    unique("payment_ledger_lines_once_per_object").on(table.stripeObjectId, table.reason),
    index("payment_ledger_lines_payment_idx").on(table.operatorId, table.paymentId),
    check(
      "payment_ledger_lines_object",
      sql`(${table.reason} = 'settled') = (${table.stripeObjectId} is null)
        and (${table.stripeObjectId} is null or ${table.stripeObjectId} ~ '^[a-z]+_[A-Za-z0-9]+$')`,
    ),
  ],
);

/**
 * A try the app booked after a failed debit
 * (docs/plans/phase-4-slice-6c.md): one second try after the Renter's bank
 * did not pay, or one re-send of a debit that never reached Stripe. Written
 * in the same step that records the failure, so the day is known at once;
 * made by the nightly run on the first night on or after its day, and
 * never later than 7 days after it. One per failed debit and kind for
 * good. Once it is no longer booked it never changes (the row's check,
 * migration 0075). Kept with the ledger for 7 years.
 */
export const debitRetries = pgTable(
  "debit_retries",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    /** The failed debit it tries again. */
    paymentId: uuid("payment_id").notNull(),
    kind: debitRetryKindEnum("kind").notNull(),
    /** Its day, on the business's own calendar: made on the first night on or after it. */
    dueOn: date("due_on").notNull(),
    state: debitRetryStateEnum("state").notNull().default("booked"),
    /** Why it lapsed or was stopped; none otherwise. */
    reason: debitRetryReasonEnum("reason"),
    /** The debit it made; none unless it was made. */
    madePaymentId: uuid("made_payment_id").unique("debit_retries_made_once"),
    /**
     * When the Renter was emailed its day. A one-off charge is part of a
     * second try only if this was at least its notice days before the day.
     */
    renterToldAt: timestamp("renter_told_at", { withTimezone: true }),
    /** When it was made or ended; none while booked. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    ...timestampColumns,
  },
  (table) => [
    rentalLink("debit_retries", table),
    paymentLink("debit_retries", table),
    foreignKey({
      name: "debit_retries_made_payment_fk",
      columns: [table.madePaymentId, table.operatorId, table.rentalId],
      foreignColumns: [payments.id, payments.operatorId, payments.rentalId],
    }),
    // Per business, so one business can never learn from a clash that another's row exists.
    unique("debit_retries_one_per_kind").on(table.operatorId, table.paymentId, table.kind),
    index("debit_retries_rental_idx").on(table.operatorId, table.rentalId),
    // What the nightly run has to look at.
    index("debit_retries_booked_idx")
      .on(table.operatorId, table.dueOn)
      .where(sql`${table.state} = 'booked'`),
    check(
      "debit_retries_state",
      sql`(${table.state} = 'made') = (${table.madePaymentId} is not null)
        and (${table.state} in ('lapsed', 'stopped')) = (${table.reason} is not null)
        and (${table.state} = 'booked') = (${table.endedAt} is null)`,
    ),
    check(
      "debit_retries_made_payment",
      sql`${table.madePaymentId} is null or ${table.madePaymentId} <> ${table.paymentId}`,
    ),
    // Only a second try's day is told to the Renter: a re-send is ours.
    check(
      "debit_retries_renter_told",
      sql`${table.renterToldAt} is null or ${table.kind} = 'second_try'`,
    ),
  ],
);
