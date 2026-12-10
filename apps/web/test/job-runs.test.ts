import { randomUUID } from "node:crypto";

import { debitWorkLeft, JOB_RUN_CHECK_WINDOW_MS } from "@fleetapp/core";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import type { EmailMessage } from "@fleetapp/email";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import { forEachOperator } from "../src/lib/jobs/due-operators";
import { finishJobRun, loadJobRunsSince, startJobRun } from "../src/lib/jobs/job-runs";
import { checkJobRuns } from "../src/lib/jobs/run-check";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const ALERT_TO = "ops@example.test";

/**
 * Every scheduled run written down (docs/plans/money-fixes-before-slice-6.md,
 * part 3; money review A-02): a run that never finished is noticed by the
 * daily check and AGS is emailed; the businesses a debit run left are
 * handed to the follow-up; and failing to write the record never stops the
 * job itself.
 */
describe("the record of scheduled runs", () => {
  let web: TestConnection;

  function outbox(): {
    sent: EmailMessage[];
    emailSender: { send(m: EmailMessage): Promise<void> };
  } {
    const sent: EmailMessage[] = [];
    return {
      sent,
      emailSender: {
        send: (message) => {
          sent.push(message);
          return Promise.resolve();
        },
      },
    };
  }

  beforeAll(() => {
    web = connectAs(inject("webAppRoleUrl"));
  });

  afterAll(async () => {
    await web.close();
  });

  it("emails AGS about a run that started and never finished, and not once it has", async () => {
    const runId = await startJobRun(web.db, "file_housekeeping");
    expect(runId).not.toBeNull();
    const anHourOn = new Date(Date.now() + HOUR_MS);
    const { sent, emailSender } = outbox();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // Too soon to say: the run may still be under way.
      const early = await checkJobRuns({
        database: web.db,
        emailSender,
        alertTo: ALERT_TO,
        now: new Date(Date.now() + MINUTE_MS),
      });
      expect(early.filter((gap) => gap.job === "file_housekeeping")).toEqual([]);

      const gaps = await checkJobRuns({
        database: web.db,
        emailSender,
        alertTo: ALERT_TO,
        now: anHourOn,
      });
      expect(gaps).toContainEqual(
        expect.objectContaining({ job: "file_housekeeping", kind: "not_finished" }),
      );
      const alert = sent.at(-1)!;
      expect(alert.to).toBe(ALERT_TO);
      expect(alert.subject).toBe("A scheduled run did not finish or did not start");
      expect(alert.text).toMatch(/The daily clean-up started .+ and never finished\./);

      await finishJobRun(web.db, runId, { files: 0 }, []);
      const after = await checkJobRuns({
        database: web.db,
        emailSender,
        alertTo: ALERT_TO,
        now: anHourOn,
      });
      expect(after.filter((gap) => gap.job === "file_housekeeping")).toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });

  it("hands the follow-up the businesses the latest debit run left unfinished", async () => {
    const left = [randomUUID(), randomUUID()];
    const runId = await startJobRun(web.db, "debits");
    await finishJobRun(web.db, runId, { debits: { run: { done: 3 } } }, [...left, left[0]!]);
    const now = new Date();
    const runs = await loadJobRunsSince(web.db, new Date(now.getTime() - JOB_RUN_CHECK_WINDOW_MS));
    const mine = runs.filter((run) => left.every((id) => run.unfinishedOperatorIds.includes(id)));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ job: "debits" });
    expect(mine[0]!.finishedAt).toBeInstanceOf(Date);
    expect([...mine[0]!.unfinishedOperatorIds].sort()).toEqual([...left].sort());
    expect(debitWorkLeft(mine, now)).toEqual({
      kind: "operators",
      operatorIds: mine[0]!.unfinishedOperatorIds,
    });
  });

  it("never stops the job when its record can't be written", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // A job the database does not know: the start is refused, logged, and the job carries on.
      const runId = await startJobRun(web.db, "not_a_job" as never);
      expect(runId).toBeNull();
      await expect(finishJobRun(web.db, runId, {}, [])).resolves.toBeUndefined();
      await expect(finishJobRun(web.db, randomUUID(), {}, ["not-an-id"])).resolves.toBeUndefined();
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
    }
  });

  it("names the businesses a run did not reach, and any whose own work was cut short", async () => {
    const operatorIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const worked: string[] = [];
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const run = await forEachOperator(
        operatorIds,
        "A test run",
        (operatorId) => {
          worked.push(operatorId);
          return Promise.resolve(
            worked.length === 1 ? 2 : { done: 1, isCutShort: worked.length === 2 },
          );
        },
        () => worked.length >= 3,
      );
      expect(worked).toEqual(operatorIds.slice(0, 3));
      expect(run).toEqual({
        operators: 4,
        done: 4,
        failedOperators: 0,
        unreachedOperators: 2,
        unfinishedOperatorIds: [operatorIds[1], operatorIds[3]],
      });
    } finally {
      logged.mockRestore();
    }
  });
});
