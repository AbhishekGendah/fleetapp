-- Slice 6, step 6c: trying a failed debit again
-- (docs/plans/phase-4-slice-6c.md). One new table, the part rule replaced
-- and one more kind of work for the nightly run. Nothing already here
-- changes, so the code before this update keeps working: it only ever
-- writes first tries, which the part rule treats as before.
--
-- debit_retries: a try the app booked after a failed debit, in the same
-- step that records the failure. One second try after the Renter's bank
-- did not pay and gave no reason, or one re-send of a debit that never
-- reached Stripe. One per failed debit and kind for good. It is made by
-- the nightly run on or after its day (a second try once the Renter's
-- email about the failure has gone), never more than 7 days after its
-- day, and once it is no longer booked it never changes.
--
-- Each link takes a brief lock on the table it points at: give up rather
-- than queue behind a long job. All are taken at once, first (as 0072 and
-- 0074 do), so this update waits with nothing held.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
LOCK TABLE "operators", "rentals", "payments" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
CREATE TYPE "public"."debit_retry_kind" AS ENUM('second_try', 'resend');--> statement-breakpoint
CREATE TYPE "public"."debit_retry_reason" AS ENUM('superseded', 'no_direct_debit', 'no_notice', 'out_of_window', 'business_cannot_debit', 'paused', 'rental_closed', 'not_made');--> statement-breakpoint
CREATE TYPE "public"."debit_retry_state" AS ENUM('booked', 'made', 'nothing_owing', 'lapsed', 'stopped');--> statement-breakpoint
CREATE TABLE "debit_retries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_id" uuid NOT NULL,
	"rental_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"kind" "debit_retry_kind" NOT NULL,
	"due_on" date NOT NULL,
	"state" "debit_retry_state" DEFAULT 'booked' NOT NULL,
	"reason" "debit_retry_reason",
	"made_payment_id" uuid,
	"renter_told_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "debit_retries_made_once" UNIQUE("made_payment_id"),
	CONSTRAINT "debit_retries_one_per_kind" UNIQUE("operator_id","payment_id","kind"),
	CONSTRAINT "debit_retries_state" CHECK (("debit_retries"."state" = 'made') = ("debit_retries"."made_payment_id" is not null)
        and ("debit_retries"."state" in ('lapsed', 'stopped')) = ("debit_retries"."reason" is not null)
        and ("debit_retries"."state" = 'booked') = ("debit_retries"."ended_at" is null)),
	CONSTRAINT "debit_retries_made_payment" CHECK ("debit_retries"."made_payment_id" is null or "debit_retries"."made_payment_id" <> "debit_retries"."payment_id"),
	CONSTRAINT "debit_retries_renter_told" CHECK ("debit_retries"."renter_told_at" is null or "debit_retries"."kind" = 'second_try')
);
--> statement-breakpoint
ALTER TABLE "debit_retries" ADD CONSTRAINT "debit_retries_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_retries" ADD CONSTRAINT "debit_retries_rental_fk" FOREIGN KEY ("rental_id","operator_id") REFERENCES "public"."rentals"("id","operator_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_retries" ADD CONSTRAINT "debit_retries_payment_fk" FOREIGN KEY ("payment_id","operator_id","rental_id") REFERENCES "public"."payments"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_retries" ADD CONSTRAINT "debit_retries_made_payment_fk" FOREIGN KEY ("made_payment_id","operator_id","rental_id") REFERENCES "public"."payments"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "debit_retries_rental_idx" ON "debit_retries" USING btree ("operator_id","rental_id");--> statement-breakpoint
CREATE INDEX "debit_retries_booked_idx" ON "debit_retries" USING btree ("operator_id","due_on") WHERE "debit_retries"."state" = 'booked';--> statement-breakpoint

-- Which failure each kind of try may follow (step 6a left this for here):
-- a second try only a debit the Renter's bank did not pay and gave no
-- reason for, a re-send only a debit never sent, once that is final. One
-- place for the database: the app's own table (packages/core,
-- debit-failures.ts) decides the same, and a test proves the two agree on
-- every code.
CREATE FUNCTION "app"."debit_failure_allows_retry"(
  retry_kind text, failure_code text, not_sent_final_at timestamptz
) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog
AS $$
  SELECT CASE retry_kind
    WHEN 'second_try' THEN failure_code IS NOT DISTINCT FROM 'refer_to_customer'
    WHEN 'resend' THEN failure_code IS NOT DISTINCT FROM 'not_sent' AND not_sent_final_at IS NOT NULL
    ELSE false
  END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."debit_failure_allows_retry"(text, text, timestamptz) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."debit_failure_allows_retry"(text, text, timestamptz) TO "web_app_role";--> statement-breakpoint

