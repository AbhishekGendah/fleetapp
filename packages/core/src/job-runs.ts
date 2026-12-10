import { MILLISECONDS_PER_MINUTE, SECONDS_PER_HOUR, MILLISECONDS_PER_SECOND } from "./time-units";

/**
 * The scheduled jobs (apps/web/vercel.json), by the name each run is
 * recorded under (docs/plans/money-fixes-before-slice-6.md, part 3): every
 * run is written down when it starts and when it finishes, so a run that
 * was cut off, or never started, is noticed and AGS is told.
 */
export const SCHEDULED_JOBS = [
  "rent",
  "debits",
  "debit_follow_up",
  "file_housekeeping",
  "run_check",
] as const;
export type ScheduledJob = (typeof SCHEDULED_JOBS)[number];

/** What the alert email calls each job. */
export const SCHEDULED_JOB_LABELS: Readonly<Record<ScheduledJob, string>> = {
  rent: "The nightly rent run",
  debits: "The nightly debit run",
  debit_follow_up: "The debit follow-up",
  file_housekeeping: "The daily clean-up",
  run_check: "The daily check of the runs",
};

/** AGS's own clock: the alert emails about the runs word their times on it. */
export const AGS_TIME_ZONE = "Australia/Perth";

/**
 * The jobs that must start at least once a day. The debit follow-up is
 * among them (any one of its times counts): it finishes what a debit run
 * left, so all of its runs going missing must not pass unnoticed.
 */
export const DAILY_JOBS: readonly ScheduledJob[] = [
  "rent",
  "debits",
  "debit_follow_up",
  "file_housekeeping",
];

/** The jobs whose unfinished businesses the debit follow-up finishes. */
export const DEBIT_JOBS: readonly ScheduledJob[] = ["debits", "debit_follow_up"];

const MILLISECONDS_PER_HOUR = SECONDS_PER_HOUR * MILLISECONDS_PER_SECOND;
/**
 * A run not finished this long after it started was cut off: a run may take
 * 300 seconds at most (each route's maxDuration).
 */
export const JOB_RUN_FINISH_GRACE_MS = 10 * MILLISECONDS_PER_MINUTE;
/**
 * How far back the daily check looks for a run that never finished: a day,
 * the hour Vercel's scheduler may start a once-a-day job late, and an
 * hour's margin. Wider than a day on purpose: a run near the edge may be
 * reported two days running, never missed.
 */
export const JOB_RUN_CHECK_WINDOW_MS = 26 * MILLISECONDS_PER_HOUR;
/**
 * How far back the daily check looks for a daily job's start: well under a
 * day, so yesterday's run never stands in for one that did not start
 * today (with the wider window above, a clean-up that never started went
 * unreported whenever yesterday's had started a moment late). Every daily
 * job is scheduled inside this long before the check; a test reads
 * vercel.json to hold that true.
 */
export const JOB_RUN_STARTED_WINDOW_MS = 20 * MILLISECONDS_PER_HOUR;

/** A recorded run's times. */
export interface JobRunTimes {
  job: string;
  startedAt: Date;
  finishedAt: Date | null;
}

/** A recorded run with the businesses it did not finish before its time ran out. */
export interface JobRunRecord extends JobRunTimes {
  unfinishedOperatorIds: readonly string[];
}

/** A run that did not finish, or a daily job with no run at all in the last day. */
export interface JobRunGap {
  job: string;
  kind: "not_finished" | "not_started";
  /** When the unfinished run started; none for a job that never started. */
  startedAt: Date | null;
}

/**
 * What the daily check reports, from the runs recorded in the window before
 * `now` and the first run ever recorded: each run that started over 10
 * minutes ago and never finished, and each daily job with no run started
 * in the last 20 hours. A job with no run is only reported once runs have
 * been recorded for longer than the window, so the first day after this
 * goes live raises no false alarm.
 */
export function jobRunGaps(runs: readonly JobRunTimes[], now: Date): JobRunGap[] {
  const windowStart = now.getTime() - JOB_RUN_CHECK_WINDOW_MS;
  const recent = runs.filter((run) => run.startedAt.getTime() >= windowStart);
  const notFinished = recent
    .filter(
      (run) =>
        run.finishedAt === null &&
        run.startedAt.getTime() <= now.getTime() - JOB_RUN_FINISH_GRACE_MS,
    )
    .map((run): JobRunGap => ({ job: run.job, kind: "not_finished", startedAt: run.startedAt }));
  const isRecordingOlderThanWindow = runs.some((run) => run.startedAt.getTime() < windowStart);
  const startedSince = now.getTime() - JOB_RUN_STARTED_WINDOW_MS;
  const startedToday = recent.filter((run) => run.startedAt.getTime() >= startedSince);
  const notStarted = isRecordingOlderThanWindow
    ? DAILY_JOBS.filter((job) => !startedToday.some((run) => run.job === job)).map(
        (job): JobRunGap => ({ job, kind: "not_started", startedAt: null }),
      )
    : [];
  return [...notFinished, ...notStarted];
}

/**
 * What the debit follow-up finishes of the debit runs' own work, from the
 * runs recorded in the last day: the businesses the latest finished debit
 * run (or follow-up) left unfinished, or every business with debits due
 * when a nightly debit run was cut off before it could say which it had
 * finished and no run has gone over them all since. Only a run that
 * started once the cut-off could be seen (the 10 minutes a run is given
 * to finish) has done that: one that started sooner took the nightly run
 * as still under way, so it is not the last word on it. A run that did not
 * finish, a follow-up's included, is never the last word either. Nothing
 * is done twice whichever way (rule 20).
 */
export function debitWorkLeft(
  runs: readonly JobRunRecord[],
  now: Date,
): { kind: "all" } | { kind: "operators"; operatorIds: readonly string[] } {
  const windowStart = now.getTime() - JOB_RUN_CHECK_WINDOW_MS;
  const debitRuns = runs.filter(
    (run) => run.startedAt.getTime() >= windowStart && DEBIT_JOBS.some((job) => job === run.job),
  );
  const latestFinished = debitRuns
    .filter((run) => run.finishedAt !== null)
    .reduce<JobRunRecord | null>(
      (latest, run) =>
        latest === null || run.startedAt.getTime() > latest.startedAt.getTime() ? run : latest,
      null,
    );
  const wasCutOffSince = debitRuns.some(
    (run) =>
      run.job === "debits" &&
      run.finishedAt === null &&
      run.startedAt.getTime() <= now.getTime() - JOB_RUN_FINISH_GRACE_MS &&
      (latestFinished === null ||
        latestFinished.startedAt.getTime() < run.startedAt.getTime() + JOB_RUN_FINISH_GRACE_MS),
  );
  return wasCutOffSince
    ? { kind: "all" }
    : { kind: "operators", operatorIds: latestFinished?.unfinishedOperatorIds ?? [] };
}
