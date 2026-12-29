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
 * be sized), or one already tried again. Nor a second try of a one-off
 * charge's own debit whose day would come before the notice a one-off
 * charge needs could run, even from an email sent today: it could never
 * be made, so no day is told for it.
 */
export function retryToBook(
  debit: FailedDebitToRetry,
  booking: { recordedOn: string; secondTryWorkingDays: number; oneOffNoticeDays: number },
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
  const isBookable =
    doesFailureAllowRetry("second_try", debit) &&
    followsAllowed &&
    booking.secondTryWorkingDays > 0;
  if (!isBookable) {
    return null;
  }
  const dueOn = addWorkingDays(booking.recordedOn, booking.secondTryWorkingDays);
  const canBeNoticed =
    debit.purpose !== "one_off_debit" ||
    isRetryNoticedInTime({
      toldOn: booking.recordedOn,
      noticeDays: booking.oneOffNoticeDays,
      dueOn,
    });
  return canBeNoticed ? { kind: "second_try", dueOn } : null;
}

/**
 * Whether a rental is open for a booked try: wherever its first try could
 * be made (`isRentalOpenForDebit`: a week's debit while the car is out, a
 * charge's own debit also before pickup and once the car is back). A
 * second try was told to the Renter with its day, so a week's is also
 * still made once the car is back; never on a rental closed or cancelled.
 * A re-send is made only where its first try still could be.
 */
export function isRentalOpenForRetry(
  retry: { kind: DebitRetryKind; purpose: PaymentPurpose },
  rental: DebitedRental,
): boolean {
  const isOpenForFirstTry = isRentalOpenForDebit(
    retry.purpose === "scheduled_debit" ? "scheduled_debit" : "one_off_debit",
    rental,
  );
  return isOpenForFirstTry || (retry.kind === "second_try" && rental.status === "returned");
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
  /**
   * The Renter's email about the failed debit is still waiting to go. Not
   * so once it has gone, or has ended without being sent (no address, held
   * by the limits, given up): that is final, so nothing more is waited for.
   */
  isRenterStillToBeEmailed: boolean;
}

type RetryEnd =
  | { step: "end"; state: "lapsed" | "stopped"; reason: DebitRetryReason }
  | { step: "end"; state: "nothing_owing"; reason: null };

/** What comes of a booked try tonight before its parts are sized. */
export type RetryGate =
  | { step: "size" }
  | { step: "wait"; reason: DebitRetryReason | "not_due" | "renter_not_emailed" }
  | RetryEnd;

/**
 * Whether a booked try may be sized and made tonight. It waits while only
 * something that may pass holds it (the business cannot debit, the rental
 * is paused or closed), is stopped at once when it can never be made, and
 * lapses once its days have passed, with what was holding it as the
 * reason.
 *
 * It also waits while the Renter's email about the failed debit is still
 * to go (Abhi, 29 Dec 2026): a second try is there to give the Renter the
 * chance to put money in the account, which they can only take once they
 * have heard. So the try is made at the first run after the email went,
 * on or after its day. That wait ends by itself: the email goes in the
 * next hours a Renter may be emailed, or ends unsent within 3 days.
 *
 * A try with no working direct debit is stopped before the email is
 * waited for, as it always was: the email, composed after, then says
 * truthfully that the debit will not be tried again, and carries the way
 * to set up a new direct debit (review, finding 2).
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
  if (!night.hasDirectDebit) {
    return { step: "end", state: "stopped", reason: "no_direct_debit" };
  }
  return night.isRenterStillToBeEmailed
    ? { step: "wait", reason: "renter_not_emailed" }
    : { step: "size" };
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
 * reads as lapsed, though no run has recorded it yet (an archived business
 * is no longer visited, and a run may not have come round).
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
  rental_closed: "the rental was no longer open for it",
  not_made: `it could not be made within ${RETRY_LAPSE_DAYS} days of its day`,
};

/** What a screen can know is holding a booked try for now. */
export type RetryHold = "paused" | "rental_closed" | "no_direct_debit";

/**
 * How much of the failed debit a booked second try will carry, as far as
 * can be said yet: all of it, the week's rent only (its one-off charges
 * were not noticed in time), or nothing (it was one-off charges only).
 */
