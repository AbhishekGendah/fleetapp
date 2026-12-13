-- Slice 6, step 6b: telling people about a failed payment
-- (docs/plans/phase-4-slice-6.md). Two new tables and nothing changed in
-- any table already here, so the code before this update keeps working.
--
-- 1. debit_failure_notices: a failed debit or bond payment to tell someone
--    about, one row per payment, reader (the business, the Renter) and
--    reason, written in the same step that records the failure. The reason
--    is part of it because a debit we marked "not sent" can be found at
--    Stripe after all and bounce: that is news again.
-- 2. mandate_end_notices: a direct debit the Renter or their bank ended,
--    one row per direct debit and reader.
--
-- A row keeps who it is for, where it stands, how often sending was tried,
-- when it went and in which wording: never an address or the text (rule 7).
-- The links to payments, rentals and direct debits take a brief lock on
-- those tables, so a wait for one gives up rather than queueing behind the
-- nightly jobs.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint

CREATE TYPE "public"."notice_reader" AS ENUM('business', 'renter');--> statement-breakpoint
CREATE TYPE "public"."notice_state" AS ENUM('waiting', 'sent', 'held_week', 'held_month', 'held_paused', 'no_address', 'no_contact', 'gave_up', 'covered', 'withdrawn');--> statement-breakpoint
CREATE TABLE "debit_failure_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_id" uuid NOT NULL,
	"rental_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"failure_code" text,
	"reader" "notice_reader" NOT NULL,
	"state" "notice_state" DEFAULT 'waiting' NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"last_tried_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"wording_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "debit_failure_notices_one_per_reader" UNIQUE NULLS NOT DISTINCT("operator_id","payment_id","reader","failure_code"),
	CONSTRAINT "debit_failure_notices_sent" CHECK (("debit_failure_notices"."state" = 'sent') = ("debit_failure_notices"."sent_at" is not null)
        and ("debit_failure_notices"."state" = 'sent') = ("debit_failure_notices"."wording_version" is not null)),
	CONSTRAINT "debit_failure_notices_reader_states" CHECK ("debit_failure_notices"."reader" = 'renter' or "debit_failure_notices"."state" not in ('held_week', 'held_month', 'held_paused', 'no_address', 'no_contact')),
	CONSTRAINT "debit_failure_notices_tries" CHECK ("debit_failure_notices"."tries" >= 0)
);
--> statement-breakpoint
CREATE TABLE "mandate_end_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_id" uuid NOT NULL,
	"renter_id" uuid NOT NULL,
	"rental_id" uuid NOT NULL,
	"mandate_id" uuid NOT NULL,
	"reader" "notice_reader" NOT NULL,
	"state" "notice_state" DEFAULT 'waiting' NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"last_tried_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"wording_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mandate_end_notices_one_per_reader" UNIQUE("operator_id","mandate_id","reader"),
	CONSTRAINT "mandate_end_notices_sent" CHECK (("mandate_end_notices"."state" = 'sent') = ("mandate_end_notices"."sent_at" is not null)
        and ("mandate_end_notices"."state" = 'sent') = ("mandate_end_notices"."wording_version" is not null)),
	CONSTRAINT "mandate_end_notices_reader_states" CHECK ("mandate_end_notices"."reader" = 'renter' or "mandate_end_notices"."state" not in ('held_week', 'held_month', 'held_paused', 'no_address', 'no_contact')),
	CONSTRAINT "mandate_end_notices_tries" CHECK ("mandate_end_notices"."tries" >= 0)
);
--> statement-breakpoint
ALTER TABLE "debit_failure_notices" ADD CONSTRAINT "debit_failure_notices_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_failure_notices" ADD CONSTRAINT "debit_failure_notices_payment_fk" FOREIGN KEY ("payment_id","operator_id","rental_id") REFERENCES "public"."payments"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_failure_notices" ADD CONSTRAINT "debit_failure_notices_rental_fk" FOREIGN KEY ("rental_id","operator_id") REFERENCES "public"."rentals"("id","operator_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mandate_end_notices" ADD CONSTRAINT "mandate_end_notices_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mandate_end_notices" ADD CONSTRAINT "mandate_end_notices_mandate_fk" FOREIGN KEY ("mandate_id","renter_id","operator_id") REFERENCES "public"."payment_mandates"("id","renter_id","operator_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mandate_end_notices" ADD CONSTRAINT "mandate_end_notices_rental_fk" FOREIGN KEY ("rental_id","operator_id") REFERENCES "public"."rentals"("id","operator_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "debit_failure_notices_rental_idx" ON "debit_failure_notices" USING btree ("operator_id","rental_id");--> statement-breakpoint
CREATE INDEX "debit_failure_notices_waiting_idx" ON "debit_failure_notices" USING btree ("operator_id") WHERE "debit_failure_notices"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "debit_failure_notices_rental_sent_idx" ON "debit_failure_notices" USING btree ("operator_id","rental_id","sent_at") WHERE "debit_failure_notices"."reader" = 'renter' and "debit_failure_notices"."state" = 'sent';--> statement-breakpoint
CREATE INDEX "mandate_end_notices_renter_idx" ON "mandate_end_notices" USING btree ("operator_id","renter_id");--> statement-breakpoint
CREATE INDEX "mandate_end_notices_waiting_idx" ON "mandate_end_notices" USING btree ("operator_id") WHERE "mandate_end_notices"."state" = 'waiting';--> statement-breakpoint

