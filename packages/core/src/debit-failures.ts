import { PAYMENT_STATUS_LABELS, type PaymentStatus } from "./direct-debits";
import {
  DEBIT_CANCELLED_CODE,
  DEBIT_NOT_SENT_CODE,
  DEBIT_UNMATCHED_CODE,
  STRIPE_DISCONNECTED_CODE,
} from "./weekly-debits";

/**
 * Whose failure a failed debit is (docs/plans/phase-4-slice-6.md, "Whose
 * failure"; approved 13 Dec 2026). One table decides, from Stripe's own
 * code, who is told, whether the app may try again and whether a late fee
 * can follow, so a failure that is ours, the business's or unclear can
 * never email a Renter or cost them a fee. The codes are Stripe's for
 * Australian BECS direct debits, read first-hand on 13 Dec 2026
 * (docs/reviews/2026-12-slice-6-stress-test.md, C3).
 */

/**
 * How a failure arrived: Stripe refused the request when it was asked, the
 * bank reported it later, or it never left us (not sent, unmatched, the
 * Stripe account disconnected).
 */
export const DEBIT_FAILURE_SOURCES = ["stripe_refused", "bank", "ours"] as const;
export type DebitFailureSource = (typeof DEBIT_FAILURE_SOURCES)[number];

/**
 * The table's rows. Its last row ("Ours") is two groups here, because only
 * a debit never sent gets a re-send.
 */
export const DEBIT_FAILURE_GROUPS = [
  "renter_bank",
  "direct_debit_ended",
  "bank_details",
  "unclear",
  "stripe_limit",
  "never_sent",
  "needs_checking",
] as const;
export type DebitFailureGroup = (typeof DEBIT_FAILURE_GROUPS)[number];

/** What may follow a failure. The business is told of every failure, whatever its group. */
export interface DebitFailureRule {
  /** The Renter is emailed that the debit failed. */
  isRenterEmailed: boolean;
  /** The app's own next try: a second try at the Renter's bank, a re-send of one never sent, or none. */
  nextTry: "second_try" | "resend" | "none";
  /** A late fee can follow (only ever with the business's late fee switched on). */
  canLateFeeFollow: boolean;
  /** The failure ended the Renter's direct debit: a new one is needed before any debit. */
  hasDirectDebitEnded: boolean;
}

const RENTER_SIDE = { isRenterEmailed: true, canLateFeeFollow: true } as const;
const NOT_RENTER_SIDE = { isRenterEmailed: false, canLateFeeFollow: false } as const;

export const DEBIT_FAILURE_RULES: Readonly<Record<DebitFailureGroup, DebitFailureRule>> = {
  renter_bank: { ...RENTER_SIDE, nextTry: "second_try", hasDirectDebitEnded: false },
  direct_debit_ended: { ...RENTER_SIDE, nextTry: "none", hasDirectDebitEnded: true },
  bank_details: { ...RENTER_SIDE, nextTry: "none", hasDirectDebitEnded: false },
  unclear: { ...NOT_RENTER_SIDE, nextTry: "none", hasDirectDebitEnded: false },
  stripe_limit: { ...NOT_RENTER_SIDE, nextTry: "none", hasDirectDebitEnded: false },
  never_sent: { ...NOT_RENTER_SIDE, nextTry: "resend", hasDirectDebitEnded: false },
  needs_checking: { ...NOT_RENTER_SIDE, nextTry: "none", hasDirectDebitEnded: false },
};

/** A code's row: its group, and how it reads to the business and to the Renter it is about. */
interface DebitFailureRow {
  group: DebitFailureGroup;
  businessText: string;
  /** In the Renter's own copy of their records: never a code, never more than is known. */
  renterOutcome: { status: string; reason: string };
}

const FAILED_LABEL = PAYMENT_STATUS_LABELS.failed;
const NOT_CONFIRMED_LABEL = "Not confirmed";
/** Never "Failed" for a refusal on the business's side: that would say the Renter's bank refused it. */
const REFUSED_BEFORE_BANK = {
  status: "Not taken",
  reason: "It was refused before it reached your bank",
} as const;
const NO_REASON_TEXT = "The payment failed and no reason was given";

