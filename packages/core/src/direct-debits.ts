import type { PaymentMethod } from "./bonds";
import { formatDateTimeInTimeZone } from "./format-date-time";
import { formatCents } from "./money";

/**
 * A Renter's direct debit and the payments they make through Stripe
 * (docs/plans/phase-4.md, slice 4). The Renter gives their bank or card
 * details on Stripe's own page, on the business's Stripe account; we keep
 * only Stripe's IDs and the method type (rules 7 and 16).
 */

/** The methods a Renter can authorise ongoing debits with: BECS now, PayTo later (rule 16). */
export const MANDATE_METHODS = ["becs_debit"] as const satisfies readonly PaymentMethod[];
export type MandateMethod = (typeof MANDATE_METHODS)[number];

/** Whether a method is a debit from a bank account, which clears or bounces days later (a card is refused at once). */
export function isBankDebitMethod(method: PaymentMethod): boolean {
  return MANDATE_METHODS.some((bankDebit) => bankDebit === method);
}

/** How a Renter pays through Stripe's page: by card, or a debit from their bank. */
export const STRIPE_PAYMENT_METHODS = [
  "card",
  "becs_debit",
] as const satisfies readonly PaymentMethod[];
export type StripePaymentMethod = (typeof STRIPE_PAYMENT_METHODS)[number];

/**
 * A direct debit authority (Stripe's mandate): waiting while Stripe or the
 * bank checks it, active once it can be debited, inactive once cancelled
 * (by the bank or the Renter) or replaced by a newer one.
 */
export const MANDATE_STATUSES = ["waiting", "active", "inactive"] as const;
export type MandateStatus = (typeof MANDATE_STATUSES)[number];

/** Why a direct debit stopped: the Renter's bank or Stripe ended it, or a newer one replaced it. */
export const MANDATE_END_REASONS = ["cancelled", "replaced"] as const;
export type MandateEndReason = (typeof MANDATE_END_REASONS)[number];

