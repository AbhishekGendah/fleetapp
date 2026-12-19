import { formatShortCalendarDate, formatShortDayInTimeZone } from "./format-date-time";
import {
  debitFailureGroup,
  debitFailureRule,
  debitFailureText,
  paymentFailureText,
  type DebitFailureSource,
} from "./debit-failures";
import {
  retryLastDay,
  retryNextStepText,
  SECOND_TRY_ENDED_TEXT,
  SECOND_TRY_FAILED_TEXT,
  type RetryOutlook,
  type RetryStanding,
} from "./debit-retries";
import type { PaymentPurpose } from "./direct-debits";
import { utcToLocalDateTime } from "./local-date-time";
import { weekdayIn } from "./rentals";
import { MILLISECONDS_PER_DAY, MILLISECONDS_PER_MINUTE } from "./time-units";

/**
 * Telling people about a failed debit, a failed bond payment or a direct
 * debit that ended (docs/plans/phase-4-slice-6.md, step 6b; approved
 * 13 Dec 2026). A notice is a row written with the failure, one per reader,
 * and sent later by the follow-up job. The rules here decide who is told,
 * when a Renter may be emailed, and how each state reads to the business.
 */

/** Who a notice is for: the business itself, or the Renter the payment was from. */
export const NOTICE_READERS = ["business", "renter"] as const;
export type NoticeReader = (typeof NOTICE_READERS)[number];

/**
 * Where a notice stands. Every state but "waiting" is final.
 * - held_week, held_month: the Renter has had the most emails allowed.
 * - held_paused: the business has paused debits for the rental.
 * - no_address: the Renter has no email address on file.
 * - no_contact: the business has no phone or email on file for the Renter
 *   to answer to, so the email would leave them nobody to ask.
 * - gave_up: sending kept failing; the business's screens are the record.
 * - covered: a direct debit's end already told in a failed debit's notice
 *   that was sent (the Renter's), or that is waiting or sent (the business's).
 * - withdrawn: it was no longer needed by the time it could be sent: a
 *   debit marked "not sent" that Stripe had after all, charges paid another
 *   way first, a direct debit already replaced by a new one, a Renter
 *   archived, or a direct debit ended by a failure the Renter is never
 *   emailed about.
 */
export const NOTICE_STATES = [
  "waiting",
  "sent",
  "held_week",
  "held_month",
  "held_paused",
  "no_address",
  "no_contact",
  "gave_up",
  "covered",
  "withdrawn",
] as const;
export type NoticeState = (typeof NOTICE_STATES)[number];

/** The states only a Renter's notice can be in; the business's own email is never held. */
export const RENTER_ONLY_NOTICE_STATES = [
  "held_week",
  "held_month",
  "held_paused",
  "no_address",
  "no_contact",
] as const satisfies readonly NoticeState[];

/**
 * Which wording a notice was sent in. Kept on the row in place of the text
 * or the address (rule 7). Raise it whenever what an email says changes.
 */
export const FAILURE_NOTICE_WORDING_VERSION = 2;

/** Who is told about a failure with this code: the business always, the Renter only when it was their bank. */
export function failureNoticeReaders(failureCode: string | null): NoticeReader[] {
  return debitFailureRule(failureCode).isRenterEmailed ? ["business", "renter"] : ["business"];
}

const MINUTES_PER_HOUR = 60;
/**
 * A Renter is emailed about a failed payment only between these times on
 * the business's clock (the regulators' debt collection guideline, RG 96,
 * "reasonable hours": 7:30am to 9pm on weekdays, 9am to 9pm at weekends;
 * stress test C5). Both ends are inside the window. National public
 * holidays, which the guideline also keeps free, are not known to the app
 * (docs/launch-checklist.md, step 6b).
 */
export const RENTER_EMAIL_FROM_MINUTE = 7 * MINUTES_PER_HOUR + 30;
export const RENTER_EMAIL_WEEKEND_FROM_MINUTE = 9 * MINUTES_PER_HOUR;
export const RENTER_EMAIL_UNTIL_MINUTE = 21 * MINUTES_PER_HOUR;
/** The window in words, for the business's screens. */
export const RENTER_EMAIL_HOURS_TEXT = "between 7:30am and 9pm, from 9am at weekends";
const FIRST_WEEKEND_DAY = 6;

