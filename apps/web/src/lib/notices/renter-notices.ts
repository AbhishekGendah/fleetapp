import {
  describeErrorForLog,
  directDebitState,
  formatCents,
  formatLinkExpiryInTimeZone,
  hasFailureEndedDirectDebit,
  HELD_STATE_OF_LIMIT,
  isDirectDebitInHand,
  isMandateEndSettled,
  isNoticeBeingSent,
  isNoticeGivenUp,
  isRentalOpenForRetry,
  isRenterEmailHour,
  isRetryNoticedInTime,
  renterEmailLimitReached,
  renterNextTryText,
  secondTryDayOf,
  type NoticeState,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { withTenant } from "@fleetapp/db/tenant-context";
import { renderPaymentNotPaidEmail, type EmailMessage } from "@fleetapp/email";

import { lockPaymentRental } from "../bonds/bond-records";
import {
  hasFailedDebitStillOwing,
  selectRentalDebitFacts,
  type RentalDebitFacts,
} from "../debits/debit-facts";
import {
  type DebitRetryRow,
  markRetriesTold,
  retryFactsOf,
  type RetryFacts,
  selectRetries,
} from "../debits/debit-retry-records";
import {
  cancelPaymentsLinkBySystem,
  issuePaymentsLinkBySystem,
  type SystemPaymentsLink,
} from "../payments/payments-links";
import { rentalPaymentsIn, selectMandates } from "../payments/renter-payment-records";
import { renterLinkUrl } from "../renter-links/details-links";
import type { NoticeBusiness, NoticeDependencies, NoticeSendCount } from "./notice-business";
import {
  type DebitChargeLine,
  selectDebitChargeLines,
  selectNoticeParties,
  selectRentalsWithRenterNotices,
  selectWaitingFailureNotices,
  selectWaitingMandateEndNotices,
  type NoticeParty,
  type WaitingFailureNotice,
  type WaitingMandateEndNotice,
} from "./notice-queries";
import {
  claimNotices,
  markNoticesSent,
  selectRenterEmailTimes,
  settleNotices,
  type NoticeRef,
} from "./notice-rows";

/** A state a notice ends in without being sent. */
type SettledState = Exclude<NoticeState, "waiting" | "sent">;

/** A Renter's waiting notice of a failed payment, with whether anything is still owing for it. */
export type RenterFailureNotice = WaitingFailureNotice & { isStillOwing: boolean };

/** One rental's waiting Renter notices and the facts that decide each, all read under the rental's lock. */
export interface RenterNoticeFacts {
  now: Date;
  failures: readonly RenterFailureNotice[];
  mandateEnds: readonly WaitingMandateEndNotice[];
  party: Pick<NoticeParty, "renterEmail" | "isRenterArchived" | "isPaused">;
  /** The Renter's direct debits working, or new and being checked. */
  directDebitsInHand: readonly string[];
  /** When this rental's Renter was already emailed about a failure. */
  sentAts: readonly Date[];
  /** A Renter may be emailed at this moment (`isRenterEmailHour`). */
  isEmailHour: boolean;
  /** The business has a phone or an email on file for a Renter to answer to. */
  canBusinessBeReached: boolean;
}

/** What becomes of a rental's waiting Renter notices this run; any not named stay waiting. */
export interface RenterNoticePlan {
  settled: { state: SettledState; notices: NoticeRef[] }[];
  toSend: { failures: RenterFailureNotice[]; mandateEnds: WaitingMandateEndNotice[] };
}

type Verdict = SettledState | "send" | "wait";

/** Whether the rental's Renter can be emailed at all, whatever the notice says. */
function reachVerdict(notice: { createdAt: Date }, facts: RenterNoticeFacts): Verdict {
  if (isNoticeGivenUp(notice.createdAt, facts.now)) {
    return "gave_up";
  }
  if (facts.party.isRenterArchived) {
    return "withdrawn";
  }
  if (facts.party.isPaused) {
    return "held_paused";
  }
  if (!facts.party.renterEmail) {
    return "no_address";
  }
  return facts.canBusinessBeReached ? "send" : "no_contact";
}

/**
 * A failed payment's notice: withdrawn once it no longer tells the truth
 * (the payment is no longer failed, failed again for another reason that
 * has a notice of its own, or nothing is owing for it any more).
 */
function failureVerdict(notice: RenterFailureNotice, facts: RenterNoticeFacts): Verdict {
  if (isNoticeBeingSent(notice.lastTriedAt, facts.now)) {
    return "wait";
  }
  const { payment } = notice;
  const isStillTrue =
    payment.status === "failed" &&
    payment.failureCode === notice.failureCode &&
    notice.isStillOwing;
  return isStillTrue ? reachVerdict(notice, facts) : "withdrawn";
}

/**
 * A direct debit's own "ended" notice. Withdrawn when the Renter already
 * has another, or it ended with a failure about the account holder.
 * Covered only by a failed debit's notice that was sent; with one going in
 * this email it goes too, and while one is still to be decided it waits,
 * so the Renter is never left untold because that notice came to nothing.
 */
function mandateEndVerdict(
  notice: WaitingMandateEndNotice,
  facts: RenterNoticeFacts,
  failureVerdicts: ReadonlyMap<string, Verdict>,
): Verdict {
  if (isNoticeBeingSent(notice.lastTriedAt, facts.now)) {
    return "wait";
  }
  if (facts.directDebitsInHand.length > 0 || notice.isAboutAccountHolder) {
    return "withdrawn";
  }
  if (notice.covering === "sent") {
    return "covered";
  }
  const ofThisRental = facts.failures
    .filter(
      (failure) =>
        failure.payment.mandateId === notice.mandateId &&
        hasFailureEndedDirectDebit(failure.payment),
    )
    .map((failure) => failureVerdicts.get(failure.id));
  if (ofThisRental.includes("send")) {
    return "send";
  }
  // One of another rental's is decided when that rental is: the next run sees how it ended.
  if (
    ofThisRental.includes("wait") ||
    (ofThisRental.length === 0 && notice.covering === "waiting")
  ) {
    return "wait";
  }
  const reach = reachVerdict(notice, facts);
  return reach === "send" && !isMandateEndSettled(notice.createdAt, facts.now) ? "wait" : reach;
}

/**
 * Decides each of a rental's waiting Renter notices (step 6b, "The
 * Renter"): withdrawn when no longer needed, covered when a failed debit's
 * email already said the direct debit ended, given up after three days,
 * held while debits are paused, when there is nobody to email or to answer
 * to, or once the Renter has had the most emails allowed, and otherwise
 * sent together as one email. All of that at any hour, so the business is
 * never told "will be emailed" of one that never will be; the email itself
 * and the limits wait for the hours a Renter may be emailed.
 */
export function planRenterNotices(facts: RenterNoticeFacts): RenterNoticePlan {
  const failureVerdicts = new Map(
    facts.failures.map((notice) => [notice.id, failureVerdict(notice, facts)]),
  );
  const verdicts = [
    ...facts.failures.map((notice) => ({
      notice,
      verdict: failureVerdicts.get(notice.id) ?? "wait",
    })),
    ...facts.mandateEnds.map((notice) => ({
      notice,
      verdict: mandateEndVerdict(notice, facts, failureVerdicts),
    })),
  ];
  const limit = renterEmailLimitReached(facts.sentAts, facts.now);
  const stateOf = (verdict: Verdict): Verdict => {
    if (verdict !== "send") {
      return verdict;
    }
    if (!facts.isEmailHour) {
      return "wait";
    }
    return limit === null ? "send" : HELD_STATE_OF_LIMIT[limit];
  };
  const settled = new Map<SettledState, NoticeRef[]>();
  const toSend: RenterNoticePlan["toSend"] = { failures: [], mandateEnds: [] };
  for (const { notice, verdict } of verdicts) {
    const state = stateOf(verdict);
    if (state === "wait") {
      continue;
    }
    if (state !== "send") {
      settled.set(state, [...(settled.get(state) ?? []), notice]);
    } else if (notice.kind === "failure") {
      toSend.failures.push(notice);
    } else {
      toSend.mandateEnds.push(notice);
    }
  }
  return { settled: [...settled].map(([state, notices]) => ({ state, notices })), toSend };
}

/** An email made and its notices taken, ready to send once its step is saved. */
interface PreparedRenterEmail {
  message: EmailMessage;
  notices: NoticeRef[];
  /** The payments link made to go in it, to cancel if the email does not go. */
  link: SystemPaymentsLink | null;
  /** The second tries whose day it states: recorded as told once it has gone. */
  toldRetryIds: string[];
}

/** Whether a failed debit will be tried again, as its Renter's email says it, and the try whose day that states. */
interface RenterNextTry {
  text: string;
  toldRetryId: string | null;
}

/**
 * What the Renter is told of a failed debit's second try
 * (docs/plans/phase-4-slice-6c.md): its day, when one is booked and still
 * to come. This email is the notice of it for a one-off charge, so a
 * charge is named as left out when the email goes fewer than the rental's
 * notice days before that day (the try is then made without it). A debit
 * of one-off charges only that would all be left out is told as not tried
 * again: nothing of it will be.
 */
export function renterNextTryOf(
  retry: DebitRetryRow | null,
  charges: readonly DebitChargeLine[],
  clock: {
    today: string;
    noticeDays: number;
    needsNewDirectDebit?: boolean;
    /** The rental is no longer open for the try (closed or cancelled since): it will not be made. */
    isRentalClosedForIt?: boolean;
  },
): RenterNextTry {
  // Tried again before this email could go (a short setting, or a send that kept failing):
  // never "we will not try again" of money already on its way (finding C2).
  if (retry?.kind === "second_try" && retry.state === "made") {
    const triedAgainOn = retry.endedOn ?? retry.dueOn;
    return {
      text: renterNextTryText({ secondTryOn: null, leftOut: [], triedAgainOn }),
      toldRetryId: null,
    };
  }
  // Never a day for a try the night will not make.
  const secondTryOn = clock.isRentalClosedForIt ? null : secondTryDayOf(retry, clock.today);
  const isNoticeEnough =
    secondTryOn !== null &&
    isRetryNoticedInTime({
      toldOn: clock.today,
      noticeDays: clock.noticeDays,
      dueOn: secondTryOn,
    });
  const leftOut = isNoticeEnough
    ? []
    : charges.filter((charge) => charge.isOneOff).map((charge) => charge.description);
  if (retry === null || secondTryOn === null || leftOut.length >= charges.length) {
    return { text: renterNextTryText({ secondTryOn: null, leftOut: [] }), toldRetryId: null };
  }
  const { needsNewDirectDebit } = clock;
  return {
    text: renterNextTryText({ secondTryOn, leftOut, needsNewDirectDebit }),
    toldRetryId: retry.id,
  };
}

/**
 * Whether a failed debit's second try was made and is still on its way.
 * Its Renter is still owed the email about the failure, worded as "we
 * tried again": a second debit never reaches their bank with no word of
 * the first (review of step 6c part 1, finding C2).
 */
function isSecondTryOnItsWay(
  retries: RetryFacts,
  debitFacts: RentalDebitFacts,
  paymentId: string,
): boolean {
  const retry = retries.after.get(paymentId);
  return (
    retry?.kind === "second_try" &&
    retry.state === "made" &&
    debitFacts.parts.some(
      (part) => part.paymentId === retry.madePaymentId && part.status === "pending",
    )
  );
}

/** The rental's waiting notices and what decides them, read under its lock. */
async function readRenterNoticeFacts(
  tx: AnyTransaction,
  business: NoticeBusiness,
  rental: { id: string; renterId: string; bondCents: number },
  now: Date,
): Promise<(RenterNoticeFacts & { party: NoticeParty }) | null> {
  const { operatorId } = business;
  const scope = { rentalId: rental.id };
  const failures = await selectWaitingFailureNotices(tx, operatorId, "renter", scope);
  const mandateEnds = await selectWaitingMandateEndNotices(tx, operatorId, "renter", scope);
  const party = (await selectNoticeParties(tx, operatorId, [rental.id])).get(rental.id);
  if (!party || failures.length + mandateEnds.length === 0) {
    return null;
  }
  const due = await rentalPaymentsIn(tx, operatorId, rental);
  const debitFacts = await selectRentalDebitFacts(tx, operatorId, rental.id);
  const mandates = await selectMandates(tx, operatorId, rental.renterId);
  const retries = retryFactsOf(
    await selectRetries(tx, operatorId, { paymentIds: failures.map((each) => each.payment.id) }),
  );
  return {
    now,
    failures: failures.map((notice) => ({
      ...notice,
      isStillOwing:
        notice.payment.purpose === "bond"
          ? due.bond.toCollectCents > 0
          : hasFailedDebitStillOwing(debitFacts, notice.payment.id) ||
            isSecondTryOnItsWay(retries, debitFacts, notice.payment.id),
    })),
    mandateEnds,
    party,
    directDebitsInHand: mandates
      .filter((mandate) => isDirectDebitInHand(directDebitState([mandate])))
      .map((mandate) => mandate.id),
    sentAts: await selectRenterEmailTimes(tx, operatorId, rental.id, now),
    isEmailHour: isRenterEmailHour(now, business.timeZone),
    canBusinessBeReached: business.contactWays !== "",
  };
}

/**
 * Whether the email says the Renter's direct debit has ended: a notice of
 * its end is in it, or a debit that failed with a reason that ends one,
 * and the Renter has no other in hand. Read from the failure's own reason
 * and the direct debit it was taken under, never from whether Stripe's
 * word of the end has reached us yet: the two arrive apart, in either
 * order. Never for a bond, which is paid under no direct debit.
 */
function hasDirectDebitEndedIn(
  facts: RenterNoticeFacts,
  toSend: RenterNoticePlan["toSend"],
): boolean {
  const endingFailures = toSend.failures.filter((notice) =>
    hasFailureEndedDirectDebit(notice.payment),
  );
  if (toSend.mandateEnds.length + endingFailures.length === 0) {
    return false;
  }
  const ended = new Set([
    ...toSend.mandateEnds.map((notice) => notice.mandateId),
    ...endingFailures.map((notice) => notice.payment.mandateId),
  ]);
  return facts.directDebitsInHand.every((mandateId) => ended.has(mandateId));
}

/**
 * The email's own words for what is being sent. A link goes with a direct
 * debit that ended (to set up a new one) and with a bond payment (to pay it
 * again), where the business can still take payments by Stripe.
 */
async function renterEmailOf(
  deps: NoticeDependencies,
  tx: AnyTransaction,
  business: NoticeBusiness,
  facts: RenterNoticeFacts & { party: NoticeParty },
  toSend: RenterNoticePlan["toSend"],
): Promise<Omit<PreparedRenterEmail, "notices"> | null> {
  const hasDirectDebitEnded = hasDirectDebitEndedIn(facts, toSend);
  const debits = toSend.failures.filter((notice) => notice.payment.purpose !== "bond");
  const wantsLink = hasDirectDebitEnded || debits.length < toSend.failures.length;
  const link =
    wantsLink && business.isStripeOffered && business.linkUserId !== null
      ? await issuePaymentsLinkBySystem(tx, business.operatorId, {
          rentalId: facts.party.rentalId,
          createdByUserId: business.linkUserId,
          now: facts.now,
        })
      : null;
  // A link's codes go to the address read under the Renter's lock: the email goes there too.
  const to = link?.email ?? facts.party.renterEmail;
  if (!to) {
    return null;
  }
  const debitIds = debits.map((notice) => notice.payment.id);
  const charges = await selectDebitChargeLines(tx, business.operatorId, debitIds);
  const retries = retryFactsOf(
    await selectRetries(tx, business.operatorId, { paymentIds: debitIds }),
  );
  const nextTries = new Map(
    debits.map(({ payment }) => {
      const retry = retries.after.get(payment.id) ?? null;
      return [
        payment.id,
        renterNextTryOf(retry, charges.get(payment.id) ?? [], {
          today: business.today,
          noticeDays: facts.party.oneOffNoticeDays,
          // The same email says their direct debit ended: the try is made only with a new one.
          needsNewDirectDebit: hasDirectDebitEnded,
          isRentalClosedForIt:
            retry !== null &&
            !isRentalOpenForRetry({ kind: retry.kind, purpose: payment.purpose }, facts.party),
        }),
      ];
    }),
  );
  const message = await renderPaymentNotPaidEmail({
    to,
    replyTo: business.replyTo,
    renterName: facts.party.greetingName,
    operatorName: business.operatorName,
    rentalSummary: facts.party.rentalSummary,
    payments: toSend.failures.map((notice) => ({
      kind: notice.payment.purpose === "bond" ? "bond" : "debit",
      amount: formatCents(notice.payment.amountCents),
      forLines: (charges.get(notice.payment.id) ?? []).map((charge) => charge.description),
      nextTry: nextTries.get(notice.payment.id)?.text ?? null,
    })),
    hasDirectDebitEnded,
    link: link
      ? {
          url: renterLinkUrl(deps.appUrl, link.token),
          validUntil: formatLinkExpiryInTimeZone(link.expiresAt, business.timeZone),
        }
      : null,
    howToPayLines: business.howToPayLines,
    contactWays: business.contactWays,
  });
  const toldRetryIds = [...nextTries.values()].flatMap((next) => next.toldRetryId ?? []);
  return { message, link, toldRetryIds };
}

/**
 * One rental's step before its email goes: under the rental's lock, each
 * waiting notice is decided from the records as they stand now, the ones
 * that will never be sent are ended, and the rest are taken and put in
 * one email. Saved before the email is sent, so a link is never emailed
 * unless it was saved (review KS-5).
 */
async function prepareRenterEmail(
  deps: NoticeDependencies,
  business: NoticeBusiness,
  rentalId: string,
  now: Date,
): Promise<PreparedRenterEmail | null> {
  const { operatorId } = business;
  return withTenant(deps.database, operatorId, async (tx) => {
    const rental = await lockPaymentRental(tx, operatorId, rentalId);
    const facts = rental ? await readRenterNoticeFacts(tx, business, rental, now) : null;
    if (!facts) {
      return null;
    }
    const plan = planRenterNotices(facts);
    for (const { state, notices } of plan.settled) {
      await settleNotices(tx, operatorId, notices, state, now);
    }
    const notices: NoticeRef[] = [...plan.toSend.failures, ...plan.toSend.mandateEnds];
    if (notices.length === 0) {
      return null;
    }
    const email = await renterEmailOf(deps, tx, business, facts, plan.toSend);
    if (!email) {
      return null;
    }
    // Under the rental's lock nobody else can have taken one: if they did, nothing here is saved.
    if ((await claimNotices(tx, operatorId, notices, now)).length !== notices.length) {
      throw new Error("A Renter's notice was taken by another run under its rental's lock.");
    }
    return { ...email, notices };
  });
}

/**
 * After an email that did not go: its payments link is cancelled, so the
 * rental's page never shows a link the Renter does not hold. The next run
 * makes a new one. Best effort: a failure here is logged and changes
 * nothing else.
 */
async function cancelUnsentLink(
  deps: NoticeDependencies,
  operatorId: string,
  link: SystemPaymentsLink | null,
): Promise<void> {
  if (!link) {
    return;
  }
  try {
    await withTenant(deps.database, operatorId, (tx) =>
      cancelPaymentsLinkBySystem(tx, operatorId, link, deps.now()),
    );
  } catch (error) {
    console.error("Cancelling a payments link whose email did not go failed", {
      operatorId,
      ...describeErrorForLog(error),
    });
  }
}

/** One rental's notices: decided, and what is left emailed and marked sent. Whether an email went. */
async function sendRentalNotices(
  deps: NoticeDependencies,
  business: NoticeBusiness,
  rentalId: string,
): Promise<boolean> {
  const { operatorId } = business;
  const prepared = await prepareRenterEmail(deps, business, rentalId, deps.now());
  if (!prepared) {
    return false;
  }
  try {
    await deps.emailSender.send(prepared.message);
  } catch (error) {
    await cancelUnsentLink(deps, operatorId, prepared.link);
    throw error;
  }
  await withTenant(deps.database, operatorId, async (tx) => {
    await markNoticesSent(tx, operatorId, prepared.notices, deps.now());
    // The email is the notice of each second try's day it states, from now.
    await markRetriesTold(tx, operatorId, prepared.toldRetryIds);
  });
  return true;
}

/**
 * Works each rental of this business with a notice waiting for its Renter
 * (step 6b): every notice is decided at any hour, and one email per rental
 * goes only in the hours a Renter may be emailed on the business's clock.
 * A send that fails leaves its notices waiting for the next run (three
 * days, then given up). Sent at least once: an email that went but could
 * not be marked sent goes again next run, which is rare and safer than a
 * Renter never told.
 */
export async function sendRenterNotices(
  deps: NoticeDependencies,
  business: NoticeBusiness,
): Promise<NoticeSendCount> {
  const count = { sent: 0, failed: 0 };
  const { operatorId } = business;
  const rentalIds = await withTenant(deps.database, operatorId, (tx) =>
    selectRentalsWithRenterNotices(tx, operatorId),
  );
  for (const rentalId of rentalIds) {
    try {
      count.sent += (await sendRentalNotices(deps, business, rentalId)) ? 1 : 0;
    } catch (error) {
      count.failed += 1;
      // Never the error's details: they could hold the Renter's address or their link (rule 7).
      console.error("Emailing a Renter about a payment not paid failed", {
        operatorId,
        rentalId,
        ...describeErrorForLog(error),
      });
    }
  }
  return count;
}