-- A notice starts waiting and untried. Once it is no longer waiting (sent,
-- held, given up, covered, withdrawn) it never changes again, so nothing can be marked
-- sent twice or sent after it was held. Tries only go up.
CREATE FUNCTION "app"."check_notice_change"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'waiting' OR NEW.tries <> 0 OR NEW.last_tried_at IS NOT NULL THEN
      RAISE EXCEPTION 'a notice starts waiting and untried'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state <> 'waiting' THEN
    RAISE EXCEPTION 'a notice that is no longer waiting never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tries < OLD.tries THEN
    RAISE EXCEPTION 'a notice''s tries only go up'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "debit_failure_notices_change"
  BEFORE INSERT OR UPDATE ON "debit_failure_notices"
  FOR EACH ROW EXECUTE FUNCTION "app"."check_notice_change"();--> statement-breakpoint
CREATE TRIGGER "mandate_end_notices_change"
  BEFORE INSERT OR UPDATE ON "mandate_end_notices"
  FOR EACH ROW EXECUTE FUNCTION "app"."check_notice_change"();--> statement-breakpoint

-- A direct debit's notice names a rental of the same Renter: the table's
-- links prove the direct debit is the Renter's and the rental the
-- business's, and this the rest.
CREATE FUNCTION "app"."check_mandate_end_notice"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "public"."rentals" "r"
    WHERE "r"."id" = NEW.rental_id AND "r"."operator_id" = NEW.operator_id
      AND "r"."renter_id" = NEW.renter_id
  ) THEN
    RAISE EXCEPTION 'a direct debit''s notice names a rental of its own Renter'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "mandate_end_notices_rental"
  BEFORE INSERT ON "mandate_end_notices"
  FOR EACH ROW EXECUTE FUNCTION "app"."check_mandate_end_notice"();--> statement-breakpoint

-- Records (kept 7 years with the ledger): never removed.
CREATE TRIGGER "debit_failure_notices_no_delete"
  BEFORE DELETE ON "debit_failure_notices"
  FOR EACH ROW EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint
CREATE TRIGGER "debit_failure_notices_no_truncate"
  BEFORE TRUNCATE ON "debit_failure_notices"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint
CREATE TRIGGER "mandate_end_notices_no_delete"
  BEFORE DELETE ON "mandate_end_notices"
  FOR EACH ROW EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint
CREATE TRIGGER "mandate_end_notices_no_truncate"
  BEFORE TRUNCATE ON "mandate_end_notices"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint

-- The business's own, and the Operator app's only: the admin logins get
-- nothing (rule 5). The app may change only where a notice stands.
ALTER TABLE "debit_failure_notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "debit_failure_notices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON "debit_failure_notices" TO "web_app_role";--> statement-breakpoint
GRANT UPDATE ("state", "tries", "last_tried_at", "sent_at", "wording_version", "updated_at")
  ON "debit_failure_notices" TO "web_app_role";--> statement-breakpoint
CREATE POLICY "debit_failure_notices_web_tenant" ON "debit_failure_notices" FOR ALL TO "web_app_role"
  USING ("operator_id" = "app"."current_operator_id"())
  WITH CHECK ("operator_id" = "app"."current_operator_id"());--> statement-breakpoint
ALTER TABLE "mandate_end_notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mandate_end_notices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON "mandate_end_notices" TO "web_app_role";--> statement-breakpoint
GRANT UPDATE ("state", "tries", "last_tried_at", "sent_at", "wording_version", "updated_at")
  ON "mandate_end_notices" TO "web_app_role";--> statement-breakpoint
CREATE POLICY "mandate_end_notices_web_tenant" ON "mandate_end_notices" FOR ALL TO "web_app_role"
  USING ("operator_id" = "app"."current_operator_id"())
  WITH CHECK ("operator_id" = "app"."current_operator_id"());--> statement-breakpoint

-- The follow-up job visits only the businesses with a notice waiting,
-- never one that is archived (its notices are left as they stand).
-- Operator IDs only (rule 3); the owner reads through these policies, as
-- for payments in 0063.
DO $$
BEGIN
  EXECUTE format(
    'CREATE POLICY "debit_failure_notices_owner_lookup" ON "debit_failure_notices" FOR SELECT TO %I USING (true)',
    current_user
  );
  EXECUTE format(
    'CREATE POLICY "mandate_end_notices_owner_lookup" ON "mandate_end_notices" FOR SELECT TO %I USING (true)',
    current_user
  );
END
$$;--> statement-breakpoint
CREATE FUNCTION "app"."operators_with_notices_waiting"() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT "o"."id" FROM "public"."operators" "o"
  WHERE "o"."archived_at" IS NULL
    AND (EXISTS (
      SELECT 1 FROM "public"."debit_failure_notices" "n"
      WHERE "n"."operator_id" = "o"."id" AND "n"."state" = 'waiting'
    ) OR EXISTS (
      SELECT 1 FROM "public"."mandate_end_notices" "n"
      WHERE "n"."operator_id" = "o"."id" AND "n"."state" = 'waiting'
    ))
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."operators_with_notices_waiting"() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."operators_with_notices_waiting"() TO "web_app_role";--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