/** A payment through Stripe (docs/design/06). It counts only once succeeded (decision 2). */
export const PAYMENT_STATUSES = ["pending", "succeeded", "failed", "refunded"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/**
 * What a payment through Stripe is for: the bond on Stripe's page, a rent
 * week's debit under the Renter's direct debit, or a one-off charge debited
 * on its own (docs/plans/phase-4-slice-5.md).
 */
export const PAYMENT_PURPOSES = ["bond", "scheduled_debit", "one_off_debit"] as const;
export type PaymentPurpose = (typeof PAYMENT_PURPOSES)[number];

/** The purposes the app debits itself, under the Renter's direct debit. */
export const DEBIT_PURPOSES: ReadonlySet<PaymentPurpose> = new Set([
  "scheduled_debit",
  "one_off_debit",
]);

export const PAYMENT_PURPOSE_LABELS: Readonly<Record<PaymentPurpose, string>> = {
  bond: "Bond",
  scheduled_debit: "Weekly debit",
  one_off_debit: "One-off debit",
};

/** How a debit the app made after an earlier one failed is marked in a list. */
export const DEBIT_MADE_AS_LABELS = { second_try: "second try", resend: "sent again" } as const;

/**
 * What a debit is called in a list: what it is and, for a week's debit, the
 * week it is for on the business's own clock ("Weekly debit · week from …").
 * A week's debit that took no rent (it was already paid) says so, as
 * Stripe's description of it does, so it never reads as the week's rent;
 * a one-off debit is only ever one-off charges, so it is never marked.
 */
export function debitListTitle(
  debit: {
    purpose: PaymentPurpose;
    periodStartsAt: Date | null;
    isChargesOnly?: boolean;
    /** The try it was made as, when the app made it after an earlier debit failed. */
    madeAs?: keyof typeof DEBIT_MADE_AS_LABELS | null;
  },
  timeZone: string,
): string {
  const label = PAYMENT_PURPOSE_LABELS[debit.purpose];
  const week = debit.periodStartsAt
    ? [`week from ${formatDateTimeInTimeZone(debit.periodStartsAt, timeZone)}`]
    : [];
  const chargesOnly = debit.periodStartsAt && debit.isChargesOnly ? ["one-off charges only"] : [];
  const madeAs = debit.madeAs ? [DEBIT_MADE_AS_LABELS[debit.madeAs]] : [];
  return [label, ...week, ...chargesOnly, ...madeAs].join(" · ");
}

/** What a visit to Stripe's page is for, carried in the session's metadata. */
export const CHECKOUT_PURPOSES = ["direct_debit", "bond"] as const;
export type CheckoutPurpose = (typeof CHECKOUT_PURPOSES)[number];

/**
 * A visit to Stripe's page we opened: still open, finished by the Renter,
 * expired, or cut off: the business's Stripe account was disconnected
 * while it was open, or finished with no payment recorded yet, so we never
 * heard how it ended (docs/plans/bond-at-stripe-disconnect.md).
 */
export const CHECKOUT_STATUSES = ["open", "complete", "expired", "disconnected"] as const;
export type CheckoutStatus = (typeof CHECKOUT_STATUSES)[number];

/**
 * How long a Stripe page we open stays payable (Stripe allows 30 minutes
 * to 24 hours): long enough to finish, short enough that yesterday's page
 * can't be paid (review KS-1).
 */
export const CHECKOUT_LIFETIME_MS = 60 * 60 * 1000;

/** The rental's direct debit, as the Operator sees it. */
export const DIRECT_DEBIT_STATES = ["not_set_up", "waiting", "active", "cancelled"] as const;
export type DirectDebitState = (typeof DIRECT_DEBIT_STATES)[number];

export const DIRECT_DEBIT_STATE_LABELS: Readonly<Record<DirectDebitState, string>> = {
  not_set_up: "Not set up",
  waiting: "Waiting for Stripe",
  active: "Set up",
  cancelled: "Cancelled by the bank",
};

export const PAYMENT_STATUS_LABELS: Readonly<Record<PaymentStatus, string>> = {
  pending: "Waiting for the bank",
  succeeded: "Paid",
  failed: "Failed",
  refunded: "Refunded",
};

/**
 * The Renter's direct debit from all they have set up: one active wins;
 * otherwise one being checked; otherwise the last one was cancelled.
 */
export function directDebitState(
  mandates: readonly { status: MandateStatus; endReason: MandateEndReason | null }[],
): DirectDebitState {
  if (mandates.some((mandate) => mandate.status === "active")) {
    return "active";
  }
  if (mandates.some((mandate) => mandate.status === "waiting")) {
    return "waiting";
  }
  return mandates.some((mandate) => mandate.endReason === "cancelled") ? "cancelled" : "not_set_up";
}

/** Whether the Renter has a direct debit working, or a new one being checked: none needs asking for. */
export function isDirectDebitInHand(state: DirectDebitState): boolean {
  return state === "active" || state === "waiting";
}

/**
 * Whether the rental's rules want a working direct debit before the car is
 * handed over and there is none. Only once the business can take payments
 * by Stripe: a business on cash and transfers is never held up by it.
 */
export function isDirectDebitMissingForHandover(input: {
  isRequiredBeforeHandover: boolean;
  canTakeStripePayments: boolean;
  state: DirectDebitState;
}): boolean {
  return input.isRequiredBeforeHandover && input.canTakeStripePayments && input.state !== "active";
}

/** The bond the Renter can still be asked to pay: what is held and what is on its way both count. */
export function bondToCollectCents(input: {
  requiredCents: number;
  heldCents: number;
  pendingCents: number;
}): number {
  return Math.max(input.requiredCents - input.heldCents - input.pendingCents, 0);
}

/** How long a bank debit takes to clear (Stripe: BECS), for the words shown about one on its way. */
export const BANK_DEBIT_CLEARING_TEXT = "up to 3 business days";

/** Bond paid by bank debit still clearing, in words; empty when there is none (review A5-2). */
export function bondOnItsWayText(onItsWayCents: number): string {
  return onItsWayCents > 0
    ? `${formatCents(onItsWayCents)} is on its way by bank debit (it clears in ${BANK_DEBIT_CLEARING_TEXT}).`
    : "";
}

/**
 * How a bond payment closed because Stripe was disconnected reads in the
 * rental's list, in place of its status. What to do if it was paid depends
 * on the rental (record it, or refund it once the rental is closed), so the
 * Bond card says that, not this line.
 */
export const BOND_PAYMENT_DISCONNECTED_TEXT =
  "Stripe was disconnected before we heard back. Check it in your Stripe account";

/**
 * Bond that was being paid through Stripe when the business's Stripe
 * account was disconnected, so we never heard how it ended
 * (docs/plans/bond-at-stripe-disconnect.md).
 */
export interface BondUnconfirmed {
  /** All of it: bank debits closed unheard, and Stripe pages cut off. */
  unconfirmedCents: number;
  /** The part on Stripe pages cut off: there we don't know that anyone paid at all. */
  unconfirmedPageCents: number;
}

/** How much of it is a payment we know was made, and how much a page that may never have been paid. */
function unconfirmedSplit(unconfirmed: BondUnconfirmed): {
  paymentCents: number;
  pageCents: number;
} {
  const pageCents = Math.min(
    Math.max(unconfirmed.unconfirmedPageCents, 0),
    unconfirmed.unconfirmedCents,
  );
  return { paymentCents: unconfirmed.unconfirmedCents - pageCents, pageCents };
}

/** What is said of each part: a payment we know was made, and a page that may never have been paid. */
function unconfirmedParts(
  unconfirmed: BondUnconfirmed,
  texts: { payment: (amount: string) => string; page: (amount: string) => string },
): string[] {
  const { paymentCents, pageCents } = unconfirmedSplit(unconfirmed);
  return [
    ...(paymentCents > 0 ? [texts.payment(formatCents(paymentCents))] : []),
    ...(pageCents > 0 ? [texts.page(formatCents(pageCents))] : []),
  ];
}

const RECORD_PAGE_HERE_TEXT = "If it was paid, record it here.";
const RECORD_PAYMENT_BESIDE_IT_TEXT =
  'If it was paid, use "Record this payment" beside that payment on this page, so the entry is tied to it.';

/**
 * Where a part found paid is recorded: a payment from its own row, which
 * ties the entry to it and takes it off the business's list to check; a
 * page here, as it has no payment of ours to tie an entry to.
 */
function recordByHandText(split: { paymentCents: number; pageCents: number }): string {
  if (split.paymentCents <= 0) {
    return RECORD_PAGE_HERE_TEXT;
  }
  return split.pageCents > 0
    ? `${RECORD_PAYMENT_BESIDE_IT_TEXT} If the page was paid, record it here.`
    : RECORD_PAYMENT_BESIDE_IT_TEXT;
}

/**
 * What the business is told about it: theirs to check in Stripe. A bank
 * debit that was clearing is a payment we know was made; a page that was
 * open or just finished may never have been paid, so it is not called a
 * payment under way (review B-2). While the Renter may still be able to pay
 * on a cut-off page, the business is told until when, so it does not check
 * too early. A rental that is closed or cancelled takes no bond by hand, so
 * there it is refunded in Stripe.
 */
export function bondUnconfirmedText(
  unconfirmed: BondUnconfirmed,
  rental: { canRecordByHand: boolean; pagePayableUntilText?: string | null },
): string {
  const parts = unconfirmedParts(unconfirmed, {
    payment: (amount) =>
      `A bond payment of ${amount} through Stripe was under way when Stripe was disconnected, so we never heard how it ended.`,
    page: (amount) =>
      `Stripe's page for a bond payment of ${amount} was open or just finished when Stripe was disconnected, so we never heard whether it was paid.${
        rental.pagePayableUntilText
          ? ` The Renter may still be able to pay on it until ${rental.pagePayableUntilText}, so check after then.`
          : ""
      }`,
  });
  if (parts.length === 0) {
    return "";
  }
  const whatToDo = rental.canRecordByHand
    ? recordByHandText(unconfirmedSplit(unconfirmed))
    : "If it was paid, refund it from your Stripe dashboard.";
  // A bank debit made in the page's last minutes still shows as processing: "paid" means cleared.
  const whereToCheck = `Check it in your Stripe dashboard; a bank debit can take ${BANK_DEBIT_CLEARING_TEXT} to clear there.`;
  return [...parts, whereToCheck, whatToDo].join(" ");
}

/** The same, as the Renter is told: never that it failed, or that they paid, when we know neither. */
export function renterBondUnconfirmedText(
  unconfirmed: BondUnconfirmed,
  operatorName: string,
): string {
  const parts = unconfirmedParts(unconfirmed, {
    payment: (amount) => `We could not confirm your bond payment of ${amount}.`,
    page: (amount) =>
      `If you paid your bond of ${amount} on Stripe's page, we could not confirm it.`,
  });
  return parts.length > 0 ? [...parts, `Please contact ${operatorName}.`].join(" ") : "";
}

/** Stripe takes no payment under 50 cents (AUD), so a smaller bond remainder is left to the business. */
export const STRIPE_MINIMUM_CHARGE_CENTS = 50;

/** The bond the Renter can pay on Stripe's page: what is still to collect, if Stripe will take it. */
export function bondPayableOnlineCents(toCollectCents: number): number {
  return toCollectCents >= STRIPE_MINIMUM_CHARGE_CENTS ? toCollectCents : 0;
}

/**
 * Whether a direct debit set up at this time has been overtaken by another
 * the Renter set up later (review KS-2): the newest one set up is always the
 * current one, whatever order Stripe's messages arrive in.
 */
export function isOvertakenMandate(setUpAt: Date, others: readonly { setUpAt: Date }[]): boolean {
  return others.some((other) => other.setUpAt.getTime() > setUpAt.getTime());
}

/** A Stripe mandate's status in our words; anything unknown is treated as not usable. */
export function mandateStatusOf(stripeStatus: string): MandateStatus {
  if (stripeStatus === "active") {
    return "active";
  }
  return stripeStatus === "pending" ? "waiting" : "inactive";
}

/** The shapes of Stripe's IDs the app keeps, so nothing else is ever stored in their place. */
export const STRIPE_ID_PATTERNS = {
  customer: /^cus_[A-Za-z0-9]+$/,
  checkoutSession: /^cs_[A-Za-z0-9_]+$/,
  paymentIntent: /^pi_[A-Za-z0-9]+$/,
  setupIntent: /^seti_[A-Za-z0-9]+$/,
  paymentMethod: /^pm_[A-Za-z0-9]+$/,
  mandate: /^mandate_[A-Za-z0-9]+$/,
} as const;
