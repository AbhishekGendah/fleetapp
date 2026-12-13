-- Slice 6, step 6a: the foundations for failed payments
-- (docs/plans/phase-4-slice-6.md). Nothing a business sees changes.
--
-- 1. A part of a debit can be tried again: each try is its own row,
--    numbered, of a kind. Every row already here is a first try.
-- 2. A failed debit records how its failure arrived (refused by Stripe when
--    asked, reported later by the bank, or ours), and Stripe's own time of
--    the outcome beside the app's own.
-- 3. A debit "not sent" records when that became final.
-- 4. "How many parts are dealt with" counts parts, never rows.
--
-- The code before this update keeps working on it: every new column has a
-- default or is empty, and that code's part rows are first tries.
--
-- The table locks here are short (no row is rewritten), but none may wait
-- behind a long statement and hold up the app: give up after 10 seconds
-- instead, and the deploy is run again.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
-- Both tables' locks are taken at the start, payments first (the order the
-- app writes them in), so the update never holds one while it works and
-- then waits for the other behind a debit being saved.
LOCK TABLE "payments", "debit_items" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
CREATE TYPE "public"."payment_failure_source" AS ENUM('stripe_refused', 'bank', 'ours');--> statement-breakpoint
CREATE TYPE "public"."debit_try_kind" AS ENUM('first', 'resend', 'second_try', 'by_business');--> statement-breakpoint
ALTER TABLE "debit_items" DROP CONSTRAINT "debit_items_one_per_part";--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "failure_source" "payment_failure_source";--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "stripe_outcome_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "not_sent_final_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "debit_items" ADD COLUMN "try_number" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "debit_items" ADD COLUMN "try_kind" "debit_try_kind" DEFAULT 'first' NOT NULL;--> statement-breakpoint
CREATE INDEX "payments_not_sent_open_idx" ON "payments" USING btree ("operator_id","requested_at") WHERE "payments"."status" = 'failed' and "payments"."failure_code" = 'not_sent' and "payments"."not_sent_final_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "debit_items_one_try_of_a_kind" ON "debit_items" USING btree ("ledger_line_id","instalment","try_kind") WHERE "debit_items"."try_kind" <> 'by_business';--> statement-breakpoint
ALTER TABLE "debit_items" ADD CONSTRAINT "debit_items_one_per_try" UNIQUE("ledger_line_id","instalment","try_number");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_failure_facts" CHECK (("payments"."failure_source" is null or "payments"."status" = 'failed')
        and ("payments"."not_sent_final_at" is null
          or ("payments"."status" = 'failed' and "payments"."failure_code" = 'not_sent')));--> statement-breakpoint
ALTER TABLE "debit_items" ADD CONSTRAINT "debit_items_try" CHECK (("debit_items"."try_kind" = 'first' and "debit_items"."try_number" = 1)
        or ("debit_items"."try_kind" in ('resend', 'second_try') and "debit_items"."try_number" > 1)
        or ("debit_items"."try_kind" = 'by_business' and "debit_items"."try_number" >= 1));--> statement-breakpoint
GRANT UPDATE ("failure_source", "stripe_outcome_at", "not_sent_final_at") ON "payments" TO "web_app_role";--> statement-breakpoint

-- The failures already recorded that are certainly ours say so. Any other
-- failure from before this update keeps no record of how it arrived: it is
-- not guessed.
ALTER TABLE "payments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "payments" SET "failure_source" = 'ours'
  WHERE "status" = 'failed' AND "failure_code" IN ('not_sent', 'unmatched', 'stripe_disconnected');--> statement-breakpoint
