import "server-only";

import {
  AGS_TIME_ZONE,
  type DebitProblem,
  debitProblemNotes,
  describeErrorForLog,
  formatDateTimeInTimeZone,
  type ScheduledJob,
} from "@fleetapp/core";
import { renderNightlyRunAlertEmail, type NightlyRunProblem } from "@fleetapp/email";
import { NextResponse } from "next/server";

import { env } from "../../env";
import { appDb } from "../app-db";
import { isScheduledJobRequest } from "../cron-auth";
import { appEmailSender } from "../email-sender";
import type { OperatorRun } from "./due-operators";
import { finishJobRun, startJobRun } from "./job-runs";

const UNAUTHORISED_STATUS = 401;
const FAILED_STATUS = 500;
/**
 * A run stops starting new businesses after this, leaving a minute of its
 * 300 seconds to finish the one under way and send the alert before Vercel
 * cuts it off (review G3-7). The next night carries on: nothing is done
 * twice (rule 20).
 */
const RUN_BUDGET_MS = 240_000;

/** The answer to a call that is not Vercel's scheduler with the job secret; null for one that is. */
export function refusedRun(authorization: string | null): NextResponse | null {
  return isScheduledJobRequest(authorization, env.CRON_SECRET)
    ? null
    : NextResponse.json({ error: "unauthorised" }, { status: UNAUTHORISED_STATUS });
}

/** When a run started, and whether its time budget is spent. */
export interface RunClock {
  now: Date;
  isOutOfTime: () => boolean;
}

export function runClock(): RunClock {
  const now = new Date();
  return { now, isOutOfTime: () => Date.now() - now.getTime() > RUN_BUDGET_MS };
}

/** What a run says back: 500 when anything did not finish, so it shows as failed. */
export function runAnswer(body: Record<string, unknown>, hasProblems: boolean): NextResponse {
  return NextResponse.json(body, { status: hasProblems ? FAILED_STATUS : undefined });
}

export type PartResult = { run: OperatorRun } | { error: true };
export interface PartOutcome {
  part: string;
  result: PartResult;
}

/** Runs one part of a nightly run; a part that throws is logged and reported, never stops the next. */
export async function runPart(
  part: string,
  work: () => Promise<OperatorRun>,
): Promise<PartOutcome> {
  try {
    return { part, result: { run: await work() } };
  } catch (error) {
    console.error(`The nightly run's ${part} part stopped`, describeErrorForLog(error));
    return { part, result: { error: true } };
  }
}

/**
 * A part's outcome with no businesses handed on to a later run: for a part
 * that finds its own work afresh each run. Its unreached businesses are
 * still counted for the alert; naming them in the run's record would have
 * the debit follow-up redo their debits (`debitWorkLeft`).
 */
export function withoutHandOn(outcome: PartOutcome): PartOutcome {
  return "run" in outcome.result
    ? { ...outcome, result: { run: { ...outcome.result.run, unfinishedOperatorIds: [] } } }
    : outcome;
}

function problemOf(outcome: PartOutcome): NightlyRunProblem | null {
  if ("error" in outcome.result) {
    return { part: outcome.part, failedBusinesses: 0, unreachedBusinesses: 0, didStop: true };
  }
  const { failedOperators, unreachedOperators } = outcome.result.run;
  return failedOperators > 0 || unreachedOperators > 0
    ? {
        part: outcome.part,
        failedBusinesses: failedOperators,
        unreachedBusinesses: unreachedOperators,
        didStop: false,
      }
    : null;
}

/** Tells AGS the run did not finish cleanly (review G3-4). A failed alert is logged, never thrown. */
async function sendAlert(
  startedAt: Date,
  problems: readonly NightlyRunProblem[],
  notes: readonly string[],
): Promise<void> {
  try {
    await appEmailSender.send(
      await renderNightlyRunAlertEmail({
        to: env.OPS_ALERT_EMAIL,
        ranAt: formatDateTimeInTimeZone(startedAt, AGS_TIME_ZONE),
        problems,
        notes,
      }),
    );
  } catch (error) {
    console.error("Sending the nightly run alert failed", describeErrorForLog(error));
  }
}

/**
 * Emails AGS about any part that did not finish cleanly, and about each
 * single thing that went wrong inside one (`notes`, already worded);
 * whether there was either.
 */
export async function reportProblems(
  startedAt: Date,
  outcomes: readonly PartOutcome[],
  notes: readonly string[] = [],
): Promise<boolean> {
  const problems = outcomes.flatMap((outcome) => problemOf(outcome) ?? []);
  const hasProblems = problems.length > 0 || notes.length > 0;
  if (hasProblems) {
    await sendAlert(startedAt, problems, notes);
  }
  return hasProblems;
}

/** What a scheduled run came to. */
export interface RunReport {
  /** What the run answers, and what is kept in its record: counts and our own IDs only. */
  body: Record<string, unknown>;
  outcomes: readonly PartOutcome[];
  /** Single debits that need a person to know (docs/plans/money-fixes-before-slice-6.md, part 3). */
  debitProblems?: readonly DebitProblem[];
}

function unfinishedOperatorIdsOf(outcomes: readonly PartOutcome[]): string[] {
  return outcomes.flatMap((outcome) =>
    "run" in outcome.result ? outcome.result.run.unfinishedOperatorIds : [],
  );
}

/**
 * A scheduled run from start to finish (money review A-02): written down
 * as started before any work, so one that is cut off is noticed by the
 * daily check; then its work; then AGS emailed about anything that did not
 * finish or went wrong; then written down as finished, with the businesses
 * it left for a later run. (The email goes first on purpose: a run cut off
 * while emailing then reads as unfinished, which is looked at again, where
 * the other order could leave a clean-looking run and a lost alert.) A run
 * with a part that stopped on an error is not written down as finished: it
 * cannot say which businesses it left, so it must never read as "nothing
 * left" to the debit follow-up, which treats an unfinished debit run as
 * "look at them all"; the daily check reports it too. A start that could
 * not be recorded is recorded with the finish, so what the run left is
 * still handed on. Answers 500 when there was a problem, so it shows as
 * failed.
 */
export async function recordedRun(
  job: ScheduledJob,
  work: (clock: RunClock) => Promise<RunReport>,
): Promise<NextResponse> {
  const clock = runClock();
  const startedRunId = await startJobRun(appDb, job);
  const { body, outcomes, debitProblems = [] } = await work(clock);
  const hasProblems = await reportProblems(clock.now, outcomes, debitProblemNotes(debitProblems));
  if (!outcomes.some((outcome) => "error" in outcome.result)) {
    await finishJobRun(
      appDb,
      startedRunId ?? (await startJobRun(appDb, job)),
      { ...body, debitProblems: debitProblems.length },
      unfinishedOperatorIdsOf(outcomes),
    );
  }
  return runAnswer(body, hasProblems);
}
