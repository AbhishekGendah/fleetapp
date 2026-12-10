import type { NextRequest, NextResponse } from "next/server";

import { appDb } from "../../../../lib/app-db";
import type { BillingDependencies } from "../../../../lib/billing/billing-context";
import { runChargeNoticeCatchUp } from "../../../../lib/billing/charge-notice-run";
import { runBillingCatchUp } from "../../../../lib/billing/billing-run";
import { appEmailSender } from "../../../../lib/email-sender";
import { collectingDebitProblems } from "../../../../lib/debits/debit-problem-reports";
import {
  type PartOutcome,
  recordedRun,
  refusedRun,
  type RunClock,
  type RunReport,
  runPart,
} from "../../../../lib/jobs/nightly-run";
import { runRentJob } from "../../../../lib/ledger/rent-job";
import { appPaymentDependencies, appPayments } from "../../../../lib/payments/app-payments";
import { runStripeTidyUp } from "../../../../lib/payments/stripe-tidy-up";
import { appFileStorage } from "../../../../lib/storage/app-file-storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Seconds the run may take: every business's rentals, one business at a time. */
export const maxDuration = 300;

/**
 * The daily rent run, called by Vercel's scheduler (vercel.json) just after
 * midnight in every Australian timezone: rent is charged, then every line
 * still on no document gets its invoice, credit note or receipt. Invoicing
 * runs even if the rent part fails (review G3-3); then each one-off charge
 * planned for a debit whose invoice was never emailed is emailed, so its
 * notice runs from tonight (docs/plans/one-off-charge-notice.md); then
 * Stripe's tidying up (replaced direct debits cancelled there). Safe to call again:
 * nothing is charged or issued twice (rule 20). The run is written down
 * from start to finish; it answers 500 and emails AGS when anything did
 * not finish.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  return refusedRun(request.headers.get("authorization")) ?? recordedRun("rent", rentRun);
}

async function rentRun({ now, isOutOfTime }: RunClock): Promise<RunReport> {
  const rent = await runPart("rent", () => runRentJob(appDb, now, isOutOfTime));
  const billingDeps: BillingDependencies = {
    database: appDb,
    storage: appFileStorage,
    emailSender: appEmailSender,
    payments: appPayments,
    now: () => now,
  };
  const documents = await runPart("invoices and receipts", () =>
    runBillingCatchUp(billingDeps, isOutOfTime),
  );
  const notices = await runPart("one-off charge notices", () =>
    runChargeNoticeCatchUp(billingDeps, isOutOfTime),
  );
  const appDeps = appPaymentDependencies();
  const payment = appDeps ? collectingDebitProblems(appDeps) : null;
  const stripe: PartOutcome | null = payment
    ? await runPart("Stripe tidy-up", () => runStripeTidyUp(payment.deps, isOutOfTime))
    : null;
  return {
    body: {
      rent: rent.result,
      documents: documents.result,
      notices: notices.result,
      stripe: stripe?.result ?? null,
    },
    outcomes: stripe ? [rent, documents, notices, stripe] : [rent, documents, notices],
    debitProblems: payment?.problems,
  };
}
