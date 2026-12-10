import {
  AGS_TIME_ZONE,
  describeErrorForLog,
  formatDateTimeInTimeZone,
  JOB_RUN_CHECK_WINDOW_MS,
  type JobRunGap,
  jobRunGaps,
  SCHEDULED_JOB_LABELS,
  type ScheduledJob,
} from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";
import { type EmailSender, renderOpsAlertEmail } from "@fleetapp/email";

import { loadJobRunsSince } from "./job-runs";

const ALERT_HEADING = "A scheduled run did not finish or did not start";
const ALERT_INTRO = "The daily check of the scheduled runs found this in the last day:";
const ALERT_ADVICE =
  "Nothing is charged or issued twice: the next run picks up what one missed, and the debit follow-up finishes a debit run that was cut off. Check the host's logs for why.";

export interface RunCheckDependencies {
  database: AnyDatabase;
  emailSender: EmailSender;
  alertTo: string;
  now: Date;
}

function isScheduledJob(job: string): job is ScheduledJob {
  return job in SCHEDULED_JOB_LABELS;
}

/** One gap as the alert words it: the job by its plain name and, for a run that did not finish, when it started. */
export function jobRunGapLine(gap: JobRunGap): string {
  const label = isScheduledJob(gap.job) ? SCHEDULED_JOB_LABELS[gap.job] : gap.job;
  return gap.startedAt
    ? `${label} started ${formatDateTimeInTimeZone(gap.startedAt, AGS_TIME_ZONE)} and did not finish: it was cut off, or a part of it stopped on an error.`
    : `${label} has not started in the last day.`;
}

/**
 * The daily check of the scheduled runs (money review A-02): reads the
 * runs recorded in the last day and emails AGS about each that never
 * finished and each daily job that never started. Gives back what it
 * found. A failed alert is logged, never thrown: the gaps are still
 * answered, so the check itself shows as failed.
 */
export async function checkJobRuns(deps: RunCheckDependencies): Promise<JobRunGap[]> {
  const since = new Date(deps.now.getTime() - JOB_RUN_CHECK_WINDOW_MS);
  const gaps = jobRunGaps(await loadJobRunsSince(deps.database, since), deps.now);
  if (gaps.length === 0) {
    return gaps;
  }
  console.error("Scheduled runs did not finish or did not start", {
    gaps: gaps.map((gap) => `${gap.job}:${gap.kind}`),
  });
  try {
    await deps.emailSender.send(
      await renderOpsAlertEmail({
        to: deps.alertTo,
        heading: ALERT_HEADING,
        intro: ALERT_INTRO,
        lines: gaps.map(jobRunGapLine),
        advice: ALERT_ADVICE,
      }),
    );
  } catch (error) {
    console.error("Sending the run check alert failed", describeErrorForLog(error));
  }
  return gaps;
}