-- A failure code is a code, never free text (rule 7: Stripe's own words can
-- carry personal details). The app checks the shape before saving; this is
-- the database's own check. Anything already here that is not a code is
-- cleared first (none is expected: the app only ever saved Stripe's code).
UPDATE "payments" SET "failure_code" = NULL WHERE "failure_code" !~ '^[a-z0-9_]{1,64}$';--> statement-breakpoint
ALTER TABLE "payments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_failure_code_shape" CHECK ("payments"."failure_code" is null or "payments"."failure_code" ~ '^[a-z0-9_]{1,64}$');--> statement-breakpoint

-- A payment's amount, method, purpose, rental, Renter, direct debit, week
-- and attempt never change; Stripe's IDs and fee are filled once and never
-- changed; its status only moves forward, as Stripe reports it (as in
-- 0063). The ways back are for a debit we marked "not sent" that Stripe
-- turns out to have after all: it becomes succeeded if Stripe says the
-- money was taken, or goes back to waiting while it is on its way at the
-- bank, so money taken or being taken is never left unrecorded.
--
-- A payment that is no longer failed carries nothing about a failure, and
-- only a debit "not sent" carries when that became final. They are cleared
-- here as well as by the app, so the code from before this update (which
-- does not know these columns) can never leave them standing. For the same
-- reason a failure with one of our own three reasons is marked as ours
-- here, whoever wrote it.
--
-- A failure's reason is replaced only when it was "not sent" (by Stripe's
-- own reason when Stripe turns out to have it, or by "needs checking"), so
-- no other failure can be relabelled "not sent" to take the way back, and
-- a final "not sent" cannot be reopened. Stripe's time of an outcome is
-- written once: the payment's ledger line was dated by it.
CREATE OR REPLACE FUNCTION "app"."check_payment_change"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.operator_id IS DISTINCT FROM OLD.operator_id
    OR NEW.renter_id IS DISTINCT FROM OLD.renter_id
    OR NEW.rental_id IS DISTINCT FROM OLD.rental_id
    OR NEW.purpose IS DISTINCT FROM OLD.purpose
    OR NEW.method IS DISTINCT FROM OLD.method
    OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
    OR NEW.mandate_id IS DISTINCT FROM OLD.mandate_id
    OR NEW.period_starts_at IS DISTINCT FROM OLD.period_starts_at
    OR NEW.attempt IS DISTINCT FROM OLD.attempt
    OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
    OR NEW.stripe_checkout_session_id IS DISTINCT FROM OLD.stripe_checkout_session_id THEN
    RAISE EXCEPTION 'a payment''s amount, method and what it is for never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.stripe_payment_intent_id IS NOT NULL
      AND NEW.stripe_payment_intent_id IS DISTINCT FROM OLD.stripe_payment_intent_id)
    OR (OLD.stripe_fee_cents IS NOT NULL
      AND NEW.stripe_fee_cents IS DISTINCT FROM OLD.stripe_fee_cents) THEN
    RAISE EXCEPTION 'Stripe''s payment ID and fee are set once, never changed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.not_sent_final_at IS NOT NULL AND NEW.not_sent_final_at IS DISTINCT FROM OLD.not_sent_final_at
    AND NEW.status = 'failed' AND NEW.failure_code = 'not_sent' THEN
    RAISE EXCEPTION 'a debit not sent stays final from when it became so'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'failed' AND NEW.status = 'failed'
    AND NEW.failure_code IS DISTINCT FROM OLD.failure_code
    AND OLD.failure_code IS DISTINCT FROM 'not_sent' THEN
    RAISE EXCEPTION 'a failure''s reason is replaced only when it was not sent'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'failed' THEN
    NEW.failure_source := NULL;
  ELSIF NEW.failure_code IN ('not_sent', 'unmatched', 'stripe_disconnected') THEN
    NEW.failure_source := 'ours';
  END IF;
  IF NEW.status <> 'failed' OR NEW.failure_code IS DISTINCT FROM 'not_sent' THEN
    NEW.not_sent_final_at := NULL;
  END IF;
  IF NEW.status = 'pending' THEN
    NEW.stripe_outcome_at := NULL;
  ELSIF OLD.stripe_outcome_at IS NOT NULL
    AND NEW.stripe_outcome_at IS DISTINCT FROM OLD.stripe_outcome_at THEN
    RAISE EXCEPTION 'Stripe''s time of an outcome is set once, never changed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('succeeded', 'failed'))
    OR (OLD.status = 'succeeded' AND NEW.status = 'refunded')
    OR (OLD.status = 'failed' AND OLD.failure_code = 'not_sent'
      AND NEW.status IN ('succeeded', 'pending'))
  ) THEN
    RAISE EXCEPTION 'a payment cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- A debit's item, as in 0065, and now its tries: a part's tries are