-- What a booked try may say, checked as it is written and at every change.
--
-- Booked: only after a failed debit of the app's own (a week's debit or a
-- one-off debit, never a bond payment) whose failure allows that kind,
-- and whose own parts are the right kind of try: a second try follows a
-- first try or its re-send, a re-send a first try. So there is never a
-- third automatic try, and none after a try the business asked for. A
-- second try's day is ahead, by no more than the longest setting (5
-- working days, a week with its weekend, and a day for the clock); a
-- re-send's is the day it is booked.
--
-- While booked, one thing may be added, once: when the Renter was emailed
-- the day, recorded as that email is sent (the same window as a one-off
-- charge's notice, 0064). A one-off charge's part of a second try needs it.
--
-- Made: its debit is one reserved a moment ago (waiting, not yet at
-- Stripe), dated inside the try's days, and every part of it is a try of
-- this kind at a part of the failed debit. So a try can never be marked
-- made by a debit that is not its own, or by one dated early or late. (A
-- debit's own time is the app's, as for every week's debit; a one-off
-- charge's part is also held to the database's clock, by the part rule.)
--
-- Once it is no longer booked it never changes.
CREATE FUNCTION "app"."check_debit_retry"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  failed "payments"%ROWTYPE;
  made "payments"%ROWTYPE;
  business_zone text;
  today date;
  made_day date;
BEGIN
  SELECT "o"."timezone", ("now"() AT TIME ZONE "o"."timezone")::date
    INTO business_zone, today
    FROM "operators" "o" WHERE "o"."id" = NEW.operator_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'booked' OR NEW.renter_told_at IS NOT NULL THEN
      RAISE EXCEPTION 'a second try or a re-send starts booked'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO failed FROM "payments" WHERE "id" = NEW.payment_id;
    IF failed.id IS NULL OR failed.status <> 'failed'
      OR failed.purpose::text NOT IN ('scheduled_debit', 'one_off_debit')
      OR NOT "app"."debit_failure_allows_retry"(
        NEW.kind::text, failed.failure_code, failed.not_sent_final_at) THEN
      RAISE EXCEPTION 'a debit is tried again only after a failure that allows it'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM "debit_items" "i"
      WHERE "i"."payment_id" = NEW.payment_id AND "i"."amount_cents" > 0
    ) OR EXISTS (
      SELECT 1 FROM "debit_items" "i" WHERE "i"."payment_id" = NEW.payment_id
        AND ((NEW.kind = 'second_try' AND "i"."try_kind"::text NOT IN ('first', 'resend'))
          OR (NEW.kind = 'resend' AND "i"."try_kind"::text <> 'first'))
    ) THEN
      RAISE EXCEPTION 'a second try follows a first try or its re-send, and a re-send a first try'
        USING ERRCODE = 'check_violation';
    END IF;
    IF today IS NULL
      OR (NEW.kind = 'second_try' AND (NEW.due_on < today OR NEW.due_on > today + 8))
      OR (NEW.kind = 'resend' AND (NEW.due_on < today - 1 OR NEW.due_on > today + 1)) THEN
      RAISE EXCEPTION 'a second try is booked for a day ahead, a re-send for the day it is booked'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state <> 'booked' THEN
    RAISE EXCEPTION 'a second try or a re-send that is no longer booked never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.operator_id IS DISTINCT FROM OLD.operator_id
    OR NEW.rental_id IS DISTINCT FROM OLD.rental_id
    OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.due_on IS DISTINCT FROM OLD.due_on
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'what a second try or a re-send is for, and its day, never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.renter_told_at IS DISTINCT FROM OLD.renter_told_at
    AND (OLD.renter_told_at IS NOT NULL OR NEW.renter_told_at IS NULL
      OR NEW.renter_told_at < "now"() - interval '1 hour'
      OR NEW.renter_told_at > "now"() + interval '5 minutes') THEN
    RAISE EXCEPTION 'when the Renter was told the day is recorded once, as their email is sent'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> 'made' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO made FROM "payments" WHERE "id" = NEW.made_payment_id;
  made_day := (made.requested_at AT TIME ZONE business_zone)::date;
  IF made.id IS NULL OR made_day IS NULL OR made.status <> 'pending'
    OR made.stripe_payment_intent_id IS NOT NULL
    OR made.purpose::text NOT IN ('scheduled_debit', 'one_off_debit')
    OR made_day < NEW.due_on OR made_day > NEW.due_on + 7
    OR NOT EXISTS (SELECT 1 FROM "debit_items" "i" WHERE "i"."payment_id" = made.id)
    OR EXISTS (
      SELECT 1 FROM "debit_items" "i" WHERE "i"."payment_id" = made.id
        AND ("i"."try_kind"::text <> NEW.kind::text OR NOT EXISTS (
          SELECT 1 FROM "debit_items" "earlier"
          WHERE "earlier"."payment_id" = NEW.payment_id
            AND "earlier"."ledger_line_id" = "i"."ledger_line_id"
            AND "earlier"."instalment" = "i"."instalment"
            AND "earlier"."try_number" < "i"."try_number"))
    ) THEN
    RAISE EXCEPTION 'a second try or a re-send is made by a debit of its own parts, inside its days'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "debit_retries_checked"
  BEFORE INSERT OR UPDATE ON "debit_retries"
  FOR EACH ROW EXECUTE FUNCTION "app"."check_debit_retry"();--> statement-breakpoint

