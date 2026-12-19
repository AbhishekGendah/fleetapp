import {
  BOND_NEXT_STEP_TEXT,
  BUSINESS_NOTICE_ITEMS_PER_EMAIL,
  debitNextStepText,
  describeErrorForLog,
  DIRECT_DEBIT_ENDED_REASON_TEXT,
  directDebitState,
  emailedFailureReason,
  type FailedDebitNextStep,
  formatCents,
  isDirectDebitInHand,
  isFailureToCheck,
  isMandateEndSettled,
  isNoticeBeingSent,
  isNoticeGivenUp,
  NEW_DIRECT_DEBIT_TEXT,
  renterToldText,
  type NoticeState,
  type PaymentPurpose,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { withTenant } from "@fleetapp/db/tenant-context";
import {
  renderPaymentProblemsEmail,
  type EmailMessage,
  type PaymentProblem,
} from "@fleetapp/email";

import {
  nextStepFactsOf,
  retryFactsOf,
  type RetryFacts,
  retryHoldOf,
  retryOutlookOf,
  selectRetries,
} from "../debits/debit-retry-records";
import { ATTENTION_PATH, rentalMoneyPath } from "../paths";
import { selectMandates } from "../payments/renter-payment-records";
import type { NoticeBusiness, NoticeDependencies, NoticeSendCount } from "./notice-business";
import {
  selectDebitForLines,
  selectNoticeParties,
  selectRenterStandings,
  selectWaitingFailureNotices,
  selectWaitingMandateEndNotices,
  type NoticeParty,
  type WaitingFailureNotice,
  type WaitingMandateEndNotice,
} from "./notice-queries";
import { claimNotices, markNoticesSent, settleNotices, type NoticeRef } from "./notice-rows";

/**
 * The most of a business's waiting notices one run reads. Far more than a
 * night's failures; anything past it is read by the next run.
 */
const BUSINESS_NOTICES_READ = 500;

type BusinessNotice = WaitingFailureNotice | WaitingMandateEndNotice;
type Verdict = Extract<NoticeState, "withdrawn" | "covered" | "gave_up"> | "send" | "wait";

/**
 * Decides one of the business's own waiting notices. Its email is never
 * held: it is withdrawn only when there is nothing left to tell (a debit no
 * longer failed, or failed again for another reason with a notice of its
 * own; a direct debit already replaced), covered when a failed debit's
 * notice, sent or still to be, says the direct debit ended, and given up
 * after three days of failed sends.
 */
export function businessNoticeVerdict(
  notice: BusinessNotice,
  facts: { now: Date; rentersWithDirectDebit: ReadonlySet<string> },
): Verdict {
  if (isNoticeBeingSent(notice.lastTriedAt, facts.now)) {
    return "wait";
  }
  if (
    notice.kind === "failure" &&
    (notice.payment.status !== "failed" || notice.payment.failureCode !== notice.failureCode)
  ) {
    return "withdrawn";
  }
  if (notice.kind === "mandate_end") {
    if (facts.rentersWithDirectDebit.has(notice.renterId)) {
      return "withdrawn";
    }
    if (notice.covering !== null) {
      return "covered";
    }
  }
  if (isNoticeGivenUp(notice.createdAt, facts.now)) {
    return "gave_up";
  }
  return notice.kind === "mandate_end" && !isMandateEndSettled(notice.createdAt, facts.now)
    ? "wait"
    : "send";
}

/** The Renters (of these) with a direct debit working, or a new one being checked. */
async function rentersWithDirectDebit(
  tx: AnyTransaction,
  operatorId: string,
  renterIds: readonly string[],
): Promise<Set<string>> {
  const inHand = new Set<string>();
  for (const renterId of new Set(renterIds)) {
    if (isDirectDebitInHand(directDebitState(await selectMandates(tx, operatorId, renterId)))) {
      inHand.add(renterId);
    }
  }
  return inHand;
}

/** What the email's lines are worded from, read once for every notice in it. */
interface ProblemSources {
  business: NoticeBusiness;
  appUrl: string;
  parties: Map<string, NoticeParty>;
  forLines: Map<string, string[]>;
  /** The second tries and re-sends booked after the failed debits listed. */
  retries: RetryFacts;
  failureStandings: Awaited<ReturnType<typeof selectRenterStandings>>;
  mandateStandings: Awaited<ReturnType<typeof selectRenterStandings>>;
}

/** One notice as the business's email lists it; none if its rental can't be read. */
function problemOf(notice: BusinessNotice, sources: ProblemSources): PaymentProblem | null {
  const party = sources.parties.get(notice.rentalId);
  if (!party) {
    return null;
  }
  const { business } = sources;
  const clock = { timeZone: business.timeZone, today: business.today };
  const shared = {
    renterName: party.renterName,
    rentalSummary: party.rentalSummary,
    rentalUrl: `${sources.appUrl}${rentalMoneyPath(notice.rentalId)}`,
  };
  if (notice.kind === "mandate_end") {
    return {
      ...shared,
      kind: "direct_debit_ended",
      amount: null,
      forLines: [],
      reason: DIRECT_DEBIT_ENDED_REASON_TEXT,
      nextStep: NEW_DIRECT_DEBIT_TEXT,
      renterTold: renterToldText(sources.mandateStandings.get(notice.mandateId) ?? null, clock),
    };
  }
  const { payment } = notice;
  const isBond = payment.purpose === "bond";
  const isToCheck = isFailureToCheck(payment.failureCode);
  return {
    ...shared,
    kind: isBond ? "bond" : "debit",
    isToCheck,
    amount: formatCents(payment.amountCents),
    forLines: sources.forLines.get(payment.id) ?? [],
    reason: emailedFailureReason(payment, payment.failureSource),
    nextStep: isBond
      ? bondNextStepOf(isToCheck)
      : debitNextStepText(failedDebitNextStepOf(payment, party, sources), business.today),
    renterTold: renterToldText(sources.failureStandings.get(payment.id) ?? null, clock),
  };
}

/**
 * A failed debit as its next step is worded for the business: the try
 * booked after it, and no more promised of that try than is known here
 * (a rental no longer open for it or a pause holds it; a one-off charge is
 * carried only if the Renter's own email goes in time). Whether the Renter
 * has a working direct debit is not read for this email: taken as so.
 */
function failedDebitNextStepOf(
  payment: { id: string; purpose: PaymentPurpose; failureCode: string | null },
  party: NoticeParty,
  sources: ProblemSources,
): FailedDebitNextStep {
  const facts = nextStepFactsOf(sources.retries, payment.id);
  return {
    failureCode: payment.failureCode,
    ...facts,
    outlook: retryOutlookOf(facts.retry, {
      today: sources.business.today,
      hold: retryHoldOf(facts.retry, payment, { ...party, hasDirectDebit: true }),
      canRenterStillBeTold: sources.failureStandings.get(payment.id)?.state === "waiting",
    }),
  };
}

/** A bond payment that may have been paid after all says nothing of paying again: its reason says to check. */
function bondNextStepOf(isToCheck: boolean): string | null {
  return isToCheck ? null : BOND_NEXT_STEP_TEXT;
}

async function problemSourcesOf(
  tx: AnyTransaction,
  business: NoticeBusiness,
  appUrl: string,
  listed: readonly BusinessNotice[],
): Promise<ProblemSources> {
  const { operatorId } = business;
  const paymentIds = listed.flatMap((notice) =>
    notice.kind === "failure" ? [notice.payment.id] : [],
  );
  const mandateIds = listed.flatMap((notice) =>
    notice.kind === "mandate_end" ? [notice.mandateId] : [],
  );
  return {
    business,
    appUrl,
    parties: await selectNoticeParties(tx, operatorId, [
      ...new Set(listed.map((notice) => notice.rentalId)),
    ]),
    forLines: await selectDebitForLines(tx, operatorId, paymentIds),
    retries: retryFactsOf(await selectRetries(tx, operatorId, { paymentIds })),
    failureStandings: await selectRenterStandings(tx, operatorId, "failure", paymentIds),
    mandateStandings: await selectRenterStandings(tx, operatorId, "mandate_end", mandateIds),
  };
}

/** The business's email made and its notices taken, ready to send once the step is saved. */
interface PreparedBusinessEmail {
  message: EmailMessage;
  notices: NoticeRef[];
}

/** Something to tell the business and no address to tell it at. */
const NOWHERE_TO_SEND = "nowhere_to_send";

/**
 * The business's step before its email goes: each of its waiting notices
 * is decided, the ones that will never be sent are ended, and the oldest
 * (up to `BUSINESS_NOTICE_ITEMS_PER_EMAIL`) are taken and listed in one
 * email; the rest go in the next run's. Only the ones this run took are
 * listed: another run at the same moment has the others
 * (`claimNotices`). With no address to send to, everything is still
 * decided, so notices nobody can be sent are given up in their turn.
 */
async function prepareBusinessEmail(
  deps: NoticeDependencies,
  business: NoticeBusiness,
  now: Date,
): Promise<PreparedBusinessEmail | typeof NOWHERE_TO_SEND | null> {
  const { operatorId } = business;
  return withTenant(deps.database, operatorId, async (tx) => {
    const scope = { limit: BUSINESS_NOTICES_READ };
    const waiting: BusinessNotice[] = [
      ...(await selectWaitingFailureNotices(tx, operatorId, "business", scope)),
      ...(await selectWaitingMandateEndNotices(tx, operatorId, "business", scope)),
    ].sort((first, second) => first.createdAt.getTime() - second.createdAt.getTime());
    const facts = {
      now,
      rentersWithDirectDebit: await rentersWithDirectDebit(
        tx,
        operatorId,
        waiting.flatMap((notice) => (notice.kind === "mandate_end" ? [notice.renterId] : [])),
      ),
    };
    const toSend: BusinessNotice[] = [];
    for (const notice of waiting) {
      const verdict = businessNoticeVerdict(notice, facts);
      if (verdict === "send") {
        toSend.push(notice);
      } else if (verdict !== "wait") {
        await settleNotices(tx, operatorId, [notice], verdict, now);
      }
    }
    if (toSend.length === 0) {
      return null;
    }
    if (business.ownEmail === null) {
      return NOWHERE_TO_SEND;
    }
    const oldest = toSend.slice(0, BUSINESS_NOTICE_ITEMS_PER_EMAIL);
    const taken = new Set(
      (await claimNotices(tx, operatorId, oldest, now)).map((notice) => notice.id),
    );
    const listed = oldest.filter((notice) => taken.has(notice.id));
    const sources = await problemSourcesOf(tx, business, deps.appUrl, listed);
    const problems = listed.flatMap((notice) => problemOf(notice, sources) ?? []);
    if (problems.length === 0) {
      return null;
    }
    const message = await renderPaymentProblemsEmail({
      to: business.ownEmail,
      problems,
      moreCount: toSend.length - oldest.length,
      attentionUrl: `${deps.appUrl}${ATTENTION_PATH}`,
    });
    return { message, notices: listed };
  });
}

/**
 * Emails the business its payments not paid and direct debits ended since
 * its last such email (step 6b, "The business"): one email a run, at any
 * hour, to the email in Business details or else its User's sign-in email.
 * A send that fails leaves its notices waiting for the next run.
 */
export async function sendBusinessNotice(
  deps: NoticeDependencies,
  business: NoticeBusiness,
): Promise<NoticeSendCount> {
  const { operatorId } = business;
  try {
    const prepared = await prepareBusinessEmail(deps, business, deps.now());
    if (!prepared) {
      return { sent: 0, failed: 0 };
    }
    if (prepared === NOWHERE_TO_SEND) {
      throw new Error("The business has no email address to be told at.");
    }
    await deps.emailSender.send(prepared.message);
    await withTenant(deps.database, operatorId, (tx) =>
      markNoticesSent(tx, operatorId, prepared.notices, deps.now()),
    );
    return { sent: 1, failed: 0 };
  } catch (error) {
    // Never the error's details: they could hold an address (rule 7).
    console.error("Emailing a business about payments not paid failed", {
      operatorId,
      ...describeErrorForLog(error),
    });
    return { sent: 0, failed: 1 };
  }
}
