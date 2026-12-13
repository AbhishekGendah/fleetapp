import {
  BOND_NEXT_STEP_TEXT,
  BUSINESS_NOTICE_ITEMS_PER_EMAIL,
  debitNextStepText,
  describeErrorForLog,
  DIRECT_DEBIT_ENDED_REASON_TEXT,
  directDebitState,
  emailedFailureReason,
  formatCents,
  isDirectDebitInHand,
  isMandateEndSettled,
  isNoticeBeingSent,
  isNoticeGivenUp,
  NEW_DIRECT_DEBIT_TEXT,
  renterToldText,
  type NoticeState,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { withTenant } from "@fleetapp/db/tenant-context";
import {
  renderPaymentProblemsEmail,
  type EmailMessage,
  type PaymentProblem,
} from "@fleetapp/email";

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
 * longer failed, a direct debit already replaced), covered when a failed
 * debit's notice already says the direct debit ended, and given up after
 * three days of failed sends.
 */
export function businessNoticeVerdict(
  notice: BusinessNotice,
  facts: { now: Date; rentersWithDirectDebit: ReadonlySet<string> },
): Verdict {
  if (isNoticeBeingSent(notice.lastTriedAt, facts.now)) {
    return "wait";
  }
  if (notice.kind === "failure" && notice.payment.status !== "failed") {
    return "withdrawn";
  }
  if (notice.kind === "mandate_end") {
    if (facts.rentersWithDirectDebit.has(notice.renterId)) {
      return "withdrawn";
    }
    if (notice.isCovered) {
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
  return {
    ...shared,
    kind: isBond ? "bond" : "debit",
    amount: formatCents(payment.amountCents),
    forLines: sources.forLines.get(payment.id) ?? [],
    reason: emailedFailureReason(payment.failureCode, payment.failureSource),
    // The second try (step 6c) will give its day here; until then there is none.
    nextStep: isBond
      ? BOND_NEXT_STEP_TEXT
      : debitNextStepText(payment.failureCode, null, business.today),
    renterTold: renterToldText(sources.failureStandings.get(payment.id) ?? null, clock),
  };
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
    failureStandings: await selectRenterStandings(tx, operatorId, "failure", paymentIds),
    mandateStandings: await selectRenterStandings(tx, operatorId, "mandate_end", mandateIds),
  };
}

/** The business's email made and its notices claimed, ready to send once the step is saved. */
interface PreparedBusinessEmail {
  message: EmailMessage;
  notices: NoticeRef[];
}

/**
 * The business's step before its email goes: each of its waiting notices
 * is decided, the ones that will never be sent are ended, and the oldest
 * (up to `BUSINESS_NOTICE_ITEMS_PER_EMAIL`) are claimed and listed in one
 * email; the rest go in the next run's.
 */
async function prepareBusinessEmail(
  deps: NoticeDependencies,
  business: NoticeBusiness,
  to: string,
  now: Date,
): Promise<PreparedBusinessEmail | null> {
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
    const listed = toSend.slice(0, BUSINESS_NOTICE_ITEMS_PER_EMAIL);
    const sources = await problemSourcesOf(tx, business, deps.appUrl, listed);
    const problems = listed.flatMap((notice) => problemOf(notice, sources) ?? []);
    if (problems.length === 0) {
      return null;
    }
    await claimNotices(tx, operatorId, listed, now);
    const message = await renderPaymentProblemsEmail({
      to,
      problems,
      moreCount: toSend.length - listed.length,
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
  const { operatorId, ownEmail } = business;
  try {
    if (!ownEmail) {
      throw new Error("The business has no email address to be told at.");
    }
    const prepared = await prepareBusinessEmail(deps, business, ownEmail, deps.now());
    if (!prepared) {
      return { sent: 0, failed: 0 };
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