-- Records (kept 7 years with the ledger): never removed.
CREATE TRIGGER "debit_retries_no_delete"
  BEFORE DELETE ON "debit_retries"
  FOR EACH ROW EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint
CREATE TRIGGER "debit_retries_no_truncate"
  BEFORE TRUNCATE ON "debit_retries"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint

-- The business's own, and the Operator app's only: the admin logins get
-- nothing (rule 5). The app may change only where a try stands.
ALTER TABLE "debit_retries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "debit_retries" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON "debit_retries" TO "web_app_role";--> statement-breakpoint
GRANT UPDATE ("state", "reason", "made_payment_id", "renter_told_at", "ended_at", "updated_at")
  ON "debit_retries" TO "web_app_role";--> statement-breakpoint
CREATE POLICY "debit_retries_web_tenant" ON "debit_retries" FOR ALL TO "web_app_role"
  USING ("operator_id" = "app"."current_operator_id"())
  WITH CHECK ("operator_id" = "app"."current_operator_id"());--> statement-breakpoint

-- A debit's item, as in 0072, with what that update left for this one:
--
-- 1. The earlier tries' payments are locked while this reads them, so an
--    outcome arriving at the same moment is seen, not missed (until now
--    every writer held the rental's lock first; this no longer leans on it).
-- 2. A second try or a re-send is made only from its booked row
--    (debit_retries), for a part of the failed debit that row names, whose
--    failure still allows that kind of try, on a day inside the row's days,
--    and for no more than that failed debit asked for the part. "Some
--    earlier try", not "the try just before": a try the business asks for
--    in between does not hide the cause; where more than one row could
--    match, the latest try's is taken, always the same one. That row is
--    locked too: the app marks it made in the same step.
-- 3. A one-off charge's part of a second try needs its own notice in place
--    of the plan's (whose days have usually passed by then): the Renter was
--    emailed the second try's day at least the rental's notice days before
--    it, and the debit is never dated ahead of the clock (as for a one-off
--    charge's first try). No email in time, no debit. A re-send keeps the
--    plan's notice: it is made only while a first try could still be.
-- 4. A debit is not tried again while the Renter's email about its failure
--    is still waiting to go (Abhi, 29 Dec 2026): the second try is the
--    Renter's chance to put money in the account, and they can only take it
--    once they have heard. A notice that is no longer waiting never changes
--    (0073), so one sent, or ended unsent, holds nothing up. The check is
--    the same for a re-send, which simply never has such a notice: a debit
--    that never left us is not the Renter's news.
CREATE OR REPLACE FUNCTION "app"."check_debit_item"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  charge "ledger_lines"%ROWTYPE;
  debit_day date;
  requested timestamptz;
  debit_cents integer;
  business_zone text;
  given "debit_notices"%ROWTYPE;
  weeks_in integer;
  booked "debit_retries"%ROWTYPE;
  failed_cents integer;
  stated_days text;
BEGIN
  SELECT * INTO charge FROM "ledger_lines" WHERE "id" = NEW.ledger_line_id;
  IF NEW.payment_id IS NULL THEN
    SELECT ("now"() AT TIME ZONE "o"."timezone")::date, "now"(), "o"."timezone"
      INTO debit_day, requested, business_zone
      FROM "operators" "o" WHERE "o"."id" = NEW.operator_id;
  ELSE
    SELECT ("p"."requested_at" AT TIME ZONE "o"."timezone")::date, "p"."requested_at",
        "p"."amount_cents", "o"."timezone"
      INTO debit_day, requested, debit_cents, business_zone
      FROM "payments" "p" JOIN "operators" "o" ON "o"."id" = "p"."operator_id"
      WHERE "p"."id" = NEW.payment_id AND "p"."purpose"::text <> 'bond';
  END IF;
  IF debit_day IS NULL OR charge.id IS NULL OR charge.kind <> 'charge' THEN
    RAISE EXCEPTION 'a debit item is a charge in a debit' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.payment_id IS NOT NULL AND debit_cents < (
    SELECT sum("amount_cents") FROM "debit_items" WHERE "payment_id" = NEW.payment_id
  ) THEN
    RAISE EXCEPTION 'a debit''s parts never add up to more than it asks for'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.try_number > 1 THEN
    IF NOT EXISTS (
      SELECT 1 FROM "debit_items" "earlier"
      WHERE "earlier"."ledger_line_id" = NEW.ledger_line_id
        AND "earlier"."instalment" = NEW.instalment
        AND "earlier"."try_number" = NEW.try_number - 1
    ) THEN
      RAISE EXCEPTION 'a part''s tries are numbered in order' USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM "payments" "p"
      WHERE "p"."id" IN (
        SELECT "earlier"."payment_id" FROM "debit_items" "earlier"
        WHERE "earlier"."ledger_line_id" = NEW.ledger_line_id
          AND "earlier"."instalment" = NEW.instalment
          AND "earlier"."try_number" < NEW.try_number)
      FOR SHARE;
    IF EXISTS (
      SELECT 1 FROM "debit_items" "earlier"
        JOIN "payments" "p" ON "p"."id" = "earlier"."payment_id"
      WHERE "earlier"."ledger_line_id" = NEW.ledger_line_id
        AND "earlier"."instalment" = NEW.instalment
        AND "earlier"."try_number" < NEW.try_number
        AND ("p"."status" = 'pending'
          OR ("p"."status" = 'failed' AND "p"."failure_code" = 'not_sent'
            AND "p"."not_sent_final_at" IS NULL))
    ) THEN
      RAISE EXCEPTION 'a part is tried again only once every earlier try has ended'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.try_kind IN ('resend', 'second_try') THEN
    SELECT "r".* INTO booked FROM "debit_retries" "r"
      JOIN "debit_items" "earlier" ON "earlier"."payment_id" = "r"."payment_id"
      JOIN "payments" "p" ON "p"."id" = "r"."payment_id"
      WHERE "earlier"."ledger_line_id" = NEW.ledger_line_id
        AND "earlier"."instalment" = NEW.instalment
        AND "earlier"."try_number" < NEW.try_number
        AND "r"."kind"::text = NEW.try_kind::text AND "r"."state" = 'booked'
        AND "p"."status" = 'failed'
        AND "app"."debit_failure_allows_retry"(
          "r"."kind"::text, "p"."failure_code", "p"."not_sent_final_at")
      ORDER BY "earlier"."try_number" DESC, "r"."id"
      LIMIT 1
      FOR NO KEY UPDATE OF "r";
    IF booked.id IS NULL OR NEW.payment_id IS NULL
      OR debit_day < booked.due_on OR debit_day > booked.due_on + 7 THEN
      RAISE EXCEPTION 'a second try or a re-send is made only from its booked row, inside its days'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT "earlier"."amount_cents" INTO failed_cents FROM "debit_items" "earlier"
      WHERE "earlier"."payment_id" = booked.payment_id
        AND "earlier"."ledger_line_id" = NEW.ledger_line_id
        AND "earlier"."instalment" = NEW.instalment;
    IF failed_cents IS NULL OR NEW.amount_cents > failed_cents THEN
      RAISE EXCEPTION 'a part is tried again for no more than the failed debit asked for it'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
      SELECT 1 FROM "debit_failure_notices" "n"
      WHERE "n"."payment_id" = booked.payment_id
        AND "n"."reader" = 'renter' AND "n"."state" = 'waiting'
    ) THEN
      RAISE EXCEPTION 'a debit is not tried again while the Renter''s email about it is still to go'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF charge.period_start IS NOT NULL OR charge.period_starts_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.try_kind = 'second_try' THEN
    SELECT "r"."settings_snapshot" ->> 'oneOffNoticeDays' INTO stated_days
      FROM "rentals" "r" WHERE "r"."id" = NEW.rental_id;
    IF booked.renter_told_at IS NULL OR requested > "now"() + interval '5 minutes'
      OR (booked.renter_told_at AT TIME ZONE business_zone)::date + greatest(
        CASE WHEN stated_days ~ '^[0-9]{1,3}$' THEN stated_days::integer ELSE 3 END, 3)
        > booked.due_on THEN
      RAISE EXCEPTION 'a one-off charge is tried again only if the Renter was emailed the day in time'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END IF;
  SELECT "n".* INTO given FROM "debit_plans" "d"
    JOIN "debit_notices" "n" ON "n"."id" = "d"."notice_id"
    WHERE "d"."ledger_line_id" = NEW.ledger_line_id
      AND "n"."plan" = "d"."plan" AND "n"."weeks" IS NOT DISTINCT FROM "d"."weeks";
  weeks_in := NEW.instalment - 1 - given.parts_before;
  IF given.id IS NULL OR weeks_in < 0 OR requested > "now"() + interval '5 minutes'
    OR debit_day < given.notice_date
    OR debit_day > given.notice_date + weeks_in * 7 + 7 THEN
    RAISE EXCEPTION 'a one-off charge is debited only inside the notice the Renter was emailed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint

-- The businesses with debits to do tonight, as in 0072, and one more kind
-- of work: a second try or a re-send whose day has come. A business that
-- cannot take debits just now is still visited for one, so that a try
-- whose days have passed is recorded as lapsed; never one that is archived.
-- Operator IDs only (rule 3); the owner reads the new table through the
-- policy below, as for the notices in 0073.
DO $$
BEGIN
  EXECUTE format(
    'CREATE POLICY "debit_retries_owner_lookup" ON "debit_retries" FOR SELECT TO %I USING (true)',
    current_user
  );
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "app"."operators_with_debits_due"() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT "r"."operator_id" FROM "public"."rentals" "r"
    JOIN "public"."operators" "o" ON "o"."id" = "r"."operator_id"
    JOIN "public"."stripe_accounts" "a" ON "a"."operator_id" = "r"."operator_id"
  WHERE "r"."status" = 'active' AND "r"."rent_model" = 'blocks' AND "r"."is_long_term"
    AND "o"."suspended_at" IS NULL AND "o"."archived_at" IS NULL
    AND "a"."disconnected_at" IS NULL AND "a"."becs_debit_payments" = 'active'
  UNION
  SELECT DISTINCT "p"."operator_id" FROM "public"."payments" "p"
    JOIN "public"."stripe_accounts" "a" ON "a"."operator_id" = "p"."operator_id"
  WHERE "p"."status" = 'pending' AND "p"."requested_at" IS NOT NULL
    AND "a"."disconnected_at" IS NULL
  UNION
  SELECT DISTINCT "p"."operator_id" FROM "public"."payments" "p"
    JOIN "public"."stripe_accounts" "a" ON "a"."operator_id" = "p"."operator_id"
  WHERE "p"."status" = 'failed' AND "p"."failure_code" = 'not_sent'
    AND "p"."not_sent_final_at" IS NULL AND "p"."requested_at" IS NOT NULL
    AND "a"."disconnected_at" IS NULL
  UNION
  SELECT DISTINCT "d"."operator_id" FROM "public"."debit_plans" "d"
    JOIN "public"."operators" "o" ON "o"."id" = "d"."operator_id"
    JOIN "public"."stripe_accounts" "a" ON "a"."operator_id" = "d"."operator_id"
  WHERE "d"."notice_id" IS NOT NULL
    AND "o"."suspended_at" IS NULL AND "o"."archived_at" IS NULL
    AND "a"."disconnected_at" IS NULL AND "a"."becs_debit_payments" = 'active'
    AND "app"."debit_parts_dealt_with"("d"."ledger_line_id") < coalesce("d"."weeks", 1)
  UNION
  SELECT DISTINCT "t"."operator_id" FROM "public"."debit_retries" "t"
    JOIN "public"."operators" "o" ON "o"."id" = "t"."operator_id"
  WHERE "t"."state" = 'booked' AND "o"."archived_at" IS NULL
    AND "t"."due_on" <= ("now"() AT TIME ZONE "o"."timezone")::date
$$;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
