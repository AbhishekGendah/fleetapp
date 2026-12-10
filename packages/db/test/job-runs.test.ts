import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import {
  connectAs,
  POSTGRES_ERROR_CODES,
  postgresErrorCodeOf,
  type TestConnection,
} from "./fixtures";

const CHECK_VIOLATION = "23514";
const HOUR_MS = 60 * 60 * 1000;

interface RunRow extends Record<string, unknown> {
  job: string;
  started_at: string;
  finished_at: string | null;
  unfinished_operator_ids: string[];
}

/**
 * The record of every scheduled run (0067, money review A-02): written
 * through its narrow functions only, by the web app only; a run is finished
 * once; nothing in it can be removed; and the admin logins get nothing.
 */
describe("job runs", () => {
  let web: TestConnection;
  let admin: TestConnection;
  let superuser: TestConnection;

  async function start(job: string): Promise<string> {
    const started = await web.db.execute(sql`SELECT app.start_job_run(${job}) AS run_id`);
    return (started.rows[0] as { run_id: string }).run_id;
  }

  async function finish(runId: string, unfinished: readonly string[] = []): Promise<boolean> {
    const finished = await web.db.execute(
      sql`SELECT app.finish_job_run(${runId}::uuid, '{"done": 2}'::jsonb,
        ${`{${unfinished.join(",")}}`}::uuid[]) AS is_finished`,
    );
    return (finished.rows[0] as { is_finished: boolean }).is_finished;
  }

  async function runsSince(since: Date): Promise<RunRow[]> {
    const found = await web.db.execute<RunRow>(
      sql`SELECT job, started_at, finished_at, unfinished_operator_ids
        FROM app.job_runs_since(${since.toISOString()}::timestamptz)`,
    );
    return found.rows;
  }

  beforeAll(() => {
    web = connectAs(inject("webRoleUrl"));
    admin = connectAs(inject("adminRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
  });

  afterAll(async () => {
    await Promise.all([web.close(), admin.close(), superuser.close()]);
  });

  it("records a run's start, then its finish once with the businesses it left", async () => {
    const before = new Date(Date.now() - 1000);
    const unfinished = [randomUUID(), randomUUID()];
    const runId = await start("debits");
    const [open] = (
      await superuser.db.execute<{ finished_at: string | null; summary: unknown }>(
        sql`SELECT finished_at, summary FROM job_runs WHERE id = ${runId}::uuid`,
      )
    ).rows;
    expect(open).toEqual({ finished_at: null, summary: null });

    expect(await finish(runId, unfinished)).toBe(true);
    // Never changed a second time: what it left stays as first written.
    expect(await finish(runId)).toBe(false);
    const [closed] = (
      await superuser.db.execute<{
        finished_at: string | null;
        summary: unknown;
        unfinished_operator_ids: string[];
      }>(
        sql`SELECT finished_at, summary, unfinished_operator_ids FROM job_runs WHERE id = ${runId}::uuid`,
      )
    ).rows;
    expect(closed!.finished_at).not.toBeNull();
    expect(closed!.summary).toEqual({ done: 2 });
    expect([...closed!.unfinished_operator_ids].sort()).toEqual([...unfinished].sort());
    expect((await runsSince(before)).filter((run) => run.job === "debits").length).toBeGreaterThan(
      0,
    );
    expect(await finish(randomUUID())).toBe(false);
  });

  it("refuses a job it does not know", async () => {
    expect(await postgresErrorCodeOf(start("something_else"))).toBe(CHECK_VIOLATION);
  });

  it("gives the runs since a time, and the first run ever recorded before it", async () => {
    await superuser.db.execute(
      sql`INSERT INTO job_runs (job, started_at) VALUES
        ('rent', '2001-01-01T00:00:00Z'), ('rent', '2001-01-02T00:00:00Z')`,
    );
    const runId = await start("rent");
    const since = Date.now() - HOUR_MS;
    const startedAt = (await runsSince(new Date(since))).map((run) =>
      new Date(run.started_at).getTime(),
    );
    expect(startedAt.filter((time) => time < since)).toEqual([Date.parse("2001-01-01T00:00:00Z")]);
    expect(startedAt.some((time) => time >= since)).toBe(true);
    await finish(runId);
  });

  it("is never read or written directly by the web app, and never emptied", async () => {
    const runId = await start("run_check");
    const permissionDenied = POSTGRES_ERROR_CODES.insufficientPrivilege;
    expect(await postgresErrorCodeOf(web.db.execute(sql`SELECT * FROM job_runs`))).toBe(
      permissionDenied,
    );
    expect(
      await postgresErrorCodeOf(web.db.execute(sql`INSERT INTO job_runs (job) VALUES ('rent')`)),
    ).toBe(permissionDenied);
    expect(
      await postgresErrorCodeOf(
        web.db.execute(sql`UPDATE job_runs SET finished_at = now() WHERE id = ${runId}::uuid`),
      ),
    ).toBe(permissionDenied);
    await expect(
      superuser.db.execute(sql`DELETE FROM job_runs WHERE id = ${runId}::uuid`),
    ).rejects.toThrow();
    await expect(superuser.db.execute(sql`TRUNCATE job_runs`)).rejects.toThrow();
    await finish(runId);
  });

  it("gives the admin logins nothing: not the table, not its functions", async () => {
    const permissionDenied = POSTGRES_ERROR_CODES.insufficientPrivilege;
    expect(await postgresErrorCodeOf(admin.db.execute(sql`SELECT * FROM job_runs`))).toBe(
      permissionDenied,
    );
    expect(await postgresErrorCodeOf(admin.db.execute(sql`SELECT app.start_job_run('rent')`))).toBe(
      permissionDenied,
    );
    expect(
      await postgresErrorCodeOf(
        admin.db.execute(sql`SELECT app.finish_job_run(${randomUUID()}::uuid, '{}'::jsonb, '{}')`),
      ),
    ).toBe(permissionDenied);
    expect(
      await postgresErrorCodeOf(admin.db.execute(sql`SELECT * FROM app.job_runs_since(now())`)),
    ).toBe(permissionDenied);
  });
});