const LOCAL_TIME_PATTERN = /T(\d{2}):(\d{2})$/;

/** Whether a Renter may be emailed about a failed payment at this moment, on the business's clock. */
export function isRenterEmailHour(moment: Date, timeZone: string): boolean {
  const match = LOCAL_TIME_PATTERN.exec(utcToLocalDateTime(moment, timeZone));
  if (!match) {
    return false;
  }
  const minuteOfDay = Number(match[1]) * MINUTES_PER_HOUR + Number(match[2]);
  const fromMinute =
    weekdayIn(moment, timeZone) >= FIRST_WEEKEND_DAY
      ? RENTER_EMAIL_WEEKEND_FROM_MINUTE
      : RENTER_EMAIL_FROM_MINUTE;
  return minuteOfDay >= fromMinute && minuteOfDay <= RENTER_EMAIL_UNTIL_MINUTE;
}

/**
 * The most failure emails a Renter gets about one rental: three in any 7
 * days and ten in any 30 (RG 96 section 5: "not more than three times per
 * week, or 10 times per month", read as per account; whether it is per
 * person is the lawyer's, docs/launch-checklist.md). Past that the email is
 * held for good and the business is told. Only the app's own emails are
 * counted: it cannot know of the business's calls or texts.
 */
export const RENTER_EMAILS_PER_WEEK = 3;
export const RENTER_EMAILS_PER_MONTH = 10;
const WEEK_MS = 7 * MILLISECONDS_PER_DAY;
/** How far back sent emails are read to apply the limits. */
export const RENTER_EMAIL_LIMIT_WINDOW_MS = 30 * MILLISECONDS_PER_DAY;

export type RenterEmailLimit = "week" | "month";

/**
 * Which limit one more email would break, from when the rental's earlier
 * failure emails went. Notices sent together share one time and count as
 * the one email they were.
 */
export function renterEmailLimitReached(
  sentAts: readonly Date[],
  now: Date,
): RenterEmailLimit | null {
  const emails = [...new Set(sentAts.map((sentAt) => sentAt.getTime()))];
  const sentSince = (windowMs: number): number =>
    emails.filter((sentAt) => sentAt <= now.getTime() && now.getTime() - sentAt < windowMs).length;
  if (sentSince(WEEK_MS) >= RENTER_EMAILS_PER_WEEK) {
    return "week";
  }
  return sentSince(RENTER_EMAIL_LIMIT_WINDOW_MS) >= RENTER_EMAILS_PER_MONTH ? "month" : null;
}

/** The state a Renter's notice is left in when a limit holds its email. */
export const HELD_STATE_OF_LIMIT: Readonly<Record<RenterEmailLimit, "held_week" | "held_month">> = {
  week: "held_week",
  month: "held_month",
};

/** A notice whose email keeps failing is tried for this long, then given up. */
export const NOTICE_GIVE_UP_AFTER_MS = 3 * MILLISECONDS_PER_DAY;

/** Whether sending a notice written at `createdAt` has been tried for long enough. */
export function isNoticeGivenUp(createdAt: Date, now: Date): boolean {
  return now.getTime() - createdAt.getTime() >= NOTICE_GIVE_UP_AFTER_MS;
}

/**
 * A notice a run started sending is left alone by any other run for this
 * long: longer than a run may last, so two runs at once never both send it.
 */
export const NOTICE_SEND_CLAIM_MS = 10 * MILLISECONDS_PER_MINUTE;

/** Whether another run may be sending this notice right now. */
export function isNoticeBeingSent(lastTriedAt: Date | null, now: Date): boolean {
  return lastTriedAt !== null && now.getTime() - lastTriedAt.getTime() < NOTICE_SEND_CLAIM_MS;
}

/**
 * A direct debit's own "ended" notice waits this long before it is sent. A
 * permanent failure ends the direct debit too, and Stripe tells us of each
 * apart, in either order: waiting lets the failed debit's notice cover it,
 * so the two are one email and never two.
 */
export const MANDATE_END_SETTLE_MS = 15 * MILLISECONDS_PER_MINUTE;

/** The most failures one email to the business lists; the rest go in the next one. */
export const BUSINESS_NOTICE_ITEMS_PER_EMAIL = 50;

