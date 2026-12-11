import "server-only";

import { type DebitProblem, debitProblemNotes, describeErrorForLog } from "@fleetapp/core";
import { renderOpsAlertEmail } from "@fleetapp/email";

import { env } from "../../env";
import { appEmailSender } from "../email-sender";
import type { PaymentDependencies } from "../payments/payment-accounts";

/**
 * The payments code told to keep each debit problem it meets
 * (docs/plans/money-fixes-before-slice-6.md, part 3), so the run or message
 * that met them can tell AGS: `problems` fills as the work goes.
 */
export function collectingDebitProblems(deps: PaymentDependencies): {
  deps: PaymentDependencies;
  problems: readonly DebitProblem[];
} {
  const problems: DebitProblem[] = [];
  return {
    deps: { ...deps, reportDebitProblem: (problem) => void problems.push(problem) },
    problems,
  };
}

/** Debits and, since bonds are closed at a disconnect too, bond payments: "payment" covers both (review B-6). */
const ALERT_HEADING = "A payment needs checking";
const ALERT_INTRO = "A message from Stripe, or a change to a business's Stripe account, left this:";
const ALERT_ADVICE =
  "Nothing is charged twice. The server logs have the details (our own IDs only).";

/**
 * Emails AGS at once about debit problems met outside a scheduled run (a
 * message from Stripe, a disconnected account): a run's own alert would
 * not carry them. Counts and our own IDs only (rule 7). A failed alert is
 * logged, never thrown: the work it reports is already saved.
 */
export async function alertDebitProblems(problems: readonly DebitProblem[]): Promise<void> {
  if (problems.length === 0) {
    return;
  }
  try {
    await appEmailSender.send(
      await renderOpsAlertEmail({
        to: env.OPS_ALERT_EMAIL,
        heading: ALERT_HEADING,
        intro: ALERT_INTRO,
        lines: debitProblemNotes(problems),
        advice: ALERT_ADVICE,
      }),
    );
  } catch (error) {
    console.error("Sending the debit problem alert failed", describeErrorForLog(error));
  }
}
