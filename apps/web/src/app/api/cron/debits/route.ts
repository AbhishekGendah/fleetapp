import { NextResponse, type NextRequest } from "next/server";

import { runDebitJob } from "../../../../lib/debits/debit-run";
import { collectingDebitProblems } from "../../../../lib/debits/debit-problem-reports";
import { recordedRun, refusedRun, runPart } from "../../../../lib/jobs/nightly-run";
import { appPaymentDependencies } from "../../../../lib/payments/app-payments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Seconds the run may take: its own budget, apart from the rent run's. */
export const maxDuration = 300;

/**
 * The nightly debit run (docs/plans/phase-4-slice-5.md), called by Vercel's
 * scheduler (vercel.json) two hours after the rent run, so each week's
 * invoice is out before its money moves. A business not finished tonight
 * is finished by the follow-up, still inside the 7 days a week can be
 * debited in. Safe to call again: nothing is debited twice (rule 20). The
 * run is written down from start to finish; it answers 500 and emails AGS
 * when anything did not finish or a debit needs a person to know. Nothing
 * to do while payments by Stripe are not set up.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const refused = refusedRun(request.headers.get("authorization"));
  if (refused) {
    return refused;
  }
  const appDeps = appPaymentDependencies();
  if (!appDeps) {
    // Still written down, so the daily check does not read the job as missing.
    return recordedRun("debits", () => Promise.resolve({ body: { debits: null }, outcomes: [] }));
  }
  const { deps, problems } = collectingDebitProblems(appDeps);
  return recordedRun("debits", async ({ isOutOfTime }) => {
    const debits = await runPart("weekly debits", () => runDebitJob(deps, isOutOfTime));
    return { body: { debits: debits.result }, outcomes: [debits], debitProblems: problems };
  });
}
