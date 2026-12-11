import {
  PAYMENT_STATUS_LABELS,
  STRIPE_MINIMUM_CHARGE_CENTS,
  type PaymentStatus,
} from "./direct-debits";
import { DAYS_PER_WEEK, ledgerBalanceCents, type LedgerLineAmount } from "./ledger";
import { AUSTRALIAN_LOCALE } from "./locale";
import { BLOCK_MILLISECONDS, type RentModel } from "./rent-blocks";
import type { RentalStatus } from "./rentals";
import { MILLISECONDS_PER_DAY, MILLISECONDS_PER_MINUTE } from "./time-units";

/**
 * Weekly debits (docs/plans/phase-4-slice-5.md): the business asks Stripe
 * to take each rent week from the Renter's bank under their direct debit,
 * once the week is charged. Only the scheduled amount, never the balance,
 * and never more than is still owing for that week's own rent (or, for a
 * one-off charge, for that charge).
 */

/**
 * How a one-off charge is collected. Every one defaults to invoice only
 * (decision 2 as changed by Abhi on 9 Nov): no disputed charge is taken
 * from a bank without the Renter's agreement.
 */
export const DEBIT_COLLECTION_PLANS = ["not_debited", "next_debit", "own_debit", "split"] as const;
export type DebitCollectionPlan = (typeof DEBIT_COLLECTION_PLANS)[number];

/** The default for every one-off charge, copied onto each rental with its settings (rule 14). */
export const DEFAULT_ONE_OFF_COLLECTION: DebitCollectionPlan = "not_debited";

export const DEBIT_COLLECTION_PLAN_LABELS: Readonly<Record<DebitCollectionPlan, string>> = {
  not_debited: "Invoice only, don't debit",
  next_debit: "Take it with the next weekly debit",
  own_debit: "Take it now",
  split: "Split over weekly debits",
};

/** The plans that wait for weekly debits, so offered only while the car is out. */
export const WEEKLY_DEBIT_PLANS: ReadonlySet<DebitCollectionPlan> = new Set([
  "next_debit",
  "split",
]);

/** The plans a rental can take: a returned or cancelled one has no more weekly debits. */
export function debitPlansOffered(isCarOut: boolean): DebitCollectionPlan[] {
  return DEBIT_COLLECTION_PLANS.filter((plan) => isCarOut || !WEEKLY_DEBIT_PLANS.has(plan));
}

/** The rentals a one-off charge can still be debited on (as "Debit on [date]" allows). */
export const OWN_DEBIT_RENTAL_STATUSES = [
  "booked",
  "active",
  "returned",
] as const satisfies readonly RentalStatus[];

/** What decides whether a rental's debits of a kind can be made. */
export interface DebitedRental {
  status: RentalStatus;
  rentModel: RentModel;
  /** None for a rental that is not on weekly rent. */
  isLongTerm: boolean | null;
}

/**
 * Whether a rental is open for a debit of this kind: the week's debit (and
 * the one-off charges that wait for it) runs only on a long-term weekly
 * rental that is out; a charge's own debit can still be made after the car
 * is back. One rule for the debit run, its recovery and Overdue.
 */
export function isRentalOpenForDebit(
  kind: "scheduled_debit" | "one_off_debit",
  rental: DebitedRental,
): boolean {
  if (kind === "scheduled_debit") {
    return (
      rental.status === "active" && rental.rentModel === "blocks" && rental.isLongTerm === true
    );
  }
  return OWN_DEBIT_RENTAL_STATUSES.some((status) => status === rental.status);
}

/**
 * Whether a one-off charge's planned debit could be made on its rental:
 * automatic debits not paused, and the rental open for the debit its plan
 * waits for (next weekly debit and split go with the week's debit; "Debit
 * on [date]" is a debit of its own).
 */
export function canPlanBeDebited(
  plan: DebitCollectionPlan,
  rental: DebitedRental & { isPaused: boolean },
): boolean {
  if (rental.isPaused || plan === "not_debited") {
    return false;
  }
  return isRentalOpenForDebit(
    WEEKLY_DEBIT_PLANS.has(plan) ? "scheduled_debit" : "one_off_debit",
    rental,
  );
}

