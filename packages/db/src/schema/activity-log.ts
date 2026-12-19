import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { primaryKeyColumn } from "./columns";
import { actorTypeEnum } from "./enums";
import { operatorIdColumn } from "./operators";

/**
 * Append-only record of every create, update, archive and privileged read.
 * See rule 19 in CLAUDE.md.
 *
 * Deliberately has no `updated_at` or `archived_at`: a row here is never
 * changed. Updates and deletes are blocked by a database trigger as well as by
 * withheld grants, so even a mistake in application code cannot rewrite
 * history.
 *
 * `entityType` and `entityId` are a loose reference rather than a foreign key.
 * A log row must outlive the record it describes, and a foreign key would
 * either block archival or cascade the history away.
 */
export const activityLog = pgTable(
  "activity_log",
  {
    ...primaryKeyColumn,
    ...operatorIdColumn,

    actorType: actorTypeEnum("actor_type").notNull(),

    /** Null for `system` actions, which have no acting person. */
    actorId: uuid("actor_id"),

    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id").notNull(),
    action: text("action").notNull(),

    /** Field values before and after the change. Null on create and on reads. */
    valuesBefore: jsonb("values_before"),
    valuesAfter: jsonb("values_after"),

    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // Backs the history tab on each record: one entity's log, newest first.
    index("activity_log_entity_idx").on(
      table.operatorId,
      table.entityType,
      table.entityId,
      table.occurredAt.desc(),
    ),
    index("activity_log_operator_occurred_at_idx").on(table.operatorId, table.occurredAt.desc()),
  ],
);

/** What a log line is about. No free text at call sites. */
export const ACTIVITY_ENTITY_TYPES = {
  operator: "operator",
  user: "user",
  operatorInvite: "operator_invite",
  operatorSettings: "operator_settings",
  file: "file",
  vehicle: "vehicle",
  odometerReading: "odometer_reading",
  vehicleRegistration: "vehicle_registration",
  insurancePolicy: "insurance_policy",
  vehiclePurchase: "vehicle_purchase",
  vehicleSale: "vehicle_sale",
  vehicleCost: "vehicle_cost",
  renter: "renter",
  renterNote: "renter_note",
  renterLink: "renter_link",
  /** A person driving for a business Renter: added, then removed (never deleted). */
  organisationDriver: "organisation_driver",
  rental: "rental",
  contractTemplate: "contract_template",
  issuedDocument: "issued_document",
  bondMovement: "bond_movement",
  inspection: "inspection",
  damageMark: "damage_mark",
  damageRecord: "damage_record",
  insuranceClaim: "insurance_claim",
  rentalChange: "rental_change",
  carSwap: "car_swap",
  /** A business's driver changed while its car is out (rule 15). */
  driverChange: "driver_change",
  /** Who had the car, and when: what fines are matched to (rule 15, review A6-12). */
  possession: "possession",
  /** A car kept for a rental's time, so it can't be booked twice (rule 18). */
  carHold: "car_hold",
  chargeType: "charge_type",
  ledgerLine: "ledger_line",
  billingDocument: "billing_document",
  documentNumbering: "document_numbering",
  stripeAccount: "stripe_account",
  paymentMandate: "payment_mandate",
  payment: "payment",
  /** How a one-off charge is collected when the Renter pays by direct debit. */
  debitPlan: "debit_plan",
  /** The Renter as a customer on the business's own Stripe account (review KL-7). */
  stripeCustomer: "stripe_customer",
  /** A failed payment to tell the business or the Renter about (slice 6 step 6b). Never the address or the text. */
  failureNotice: "failure_notice",
  /** A direct debit the Renter or their bank ended, to tell the business or the Renter about. */
  mandateEndNotice: "mandate_end_notice",
  /** A second try or a re-send the app booked after a failed debit (slice 6 step 6c). */
  debitRetry: "debit_retry",
} as const;

/** What happened to it. No free text at call sites. */
export const ACTIVITY_ACTIONS = {
  created: "created",
  started: "started",
  ended: "ended",
  released: "released",
  sent: "sent",
  revoked: "revoked",
  suspended: "suspended",
  reactivated: "reactivated",
  accepted: "accepted",
  signedIn: "signed_in",
  signInFailed: "sign_in_failed",
  lockedOut: "locked_out",
  /** A wrong authenticator or recovery code at sign-in. */
  twoFactorFailed: "two_factor_failed",
  twoFactorEnrolled: "two_factor_enrolled",
  passwordReset: "password_reset",
  updated: "updated",
  uploaded: "uploaded",
  viewed: "viewed",
  refused: "refused",
  deleted: "deleted",
  purged: "purged",
  archived: "archived",
  restored: "restored",
  statusChanged: "status_changed",
  withdrawn: "withdrawn",
  vehicleAdded: "vehicle_added",
  vehicleRemoved: "vehicle_removed",
  cancelled: "cancelled",
  /** A list of personal information downloaded (CSV or Excel). */
  exported: "exported",
  /** Everything held about one person downloaded, e.g. for a Renter who asked (APP 12). */
  exportedAll: "exported_all",
  /** A Renter sent to Stripe's own page, to set up a direct debit or pay. */
  checkoutStarted: "checkout_started",
  /** A bond page closed unheard: the business's Stripe account was disconnected first. */
  checkoutCutOff: "checkout_cut_off",
  /** A rental's automatic debits paused, or resumed (docs/plans/phase-4-slice-5.md). */
  debitsPaused: "debits_paused",
  debitsResumed: "debits_resumed",
  /**
   * A part of a debit left out for good when its turn came: nothing was left
   * to take for its charge (docs/plans/money-fixes-before-slice-6.md, part 1).
   */
  leftOutOfDebit: "left_out_of_debit",
  /**
   * A one-off charge's invoice emailed with its debit stated: its notice date
   * set (docs/plans/one-off-charge-notice.md).
   */
  noticeGiven: "notice_given",
  /**
   * A failed payment the business recorded by hand, or said it had checked
   * in Stripe (docs/plans/phase-4-slice-6.md, step 6b part 2).
   */
  recordedByHand: "recorded_by_hand",
  markedChecked: "marked_checked",
  /** A one-time code emailed for a Renter link. */
  codeSent: "code_sent",
  /** A right code typed on a phone the link had not seen, which is now remembered. */
  phoneVerified: "phone_verified",
  /** Too many wrong codes: the link is shut. */
  locked: "locked",
  /** A Renter sent their details through a link, for the Operator to review. */
  submitted: "submitted",
  /** The Operator approved what the Renter sent: copied onto the record. */
  approved: "approved",
  /** The Operator sent what the Renter sent back, with a note, to be corrected. */
  sentBack: "sent_back",
  /** What a Renter sent, removed by the daily clean-up 30 days after its link ended. */
  submissionRemoved: "submission_removed",
  /** A Renter signed through their link: the contract was issued. */
  signed: "signed",
  /** Taken off a list it was on, its history kept: a driver from a business. */
  removed: "removed",
} as const;

export type ActivityEntityType = (typeof ACTIVITY_ENTITY_TYPES)[keyof typeof ACTIVITY_ENTITY_TYPES];
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[keyof typeof ACTIVITY_ACTIONS];
