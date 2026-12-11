import { describeErrorForLog, MILLISECONDS_PER_DAY } from "@fleetapp/core";
import { billingDocumentLines, ledgerLines } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, asc, eq, gte, isNull, min, sql } from "drizzle-orm";

import type { IssuingActor } from "../contracts/issued-documents";
import {
  findDueOperators,
  forEachOperator,
  OperatorWorkFailed,
  type OperatorRun,
  type OperatorWork,
} from "../jobs/due-operators";
import {
  loadBillingContext,
  type BillingContext,
  type BillingDependencies,
} from "./billing-context";
import { issueNextDocument, loadBillingRental, type IssuedBilling } from "./billing-documents";
import { amountLineOf } from "./billing-email";
import { emailBillingDocumentRecorded, isAlwaysEmailed } from "./charge-notices";

/**
 * A rental never needs this many documents at once; the limit only stops a
 * fault from looping for ever.
 */
const MOST_DOCUMENTS_PER_RUN = 50;
/** Lines this old with no document are left to the Operator: the run has tried every night. */
const CATCH_UP_LOOKBACK_DAYS = 60;

const ISSUING_FAILED = "Issuing a rental's documents failed";
const EMAILING_FAILED = "Emailing a rental's documents failed";

/** How one step went: done, or what stopped it. */
type Attempt = { isDone: true } | { isDone: false; failure: unknown };

const DONE: Attempt = { isDone: true };

/** What issuing a rental's documents and emailing them came to. */
interface IssueSteps {
  issued: IssuedBilling[];
  issuing: Attempt;
  emailing: Attempt;
}

/**
 * Issues the documents the rental's lines still need, one at a time, until
 * none is left or one cannot be issued. A document issued before a failure
 * stays issued (each is its own transaction), so it is handed back with the
 * failure, never lost with it.
 */
async function issueUntilDoneOrFailed(
  deps: BillingDependencies,
  actor: IssuingActor,
  context: BillingContext,
  rentalId: string,
): Promise<Pick<IssueSteps, "issued" | "issuing">> {
  const issued: IssuedBilling[] = [];
  try {
    for (let round = 0; round < MOST_DOCUMENTS_PER_RUN; round += 1) {
      const next = await issueNextDocument(deps, actor, context, rentalId);
      if (!next) {
        break;
      }
      issued.push(next);
    }
  } catch (failure) {
    return { issued, issuing: { isDone: false, failure } };
  }
  return { issued, issuing: DONE };
}

/**
 * Issues every document the rental's lines still need and emails each to
 * the Renter when the business has that on (the default). An invoice for a
 * one-off charge, and a credit note taking one back, is always emailed, so
 * the Renter is told before it can ever be debited
 * (docs/plans/one-off-charge-notice.md). When one cannot be issued, those
 * issued before it are still emailed (money review B, finding B-02); what
 * stopped either step is handed back, not thrown, so the caller still
 * learns what was issued.
 */
async function issueAndEmailPending(
  deps: BillingDependencies,
  actor: IssuingActor,
  rentalId: string,
): Promise<IssueSteps> {
  const context = await loadBillingContext(deps, actor.operatorId);
  const { issued, issuing } = await issueUntilDoneOrFailed(deps, actor, context, rentalId);
  if (issued.length === 0) {
    return { issued, issuing, emailing: DONE };
  }
  try {
    await emailIssued(deps, actor, context, rentalId, issued);
  } catch (failure) {
    return { issued, issuing, emailing: { isDone: false, failure } };
  }
  return { issued, issuing, emailing: DONE };
}

/**
 * Issues and emails every document the rental's lines still need, and
 * throws if either could not be finished (after emailing what was issued).
 */
export async function issuePendingDocuments(
  deps: BillingDependencies,
  actor: IssuingActor,
  rentalId: string,
): Promise<IssuedBilling[]> {
  const { issued, issuing, emailing } = await issueAndEmailPending(deps, actor, rentalId);
  if (!issuing.isDone) {
    // Only one failure can be thrown: the other is at least written down.
    logIfFailed(EMAILING_FAILED, { operatorId: actor.operatorId, rentalId }, emailing);
    throw issuing.failure;
  }
  if (!emailing.isDone) {
    throw emailing.failure;
  }
  return issued;
}

async function emailIssued(
  deps: BillingDependencies,
  actor: IssuingActor,
  context: BillingContext,
  rentalId: string,
  issued: readonly IssuedBilling[],
): Promise<void> {
  const { operatorId } = actor;
  const rental = await withTenant(deps.database, operatorId, (tx) =>
    loadBillingRental(tx, operatorId, rentalId, false),
  );
  if (!rental) {
    return;
  }
  const requester = "userId" in actor ? { userId: actor.userId } : null;
  for (const document of issued) {
    if (
      context.isEmailedAutomatically ||
      (await isAlwaysEmailed(deps, operatorId, rentalId, document))
    ) {
      await emailBillingDocumentRecorded(
        deps,
        operatorId,
        context,
        rental,
        { ...document, amountLine: amountLineOf(document) },
        requester,
      );
    }
  }
}

/** What issuing a rental's waiting documents came to. */
export interface IssueReport {
  issued: IssuedBilling[];
  /** A document the rental's lines need could not be made; the nightly run tries again. */
  hasUnmadeDocument: boolean;
  /** Something stopped the step that emails what was issued (not one email being turned away). */
  hasEmailFailure: boolean;
}

/**
 * After a charge, payment or correction, and for each rental of the nightly
 * catch-up: issues what the rental needs. Never throws: the ledger line is
 * kept either way, and the nightly run issues anything left (it is safe to
 * run again). It says what could not be done, so the Operator is told
 * (finding B-08) and the run can count it (finding B-02).
 */
