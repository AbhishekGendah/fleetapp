-- Slice 6, step 6b, part 2: what the business said of a failed payment
-- (docs/plans/phase-4-slice-6.md). One new table, and one new unique rule
-- on stripe_checkouts so a row can name a page and its rental together.
-- Nothing already here changes, so the code before this update keeps
-- working.
--
-- payment_checks: a person at the business looked into a payment through
-- Stripe that failed, or a Stripe page cut off when Stripe was
-- disconnected. Either a plain "Checked" (once per payment and per page),
-- or the entry they made by hand for the payment: a debit's payment line,
-- or a bond payment's bond entry. Who and when; nothing else. Added to,
-- never changed.
--
-- The new unique rule takes a brief lock on stripe_checkouts (a small
-- table), and each link a lock on the table it points at: give up rather
-- than queue behind a long job. All are taken at once, first, the tables an
-- entry by hand writes before the one it then reads, so this update waits
-- with nothing held instead of holding stripe_checkouts while it waits for
-- the rest (as 0072 does). The app has no one order across these tables,
-- so a request can still cross it: the database then stops one of the two,
-- and this update is simply run again.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
LOCK TABLE "operators", "users", "rentals", "payments", "ledger_lines", "bond_movements" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "stripe_checkouts" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
CREATE TABLE "payment_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_id" uuid NOT NULL,
	"rental_id" uuid NOT NULL,
	"payment_id" uuid,
	"checkout_id" uuid,
	"ledger_line_id" uuid,
	"bond_movement_id" uuid,
	"checked_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_checks_ledger_line_once" UNIQUE("ledger_line_id"),
	CONSTRAINT "payment_checks_bond_movement_once" UNIQUE("bond_movement_id"),
	CONSTRAINT "payment_checks_one_subject" CHECK (("payment_checks"."payment_id" is null) <> ("payment_checks"."checkout_id" is null)),
	CONSTRAINT "payment_checks_one_entry" CHECK (("payment_checks"."ledger_line_id" is null or "payment_checks"."bond_movement_id" is null)
        and ("payment_checks"."payment_id" is not null
          or ("payment_checks"."ledger_line_id" is null and "payment_checks"."bond_movement_id" is null)))
);
--> statement-breakpoint
-- Before the link to it below: a link needs the rule it points at.
ALTER TABLE "stripe_checkouts" ADD CONSTRAINT "stripe_checkouts_id_rental_unique" UNIQUE("id","operator_id","rental_id");--> statement-breakpoint
ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_checked_by_user_id_users_id_fk" FOREIGN KEY ("checked_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_rental_fk" FOREIGN KEY ("rental_id","operator_id") REFERENCES "public"."rentals"("id","operator_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_payment_fk" FOREIGN KEY ("payment_id","operator_id","rental_id") REFERENCES "public"."payments"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_checkout_fk" FOREIGN KEY ("checkout_id","operator_id","rental_id") REFERENCES "public"."stripe_checkouts"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_ledger_line_fk" FOREIGN KEY ("ledger_line_id","operator_id","rental_id") REFERENCES "public"."ledger_lines"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_bond_movement_fk" FOREIGN KEY ("bond_movement_id","operator_id","rental_id") REFERENCES "public"."bond_movements"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_checks_checked_once_per_payment" ON "payment_checks" USING btree ("payment_id") WHERE "payment_checks"."ledger_line_id" is null and "payment_checks"."bond_movement_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_checks_checked_once_per_checkout" ON "payment_checks" USING btree ("checkout_id");--> statement-breakpoint
CREATE INDEX "payment_checks_rental_idx" ON "payment_checks" USING btree ("operator_id","rental_id");--> statement-breakpoint

-- What a row may say, checked as it is written. The payment has failed,
-- and is not one we have no record of sending ('not_sent'): that is the
-- one failed payment Stripe's news can still turn into a paid one, which
-- is then recorded by itself, so an entry by hand tied to it would count
-- the money twice. An entry by hand is a person's own: a payment line for
-- a debit, bond received for a bond payment, never one Stripe's news
-- wrote, and written in this same transaction (read from its own xmin, as
-- in 0071), so an older entry is never tied to a payment afterwards. A
-- page is a bond page cut off by the disconnect. The person is the
-- business's own.
CREATE FUNCTION "app"."check_payment_check"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "users" WHERE "id" = NEW.checked_by_user_id AND "operator_id" = NEW.operator_id
  ) THEN
    RAISE EXCEPTION 'a payment is checked by the business''s own person'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.checkout_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "stripe_checkouts" WHERE "id" = NEW.checkout_id
      AND "purpose" = 'bond' AND "status" = 'disconnected'
  ) THEN
    RAISE EXCEPTION 'only a bond page cut off by a disconnect is checked'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.payment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "payments" WHERE "id" = NEW.payment_id AND "status" = 'failed'
      AND "failure_code" IS DISTINCT FROM 'not_sent'
      AND (NEW.ledger_line_id IS NULL OR "purpose"::text <> 'bond')
      AND (NEW.bond_movement_id IS NULL OR "purpose"::text = 'bond')
  ) THEN
    RAISE EXCEPTION 'only a failed payment that was sent is checked, each by an entry of its own kind'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.ledger_line_id IS NOT NULL AND (NOT EXISTS (
    SELECT 1 FROM "ledger_lines" WHERE "id" = NEW.ledger_line_id AND "kind" = 'payment'
      AND "created_by_user_id" IS NOT NULL AND "xmin" = pg_current_xact_id()::xid
  ) OR EXISTS (
    SELECT 1 FROM "payment_ledger_lines" WHERE "ledger_line_id" = NEW.ledger_line_id
  )) THEN
    RAISE EXCEPTION 'a failed debit is recorded by a payment entered by hand, as it is entered'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.bond_movement_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "bond_movements" WHERE "id" = NEW.bond_movement_id AND "kind" = 'received'
      AND "created_by_user_id" IS NOT NULL AND "payment_id" IS NULL
      AND "xmin" = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION 'a failed bond payment is recorded by bond received by hand, as it is entered'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint
-- After the row is in, as in 0071: the business's own rule (row-level
-- security) has refused another business's row before this reads anything.
CREATE CONSTRAINT TRIGGER "payment_checks_checked"
  AFTER INSERT ON "payment_checks"
  FOR EACH ROW EXECUTE FUNCTION "app"."check_payment_check"();--> statement-breakpoint

-- A record, not a draft: added to, never changed or removed.
CREATE TRIGGER "payment_checks_append_only"
  BEFORE UPDATE OR DELETE ON "payment_checks"
  FOR EACH ROW EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint
CREATE TRIGGER "payment_checks_no_truncate"
  BEFORE TRUNCATE ON "payment_checks"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint

-- The business's own, and the Operator app's only: the admin logins get
-- nothing (rule 5).
ALTER TABLE "payment_checks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_checks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON "payment_checks" TO "web_app_role";--> statement-breakpoint
CREATE POLICY "payment_checks_web_tenant" ON "payment_checks" FOR ALL TO "web_app_role"
  USING ("operator_id" = "app"."current_operator_id"())
  WITH CHECK ("operator_id" = "app"."current_operator_id"());--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
