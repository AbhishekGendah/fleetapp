import { STRIPE_MINIMUM_CHARGE_CENTS } from "./direct-debits";
import { DAYS_PER_WEEK, ledgerBalanceCents, type LedgerLineAmount } from "./ledger";
import { AUSTRALIAN_LOCALE } from "./locale";
import { BLOCK_MILLISECONDS } from "./rent-blocks";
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
 * Why a part was left out of its debit for good: nothing was left to take
 * for its own charge (paid, credited, or already on its way), or what was
 * left is under Stripe's 50c minimum.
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
 * money already on its way for something else covers it for now, so it is
 * looked at again next time).
 */
export type DebitPartOutcome =
  | { kind: "taken"; cents: number }
  | { kind: "left_out"; reason: DebitLeftOutReason }
  | { kind: "waits" };

/**
 * What comes of each part of a debit (docs/plans/money-fixes-before-slice-6.md,
 * part 1): a debit collects only what it says it is for, so each part is
 * capped at what is still owing on its own charge less what is already on
 * its way for it, never at the rental's whole balance (a charge added
 * later must not be collected under the week's name). As a second ceiling
 * the debit never exceeds everything owing on the rental less everything on
 * its way; the last parts give way first (the caller lists the oldest
 * charge first). A debit under Stripe's 50c minimum is not made at all.
 *
 * A part with nothing left for its own charge is left out for good, and so
 * is one stopped only by the 50c minimum. A part held back by the second
 * ceiling waits: if the money on its way never arrives, it is still owed.
 */
export function debitPartOutcomes(input: {
  parts: readonly DebitPartRoom[];
  /** Everything owing on the rental now. */
  owingCents: number;
  /** Everything of the rental's still on its way. */
  pendingCents: number;
}): DebitPartOutcome[] {
  const ownRoom = input.parts.map((part) =>
    Math.max(Math.min(part.plannedCents, part.owingCents - part.pendingCents), 0),
  );
  const ceiling = Math.max(input.owingCents - input.pendingCents, 0);
  const excessCents = Math.max(sumOf(ownRoom) - ceiling, 0);
  const fitted = cutNewestFirst(ownRoom, excessCents);
  const isDebitMade = sumOf(fitted) >= STRIPE_MINIMUM_CHARGE_CENTS;
  return ownRoom.map((roomCents, index): DebitPartOutcome => {
    const cents = isDebitMade ? (fitted[index] ?? 0) : 0;
    if (cents > 0) {
      return { kind: "taken", cents };
    }
    if (roomCents === 0) {
      return { kind: "left_out", reason: "nothing_owing" };
    }
    return excessCents === 0 ? { kind: "left_out", reason: "under_minimum" } : { kind: "waits" };
  });
}

/** The amounts with `excessCents` taken off them, the last (newest) part first. */
function cutNewestFirst(amounts: readonly number[], excessCents: number): number[] {
  const cut = amounts.reduceRight<{ excess: number; kept: number[] }>(
    (state, cents) => {
      const off = Math.min(cents, state.excess);
      return { excess: state.excess - off, kept: [cents - off, ...state.kept] };
    },
    { excess: excessCents, kept: [] },
  );
  return cut.kept;
}

function sumOf(amounts: readonly number[]): number {
  return amounts.reduce((total, cents) => total + cents, 0);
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
 * Our reason for a debit still waiting when the business's Stripe account
 * was disconnected: we will never hear how it ended, so the business is
 * asked to check it in Stripe.
 */
export const DEBIT_DISCONNECTED_CODE = "stripe_disconnected";
/**
 * The failure codes that are ours or the business's, never the Renter's:
 * slice 6 must send no "your payment failed" email and add no fee for one.
 */
export const OWN_FAILURE_CODES: ReadonlySet<string> = new Set([
  DEBIT_NOT_SENT_CODE,
  DEBIT_UNMATCHED_CODE,
  DEBIT_DISCONNECTED_CODE,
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
  [DEBIT_DISCONNECTED_CODE]:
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

/** The BECS-limit reminder shows again for this long after a debit was refused for the limit. */
export const OVER_LIMIT_REMINDER_DAYS = 30;
