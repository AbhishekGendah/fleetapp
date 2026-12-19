import { addDays, addWorkingDays } from "./calendar-dates";
import { debitFailureRule } from "./debit-failures";
import type { PaymentPurpose } from "./direct-debits";
import { formatShortCalendarDate } from "./format-date-time";
import { MINIMUM_ONE_OFF_NOTICE_DAYS } from "./one-off-notice";
import {
  type DebitedRental,
  type DebitPartOutcome,
  type DebitTryKind,
  isRentalOpenForDebit,
} from "./weekly-debits";

/**
 * Trying a failed debit again (docs/plans/phase-4-slice-6c.md, approved
 * 19 Dec 2026). The app itself tries a part of a debit again at most
 * twice, never twice for the same reason: one second try after the
 * Renter's bank did not pay and gave no reason, and one re-send of a debit
 * that never reached Stripe (ours, never counted against the Renter). Each
 * is booked as a row with the failure and made by the nightly run. The
 * rules here decide when one is booked, when it is made, waits, lapses or
 * stops, and how each reads.
 */

/** What the app books after a failed debit: both are also kinds of try (`DEBIT_TRY_KINDS`). */
export const DEBIT_RETRY_KINDS = [
  "second_try",
  "resend",
] as const satisfies readonly DebitTryKind[];
export type DebitRetryKind = (typeof DEBIT_RETRY_KINDS)[number];

/**
 * Where a booked try stands. Every state but "booked" is final.
 * - made: its debit was asked for.
 * - nothing_owing: nothing was left to take (paid another way, or under
 *   Stripe's 50c), so no debit was made.
 * - lapsed: it could not be made within its days.
 * - stopped: it can never be made (no working direct debit, no notice, or
 *   the failed debit turned out not to be one).
 */
export const DEBIT_RETRY_STATES = ["booked", "made", "nothing_owing", "lapsed", "stopped"] as const;
export type DebitRetryState = (typeof DEBIT_RETRY_STATES)[number];

/** Why a booked try lapsed or was stopped. */
export const DEBIT_RETRY_REASONS = [
  "superseded",
  "no_direct_debit",
  "no_notice",
  "out_of_window",
  "business_cannot_debit",
  "paused",
  "rental_closed",
  "money_on_its_way",
  "not_made",
] as const;
export type DebitRetryReason = (typeof DEBIT_RETRY_REASONS)[number];

/** The second-try setting a business starts with, in working days (approved 3 Nov 2026). */
export const DEFAULT_SECOND_TRY_WORKING_DAYS = 3;
/** One digit in its box; 0 turns the second try off. */
export const MAXIMUM_SECOND_TRY_WORKING_DAYS = 5;
/**
 * A booked try not made within this many days of its day lapses: it never
 * fires late (a pause that lasted, a business suspended). The Renter's
 * email states this last day.
 */
export const RETRY_LAPSE_DAYS = 7;

/** The debits the app makes by itself: only these are ever tried again by it. */
const AUTOMATIC_DEBIT_PURPOSES: readonly PaymentPurpose[] = ["scheduled_debit", "one_off_debit"];
/** A second try follows a first try or its re-send; never another second try, or a try the business asked for. */
const TRIES_A_SECOND_TRY_FOLLOWS: readonly DebitTryKind[] = ["first", "resend"];

/** A failed debit as the booking rule reads it. */
export interface FailedDebitToRetry {
  purpose: PaymentPurpose;
  failureCode: string | null;
  /** For a debit "not sent": whether that is final (Stripe certainly has none). */
  isNotSentFinal: boolean;
  /** The kind of try each of its parts is; none for a debit with no parts recorded. */
  partTryKinds: readonly DebitTryKind[];
  /** Whether it is still the latest try of every one of its parts. */
  isLatestTry: boolean;
}

/**
 * Whether a debit's failure allows this kind of try (`DEBIT_FAILURE_RULES`):
 * a second try only where the Renter's bank did not pay and gave no reason,
 * a re-send only of a debit never sent, once that is final. The database
 * decides the same by itself (migration 0075); a test proves they agree.
 */
