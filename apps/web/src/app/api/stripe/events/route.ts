import { describeErrorForLog } from "@fleetapp/core";
import { NextResponse, type NextRequest } from "next/server";

import {
  alertDebitProblems,
  collectingDebitProblems,
} from "../../../../lib/debits/debit-problem-reports";
import { appPaymentDependencies } from "../../../../lib/payments/app-payments";
import { handlePaymentEvent } from "../../../../lib/payments/payment-accounts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BAD_REQUEST_STATUS = 400;
const NOT_FOUND_STATUS = 404;
const FAILED_STATUS = 500;
/** Stripe sends any answer that is not a success again later, with a growing wait. */
const NOT_READY_STATUS = 503;
const SIGNATURE_HEADER = "stripe-signature";

/**
 * Stripe's events (one endpoint, rule 20). The body is read as sent, so its
 * signature can be checked; a failure answers 500 and Stripe sends it again.
 * A message that leaves a debit for a person to check emails AGS at once.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const appDeps = appPaymentDependencies();
  if (!appDeps) {
    return NextResponse.json({ error: "not_set_up" }, { status: NOT_FOUND_STATUS });
  }
  const { deps, problems } = collectingDebitProblems(appDeps);
  const signature = request.headers.get(SIGNATURE_HEADER);
  if (!signature) {
    return NextResponse.json({ error: "unsigned" }, { status: BAD_REQUEST_STATUS });
  }
  try {
    const result = await handlePaymentEvent(deps, await request.text(), signature);
    // A debit a person must look at (docs/plans/money-fixes-before-slice-6.md, part 3): AGS is told now.
    await alertDebitProblems(problems);
    if (result === "refused") {
      return NextResponse.json({ error: "bad_signature" }, { status: BAD_REQUEST_STATUS });
    }
    return result === "not_ready"
      ? NextResponse.json({ error: "not_ready" }, { status: NOT_READY_STATUS })
      : NextResponse.json({ received: result });
  } catch (error) {
    console.error("Handling a Stripe event failed", describeErrorForLog(error));
    return NextResponse.json({ error: "failed" }, { status: FAILED_STATUS });
  }
}