export const MINIMUM_SPLIT_WEEKS = 2;
export const MAXIMUM_SPLIT_WEEKS = 12;
/** The split's box takes digits only and stops here (rule 31). */
export const SPLIT_WEEKS_MAX_DIGITS = String(MAXIMUM_SPLIT_WEEKS).length;

/**
 * A charge split into instalments that add back to it exactly: the odd
 * cents go to the first ones, as rent's daily shares do. $100.00 over 3 is
 * $33.34, $33.33, $33.33.
 */
export function instalmentShares(totalCents: number, instalments: number): number[] {
  const base = Math.floor(totalCents / instalments);
  const left = totalCents - base * instalments;
  return Array.from({ length: instalments }, (_, index) => base + (index < left ? 1 : 0));
}

/**
 * What a planned one-off charge's parts not yet dealt with would take, in
 * order: the whole charge once, or a split's shares still to come.
 */
export function plannedPartsLeft(
  plan: { plan: DebitCollectionPlan; weeks: number | null },
  amountCents: number,
  partsDealtWith: number,
): number[] {
  if (plan.plan === "not_debited") {
    return [];
  }
  if (plan.plan !== "split") {
    return partsDealtWith === 0 ? [amountCents] : [];
  }
  return instalmentShares(amountCents, plan.weeks ?? 0).slice(partsDealtWith);
}

/** Only rent weeks that started this recently are debited (decision 3); older ones stay owing. */
export const DEBIT_LOOKBACK_DAYS = 7;
const DEBIT_LOOKBACK_MS = DEBIT_LOOKBACK_DAYS * MILLISECONDS_PER_DAY;

/**
 * Whether a charged rent week can be debited now: it started in the last
 * 7 days (exact time, not calendar days), after the debits were last
 * resumed, and is not the rental's first week (decision 6: taken at pickup).
 */
export function isRentWeekDebitable(input: {
  weekStartsAt: Date;
  handedOverAt: Date;
  now: Date;
  /** When automatic debits were last resumed, if ever: weeks begun while paused are not debited. */
  resumedAt: Date | null;
}): boolean {
  const startsAt = input.weekStartsAt.getTime();
  const isFirstWeek = startsAt <= input.handedOverAt.getTime();
  const isRecent =
    startsAt <= input.now.getTime() && input.now.getTime() - startsAt < DEBIT_LOOKBACK_MS;
  const isAfterResume = input.resumedAt === null || startsAt >= input.resumedAt.getTime();
  return !isFirstWeek && isRecent && isAfterResume;
}

/** A ledger line with the exact start of the rent period it is for, if any. */
export interface PeriodLedgerLine extends LedgerLineAmount {
  periodStartsAt: Date | null;
}

/**
 * A rent week's rent as it stands: its charge plus any correction added
 * since, less any of them reversed. Never below nothing.
 */
export function rentWeekCents(lines: readonly PeriodLedgerLine[], weekStartsAt: Date): number {
  const ofWeek = lines.filter((line) => line.periodStartsAt?.getTime() === weekStartsAt.getTime());
  const weekIds = new Set(ofWeek.map((line) => line.id));
  const reversals = lines.filter(
    (line) => line.kind === "reversal" && line.reversesId !== null && weekIds.has(line.reversesId),
  );
  return Math.max(ledgerBalanceCents([...ofWeek, ...reversals]), 0);
}

/** One part of a debit as planned, with what is left to take for its own charge. */
export interface DebitPartRoom {
  /** What the part was planned to take: the week's rent, a charge, or a split's share. */
  plannedCents: number;
  /** What is still owing on the part's own charge. */
  owingCents: number;
  /** What debits still on their way are already taking for that charge. */
  pendingCents: number;
}

/**
 * Why a part was left out of its debit for good: nothing is left to take
 * for its own charge (paid or credited), or what is left is under Stripe's
 * 50c minimum.
 */
export const DEBIT_LEFT_OUT_REASONS = ["nothing_owing", "under_minimum"] as const;
export type DebitLeftOutReason = (typeof DEBIT_LEFT_OUT_REASONS)[number];