export function doesFailureAllowRetry(
  kind: DebitRetryKind,
  failed: { failureCode: string | null; isNotSentFinal: boolean },
): boolean {
  return (
    debitFailureRule(failed.failureCode).nextTry === kind &&
    (kind !== "resend" || failed.isNotSentFinal)
  );
}

/** A try to book: its kind and its day on the business's calendar. */
export interface RetryToBook {
  kind: DebitRetryKind;
  dueOn: string;
}

/**
 * What the app books when a debit's failure is recorded, if anything
 * (`DEBIT_FAILURE_RULES` decides which failures may be tried again):
 * - a second try, `secondTryWorkingDays` working days after the day the
 *   failure was recorded (`recordedOn`), unless the rental's setting is 0;
 * - a re-send the same night, only once "not sent" is final.
 * Never for a bond payment, a debit with no parts recorded (it could not
 * be sized), or one already tried again.
 */
export function retryToBook(
  debit: FailedDebitToRetry,
  booking: { recordedOn: string; secondTryWorkingDays: number },
): RetryToBook | null {
  const isRetryable =
    AUTOMATIC_DEBIT_PURPOSES.includes(debit.purpose) &&
    debit.partTryKinds.length > 0 &&
    debit.isLatestTry;
  if (!isRetryable) {
    return null;
  }
  if (doesFailureAllowRetry("resend", debit)) {
    return debit.partTryKinds.every((kind) => kind === "first")
      ? { kind: "resend", dueOn: booking.recordedOn }
      : null;
  }
  const followsAllowed = debit.partTryKinds.every((kind) =>
    TRIES_A_SECOND_TRY_FOLLOWS.includes(kind),
  );
  return doesFailureAllowRetry("second_try", debit) &&
    followsAllowed &&
    booking.secondTryWorkingDays > 0
    ? {
        kind: "second_try",
        dueOn: addWorkingDays(booking.recordedOn, booking.secondTryWorkingDays),
      }
    : null;
}

/**
 * Whether a rental is open for a booked try. A second try was told to the
 * Renter with its day, so it is still made once the car is back (not on a
 * rental closed or cancelled); a re-send is made only while its first try
 * could be (`isRentalOpenForDebit`).
 */
export function isRentalOpenForRetry(
  retry: { kind: DebitRetryKind; purpose: PaymentPurpose },
  rental: DebitedRental,
): boolean {
  if (retry.kind === "second_try") {
    return rental.status === "active" || rental.status === "returned";
  }
  return isRentalOpenForDebit(
    retry.purpose === "scheduled_debit" ? "scheduled_debit" : "one_off_debit",
    rental,
  );
}

/** The last day a booked try may be made. */
export function retryLastDay(dueOn: string): string {
  return addDays(dueOn, RETRY_LAPSE_DAYS);
}

/** Whether a booked try's days have passed on `today` (the business's day). */
export function isRetryLapsed(dueOn: string, today: string): boolean {
  return today > retryLastDay(dueOn);
}

/**
 * Whether the Renter was told a second try's day in time for a one-off
 * charge to be part of it: their email went at least the rental's notice
 * days (never under the least allowed) before the day. No email, no
 * debit, as for a one-off charge's first try.
 */
export function isRetryNoticedInTime(input: {
  /** The business's day the Renter's email stating the day went; null when none has. */
  toldOn: string | null;
  noticeDays: number;
  dueOn: string;
}): boolean {
  if (input.toldOn === null) {
    return false;
  }
  const days = Math.max(input.noticeDays, MINIMUM_ONE_OFF_NOTICE_DAYS);
  return addDays(input.toldOn, days) <= input.dueOn;
}

/** What the nightly run finds when it looks at a booked try's rental, under the rental's lock. */
export interface RetryNight {
  /** The business's own day. */
  today: string;
  /** The failed debit is still failed for the reason the try was booked on, and not tried again since. */
  isStillFailedAsBooked: boolean;
  /** The business can make new debits now: not suspended or archived, its Stripe account ready. */
  canBusinessDebit: boolean;
  isPaused: boolean;
  /** The rental is open for this try: out or back for a second try; as for a first try for a re-send. */
  isRentalOpen: boolean;
  /** The Renter has a working direct debit tonight. */
  hasDirectDebit: boolean;
}

