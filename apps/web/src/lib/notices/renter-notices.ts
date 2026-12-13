import {
  debitFailureRule,
  describeErrorForLog,
  formatCents,
  formatLinkExpiryInTimeZone,
  HELD_STATE_OF_LIMIT,
  isDirectDebitInHand,
  isMandateEndSettled,
  isNoticeBeingSent,
  isNoticeGivenUp,
  isRenterEmailHour,
  renterEmailLimitReached,
  renterNextTryText,
  type NoticeState,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { withTenant } from "@fleetapp/db/tenant-context";
import { renderPaymentNotPaidEmail, type EmailMessage } from "@fleetapp/email";

import { lockPaymentRental } from "../bonds/bond-records";
import { hasFailedDebitStillOwing, selectRentalDebitFacts } from "../debits/debit-facts";
import { issuePaymentsLinkBySystem } from "../payments/payments-links";
import { rentalPaymentsIn } from "../payments/renter-payment-records";
import { renterLinkUrl } from "../renter-links/details-links";
import type { NoticeBusiness, NoticeDependencies, NoticeSendCount } from "./notice-business";
import {
  selectDebitForLines,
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
  /** The Renter has a direct debit working, or a new one being checked. */
  hasDirectDebitNow: boolean;
  /** When this rental's Renter was already emailed about a failure. */
  sentAts: readonly Date[];
}

/** What becomes of a rental's waiting Renter notices this run; any not named stay waiting. */
export interface RenterNoticePlan {
  settled: { state: SettledState; notices: NoticeRef[] }[];
  toSend: { failures: RenterFailureNotice[]; mandateEnds: WaitingMandateEndNotice[] };
}

type Verdict = SettledState | "send" | "wait";

/** What the notice itself says: nothing left to tell, or already told elsewhere. */
function ownVerdict(
  notice: RenterFailureNotice | WaitingMandateEndNotice,
  facts: RenterNoticeFacts,
): SettledState | null {
  if (notice.kind === "failure") {
    return notice.payment.status === "failed" && notice.isStillOwing ? null : "withdrawn";
  }
  if (facts.hasDirectDebitNow) {
    return "withdrawn";
  }
  return notice.isCovered ? "covered" : null;
}

function verdictOf(
  notice: RenterFailureNotice | WaitingMandateEndNotice,
  facts: RenterNoticeFacts,
): Verdict {
  if (isNoticeBeingSent(notice.lastTriedAt, facts.now)) {
    return "wait";
  }
  const own = ownVerdict(notice, facts);
  if (own !== null) {
    return own;
  }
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
  return notice.kind === "mandate_end" && !isMandateEndSettled(notice.createdAt, facts.now)
    ? "wait"
    : "send";
}

/**
 * Decides each of a rental's waiting Renter notices (step 6b, "The
 * Renter"): withdrawn when nothing is left to tell, covered when a failed
 * debit's notice already says the direct debit ended, given up after three
 * days, held while debits are paused or once the Renter has had the most
 * emails allowed, and otherwise sent together as one email.
 */
export function planRenterNotices(facts: RenterNoticeFacts): RenterNoticePlan {
  const verdicts = [...facts.failures, ...facts.mandateEnds].map((notice) => ({
    notice,
    verdict: verdictOf(notice, facts),
  }));
  const limit = renterEmailLimitReached(facts.sentAts, facts.now);
  const stateOf = (verdict: Verdict): Verdict =>
    verdict === "send" && limit !== null ? HELD_STATE_OF_LIMIT[limit] : verdict;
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

/** An email made and its notices claimed, ready to send once its step is saved. */
interface PreparedRenterEmail {
  message: EmailMessage;
  notices: NoticeRef[];
}

/** The rental's waiting notices and what decides them, read under its lock. */
async function readRenterNoticeFacts(
  tx: AnyTransaction,
  operatorId: string,
  rental: { id: string; renterId: string; bondCents: number },
  now: Date,
): Promise<(RenterNoticeFacts & { party: NoticeParty }) | null> {
  const scope = { rentalId: rental.id };
  const failures = await selectWaitingFailureNotices(tx, operatorId, "renter", scope);
  const mandateEnds = await selectWaitingMandateEndNotices(tx, operatorId, "renter", scope);
  const party = (await selectNoticeParties(tx, operatorId, [rental.id])).get(rental.id);
  if (!party || failures.length + mandateEnds.length === 0) {
    return null;
  }
  const due = await rentalPaymentsIn(tx, operatorId, rental);
  const debitFacts = await selectRentalDebitFacts(tx, operatorId, rental.id);
  return {
    now,
    failures: failures.map((notice) => ({
      ...notice,
      isStillOwing:
        notice.payment.purpose === "bond"
          ? due.bond.toCollectCents > 0
          : hasFailedDebitStillOwing(debitFacts, notice.payment.id),
    })),
    mandateEnds,
    party,
    hasDirectDebitNow: isDirectDebitInHand(due.directDebit),
    sentAts: await selectRenterEmailTimes(tx, operatorId, rental.id, now),
  };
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
): Promise<EmailMessage | null> {
  const hasDirectDebitEnded =
    !facts.hasDirectDebitNow &&
    (toSend.mandateEnds.length > 0 ||
      toSend.failures.some(
        (notice) => debitFailureRule(notice.payment.failureCode).hasDirectDebitEnded,
      ));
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
  const forLines = await selectDebitForLines(
    tx,
    business.operatorId,
    debits.map((notice) => notice.payment.id),
  );
  return renderPaymentNotPaidEmail({
    to,
    replyTo: business.replyTo,
    renterName: facts.party.greetingName,
    operatorName: business.operatorName,
    rentalSummary: facts.party.rentalSummary,
    payments: toSend.failures.map((notice) => ({
      kind: notice.payment.purpose === "bond" ? "bond" : "debit",
      amount: formatCents(notice.payment.amountCents),
      forLines: forLines.get(notice.payment.id) ?? [],
    })),
    // The second try (step 6c) will give its day here; until then there is none.
    nextTryLine: renterNextTryText(debits.length, null, business.today),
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
}

/**
 * One rental's step before its email goes: under the rental's lock, each
 * waiting notice is decided from the records as they stand now, the ones
 * that will never be sent are ended, and the rest are claimed and put in
 * one email. Saved before the email is sent, so a link is never emailed
 * unless it was saved.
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
    const facts = rental ? await readRenterNoticeFacts(tx, operatorId, rental, now) : null;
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
    const message = await renterEmailOf(deps, tx, business, facts, plan.toSend);
    if (!message) {
      return null;
    }
    await claimNotices(tx, operatorId, notices, now);
    return { message, notices };
  });
}

/**
 * Emails each Renter of this business with a notice waiting (step 6b):
 * one email per rental, only between 7:30am and 9pm on the business's
 * clock. A send that fails leaves its notices waiting for the next run
 * (three days, then given up). Sent at least once: an email that went but
 * could not be marked sent goes again next run, which is rare and safer
 * than a Renter never told.
 */
export async function sendRenterNotices(
  deps: NoticeDependencies,
  business: NoticeBusiness,
): Promise<NoticeSendCount> {
  const count = { sent: 0, failed: 0 };
  if (!isRenterEmailHour(deps.now(), business.timeZone)) {
    return count;
  }
  const { operatorId } = business;
  const rentalIds = await withTenant(deps.database, operatorId, (tx) =>
    selectRentalsWithRenterNotices(tx, operatorId),
  );
  for (const rentalId of rentalIds) {
    try {
      const prepared = await prepareRenterEmail(deps, business, rentalId, deps.now());
      if (!prepared) {
        continue;
      }
      await deps.emailSender.send(prepared.message);
      await withTenant(deps.database, operatorId, (tx) =>
        markNoticesSent(tx, operatorId, prepared.notices, deps.now()),
      );
      count.sent += 1;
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
