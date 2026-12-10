import {
  debitWorkLeft,
  describeErrorForLog,
  JOB_RUN_CHECK_WINDOW_MS,
  type JobRunRecord,
  type ScheduledJob,
} from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

/**
 * Every scheduled run written down (docs/plans/money-fixes-before-slice-6.md,
 * part 3): when it starts and when it finishes, through the narrow
 * database functions of migration 0067. The record is about the run, not
 * part of its work: failing to write it is logged and never stops the job.
 */

const startedSchema = z.object({ rows: z.tuple([z.object({ run_id: z.uuid() })]) });
const runsSchema = z.object({
  rows: z.array(
    z.object({
      job: z.string(),
      started_at: z.iso.datetime().transform((text) => new Date(text)),
      finished_at: z.iso
        .datetime()
        .transform((text) => new Date(text))
        .nullable(),
      unfinished_operator_ids: z.array(z.uuid()),
    }),
  ),
});
const operatorIdsSchema = z.array(z.uuid());

/** A time as ISO 8601 text in UTC, whatever form the database driver would hand a timestamp back in. */
function isoText(column: SQL): SQL {
  return sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

/** Records that a run of `job` has started; its ID, or null when it could not be recorded. */
export async function startJobRun(
  database: AnyDatabase,
  job: ScheduledJob,
): Promise<string | null> {
  try {
    const started = await database.execute(sql`select app.start_job_run(${job}) as run_id`);
    return startedSchema.parse(started).rows[0].run_id;
  } catch (error) {
    console.error("A scheduled run's start could not be recorded", {
      job,
      ...describeErrorForLog(error),
    });
    return null;
  }
}

/**
 * Records that a run finished: what it answered (counts and our own IDs,
 * never a person's details) and the businesses it did not finish.
 */
export async function finishJobRun(
  database: AnyDatabase,
  runId: string | null,
  summary: Record<string, unknown>,
  unfinishedOperatorIds: readonly string[],
): Promise<void> {
  if (!runId) {
    return;
  }
  try {
    // A Postgres array literal of IDs checked to be UUIDs, passed as one value.
    const unfinished = `{${operatorIdsSchema.parse([...new Set(unfinishedOperatorIds)]).join(",")}}`;
    await database.execute(
      sql`select app.finish_job_run(${runId}::uuid, ${JSON.stringify(summary)}::jsonb, ${unfinished}::uuid[])`,
    );
  } catch (error) {
    console.error("A scheduled run's finish could not be recorded", {
      runId,
      ...describeErrorForLog(error),
    });
  }
}

/** The runs started since `since`, and the first run ever recorded (job-runs.ts in core says why). */
export async function loadJobRunsSince(
  database: AnyDatabase,
  since: Date,
): Promise<JobRunRecord[]> {
  const found = await database.execute(
    sql`select job, ${isoText(sql`started_at`)} as started_at,
        ${isoText(sql`finished_at`)} as finished_at, unfinished_operator_ids
      from app.job_runs_since(${since.toISOString()}::timestamptz)`,
  );
  return runsSchema.parse(found).rows.map((row) => ({
    job: row.job,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    unfinishedOperatorIds: row.unfinished_operator_ids,
  }));
}

/**
 * What the recorded runs say the debit follow-up has left to finish. When
 * they cannot be read, every business with debits due is looked at
 * instead: asking Stripe again for an unanswered debit must never wait on
 * the run records, and looking at them all does nothing twice (rule 20).
 */
export async function debitWorkLeftNow(
  database: AnyDatabase,
  now: Date,
): Promise<ReturnType<typeof debitWorkLeft>> {
  try {
    const since = new Date(now.getTime() - JOB_RUN_CHECK_WINDOW_MS);
    return debitWorkLeft(await loadJobRunsSince(database, since), now);
  } catch (error) {
    console.error(
      "The run records could not be read for the debit follow-up",
      describeErrorForLog(error),
    );
    return { kind: "all" };
  }
}