/** The one next step when a direct debit has ended or its bank details are wrong. */
export const NEW_DIRECT_DEBIT_TEXT = "Ask the Renter for a new direct debit";
/** A bond payment is the Renter's own to make: nothing is tried again for it. */
export const BOND_NEXT_STEP_TEXT = "No second try: the Renter pays it again themselves";
/**
 * A direct debit that ended with no failed debit to say why. Who ended it
 * is not known: Stripe says only that it is no longer active.
 */
export const DIRECT_DEBIT_ENDED_REASON_TEXT =
  "The direct debit has ended: the Renter, their bank or Stripe ended it";
/**
 * In the business's email, in place of a reason about the account holder
 * (the bank saying they may have died): an email can be read by more
 * people than the rental's page, which gives it.
 */
export const REASON_ON_RENTAL_PAGE_TEXT = "The reason is on the rental's page";
/**
 * The codes that say something about the account holder. Their reason is
 * kept out of the business's email, and the Renter's address is never
 * emailed after one: not about the debit, and not about a direct debit
 * that ended with it.
 */
export const ACCOUNT_HOLDER_FAILURE_CODES: readonly string[] = ["recipient_deceased"];

/** A failed payment as its notices are worded from: what it was for and why it failed. */
interface FailedPayment {
  purpose: PaymentPurpose;
  failureCode: string | null;
}

/** Whether a failed payment ended the Renter's direct debit: a debit under one, never a bond paid on Stripe's page. */
export function hasFailureEndedDirectDebit(payment: FailedPayment): boolean {
  return payment.purpose !== "bond" && debitFailureRule(payment.failureCode).hasDirectDebitEnded;
}

/**
 * Whether what became of a failed payment is not known, so it is the
 * business's to check and never "not paid": cut off when Stripe was
 * disconnected, not matching our record, or cancelled in Stripe.
 */
export function isFailureToCheck(failureCode: string | null): boolean {
  return debitFailureGroup(failureCode) === "needs_checking";
}

/** A failure's reason as the business's email gives it (`REASON_ON_RENTAL_PAGE_TEXT`). */
export function emailedFailureReason(
  payment: FailedPayment,
  failureSource: DebitFailureSource | null,
): string {
  const { failureCode } = payment;
  if (failureCode !== null && ACCOUNT_HOLDER_FAILURE_CODES.includes(failureCode)) {
    return REASON_ON_RENTAL_PAGE_TEXT;
  }
  return payment.purpose === "bond"
    ? paymentFailureText(failureCode, failureSource)
    : debitFailureText(failureCode, failureSource);
}
const NO_SECOND_TRY_TEXT = "No automatic second try";

/** A failed debit as its next step is worded from. */
export interface FailedDebitNextStep {
  failureCode: string | null;
  /** The try the app booked after it (a second try, or a re-send), if any. */
  retry: RetryStanding | null;
  /** It was itself a second try: there is never a third. */
  wasSecondTry: boolean;
  /** What the screen knows of whether the booked try will be made, and with what. */
  outlook?: RetryOutlook;
  /** Marked "not sent" and still being checked with Stripe: it is sent again once that is certain. */
  isNotSentOpen?: boolean;
}

const NOT_SENT_OPEN_TEXT =
  "We are checking whether Stripe has it. If Stripe never had it, it is sent again once";

/**
 * What happens next after a failed debit, for the business. The direct
 * debit ended, or its bank details are wrong: only a new one helps. A try
 * was booked after it: its day, or what became of it (`retryNextStepText`).
 * Otherwise the app tries nothing more by itself.
 */
export function debitNextStepText(failed: FailedDebitNextStep, today: string): string {
  const group = debitFailureGroup(failed.failureCode);
  if (group === "direct_debit_ended" || group === "bank_details") {
    return NEW_DIRECT_DEBIT_TEXT;
  }
  if (failed.retry) {
    return retryNextStepText(failed.retry, today, failed.outlook);
  }
  if (failed.wasSecondTry) {
    // Only a refusal by the Renter's bank is "not paid either": one never sent was not theirs.
    return group === "renter_bank" ? SECOND_TRY_FAILED_TEXT : SECOND_TRY_ENDED_TEXT;
  }
  return failed.isNotSentOpen ? NOT_SENT_OPEN_TEXT : NO_SECOND_TRY_TEXT;
}