-- numbered in order with none skipped, and a new try is made only once
-- every earlier try for that part has ended (its debit failed, cleared or
-- was refunded, or the part was left out), so a new try is never made
-- while an earlier one may still be at the bank. A debit "not sent" has
-- ended only once that is final: until then Stripe may still turn out to
-- have it. The rules that there is one first try, one re-send and one
-- second try per part are the table's own unique rules.
--
-- What this does not hold, and step 6c's update adds before anything
-- makes a second try (docs/plans/phase-4-slice-6.md, "Database changes"):
-- which failure each kind of try may follow (a re-send only a debit never
-- sent, a second try only a debit the Renter's bank did not pay), and a
-- lock on the earlier tries' payments while this check reads them (today
-- every writer holds the rental's lock first). One case stays possible by
-- design: a debit made final as "not sent" that Stripe has after all
-- follows Stripe even if a later try exists, because the money is real;
-- the app reports it for a person to check.
CREATE OR REPLACE FUNCTION "app"."check_debit_item"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  charge "ledger_lines"%ROWTYPE;
  debit_day date;
  requested timestamptz;
  debit_cents integer;
  given "debit_notices"%ROWTYPE;
  weeks_in integer;
BEGIN
  SELECT * INTO charge FROM "ledger_lines" WHERE "id" = NEW.ledger_line_id;
  IF NEW.payment_id IS NULL THEN
    SELECT ("now"() AT TIME ZONE "o"."timezone")::date, "now"()
      INTO debit_day, requested
      FROM "operators" "o" WHERE "o"."id" = NEW.operator_id;
  ELSE
    SELECT ("p"."requested_at" AT TIME ZONE "o"."timezone")::date, "p"."requested_at", "p"."amount_cents"
      INTO debit_day, requested, debit_cents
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
  IF charge.period_start IS NOT NULL OR charge.period_starts_at IS NOT NULL THEN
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

-- How many of a charge's parts are dealt with: its parts, however many
-- tries each has had. One place for the database's own counts (the app's
-- reads count the same way).
CREATE FUNCTION "app"."debit_parts_dealt_with"(charge_line_id uuid) RETURNS integer
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, public
AS $$
  SELECT count(DISTINCT "instalment")::integer FROM "public"."debit_items"
    WHERE "ledger_line_id" = charge_line_id
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."debit_parts_dealt_with"(uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."debit_parts_dealt_with"(uuid) TO "web_app_role";--> statement-breakpoint

-- A notice counts the parts already dealt with, as in 0064, by parts.
CREATE OR REPLACE FUNCTION "app"."check_debit_notice"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  planned "debit_plans"%ROWTYPE;
  stated_days text;
  earliest date;
BEGIN
  SELECT * INTO planned FROM "debit_plans" WHERE "id" = NEW.debit_plan_id;
  SELECT "r"."settings_snapshot" ->> 'oneOffNoticeDays',
      (NEW.emailed_at AT TIME ZONE "o"."timezone")::date
    INTO stated_days, earliest
    FROM "rentals" "r" JOIN "operators" "o" ON "o"."id" = "r"."operator_id"
    WHERE "r"."id" = planned.rental_id;
  earliest := earliest + greatest(
    CASE WHEN stated_days ~ '^[0-9]{1,3}$' THEN stated_days::integer ELSE 3 END, 3);
  IF planned.id IS NULL OR NEW.rental_id IS DISTINCT FROM planned.rental_id
    OR NEW.plan IS DISTINCT FROM planned.plan OR NEW.weeks IS DISTINCT FROM planned.weeks THEN
    RAISE EXCEPTION 'a notice states its plan as it is' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.parts_before <> "app"."debit_parts_dealt_with"(planned.ledger_line_id) THEN
    RAISE EXCEPTION 'a notice counts the parts already debited' USING ERRCODE = 'check_violation';
  END IF;
  -- The send window (one hour back) and the clock margin (5 minutes ahead).
  IF NEW.emailed_at < "now"() - interval '1 hour' OR NEW.emailed_at > "now"() + interval '5 minutes' THEN
    RAISE EXCEPTION 'a notice is recorded as its email is sent' USING ERRCODE = 'check_violation';
  END IF;
  IF earliest IS NULL OR NEW.notice_date < earliest THEN
    RAISE EXCEPTION 'a notice gives the full notice period' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- The businesses with debits to do tonight, as in 0068, with a charge's
-- parts counted as parts, and one more kind of work: a debit "not sent"
-- that is not final yet, which the run looks up at Stripe once its request
-- can no longer be made.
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
$$;--> statement-breakpoint

-- The businesses with a one-off charge notice to send, as in 0064, with a
-- charge's parts counted as parts.
CREATE OR REPLACE FUNCTION "app"."operators_with_charge_notices_due"() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT "d"."operator_id" FROM "public"."debit_plans" "d"
    JOIN "public"."rentals" "r" ON "r"."id" = "d"."rental_id"
    JOIN "public"."operators" "o" ON "o"."id" = "d"."operator_id"
    LEFT JOIN "public"."debit_notices" "n" ON "n"."id" = "d"."notice_id"
  WHERE "d"."plan"::text <> 'not_debited'
    AND "r"."status" IN ('booked', 'active', 'returned')
    AND NOT EXISTS (SELECT 1 FROM "public"."ledger_lines" "l"
      WHERE "l"."reverses_id" = "d"."ledger_line_id")
    AND "app"."debit_parts_dealt_with"("d"."ledger_line_id") < coalesce("d"."weeks", 1)
    AND ("n"."id" IS NULL OR ("now"() AT TIME ZONE "o"."timezone")::date > "n"."notice_date"
      + ("app"."debit_parts_dealt_with"("d"."ledger_line_id") - "n"."parts_before") * 7 + 7)
$$;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
