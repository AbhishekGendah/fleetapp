import { sql } from "drizzle-orm";

import { findDueOperators, forEachOperator, type OperatorRun } from "../jobs/due-operators";
import { sendBusinessNotice } from "./business-notices";
import { loadNoticeBusiness, type NoticeDependencies } from "./notice-business";
import { sendRenterNotices } from "./renter-notices";

const NEVER_OUT_OF_TIME = (): boolean => false;

/**
 * One business's waiting notices: its Renters first, so the business's own
 * email can say what each was told. Gives back how many emails went;
 * throws when one could not be sent, so the run reports the business (its
 * notices stay waiting for the next run).
 */
export async function sendNoticesForOperator(
  deps: NoticeDependencies,
  operatorId: string,
): Promise<number> {
  const business = await loadNoticeBusiness(deps, operatorId);
  if (!business) {
    return 0;
  }
  const toRenters = await sendRenterNotices(deps, business);
  const toBusiness = await sendBusinessNotice(deps, business);
  const failed = toRenters.failed + toBusiness.failed;
  if (failed > 0) {
    throw new Error(`${failed} emails about payments not paid could not be sent`);
  }
  return toRenters.sent + toBusiness.sent;
}

/**
 * Tells people of payments not paid and direct debits ended
 * (docs/plans/phase-4-slice-6.md, step 6b), as part of the debit
 * follow-up, six times a day: asks which businesses have a notice waiting
 * (the one place IDs cross businesses, rule 3), then works each in its own
 * tenant context. One business failing never stops the others. Safe to run
 * at any time and again: a notice is sent once and then no longer waiting
 * (rule 20).
 */
export async function runFailureNotices(
  deps: NoticeDependencies,
  isOutOfTime: () => boolean = NEVER_OUT_OF_TIME,
): Promise<OperatorRun> {
  return forEachOperator(
    await findDueOperators(
      deps.database,
      sql`SELECT operator_id FROM app.operators_with_notices_waiting() AS operator_id`,
    ),
    "Telling of payments not paid",
    (operatorId) => sendNoticesForOperator(deps, operatorId),
    isOutOfTime,
  );
}
