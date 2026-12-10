import { SCHEDULED_JOBS } from "@fleetapp/core";
import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { primaryKeyColumn } from "./columns";

const JOB_LIST = sql.raw(SCHEDULED_JOBS.map((job) => `'${job}'`).join(", "));

/**
 * Every run of a scheduled job (docs/plans/money-fixes-before-slice-6.md,
 * part 3): written when it starts and again when it finishes, so a run
 * that was cut off, or a job that never started, is noticed by the daily
 * check and AGS is told. Not a business's own table, and it holds nothing
 * about a person: counts, and the IDs of businesses a run did not finish
 * (rule 3), which the debit follow-up then finishes. Reached only through
 * the app.* job run functions, never read or written by an application
 * role directly.
 */
export const jobRuns = pgTable(
  "job_runs",
  {
    ...primaryKeyColumn,
    job: text("job").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** What the run answered when it finished: counts for each part, and our own IDs. */
    summary: jsonb("summary"),
    /** The businesses the run did not reach or finish before its time ran out. */
    unfinishedOperatorIds: uuid("unfinished_operator_ids")
      .array()
      .notNull()
      .default(sql`'{}'`),
  },
  (table) => [
    index("job_runs_job_started_idx").on(table.job, table.startedAt.desc()),
    check("job_runs_job", sql`${table.job} in (${JOB_LIST})`),
    check(
      "job_runs_finished",
      sql`(${table.finishedAt} is null) = (${table.summary} is null)
        and (${table.finishedAt} is not null or cardinality(${table.unfinishedOperatorIds}) = 0)`,
    ),
  ],
);