/** What the business reads beside a part marked "Not debited". */
export const DEBIT_LEFT_OUT_REASON_LABELS: Readonly<Record<DebitLeftOutReason, string>> = {
  nothing_owing: "Already paid, so nothing was taken",
  under_minimum: "Less than 50c was left to pay, so nothing was taken",
};

/**
 * What comes of one part when its turn comes: taken in the debit at this
 * amount, left out for good, or left to wait (it has something to take, but
 * money already on its way covers it for now, so nothing is recorded and it
 * is looked at again next time).
 */
export type DebitPartOutcome =
  | { kind: "taken"; cents: number }
  | { kind: "left_out"; reason: DebitLeftOutReason }
  | { kind: "waits" };

/**
 * What comes of each part of a debit (docs/plans/money-fixes-before-slice-6.md,
 * part 1): a debit collects only what it says it is for, so each part takes
 * no more than is still owing on its own charge, never the rental's whole
 * balance (a charge added later must not be collected under the week's
 * name). The debit as a whole never exceeds everything owing on the rental
 * less everything already on its way. A debit under Stripe's 50c minimum
 * is not made at all.
 *
 * A part is recorded once and never looked at again, so it is taken or
 * left out for good only when that is certain. Money still on its way (a
 * debit that may yet bounce) never shortens a part or closes it; it only
 * makes it wait (review of the fix):
 * - nothing owing on its own charge: left out for good;
 * - what is on its way for its own charge would cut it: it waits;
 * - it does not fit whole under what is owing on the rental less what is
 *   on its way: it waits, and so does every part after it (the caller
 *   lists the week's rent first, then the oldest charge first);
 * - the parts that fit add up to under 50c: left out for good, unless
 *   another part is waiting (they may yet make a debit together).
 */
export function debitPartOutcomes(input: {
  parts: readonly DebitPartRoom[];
  /** Everything owing on the rental now. */
  owingCents: number;
  /** Everything of the rental's still on its way. */
  pendingCents: number;
}): DebitPartOutcome[] {
  const rooms = input.parts.map((part) => {
    const cents = Math.max(Math.min(part.plannedCents, part.owingCents), 0);
    return { cents, isHeldByOwnDebit: cents > 0 && part.owingCents - part.pendingCents < cents };
  });
  const fitting = partsFittingWhole(
    rooms.map((room) => (room.isHeldByOwnDebit ? 0 : room.cents)),
    Math.max(input.owingCents - input.pendingCents, 0),
  );
  const isWaiting = (room: (typeof rooms)[number], index: number): boolean =>
    room.cents > 0 && (room.isHeldByOwnDebit || index >= fitting.count);
  const isAnyWaiting = rooms.some(isWaiting);
  const isDebitMade = fitting.cents >= STRIPE_MINIMUM_CHARGE_CENTS;
  return rooms.map((room, index): DebitPartOutcome => {
    if (room.cents === 0) {
      return { kind: "left_out", reason: "nothing_owing" };
    }
    if (isWaiting(room, index) || (!isDebitMade && isAnyWaiting)) {
      return { kind: "waits" };
    }
    return isDebitMade
      ? { kind: "taken", cents: room.cents }
      : { kind: "left_out", reason: "under_minimum" };
  });
}

/**
 * How many of the amounts, from the first, fit whole under the ceiling one
 * after the other, and what they add up to. It stops at the first that does
 * not fit: a later part never goes ahead of an earlier one.
 */
function partsFittingWhole(
  amounts: readonly number[],
  ceilingCents: number,
): { count: number; cents: number } {
  let cents = 0;
  for (const [index, amount] of amounts.entries()) {
    if (cents + amount > ceilingCents) {
      return { count: index, cents };
    }
    cents += amount;
  }
  return { count: amounts.length, cents };
}

/**
 * A rate rise for a Renter paying by direct debit starts at least this many
 * days after they sign (decision 3), so a debit never takes a higher amount
 * without the notice Stripe's Direct Debit Request promises. One constant,
 * so it changes in one place if Stripe confirms a shorter notice.
 */
export const RATE_RISE_NOTICE_DAYS = 30;