type RetryEnd =
  | { step: "end"; state: "lapsed" | "stopped"; reason: DebitRetryReason }
  | { step: "end"; state: "nothing_owing"; reason: null };

/** What comes of a booked try tonight before its parts are sized. */
export type RetryGate =
  { step: "size" } | { step: "wait"; reason: DebitRetryReason | "not_due" } | RetryEnd;

/**
 * Whether a booked try may be sized and made tonight. It waits while only
 * something that may pass holds it (the business cannot debit, the rental
 * is paused or closed), is stopped at once when it can never be made, and
 * lapses once its days have passed, with what was holding it as the
 * reason.
 */
export function retryGateOn(retry: { dueOn: string }, night: RetryNight): RetryGate {
  if (!night.isStillFailedAsBooked) {
    return { step: "end", state: "stopped", reason: "superseded" };
  }
  const holding = heldBy(night);
  if (isRetryLapsed(retry.dueOn, night.today)) {
    const reason = holding ?? (night.hasDirectDebit ? "not_made" : "no_direct_debit");
    return { step: "end", state: "lapsed", reason };
  }
  if (night.today < retry.dueOn) {
    return { step: "wait", reason: "not_due" };
  }
  if (holding) {
    return { step: "wait", reason: holding };
  }
  return night.hasDirectDebit
    ? { step: "size" }
    : { step: "end", state: "stopped", reason: "no_direct_debit" };
}

/** What holds a try back for now, if anything, in the order it is told. */
function heldBy(night: RetryNight): DebitRetryReason | null {
  if (!night.canBusinessDebit) {
    return "business_cannot_debit";
  }
  if (night.isPaused) {
    return "paused";
  }
  return night.isRentalOpen ? null : "rental_closed";
}

/**
 * One part of the failed debit tonight: whether the try may carry it, and
 * what would come of it. The parts it may carry are sized together, as the
 * one debit they would be; a part it may not carry is sized alone, only to
 * tell whether anything is still owing for it.
 */
export interface RetryPartTonight {
  /** Why the try may not carry it; null when it may. */
  leftOutFor: "no_notice" | "out_of_window" | null;
  outcome: DebitPartOutcome;
}

/** What comes of a booked try once its parts are sized. */
export type RetryResult =
  { step: "make" } | { step: "wait"; reason: "money_on_its_way" } | RetryEnd;

/**
 * What comes of a booked try from its parts: made if any part it may carry
 * takes something; waiting while money on its way holds one; otherwise
 * ended. It ends as "nothing owing" only when nothing is: a part still
 * owing that it may not carry is named as the reason instead.
 */
export function retryResultOf(parts: readonly RetryPartTonight[]): RetryResult {
  const carried = parts.filter((part) => part.leftOutFor === null);
  if (carried.some((part) => part.outcome.kind === "taken")) {
    return { step: "make" };
  }
  if (carried.some((part) => part.outcome.kind === "waits")) {
    return { step: "wait", reason: "money_on_its_way" };
  }
  const stillOwing = parts.find(
    (part) => part.leftOutFor !== null && part.outcome.kind !== "left_out",
  );
  if (!stillOwing) {
    return { step: "end", state: "nothing_owing", reason: null };
  }
  return stillOwing.leftOutFor === "no_notice"
    ? { step: "end", state: "stopped", reason: "no_notice" }
    : { step: "end", state: "lapsed", reason: "out_of_window" };
}

/** A booked try as the business's screens read it. */
export interface RetryStanding {
  kind: DebitRetryKind;
  state: DebitRetryState;
  reason: DebitRetryReason | null;
  dueOn: string;
  /** The business's day it was made or ended; null while booked. */
  endedOn: string | null;
}

/**
 * Where a try stands on `today`: one still booked whose days have passed
 * reads as lapsed, though the run has not yet recorded it (a business
 * that is suspended is not visited).
 */
export function retryStateOn(
  retry: Pick<RetryStanding, "state" | "dueOn">,
  today: string,
): DebitRetryState {
  return retry.state === "booked" && isRetryLapsed(retry.dueOn, today) ? "lapsed" : retry.state;
}

/** The day a second try still to come is booked for, to tell people; null when none is coming. */
export function secondTryDayOf(retry: RetryStanding | null, today: string): string | null {
  return retry?.kind === "second_try" && retryStateOn(retry, today) === "booked"
    ? retry.dueOn
    : null;
}

