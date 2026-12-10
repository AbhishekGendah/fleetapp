import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { runDebitFollowUp } from "../../../../../lib/debits/debit-run";
import {
  refusedRun,
  reportProblems,
  runAnswer,
  runClock,
  runPart,
} from "../../../../../lib/jobs/nightly-run";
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
 * The debit follow-up (docs/plans/money-fixes-before-slice-6.md, part 2),
 * called by Vercel's scheduler (vercel.json) several times between the
 * nightly debit runs: asks Stripe again for each debit saved but not
 * answered, while that is still the same request. Safe to call at any time
 * and again: nothing is debited twice (rule 20). Answers 500 and emails AGS
 * when anything did not finish; nothing to do while payments by Stripe are
 * not set up.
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
  const deps = appPaymentDependencies();
  if (!deps) {
    return NextResponse.json({ followUp: null });
  }
  const { now, isOutOfTime } = runClock();
  const followUp = await runPart("debit follow-up", () => runDebitFollowUp(deps, isOutOfTime));
  return runAnswer({ followUp: followUp.result }, await reportProblems(now, [followUp]));
}