/**
 * Stripe's two codes for a debit refused over the business's own BECS limit
 * (its total for the week, and its most for one debit). The reminder in
 * Settings → Payments shows again after one.
 */
export const STRIPE_LIMIT_FAILURE_CODES = [
  "charge_exceeds_source_limit",
  "charge_exceeds_transaction_limit",
] as const;

/** Whether a failure code is Stripe refusing the business over its own limit, however it arrived. */
export function isStripeLimitFailure(code: string | null): boolean {
  return code !== null && (STRIPE_LIMIT_FAILURE_CODES as readonly string[]).includes(code);
}

/** Every code Stripe lists for a failed Australian BECS debit, and our own four. */
const DEBIT_FAILURE_ROWS: Readonly<Record<string, DebitFailureRow>> = {
  refer_to_customer: {
    group: "renter_bank",
    // Stripe gives both causes for this code and says no more; neither is said to be the likelier.
    businessText:
      "The Renter's bank did not pay it (for example not enough money, or the Renter stopped it)",
    renterOutcome: { status: FAILED_LABEL, reason: "Your bank did not pay it" },
  },
  debit_not_authorized: {
    group: "direct_debit_ended",
    businessText: "The Renter's bank says the debit was not authorised",
    renterOutcome: {
      status: FAILED_LABEL,
      reason: "Your bank said the debit was not authorised",
    },
  },
  account_closed: {
    group: "direct_debit_ended",
    businessText: "The bank account is closed",
    renterOutcome: { status: FAILED_LABEL, reason: "The bank account was closed" },
  },
  no_account: {
    group: "direct_debit_ended",
    businessText: "The bank account could not be found",
    renterOutcome: { status: FAILED_LABEL, reason: "The bank account could not be found" },
  },
  invalid_routing_number: {
    group: "bank_details",
    businessText: "The bank account's BSB is not right. The bank details need checking",
    renterOutcome: { status: FAILED_LABEL, reason: "The bank account's BSB was not right" },
  },
  recipient_deceased: {
    group: "unclear",
    businessText: "The bank says the account holder may have died",
    renterOutcome: { status: FAILED_LABEL, reason: "It was not paid" },
  },
  internal: {
    group: "unclear",
    businessText: NO_REASON_TEXT,
    renterOutcome: { status: FAILED_LABEL, reason: "It was not paid" },
  },
  charge_exceeds_source_limit: {
    group: "stripe_limit",
    businessText: "Over your Stripe direct-debit limit for the week. Ask Stripe to raise it",
    renterOutcome: REFUSED_BEFORE_BANK,
  },
  charge_exceeds_transaction_limit: {
    group: "stripe_limit",
    businessText: "Over your Stripe limit for a single direct debit. Ask Stripe to raise it",
    renterOutcome: REFUSED_BEFORE_BANK,
  },
  [DEBIT_NOT_SENT_CODE]: {
    group: "never_sent",
    businessText: "Not sent to Stripe",
    // Not "not taken": one found at Stripe after all is rare but possible (isNotSentButPaid).
    renterOutcome: { status: "Not sent", reason: "We have no record of it reaching the bank" },
  },
  [DEBIT_UNMATCHED_CODE]: {
    group: "needs_checking",
    businessText: "Needs checking in Stripe: it does not match our record",
    renterOutcome: {
      status: NOT_CONFIRMED_LABEL,
      reason: "It did not match our records, so it was never confirmed",
    },
  },
  [DEBIT_CANCELLED_CODE]: {
    group: "needs_checking",
    businessText: "Cancelled in Stripe, so nothing was taken",
    renterOutcome: { status: "Cancelled", reason: "It was cancelled, so nothing was taken" },
  },
  [STRIPE_DISCONNECTED_CODE]: {
    group: "needs_checking",
    businessText:
      "Stripe was disconnected before we heard back. Check it in your Stripe account; if it was paid, record it on the rental with 'Record this payment'",
    renterOutcome: {
      status: NOT_CONFIRMED_LABEL,
      reason: "The business's Stripe account was disconnected before we heard how it ended",
    },
  },
};

