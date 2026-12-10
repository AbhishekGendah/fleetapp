import { randomUUID } from "node:crypto";

import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import type { EmailMessage } from "@fleetapp/email";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";

const stand = vi.hoisted(() => ({
  database: null as unknown,
  sent: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("../src/env", () => ({
  env: {
    CRON_SECRET: "a-test-only-job-secret-of-32-chars-or-more",
    OPS_ALERT_EMAIL: "ops@example.test",
  },
}));
vi.mock("../src/lib/app-db", () => ({
  get appDb() {
    return stand.database;
  },
}));
vi.mock("../src/lib/email-sender", () => ({
  appEmailSender: {
    send: (message: unknown) => {
      stand.sent.push(message);
      return Promise.resolve();
    },
  },
}));

import type { OperatorRun } from "../src/lib/jobs/due-operators";
import { loadJobRunsSince } from "../src/lib/jobs/job-runs";
import { recordedRun, runPart } from "../src/lib/jobs/nightly-run";

const FAILED_STATUS = 500;
const OK_STATUS = 200;

function operatorRun(unfinishedOperatorIds: string[]): OperatorRun {
  return {
    operators: unfinishedOperatorIds.length,
    done: 0,
    failedOperators: 0,
    unreachedOperators: unfinishedOperatorIds.length,
    unfinishedOperatorIds,
  };
}

/**
 * A scheduled run written down from start to finish
 * (docs/plans/money-fixes-before-slice-6.md, part 3, and its review): what
 * the record says must be what the debit follow-up can rely on. Only the
 * rent job's name is used here, so other tests' runs are never mistaken
 * for these.
 */
describe("a recorded scheduled run", () => {
  let web: TestConnection;
  const sent = stand.sent as EmailMessage[];

  /** The rent runs recorded since `since`, oldest first. */
  async function rentRunsSince(since: Date) {
    return (await loadJobRunsSince(web.db, since))
      .filter((run) => run.job === "rent" && run.startedAt.getTime() >= since.getTime())
      .sort((first, second) => first.startedAt.getTime() - second.startedAt.getTime());
  }

  beforeAll(() => {
    web = connectAs(inject("webAppRoleUrl"));
  });

  beforeEach(() => {
    stand.database = web.db;
    sent.length = 0;
  });

  afterAll(async () => {
    await web.close();
  });

  it("is finished with the businesses it left, and AGS is emailed about them", async () => {
    const left = [randomUUID(), randomUUID()];
    const since = new Date();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answer = await recordedRun("rent", async () => {
        const part = await runPart("rent", () => Promise.resolve(operatorRun(left)));
        return { body: { rent: part.result }, outcomes: [part] };
      });
      expect(answer.status).toBe(FAILED_STATUS);
    } finally {
      logged.mockRestore();
    }
    const [run, ...others] = await rentRunsSince(since);
    expect(others).toEqual([]);
    expect(run!.finishedAt).toBeInstanceOf(Date);
    expect([...run!.unfinishedOperatorIds].sort()).toEqual([...left].sort());
    expect(sent).toHaveLength(1);
  });

  it("is finished cleanly, with no email, when nothing went wrong", async () => {
    const since = new Date();
    const answer = await recordedRun("rent", async () => {
      const part = await runPart("rent", () => Promise.resolve(operatorRun([])));
      return { body: { rent: part.result }, outcomes: [part] };
    });
    expect(answer.status).toBe(OK_STATUS);
    const [run] = await rentRunsSince(since);
    expect(run).toMatchObject({ unfinishedOperatorIds: [] });
    expect(run!.finishedAt).toBeInstanceOf(Date);
    expect(sent).toEqual([]);
  });

  it("is never written down as finished when a part stopped on an error (review of the fix)", async () => {
    const since = new Date();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answer = await recordedRun("rent", async () => {
        const part = await runPart("rent", () => Promise.reject(new Error("A database blip.")));
        return { body: { rent: part.result }, outcomes: [part] };
      });
      expect(answer.status).toBe(FAILED_STATUS);
    } finally {
      logged.mockRestore();
    }
    // Started, and left unfinished: it can't say what it left, so it must not read as "nothing left".
    const [run, ...others] = await rentRunsSince(since);
    expect(others).toEqual([]);
    expect(run!.finishedAt).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("still hands on what it left when its start could not be recorded (review of the fix)", async () => {
    const left = [randomUUID()];
    const since = new Date();
    // The first query fails (the database waking up); the rest go through.
    let hasFailed = false;
    stand.database = new Proxy(web.db, {
      get(target, property, receiver) {
        if (property === "execute" && !hasFailed) {
          hasFailed = true;
          return () => Promise.reject(new Error("The database is waking up."));
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await recordedRun("rent", async () => {
        const part = await runPart("rent", () => Promise.resolve(operatorRun(left)));
        return { body: { rent: part.result }, outcomes: [part] };
      });
    } finally {
      logged.mockRestore();
    }
    const [run, ...others] = await rentRunsSince(since);
    expect(others).toEqual([]);
    expect(run!.finishedAt).toBeInstanceOf(Date);
    expect(run!.unfinishedOperatorIds).toEqual(left);
  });
});