/** What a Renter is told of whether a failed debit will be tried again. */
export interface RenterNextTry {
  /** The second try's day; none when the debit will not be tried again. */
  secondTryOn: string | null;
  /** The charges of the debit the second try will not carry, in the Renter's words. */
  leftOut: readonly string[];
  /** The day it was already tried again, when the email goes after that. */
  triedAgainOn?: string | null;
  /** The same email says their direct debit has ended: the try needs a new one. */
  needsNewDirectDebit?: boolean;
}

const NO_NEXT_TRY_TEXT = "We will not try this debit again automatically.";

/**
 * Whether a failed debit will be tried again, for the Renter it was taken
 * from: the day of the second try ("on or after") and the last day a try
 * is started, so the email is a whole notice of it, or that there will be
 * none. The last day is when the app last asks the bank: the money can
 * leave the account a banking day or two after, so it is never called the
 * last day of the debit itself. A one-off charge the second try will not
 * carry (the email goes too late to be its notice) is named as left out.
 * Never a reason, a total or a fee. The year is always given: it may be
 * read later.
 */
export function renterNextTryText(next: RenterNextTry): string {
  const day = (isoDate: string): string => formatShortCalendarDate(isoDate, "");
  if (next.triedAgainOn) {
    return `We tried this debit again on ${day(next.triedAgainOn)}. Anything of it that try did not take will not be tried again automatically.`;
  }
  if (next.secondTryOn === null) {
    return NO_NEXT_TRY_TEXT;
  }
  const days = `on or after ${day(next.secondTryOn)}, and will not start a new try after ${day(retryLastDay(next.secondTryOn))}`;
  const ifDirectDebit = next.needsNewDirectDebit
    ? ", if you have set up a new direct debit by then"
    : "";
  const tryAgain = `We will try again ${days}${ifDirectDebit}`;
  if (next.leftOut.length === 0) {
    return `${tryAgain}.`;
  }
  // "This debit's part": a charge split over weeks still has its later parts debited with their weeks.
  const those = next.leftOut.length === 1 ? "that part" : "those parts";
  return `${tryAgain}, but not for this debit's part of: ${next.leftOut.join("; ")}. We will not try ${those} again automatically.`;
}

/** Whether a notice has waited so long that the direct debit's own end may now be told. */
export function isMandateEndSettled(createdAt: Date, now: Date): boolean {
  return now.getTime() - createdAt.getTime() >= MANDATE_END_SETTLE_MS;
}

/** A Renter's notice as the business's screens read it. */
export interface RenterNoticeStanding {
  state: NoticeState;
  sentAt: Date | null;
}

const RENTER_NOTICE_TEXTS: Readonly<Record<Exclude<NoticeState, "sent">, string>> = {
  waiting: `The Renter will be emailed (${RENTER_EMAIL_HOURS_TEXT})`,
  held_week: "Email to the Renter held: three already sent in the last 7 days",
  held_month: "Email to the Renter held: ten already sent in the last 30 days",
  held_paused: "The Renter was not emailed: debits are paused for this rental",
  no_address: "The Renter has no email address. Call them",
  no_contact:
    "The Renter was not emailed: Business details has no phone or email for them to reach you. Call them",
  gave_up: "The email to the Renter could not be sent. Call them",
  covered: "The Renter was told in the email about the failed debit",
  withdrawn: "The Renter was not emailed: it was no longer needed",
};
/** No notice for the Renter: the failure was not their bank's, or is not clear enough to say. */
const RENTER_NOT_TOLD_TEXT = "The Renter is not emailed about this one";

/**
 * What the Renter has been told about a failure, for the business: on the
 * rental page and in the business's own email. Never the address.
 */
export function renterToldText(
  notice: RenterNoticeStanding | null,
  clock: { timeZone: string; today: string },
): string {
  if (notice === null) {
    return RENTER_NOT_TOLD_TEXT;
  }
  if (notice.state !== "sent") {
    return RENTER_NOTICE_TEXTS[notice.state];
  }
  return notice.sentAt === null
    ? "An email was sent to the Renter"
    : `An email was sent to the Renter on ${formatShortDayInTimeZone(notice.sentAt, clock.timeZone, clock.today)}`;
}
