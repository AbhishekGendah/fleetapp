import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { appDb } from "../../../../../lib/app-db";
import { collectingDebitProblems } from "../../../../../lib/debits/debit-problem-reports";
import { runDebitFollowUp } from "../../../../../lib/debits/debit-run";
import { debitWorkLeftNow } from "../../../../../lib/jobs/job-runs";
import {
  recordedRun,
  refusedRun,
  runPart,
  withoutHandOn,
} from "../../../../../lib/jobs/nightly-run";
import { appNoticeDependencies } from "../../../../../lib/notices/app-notices";
import { runFailureNotices } from "../../../../../lib/notices/send-failure-notices";
import { appPaymentDependencies } from "../../../../../lib/payments/app-payments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Seconds the run may take: its own budget, apart from the nightly runs'. */
export const maxDuration = 300;

const NOT_FOUND_STATUS = 404;
/**
 * Which of the day's follow-ups this is: the hour (UTC) it is scheduled
 * for. Only so each has its own address in vercel.json: Vercel's scheduler
 * on the plan the dev site is on runs an entry once a day at most, so the
 * follow-up is listed once for each of its times. Every one does the same.
 */
const slotSchema = z.string().regex(/^([01]?\d|2[0-3])$/);

/**
 * The debit follow-up (docs/plans/money-fixes-before-slice-6.md, parts 2
 * and 3), called by Vercel's scheduler (vercel.json) several times between
 * the nightly debit runs: asks Stripe again for each debit saved but not
 * answered, while that is still the same request, and finishes the
 * businesses the recorded debit runs say were left unfinished. Then sends
 * the emails waiting about payments not paid and direct debits ended
 * (docs/plans/phase-4-slice-6.md, step 6b). Safe to
 * call at any time and again: nothing is debited twice (rule 20). The run
 * is written down from start to finish; it answers 500 and emails AGS when
 * anything did not finish or a debit needs a person to know. Nothing to do
 * while payments by Stripe are not set up.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slot: string }> },
): Promise<NextResponse> {
  const refused = refusedRun(request.headers.get("authorization"));
  if (refused) {
    return refused;
  }
  if (!slotSchema.safeParse((await context.params).slot).success) {
    return NextResponse.json({ error: "not found" }, { status: NOT_FOUND_STATUS });
  }
  const appDeps = appPaymentDependencies();
  if (!appDeps) {
    // Still written down, so the daily check does not read the job as missing.
    return recordedRun("debit_follow_up", () =>
      Promise.resolve({ body: { followUp: null }, outcomes: [] }),
    );
  }
  const { deps, problems } = collectingDebitProblems(appDeps);
  return recordedRun("debit_follow_up", async ({ now, isOutOfTime }) => {
    const followUp = await runPart("debit follow-up", async () =>
      runDebitFollowUp(deps, isOutOfTime, await debitWorkLeftNow(appDb, now)),
    );
    // After the follow-up, so a failure it has just recorded is told in this run.
    const notices = withoutHandOn(
      await runPart("failure notices", () =>
        runFailureNotices(appNoticeDependencies(), isOutOfTime),
      ),
    );
    return {
      body: { followUp: followUp.result, notices: notices.result },
      outcomes: [followUp, notices],
      debitProblems: problems,
    };
  });
}
