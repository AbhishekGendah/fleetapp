import type { NextRequest, NextResponse } from "next/server";

import { appDb } from "../../../../lib/app-db";
import { appEmailSender } from "../../../../lib/email-sender";
import { env } from "../../../../env";
import { finishJobRun, startJobRun } from "../../../../lib/jobs/job-runs";
import { refusedRun, runAnswer } from "../../../../lib/jobs/nightly-run";
import { checkJobRuns } from "../../../../lib/jobs/run-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Seconds the check may take: one read and, at most, one email. */
export const maxDuration = 60;

/**
 * The daily check of the scheduled runs (money review A-02), called by
 * Vercel's scheduler (vercel.json) after the night's runs: emails AGS when
 * a run from the last day never finished, or a daily job never started.
 * Reads times and job names only. Answers 500 when it found one, so it
 * shows as failed. (The whole host being down is for an outside monitor:
 * docs/launch-checklist.md.)
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const refused = refusedRun(request.headers.get("authorization"));
  if (refused) {
    return refused;
  }
  const runId = await startJobRun(appDb, "run_check");
  const gaps = await checkJobRuns({
    database: appDb,
    emailSender: appEmailSender,
    alertTo: env.OPS_ALERT_EMAIL,
    now: new Date(),
  });
  const body = { gaps: gaps.length };
  await finishJobRun(appDb, runId, body, []);
  return runAnswer(body, gaps.length > 0);
}
