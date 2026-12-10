CREATE TABLE "job_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"summary" jsonb,
	"unfinished_operator_ids" uuid[] DEFAULT '{}' NOT NULL,
	CONSTRAINT "job_runs_job" CHECK ("job_runs"."job" in ('rent', 'debits', 'debit_follow_up', 'file_housekeeping', 'run_check')),
	CONSTRAINT "job_runs_finished" CHECK (("job_runs"."finished_at" is null) = ("job_runs"."summary" is null)
        and ("job_runs"."finished_at" is not null or cardinality("job_runs"."unfinished_operator_ids") = 0))
);
--> statement-breakpoint
CREATE INDEX "job_runs_job_started_idx" ON "job_runs" USING btree ("job","started_at" DESC NULLS LAST);--> statement-breakpoint

-- Every run of a scheduled job is written down (docs/plans/money-fixes-before-slice-6.md,
-- part 3; money review finding A-02): when it starts, and again when it
-- finishes, with what it answered and the businesses it did not finish. A
-- run that was cut off, or a job that never started, is then noticed by the
-- daily check, and the debit follow-up finishes what a debit run left.
--
-- The table belongs to no business and holds nothing about a person: no
-- role but the owner can read or write it, and only through the functions
-- below (as stripe_events in 0040). The admin logins get nothing.
ALTER TABLE "job_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format(
    'CREATE POLICY "job_runs_owner" ON "job_runs" FOR ALL TO %I USING (true) WITH CHECK (true)',
    current_user
  );
END
$$;--> statement-breakpoint
CREATE TRIGGER "job_runs_no_delete"
  BEFORE DELETE ON "job_runs"
  FOR EACH ROW EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint
CREATE TRIGGER "job_runs_no_truncate"
  BEFORE TRUNCATE ON "job_runs"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint

-- A run starting: its own row, and its ID to finish it with.
CREATE FUNCTION "app"."start_job_run"("job_name" text) RETURNS uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  INSERT INTO "public"."job_runs" ("job") VALUES ("job_name") RETURNING "id"
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."start_job_run"(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."start_job_run"(text) TO "web_app_role";--> statement-breakpoint

-- A run finishing, once: what it answered, and the businesses it did not
-- finish. False when there is no such run still open (it is never changed
-- a second time).
CREATE FUNCTION "app"."finish_job_run"("run_id" uuid, "run_summary" jsonb, "unfinished" uuid[])
  RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  WITH "finished" AS (
    UPDATE "public"."job_runs"
      SET "finished_at" = now(), "summary" = "run_summary", "unfinished_operator_ids" = "unfinished"
      WHERE "id" = "run_id" AND "finished_at" IS NULL
      RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM "finished")
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."finish_job_run"(uuid, jsonb, uuid[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."finish_job_run"(uuid, jsonb, uuid[]) TO "web_app_role";--> statement-breakpoint

-- The runs the daily check and the debit follow-up read: every run started
-- since a time, and the first run ever recorded (so a job that never
-- started is only reported once runs have been recorded for a while).
-- Times and business IDs only, never a run's answer.
CREATE FUNCTION "app"."job_runs_since"("since" timestamptz)
  RETURNS TABLE ("job" text, "started_at" timestamptz, "finished_at" timestamptz,
    "unfinished_operator_ids" uuid[])
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT "r"."job", "r"."started_at", "r"."finished_at", "r"."unfinished_operator_ids"
    FROM "public"."job_runs" "r" WHERE "r"."started_at" >= "since"
  UNION ALL
  (SELECT "r"."job", "r"."started_at", "r"."finished_at", "r"."unfinished_operator_ids"
    FROM "public"."job_runs" "r" WHERE "r"."started_at" < "since"
    ORDER BY "r"."started_at" LIMIT 1)
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."job_runs_since"(timestamptz) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."job_runs_since"(timestamptz) TO "web_app_role";
