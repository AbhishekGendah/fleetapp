import { describe, expect, it } from "vitest";

import { debitWorkLeft, jobRunGaps, type JobRunRecord, type JobRunTimes } from "./job-runs";

const NOW = new Date("2026-12-10T21:00:00Z");
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function run(job: string, hoursAgo: number, tookMinutes: number | null = 1): JobRunTimes {
  const startedAt = new Date(NOW.getTime() - hoursAgo * HOUR_MS);
  return {
    job,
    startedAt,
    finishedAt:
      tookMinutes === null ? null : new Date(startedAt.getTime() + tookMinutes * MINUTE_MS),
  };
}

/** Runs recorded since well before the check's window: every daily job ran in the last day. */
const HEALTHY: readonly JobRunTimes[] = [
  run("rent", 72),
  run("rent", 5),
  run("debits", 3),
  run("file_housekeeping", 2),
  run("debit_follow_up", 1.5),
];

describe("the daily check of the scheduled runs", () => {
  it("reports nothing when every daily job ran and every run finished", () => {
    expect(jobRunGaps(HEALTHY, NOW)).toEqual([]);
  });

  it("reports a run that started and never finished, once it has had 10 minutes", () => {
    const cutOff = run("debits", 3, null);
    const underWay = {
      ...run("debit_follow_up", 0),
      startedAt: new Date(NOW.getTime() - 5 * MINUTE_MS),
      finishedAt: null,
    };
    expect(jobRunGaps([...HEALTHY, cutOff, underWay], NOW)).toEqual([
      { job: "debits", kind: "not_finished", startedAt: cutOff.startedAt },
    ]);
  });

  it("reports a daily job that never started in the last day", () => {
    const withoutDebits = HEALTHY.filter((each) => each.job !== "debits");
    expect(jobRunGaps(withoutDebits, NOW)).toEqual([
      { job: "debits", kind: "not_started", startedAt: null },
    ]);
  });

  it("expects one of the day's follow-ups, but not the check itself (review of the fix)", () => {
    const withoutFollowUp = HEALTHY.filter((each) => each.job !== "debit_follow_up");
    expect(jobRunGaps(withoutFollowUp, NOW)).toEqual([
      { job: "debit_follow_up", kind: "not_started", startedAt: null },
    ]);
    expect(jobRunGaps([...HEALTHY, run("run_check", 24)], NOW)).toEqual([]);
  });

  it("never lets yesterday's run stand in for one that did not start today (review of the fix)", () => {
    // The check at 21:00 looks 26 hours back for unfinished runs; yesterday's
    // clean-up, started a minute late at 19:01, is inside that.
    const yesterdays = run("file_housekeeping", 26 - 1 / 60);
    const withoutTodays = HEALTHY.filter((each) => each.job !== "file_housekeeping");
    expect(jobRunGaps([...withoutTodays, yesterdays], NOW)).toEqual([
      { job: "file_housekeeping", kind: "not_started", startedAt: null },
    ]);
  });

  it("raises no alarm for jobs not yet run on the first day runs are recorded", () => {
    expect(jobRunGaps([run("rent", 5)], NOW)).toEqual([]);
    expect(jobRunGaps([], NOW)).toEqual([]);
  });

  it("ignores an old unfinished run outside the window, reported in its own day", () => {
    expect(jobRunGaps([...HEALTHY, run("rent", 60, null)], NOW)).toEqual([]);
  });
});

describe("what the follow-up finishes of the debit runs' work", () => {
  const leaving = (
    job: string,
    hoursAgo: number,
    unfinishedOperatorIds: readonly string[],
    tookMinutes: number | null = 4,
  ): JobRunRecord => ({ ...run(job, hoursAgo, tookMinutes), unfinishedOperatorIds });

  it("finishes nothing when the last debit run finished everything, or none is recorded", () => {
    expect(debitWorkLeft([], NOW)).toEqual({ kind: "operators", operatorIds: [] });
    expect(debitWorkLeft([leaving("debits", 3, [])], NOW)).toEqual({
      kind: "operators",
      operatorIds: [],
    });
  });

  it("finishes the businesses the latest finished debit run left", () => {
    expect(debitWorkLeft([leaving("debits", 3, ["a", "b"])], NOW)).toEqual({
      kind: "operators",
      operatorIds: ["a", "b"],
    });
  });

  it("goes by the latest run, so a follow-up that finished them is the last word", () => {
    const runs = [leaving("debits", 3, ["a", "b"]), leaving("debit_follow_up", 1.5, ["b"])];
    expect(debitWorkLeft(runs, NOW)).toEqual({ kind: "operators", operatorIds: ["b"] });
    expect(debitWorkLeft([...runs, leaving("debit_follow_up", 0.5, [])], NOW)).toEqual({
      kind: "operators",
      operatorIds: [],
    });
  });

  it("looks at every business when a nightly debit run was cut off before it could say", () => {
    const cutOff = leaving("debits", 3, [], null);
    expect(debitWorkLeft([cutOff], NOW)).toEqual({ kind: "all" });
    // Until a later run finishes: its answer is then the last word.
    expect(debitWorkLeft([cutOff, leaving("debit_follow_up", 1.5, ["a"])], NOW)).toEqual({
      kind: "operators",
      operatorIds: ["a"],
    });
  });

  it("still looks at every business when the only run since started before the cut-off could be seen (review of the fix)", () => {
    // The nightly run started 3 hours ago and was cut off; a follow-up that
    // started 7 minutes after it took it as still under way.
    const cutOff = leaving("debits", 3, [], null);
    const tooSoon = leaving("debit_follow_up", 3 - 7 / 60, []);
    expect(debitWorkLeft([cutOff, tooSoon], NOW)).toEqual({ kind: "all" });
    // One that started after the 10 minutes saw the cut-off: the last word.
    const sawIt = leaving("debit_follow_up", 3 - 11 / 60, ["a"]);
    expect(debitWorkLeft([cutOff, tooSoon, sawIt], NOW)).toEqual({
      kind: "operators",
      operatorIds: ["a"],
    });
  });

  it("is not ended by a run that never finished: the list before it still stands (review of the fix)", () => {
    // A follow-up that stopped with an error is left unfinished on purpose.
    const runs = [leaving("debits", 3, ["a", "b"]), leaving("debit_follow_up", 1.5, [], null)];
    expect(debitWorkLeft(runs, NOW)).toEqual({ kind: "operators", operatorIds: ["a", "b"] });
  });

  it("leaves alone a run still under way, a cut-off follow-up, other jobs and runs over a day old", () => {
    const underWay = {
      ...leaving("debits", 0, [], null),
      startedAt: new Date(NOW.getTime() - MINUTE_MS),
    };
    expect(debitWorkLeft([underWay], NOW)).toEqual({ kind: "operators", operatorIds: [] });
    expect(debitWorkLeft([leaving("debit_follow_up", 2, [], null)], NOW)).toEqual({
      kind: "operators",
      operatorIds: [],
    });
    expect(debitWorkLeft([leaving("rent", 2, ["a"]), leaving("rent", 3, [], null)], NOW)).toEqual({
      kind: "operators",
      operatorIds: [],
    });
    expect(
      debitWorkLeft([leaving("debits", 30, ["a"]), leaving("debits", 40, [], null)], NOW),
    ).toEqual({
      kind: "operators",
      operatorIds: [],
    });
  });
});