export type RetryCarry = "all" | "rent_only" | "none";

/**
 * How much a booked second try will carry (`RetryCarry`). A one-off charge
 * is carried only if the Renter was emailed the day in time
 * (`isRetryNoticedInTime`). While that email could still go in time,
 * nothing is said against it.
 */
export function retryCarryOf(
  retry: { kind: DebitRetryKind; dueOn: string; toldOn: string | null },
  debit: { hasRentPart: boolean; hasOneOffPart: boolean },
  notice: {
    today: string;
    noticeDays: number;
    /** The Renter's email about the failure has not gone yet and still may. */
    canRenterStillBeTold: boolean;
  },
): RetryCarry {
  if (retry.kind !== "second_try" || !debit.hasOneOffPart) {
    return "all";
  }
  const isInTimeIfToldOn = (toldOn: string | null): boolean =>
    isRetryNoticedInTime({ toldOn, noticeDays: notice.noticeDays, dueOn: retry.dueOn });
  const mayStillBeInTime =
    retry.toldOn === null && notice.canRenterStillBeTold && isInTimeIfToldOn(notice.today);
  if (isInTimeIfToldOn(retry.toldOn) || mayStillBeInTime) {
    return "all";
  }
  return debit.hasRentPart ? "rent_only" : "none";
}

/** What a screen knows beyond the try's own row, to word it truthfully. */
export interface RetryOutlook {
  /** What is holding it for now, if the screen knows of anything. */
  hold?: RetryHold | null;
  /** How much of the failed debit it will carry. */
  carry?: RetryCarry;
  /** The money the line is about was left out of the try that was made. */
  isLeftOut?: boolean;
}

/** The days a booked try's words give: its day and the last day it can be made. */
interface RetryDays {
  due: string;
  last: string;
}

/** Each kind's own words: what is coming, what was done, and what was not. */
const RETRY_WORDS: Readonly<
  Record<
    DebitRetryKind,
    {
      booked: string;
      held: Readonly<Record<RetryHold, (days: RetryDays) => string>>;
      made: string;
      notNeeded: string;
      notMade: string;
    }
  >
> = {
  second_try: {
    booked: "We'll try again on or after",
    held: {
      // The night's run on the last day comes before the business's working day: "before", not "by".
      paused: ({ last }) =>
        `A second try is booked, but automatic debits are paused: it is made only if they are resumed before ${last}`,
      rental_closed: () =>
        "A second try was booked, but the rental is no longer open for it: it will not be made",
      no_direct_debit: ({ due }) =>
        `A second try is booked for on or after ${due}, but the Renter has no working direct debit: it is made only if they have one by then`,
    },
    made: "Tried again on",
    notNeeded: "No second try was needed: nothing was left to take",
    notMade: "The second try was not made",
  },
  resend: {
    booked: "We'll send it again overnight, on or after",
    held: {
      // A week's rent is never sent again once debits were paused (weeks before a resume are
      // not debited), so nothing is promised of a resume.
      paused: () =>
        "It was to be sent again, but automatic debits are paused: it is not sent while they are. Collect it another way",
      rental_closed: () =>
        "It was to be sent again, but the rental is no longer open for it: it will not be",
      no_direct_debit: () => "It is sent again only if the Renter has a working direct debit",
    },
    made: "Sent again on",
    notNeeded: "Not sent again: nothing was left to take",
    notMade: "Not sent again",
  },
};

const NOT_NOTICED_TEXT =
  "No second try: the Renter was not emailed its day in time for a one-off charge. Collect it another way";
const RENT_ONLY_TEXT =
  "for the rent only: its one-off charges are left out, as the Renter was not emailed the day in time";
const LEFT_OUT_OF_MADE_TEXT = "without what is still owing here: collect it another way";

/** A try still booked: what holds it, how much it will carry, or simply its day. */
function bookedRetryText(retry: RetryStanding, days: RetryDays, outlook: RetryOutlook): string {
  const words = RETRY_WORDS[retry.kind];
  if (outlook.carry === "none") {
    return NOT_NOTICED_TEXT;
  }
  if (outlook.hold) {
    return words.held[outlook.hold](days);
  }
  const booked = `${words.booked} ${days.due}`;
  return outlook.carry === "rent_only" ? `${booked}, ${RENT_ONLY_TEXT}` : booked;
}

