import { NOTICE_READERS, NOTICE_STATES, RENTER_ONLY_NOTICE_STATES } from "@fleetapp/core";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

import { primaryKeyColumn, timestampColumns } from "./columns";
import { operatorIdColumn } from "./operators";
import { paymentMandates, payments } from "./payments";
import { rentalLink } from "./rentals";

export const noticeReaderEnum = pgEnum("notice_reader", NOTICE_READERS);
export const noticeStateEnum = pgEnum("notice_state", NOTICE_STATES);

/**
 * What every notice keeps (docs/plans/phase-4-slice-6.md, step 6b): who
 * it is for, where it stands, how often sending was tried, when it went and
 * in which wording. Never the address or the text (rule 7).
 */
const noticeColumns = {
  reader: noticeReaderEnum("reader").notNull(),
  state: noticeStateEnum("state").notNull().default("waiting"),
  /** Counted before each send, so a send cut off part way is still counted. */
  tries: integer("tries").notNull().default(0),
  lastTriedAt: timestamp("last_tried_at", { withTimezone: true }),
  /** Notices that went in one email share this time, to the millisecond. */
  sentAt: timestamp("sent_at", { withTimezone: true }),
  wordingVersion: integer("wording_version"),
} as const;

const RENTER_ONLY_STATES_SQL = sql.raw(
  RENTER_ONLY_NOTICE_STATES.map((state) => `'${state}'`).join(", "),
);

/** The rules every notice table shares: sent means a time and a wording, and only a Renter's can be held. */
function noticeChecks(
  name: string,
  table: {
    reader: AnyPgColumn;
    state: AnyPgColumn;
    tries: AnyPgColumn;
    sentAt: AnyPgColumn;
    wordingVersion: AnyPgColumn;
  },
) {
  return [
    check(
      `${name}_sent`,
      sql`(${table.state} = 'sent') = (${table.sentAt} is not null)
        and (${table.state} = 'sent') = (${table.wordingVersion} is not null)`,
    ),
    check(
      `${name}_reader_states`,
      sql`${table.reader} = 'renter' or ${table.state} not in (${RENTER_ONLY_STATES_SQL})`,
    ),
    check(`${name}_tries`, sql`${table.tries} >= 0`),
  ];
}

/**
 * A failed debit or bond payment to tell someone about: one row per
 * payment, reader and reason, written in the same step that records the
 * failure, so Stripe's message arriving twice adds nothing. The reason is
 * part of it because one debit can fail twice: marked "not sent" by us,
 * then found at Stripe after all and bounced by the bank, which is news
 * again. The follow-up job sends what is waiting. Kept with the ledger for
 * 7 years.
 */
export const debitFailureNotices = pgTable(
  "debit_failure_notices",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    rentalId: uuid("rental_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    /** The payment's failure code when this was written: the failure it tells; none for a reason not kept. */
    failureCode: text("failure_code"),
    ...noticeColumns,
    ...timestampColumns,
  },
  (table) => [
    foreignKey({
      name: "debit_failure_notices_payment_fk",
      columns: [table.paymentId, table.operatorId, table.rentalId],
      foreignColumns: [payments.id, payments.operatorId, payments.rentalId],
    }),
    rentalLink("debit_failure_notices", table),
    // Per business, so one business can never learn from a clash that another's row exists.
    unique("debit_failure_notices_one_per_reader")
      .on(table.operatorId, table.paymentId, table.reader, table.failureCode)
      .nullsNotDistinct(),
    // What a rental's Renter was told, in any state, for the rental's page.
    index("debit_failure_notices_rental_idx").on(table.operatorId, table.rentalId),
    index("debit_failure_notices_waiting_idx")
      .on(table.operatorId)
      .where(sql`${table.state} = 'waiting'`),
    // The emails a Renter has had, rental by rental, for the limits on how many.
    index("debit_failure_notices_rental_sent_idx")
      .on(table.operatorId, table.rentalId, table.sentAt)
      .where(sql`${table.reader} = 'renter' and ${table.state} = 'sent'`),
    ...noticeChecks("debit_failure_notices", table),
  ],
);

/**
 * A direct debit the Renter or their bank ended, to tell someone about: one
 * row per direct debit and reader. Written only while the Renter has a
 * rental out (named here), never for one the business replaced.
 */
export const mandateEndNotices = pgTable(
  "mandate_end_notices",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,
    renterId: uuid("renter_id").notNull(),
    rentalId: uuid("rental_id").notNull(),
    mandateId: uuid("mandate_id").notNull(),
    ...noticeColumns,
    ...timestampColumns,
  },
  (table) => [
    foreignKey({
      name: "mandate_end_notices_mandate_fk",
      columns: [table.mandateId, table.renterId, table.operatorId],
      foreignColumns: [paymentMandates.id, paymentMandates.renterId, paymentMandates.operatorId],
    }),
    rentalLink("mandate_end_notices", table),
    unique("mandate_end_notices_one_per_reader").on(
      table.operatorId,
      table.mandateId,
      table.reader,
    ),
    // What a Renter was told and when, for the rental's page and the limits.
    index("mandate_end_notices_renter_idx").on(table.operatorId, table.renterId),
    index("mandate_end_notices_waiting_idx")
      .on(table.operatorId)
      .where(sql`${table.state} = 'waiting'`),
    ...noticeChecks("mandate_end_notices", table),
  ],
);
