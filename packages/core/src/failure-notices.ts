import { formatShortCalendarDate, formatShortDayInTimeZone } from "./format-date-time";
import {
  debitFailureGroup,
  debitFailureRule,
  debitFailureText,
  type DebitFailureSource,
} from "./debit-failures";
import { utcToLocalDateTime } from "./local-date-time";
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
 * - gave_up: sending kept failing; the business's screens are the record.
 * - covered: a direct debit's end already told in a failed debit's notice.
 * - withdrawn: there was nothing left to tell by the time it could be sent:
 *   a debit marked "not sent" that Stripe had after all, charges paid
 *   another way first, a direct debit already replaced by a new one.
 */
export const NOTICE_STATES = [
  "waiting",
  "sent",
  "held_week",
  "held_month",
  "held_paused",
  "no_address",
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
] as const satisfies readonly NoticeState[];

/**
 * Which wording a notice was sent in. Kept on the row in place of the text
 * or the address (rule 7). Raise it whenever what an email says changes.
 */
export const FAILURE_NOTICE_WORDING_VERSION = 1;

/** Who is told about a failure with this code: the business always, the Renter only when it was their bank. */
export function failureNoticeReaders(failureCode: string | null): NoticeReader[] {
  return debitFailureRule(failureCode).isRenterEmailed ? ["business", "renter"] : ["business"];
}

const MINUTES_PER_HOUR = 60;
/**
 * A Renter is emailed about a failed payment only between these times on
 * the business's clock (the regulators' debt collection guideline, RG 96,
 * "reasonable hours"; stress test C5). Both ends are inside the window.
 */
export const RENTER_EMAIL_FROM_MINUTE = 7 * MINUTES_PER_HOUR + 30;
export const RENTER_EMAIL_UNTIL_MINUTE = 21 * MINUTES_PER_HOUR;
/** The window in words, for the business's screens. */
export const RENTER_EMAIL_HOURS_TEXT = "between 7:30am and 9pm";

const LOCAL_TIME_PATTERN = /T(\d{2}):(\d{2})$/;

/** Whether a Renter may be emailed about a failed payment at this moment, on the business's clock. */
export function isRenterEmailHour(moment: Date, timeZone: string): boolean {
  const match = LOCAL_TIME_PATTERN.exec(utcToLocalDateTime(moment, timeZone));
  if (!match) {
    return false;
  }
  const minuteOfDay = Number(match[1]) * MINUTES_PER_HOUR + Number(match[2]);
  return minuteOfDay >= RENTER_EMAIL_FROM_MINUTE && minuteOfDay <= RENTER_EMAIL_UNTIL_MINUTE;
}

/**
 * The most failure emails a Renter gets about one rental: three in any 7
 * days and ten in any 30 (RG 96 section 5: "not more than three times per
 * week, or 10 times per month"). Past that the email is held for good and
 * the business is told.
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
export const BOND_NEXT_STEP_TEXT =
  "No second try: the Renter can pay again from their payments link";
/** A direct debit that ended with no failed debit to say why. */
export const DIRECT_DEBIT_ENDED_REASON_TEXT = "The Renter or their bank ended the direct debit";
/**
 * In the business's email, in place of a reason about the account holder
 * (the bank saying they may have died): an email can be read by more
 * people than the rental's page, which gives it.
 */
export const REASON_ON_RENTAL_PAGE_TEXT = "The reason is on the rental's page";
const CODES_NOT_WORDED_IN_EMAIL: readonly string[] = ["recipient_deceased"];

/** A failure's reason as the business's email gives it (`REASON_ON_RENTAL_PAGE_TEXT`). */
export function emailedFailureReason(
  failureCode: string | null,
  failureSource: DebitFailureSource | null,
): string {
  return failureCode !== null && CODES_NOT_WORDED_IN_EMAIL.includes(failureCode)
    ? REASON_ON_RENTAL_PAGE_TEXT
    : debitFailureText(failureCode, failureSource);
}
const NO_SECOND_TRY_TEXT = "No automatic second try";

/**
 * What happens next after a failed debit, for the business. The direct
 * debit ended, or its bank details are wrong: only a new one helps. The
 * Renter's bank did not pay and a second try is booked: its day ("on or
 * after", because Stripe sends it on the next banking day). Otherwise the
 * app tries nothing more by itself.
 */
export function debitNextStepText(
  failureCode: string | null,
  secondTryOn: string | null,
  today: string,
): string {
  const group = debitFailureGroup(failureCode);
  if (group === "direct_debit_ended" || group === "bank_details") {
    return NEW_DIRECT_DEBIT_TEXT;
  }
  if (group === "renter_bank" && secondTryOn !== null) {
    return `We'll try again on or after ${formatShortCalendarDate(secondTryOn, today)}`;
  }
  return NO_SECOND_TRY_TEXT;
}

/**
 * Whether a failed debit will be tried again, for the Renter it was taken
 * from: the day of the second try ("on or after"), or that there will be
 * none. Never a reason, a total or a fee.
 */
export function renterNextTryText(
  debitCount: number,
  secondTryOn: string | null,
  today: string,
): string | null {
  if (debitCount === 0) {
    return null;
  }
  if (secondTryOn !== null) {
    return `We will try again on or after ${formatShortCalendarDate(secondTryOn, today)}.`;
  }
  return debitCount === 1
    ? "We will not try this debit again automatically."
    : "We will not try these debits again automatically.";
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
  held_week: "Email to the Renter held: three already sent this week",
  held_month: "Email to the Renter held: ten already sent in the last 30 days",
  held_paused: "The Renter was not emailed: debits are paused for this rental",
  no_address: "The Renter has no email address. Call them",
  gave_up: "The email to the Renter could not be sent. Call them",
  covered: "The Renter was told in the email about the failed debit",
  withdrawn: "The Renter was not emailed: it was paid or put right first",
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
    ? "The Renter was emailed"
    : `The Renter was emailed on ${formatShortDayInTimeZone(notice.sentAt, clock.timeZone, clock.today)}`;
}