const RETRY_REASON_TEXTS: Readonly<Record<DebitRetryReason, string>> = {
  superseded: "it was no longer needed",
  no_direct_debit: "the Renter has no working direct debit. Ask the Renter for a new one",
  no_notice:
    "the Renter was not emailed its day in time for a one-off charge. Collect it another way",
  out_of_window: "its week, or the notice the Renter was emailed, had passed",
  business_cannot_debit: "your business could not take debits (suspended, or Stripe not ready)",
  paused: "automatic debits were paused for this rental",
  rental_closed: "the rental was closed or cancelled",
  money_on_its_way: "other money was already on its way for this rental",
  not_made: `it could not be made within ${RETRY_LAPSE_DAYS} days of its day`,
};

/** Each kind's own words: what is coming, what was done, and what was not. */
const RETRY_WORDS: Readonly<
  Record<
    DebitRetryKind,
    { booked: string; whilePaused: string; made: string; notNeeded: string; notMade: string }
  >
> = {
  second_try: {
    booked: "We'll try again on or after",
    whilePaused: "A second try is booked, but automatic debits are paused: it is made only if",
    made: "Tried again on",
    notNeeded: "No second try was needed: it was paid another way",
    notMade: "The second try was not made",
  },
  resend: {
    booked: "We'll send it again overnight, on or after",
    whilePaused: "It is to be sent again, but automatic debits are paused: it is sent only if",
    made: "Sent again on",
    notNeeded: "Not sent again: it was paid another way",
    notMade: "Not sent again",
  },
};

/**
 * What happens next after a failed debit that has a try booked, for the
 * business: its day ("on or after", because Stripe sends a debit on the
 * next banking day), or what became of it. While the rental's automatic
 * debits are paused a booked try waits, so it says by when they would have
 * to be resumed, never that it will be made.
 */
export function retryNextStepText(retry: RetryStanding, today: string, isPaused = false): string {
  const words = RETRY_WORDS[retry.kind];
  const day = (isoDate: string): string => formatShortCalendarDate(isoDate, today);
  switch (retryStateOn(retry, today)) {
    case "booked":
      return isPaused
        ? `${words.whilePaused} they are resumed by ${day(retryLastDay(retry.dueOn))}`
        : `${words.booked} ${day(retry.dueOn)}`;
    case "made":
      return `${words.made} ${day(retry.endedOn ?? retry.dueOn)}`;
    case "nothing_owing":
      return words.notNeeded;
    case "lapsed":
    case "stopped":
      return `${words.notMade}: ${RETRY_REASON_TEXTS[retry.reason ?? "not_made"]}`;
  }
}

/** Said of a second try that was itself not paid: there is never a third. */
export const SECOND_TRY_FAILED_TEXT = "The second try was not paid either. No more automatic tries";

/**
 * Said under a failed debit whose try was made without some of its
 * charges, while they are still owing: nothing collects them by itself.
 */
export function retryLeftOutText(kind: DebitRetryKind, charges: readonly string[]): string | null {
  if (charges.length === 0) {
    return null;
  }
  const from = kind === "second_try" ? "the second try" : "the debit sent again";
  return `Left out of ${from}: ${charges.join("; ")}. Collect it another way`;
}

const RESUME_TEXT =
  "Weekly debits start again from the next rent week. Weeks that began while paused stay owing, to collect another way.";

/**
 * What resuming a rental's automatic debits will do, said before it is
 * done: debits start again, and a second try or re-send still booked
 * inside its days is then made at the next nightly run, so the business
 * is not surprised by it.
 */
export function resumeDebitsText(retries: readonly RetryStanding[], today: string): string {
  const waiting = retries.filter((retry) => retryStateOn(retry, today) === "booked").length;
  if (waiting === 0) {
    return RESUME_TEXT;
  }
  const what =
    waiting === 1
      ? "A failed debit's second try (or a debit to be sent again) is still booked: it"
      : `${waiting} failed debits have a second try (or a debit to be sent again) still booked: they`;
  return `${RESUME_TEXT} ${what} will be made at the next nightly run.`;
}