/**
 * What happens next after a failed debit that has a try booked, for the
 * business: its day ("on or after", because Stripe sends a debit on the
 * next banking day), or what became of it. A booked try is only promised
 * as far as the screen knows it will be made (`RetryOutlook`): one held
 * says what would free it, and one that will leave a one-off charge out
 * says so beforehand.
 */
export function retryNextStepText(
  retry: RetryStanding,
  today: string,
  outlook: RetryOutlook = {},
): string {
  const words = RETRY_WORDS[retry.kind];
  const day = (isoDate: string): string => formatShortCalendarDate(isoDate, today);
  switch (retryStateOn(retry, today)) {
    case "booked":
      return bookedRetryText(
        retry,
        { due: day(retry.dueOn), last: day(retryLastDay(retry.dueOn)) },
        outlook,
      );
    case "made": {
      const made = `${words.made} ${day(retry.endedOn ?? retry.dueOn)}`;
      return outlook.isLeftOut ? `${made}, ${LEFT_OUT_OF_MADE_TEXT}` : made;
    }
    case "nothing_owing":
      return words.notNeeded;
    case "lapsed":
    case "stopped":
      return `${words.notMade}: ${RETRY_REASON_TEXTS[retry.reason ?? "not_made"]}`;
  }
}

/** Said of a second try the Renter's bank did not pay either: there is never a third. */
export const SECOND_TRY_FAILED_TEXT = "The second try was not paid either. No more automatic tries";
/** Said of a second try that ended some other way (never sent, refused by Stripe): not the bank's doing. */
export const SECOND_TRY_ENDED_TEXT = "This was the second try. No more automatic tries";

/**
 * Said under a failed debit whose try was made without some of its
 * charges, while they are still owing: nothing collects them by itself.
 * A split charge's later parts are still debited with their own weeks, so
 * only "that part" is said to need collecting.
 */
export function retryLeftOutText(kind: DebitRetryKind, charges: readonly string[]): string | null {
  if (charges.length === 0) {
    return null;
  }
  const from = kind === "second_try" ? "the second try" : "the debit sent again";
  return `Left out of ${from}: ${charges.join("; ")}. Collect that part another way`;
}

/** A booked try as Resume's question reads it. */
export interface ResumableRetry extends RetryStanding {
  /** The Renter's email about the failed debit is still waiting to go: its try waits for it. */
  isRenterStillToBeEmailed: boolean;
}

const RESUME_TEXT =
  "Weekly debits start again from the next rent week. Weeks that began while paused stay owing, to collect another way.";

/**
 * What resuming a rental's automatic debits will do, said before it is
 * done: debits start again, and a second try still booked that a later
 * night can still make is then made, so the business is not surprised by
 * it. A try waits for the Renter's email about the failure, so where that
 * email is still to go the next nightly run is promised only after it;
 * never of an email that has ended unsent, which nothing waits for. One on
 * its last day is not counted (that day's run has been), nor a re-send (a
 * week's rent is not sent again after a pause).
 */
export function resumeDebitsText(retries: readonly ResumableRetry[], today: string): string {
  const stillToMake = retries.filter(
    (retry) =>
      retry.kind === "second_try" && retry.state === "booked" && today < retryLastDay(retry.dueOn),
  );
  const [only, ...others] = stillToMake;
  if (!only) {
    return RESUME_TEXT;
  }
  const afterEmail = stillToMake.some((retry) => retry.isRenterStillToBeEmailed)
    ? " after the Renter has been emailed about it"
    : "";
  const nextRun = `at the next nightly run${afterEmail}`;
  if (others.length > 0) {
    return `${RESUME_TEXT} ${stillToMake.length} failed debits have a second try still booked: each will be made ${nextRun}, or on its own day if that is later.`;
  }
  const when =
    only.dueOn > today ? `on or after ${formatShortCalendarDate(only.dueOn, today)}` : nextRun;
  return `${RESUME_TEXT} A failed debit's second try is still booked: it will be made ${when}.`;
}