export async function issuePendingDocumentsQuietly(
  deps: BillingDependencies,
  actor: IssuingActor,
  rentalId: string,
): Promise<IssueReport> {
  const ids = { operatorId: actor.operatorId, rentalId };
  try {
    const { issued, issuing, emailing } = await issueAndEmailPending(deps, actor, rentalId);
    logIfFailed(ISSUING_FAILED, ids, issuing);
    logIfFailed(EMAILING_FAILED, ids, emailing);
    return { issued, hasUnmadeDocument: !issuing.isDone, hasEmailFailure: !emailing.isDone };
  } catch (failure) {
    // Nothing was read, so nothing was tried: whatever was waiting still is.
    logIfFailed(ISSUING_FAILED, ids, { isDone: false, failure });
    return { issued: [], hasUnmadeDocument: true, hasEmailFailure: false };
  }
}

/** Our record IDs and the error's kind only (rule 7). */
function logIfFailed(
  message: string,
  ids: { operatorId: string; rentalId: string },
  attempt: Attempt,
): void {
  if (!attempt.isDone) {
    console.error(message, { ...ids, ...describeErrorForLog(attempt.failure) });
  }
}

/**
 * One business's rentals with recent lines on no document, the one whose
 * oldest such line is oldest first: a fixed, fair order, so a run cut short
 * leaves the newest waiting, not whichever the database listed last. Lines
 * that will never get a document (a charge reversed before its invoice, a
 * refund) count here too: the query cannot tell, and such a rental costs
 * one look.
 */
async function rentalsWithUnbilledLines(
  deps: BillingDependencies,
  operatorId: string,
  since: Date,
): Promise<string[]> {
  const rows = await withTenant(deps.database, operatorId, (tx) =>
    tx
      .select({ rentalId: ledgerLines.rentalId })
      .from(ledgerLines)
      .leftJoin(
        billingDocumentLines,
        and(
          eq(billingDocumentLines.ledgerLineId, ledgerLines.id),
          eq(billingDocumentLines.operatorId, ledgerLines.operatorId),
        ),
      )
      .where(
        and(
          eq(ledgerLines.operatorId, operatorId),
          gte(ledgerLines.createdAt, since),
          isNull(billingDocumentLines.ledgerLineId),
        ),
      )
      .groupBy(ledgerLines.rentalId)
      .orderBy(asc(min(ledgerLines.createdAt)), asc(ledgerLines.rentalId)),
  );
  return rows.map((row) => row.rentalId);
}

/**
 * The nightly catch-up, after the rent run: issues whatever a failed email
 * or storage left undone, one business at a time in its own tenant context
 * (rule 3). Lines that need no document (a payment reversed before its
 * receipt) are looked at and left.
 */
export async function runBillingCatchUp(
  deps: BillingDependencies,
  isOutOfTime: () => boolean = () => false,
): Promise<OperatorRun> {
  const since = new Date(deps.now().getTime() - CATCH_UP_LOOKBACK_DAYS * MILLISECONDS_PER_DAY);
  const operatorIds = await findDueOperators(
    deps.database,
    sql`SELECT operator_id FROM app.operators_with_unbilled_lines(${since.toISOString()}::timestamptz) AS operator_id`,
  );
  return forEachOperator(
    operatorIds,
    "Issuing documents",
    (operatorId) => catchUpWork(deps, operatorId, since, isOutOfTime),
    isOutOfTime,
  );
}

/** What one business's catch-up came to. */
export interface CatchUp {
  issued: number;
  /**
   * Rentals whose documents could not all be issued or emailed. The next
   * run tries the issuing again; an email step that failed is not retried
   * (a rent invoice never emailed is on docs/launch-checklist.md).
   */
  failedRentals: number;
  /** The run's time ran out before every rental was looked at; the next run carries on. */
  isCutShort: boolean;
}

/**
 * One business's part of the catch-up: every rental with recent lines on no
 * document, each on its own, so one that fails never stops the rest (money
 * review B, finding B-02; the rent run does the same). The run's clock is
 * checked between rentals.
 */
export async function catchUpOperator(
  deps: BillingDependencies,
  operatorId: string,
  since: Date,
  isOutOfTime: () => boolean = () => false,
): Promise<CatchUp> {
  const total: CatchUp = { issued: 0, failedRentals: 0, isCutShort: false };
  for (const rentalId of await rentalsWithUnbilledLines(deps, operatorId, since)) {
    if (isOutOfTime()) {
      return { ...total, isCutShort: true };
    }
    const report = await issuePendingDocumentsQuietly(deps, { operatorId }, rentalId);
    total.issued += report.issued.length;
    total.failedRentals += report.hasUnmadeDocument || report.hasEmailFailure ? 1 : 0;
  }
  return total;
}

/**
 * The catch-up as the nightly run counts it: a business with a rental that
 * failed is reported as failed (so AGS is told), and one not finished in
 * time is named as unfinished either way.
 */
export async function catchUpWork(
  deps: BillingDependencies,
  operatorId: string,
  since: Date,
  isOutOfTime: () => boolean,
): Promise<OperatorWork> {
  const { issued, failedRentals, isCutShort } = await catchUpOperator(
    deps,
    operatorId,
    since,
    isOutOfTime,
  );
  if (failedRentals > 0) {
    throw new OperatorWorkFailed(
      `Documents could not be issued or emailed for this many rentals: ${failedRentals}`,
      isCutShort,
    );
  }
  return { done: issued, isCutShort };
}