export function isRateRise(rateBeforeCents: number | null, rateAfterCents: number): boolean {
  return rateBeforeCents !== null && rateAfterCents > rateBeforeCents;
}

/** The first rent week (as its block) starting at least the notice after `from`. */
export function firstWeekAfterNotice(handedOverAt: Date, from: Date): number {
  const noticeEnds = from.getTime() + RATE_RISE_NOTICE_DAYS * MILLISECONDS_PER_DAY;
  const block = Math.max(Math.ceil((noticeEnds - handedOverAt.getTime()) / BLOCK_MILLISECONDS), 0);
  return Math.ceil(block / DAYS_PER_WEEK) * DAYS_PER_WEEK;
}

/**
 * The rent week a signed rate change starts from: the one it proposed, or
 * for a rise to a Renter paying by direct debit, the first week starting
 * 30 days after they sign, if later (decision 3; decision 7 for a fall).
 */
export function signedRateChangeStartBlock(input: {
  handedOverAt: Date;
  proposedFromBlock: number;
  signedAt: Date;
  needsNotice: boolean;
}): number {
  if (!input.needsNotice) {
    return input.proposedFromBlock;
  }
  return Math.max(
    input.proposedFromBlock,
    firstWeekAfterNotice(input.handedOverAt, input.signedAt),
  );
}

/** The change form's words for a start that may move when signed late. */
export const RATE_RISE_NOTICE_TEXT = `or the first rent week starting ${RATE_RISE_NOTICE_DAYS} days after you sign, if later`;

/** A week's start for Stripe's description, on the business's clock: "Thu 12 Nov 2026". */
function debitDayText(moment: Date, timeZone: string): string {
  return new Intl.DateTimeFormat(AUSTRALIAN_LOCALE, {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  })
    .format(moment)
    .replace(",", "");
}

/**
 * What Stripe shows the Renter (and their bank statement) for a debit: the
 * car and the week, never a person's name (decision 9, rule 7), so a
 * business with several cars can match each debit to one.
 */
export function debitDescription(
  debit: { kind: "rent"; weekStartsAt: Date } | { kind: "one_off"; requestedAt: Date },
  rego: string,
  timeZone: string,
): string {
  return debit.kind === "rent"
    ? `Rent ${rego}, week from ${debitDayText(debit.weekStartsAt, timeZone)}`
    : `Charges ${rego}, ${debitDayText(debit.requestedAt, timeZone)}`;
}

/**
 * Why a ledger line came from a Stripe payment: the payment cleared, a
 * refund (or one that failed), or a dispute lost or won.
 */
export const PAYMENT_LINE_REASONS = [
  "settled",
  "refund",
  "refund_failed",
  "dispute_lost",
  "dispute_won",
] as const;
export type PaymentLineReason = (typeof PAYMENT_LINE_REASONS)[number];

/** A request still under way may not have had Stripe's answer yet: recovery leaves it this long. */
export const DEBIT_RECOVERY_WAIT_MS = 15 * MILLISECONDS_PER_MINUTE;
/** Stripe keeps a request's key for at least 24 hours; within this, the same request is asked again. */
export const DEBIT_KEY_REUSE_MS = 23 * 60 * MILLISECONDS_PER_MINUTE;
/**
 * Recovery looks for a debit Stripe made from this long before we reserved
 * it, so a small difference between Stripe's clock and ours never hides one.
 */
export const DEBIT_LOOKUP_CLOCK_MARGIN_MS = 10 * MILLISECONDS_PER_MINUTE;
/** A debit pending this long is read again from Stripe, in case its message was lost. */
export const DEBIT_REREAD_AFTER_MS = 7 * MILLISECONDS_PER_DAY;
/** Our reason for a debit never sent to Stripe: ours, not the Renter's (slice 6 sends no email). */
export const DEBIT_NOT_SENT_CODE = "not_sent";
/**
 * Our reason for a debit found at Stripe under our ID that does not match
 * our record (amount, customer or direct debit): closed for a person to
 * check by hand, never applied on a guess.
 */
export const DEBIT_UNMATCHED_CODE = "unmatched";
/**
 * Our reason for a debit, or a bond payment by bank debit, still waiting
 * when the business's Stripe account was disconnected: we will never hear
 * how it ended, so the business is asked to check it in Stripe.
 */