/** The codes with a row of their own (for the tests that every one has plain words). */
export const KNOWN_DEBIT_FAILURE_CODES: readonly string[] = Object.keys(DEBIT_FAILURE_ROWS);

/** A row of the table only: never a property every object has ("constructor"). */
function rowOf(code: string | null): DebitFailureRow | undefined {
  return code !== null && Object.hasOwn(DEBIT_FAILURE_ROWS, code)
    ? DEBIT_FAILURE_ROWS[code]
    : undefined;
}

/**
 * The group a failure code belongs to. No code, or one not in the table (a
 * code Stripe adds later), is the cautious row: the business is told and
 * nobody else, with no second try and no fee.
 */
export function debitFailureGroup(code: string | null): DebitFailureGroup {
  return rowOf(code)?.group ?? "unclear";
}

/** What may follow a failure with this code (`DEBIT_FAILURE_RULES`). */
export function debitFailureRule(code: string | null): DebitFailureRule {
  return DEBIT_FAILURE_RULES[debitFailureGroup(code)];
}

/** A code with no row, worded by how the failure arrived; how is not always known. */
const UNKNOWN_FAILURE_TEXTS: Readonly<Record<DebitFailureSource | "not_known", string>> = {
  stripe_refused: "Stripe did not accept the debit. Check it in your Stripe account",
  bank: "The bank did not pay it",
  ours: NO_REASON_TEXT,
  not_known: NO_REASON_TEXT,
};

/**
 * A failed payment's reason in plain words for the business, with nothing
 * about a direct debit: a bond is paid on Stripe's page, under none. A
 * code with no row is worded by how it arrived, so a refusal by Stripe
 * never reads as the Renter's bank not paying (money review A-03), and one
 * that arrived in a way that is not known says no more than that it failed.
 */
export function paymentFailureText(
  code: string | null,
  source: DebitFailureSource | null = null,
): string {
  return rowOf(code)?.businessText ?? UNKNOWN_FAILURE_TEXTS[source ?? "not_known"];
}

const DIRECT_DEBIT_ENDED_TEXT = "The direct debit has ended";

/**
 * A failed debit's reason in plain words for the business
 * (`paymentFailureText`), and that the Renter's direct debit ended with it
 * where the code says so.
 */
export function debitFailureText(
  code: string | null,
  source: DebitFailureSource | null = null,
): string {
  const reason = paymentFailureText(code, source);
  return debitFailureRule(code).hasDirectDebitEnded
    ? `${reason}. ${DIRECT_DEBIT_ENDED_TEXT}`
    : reason;
}

const RENTER_UNKNOWN_OUTCOME = { status: FAILED_LABEL, reason: "It was not paid" } as const;

/**
 * A payment's status and why it ended, as the Renter it is about reads
 * them in their own copy of what is held: always plain words, never
 * Stripe's code or ours. A reason of ours or the business's never reads as
 * "Failed", which would say their bank refused it (review B-1 of
 * docs/plans/bond-at-stripe-disconnect.md).
 */
export function renterPaymentOutcome(payment: {
  status: PaymentStatus;
  failureCode: string | null;
}): { status: string; reason: string | null } {
  if (payment.status !== "failed") {
    return { status: PAYMENT_STATUS_LABELS[payment.status], reason: null };
  }
  return rowOf(payment.failureCode)?.renterOutcome ?? RENTER_UNKNOWN_OUTCOME;
}

/** Stripe's codes are short, lower-case words joined by underscores; anything else is not a code. */
const FAILURE_CODE_SHAPE = /^[a-z0-9_]{1,64}$/;

/**
 * A failure code as it may be saved: the code only. Anything that is not
 * shaped like one (Stripe's free text, which could name a person or a
 * bank) is never kept, and the failure then reads as the cautious row.
 */
export function storableFailureCode(code: string | null): string | null {
  return code !== null && FAILURE_CODE_SHAPE.test(code) ? code : null;
}

/** The BECS-limit reminder shows again for this long after a debit was refused for the limit. */
export const OVER_LIMIT_REMINDER_DAYS = 30;
