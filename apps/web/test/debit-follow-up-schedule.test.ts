import { readFileSync } from "node:fs";

import {
  DEBIT_KEY_REUSE_MS,
  DEBIT_RECOVERY_WAIT_MS,
  MILLISECONDS_PER_MINUTE,
} from "@fleetapp/core";
import { describe, expect, it } from "vitest";

const HOUR_MS = 60 * MILLISECONDS_PER_MINUTE;
const HOURS_PER_DAY = 24;
const FOLLOW_UP_PATH = /^\/api\/cron\/debit-follow-up\/(\d{1,2})$/;
/** Once a day, on the half hour: "30 19 * * *". */
const DAILY_ON_THE_HALF_HOUR = /^30 (\d{1,2}) \* \* \*$/;
const HALF_HOUR_MS = 30 * MILLISECONDS_PER_MINUTE;
/** Vercel's scheduler may start a once-a-day job up to this late on the dev site's plan. */
const SCHEDULER_SLACK_MS = HOUR_MS;

interface Cron {
  path: string;
  schedule: string;
}

function crons(): Cron[] {
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
    crons: Cron[];
  };
  return config.crons;
}

function hourOf(schedule: string, pattern: RegExp): number {
  const hour = pattern.exec(schedule)?.[1];
  if (hour === undefined) {
    throw new Error(`Unexpected schedule: ${schedule}`);
  }
  return Number(hour);
}

/**
 * The debit follow-up's times (docs/plans/money-fixes-before-slice-6.md,
 * part 2): a debit Stripe did not answer can only be asked again between 15
 * minutes and 23 hours after it was saved, so the follow-up must run inside
 * that window after the nightly debit run, more than once (money review
 * finding A-01: the nightly run alone comes back 24 hours later, too late).
 */
describe("the debit follow-up's schedule", () => {
  const nightlyHour = hourOf(
    crons().find((cron) => cron.path === "/api/cron/debits")!.schedule,
    /^0 (\d{1,2}) \* \* \*$/,
  );
  const followUps = crons().filter((cron) => FOLLOW_UP_PATH.test(cron.path));

  it("runs several times a day, each at its own address named for its hour", () => {
    expect(followUps.length).toBeGreaterThanOrEqual(3);
    for (const cron of followUps) {
      const hour = hourOf(cron.schedule, DAILY_ON_THE_HALF_HOUR);
      expect(FOLLOW_UP_PATH.exec(cron.path)?.[1]).toBe(String(hour));
    }
  });

  it("always lands inside the time a debit can be asked again, even started an hour late", () => {
    for (const cron of followUps) {
      const hour = hourOf(cron.schedule, DAILY_ON_THE_HALF_HOUR);
      const afterNightlyMs =
        ((hour - nightlyHour + HOURS_PER_DAY) % HOURS_PER_DAY) * HOUR_MS + HALF_HOUR_MS;
      expect(afterNightlyMs).toBeGreaterThan(DEBIT_RECOVERY_WAIT_MS);
      expect(afterNightlyMs + SCHEDULER_SLACK_MS).toBeLessThan(DEBIT_KEY_REUSE_MS);
    }
  });
});