export const STRIPE_DISCONNECTED_CODE = "stripe_disconnected";
/**
 * The failure codes that are ours or the business's, never the Renter's:
 * slice 6 must send no "your payment failed" email and add no fee for one.
 */
export const OWN_FAILURE_CODES: ReadonlySet<string> = new Set([
  DEBIT_NOT_SENT_CODE,
  DEBIT_UNMATCHED_CODE,
  STRIPE_DISCONNECTED_CODE,
]);

/** What recovery does with a reserved debit Stripe's answer was never saved for. */
export function debitRecoveryStep(requestedAt: Date, now: Date): "wait" | "ask_again" | "look_up" {
  const age = now.getTime() - requestedAt.getTime();
  if (age < DEBIT_RECOVERY_WAIT_MS) {
    return "wait";
  }
  return age < DEBIT_KEY_REUSE_MS ? "ask_again" : "look_up";
}

/**
 * Stripe's code for a debit refused over the business's BECS limit. To be
 * confirmed in the sandbox run (docs/launch-checklist.md); the reminder in
 * Settings → Payments shows again after one.
 */
export const OVER_LIMIT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "amount_too_large",
  "payment_method_amount_too_large",
]);

/** Stripe's failure codes in plain words; anything else reads as the bank not paying it. */
const DEBIT_FAILURE_TEXTS: Readonly<Record<string, string>> = {
  insufficient_funds: "Not enough money in the account",
  account_closed: "The bank account is closed",
  no_account: "The bank account could not be found",
  debit_not_authorized: "The Renter's bank says the debit was not authorised",
  bank_account_restricted: "The bank account can't take debits",
  [DEBIT_NOT_SENT_CODE]: "Not sent to Stripe",
  [DEBIT_UNMATCHED_CODE]: "Needs checking in Stripe: it does not match our record",
  [STRIPE_DISCONNECTED_CODE]:
    "Stripe was disconnected before we heard back. Check it in your Stripe account; if it was paid, record it as a payment",
};
const OVER_LIMIT_TEXT = "Over your Stripe direct-debit limit";
const UNKNOWN_FAILURE_TEXT = "The bank did not pay it";

export function debitFailureText(code: string | null): string {
  if (code && OVER_LIMIT_FAILURE_CODES.has(code)) {
    return OVER_LIMIT_TEXT;
  }
  return (code ? DEBIT_FAILURE_TEXTS[code] : undefined) ?? UNKNOWN_FAILURE_TEXT;
}

/**
 * How a payment that ended for a reason of ours reads in the Renter's own
 * copy of what is held about them: never "Failed", which would say their
 * bank refused it, and never our code (review B-1 of
 * docs/plans/bond-at-stripe-disconnect.md).
 */
const RENTER_OWN_OUTCOMES: Readonly<Record<string, { status: string; reason: string }>> = {
  // Not "not taken": one found at Stripe after all is rare but possible (isNotSentButPaid).
  [DEBIT_NOT_SENT_CODE]: {
    status: "Not sent",
    reason: "We have no record of it reaching the bank",
  },
  [DEBIT_UNMATCHED_CODE]: {
    status: "Not confirmed",
    reason: "It did not match our records, so it was never confirmed",
  },
  [STRIPE_DISCONNECTED_CODE]: {
    status: "Not confirmed",
    reason: "The business's Stripe account was disconnected before we heard how it ended",
  },
};

/**
 * A payment's status and why it ended, as the Renter it is about reads
 * them. A reason of ours is put in plain words; the bank's own reason is
 * given as Stripe gave it.
 */
export function renterPaymentOutcome(payment: {
  status: PaymentStatus;
  failureCode: string | null;
}): { status: string; reason: string | null } {
  const own = payment.failureCode ? RENTER_OWN_OUTCOMES[payment.failureCode] : undefined;
  return own ?? { status: PAYMENT_STATUS_LABELS[payment.status], reason: payment.failureCode };
}

/** The BECS-limit reminder shows again for this long after a debit was refused for the limit. */
export const OVER_LIMIT_REMINDER_DAYS = 30;
