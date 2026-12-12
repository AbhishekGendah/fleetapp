-- What a payment entered by hand was for
-- (docs/plans/hand-payment-names-its-charge.md): one row per line it paid
-- of those the business ticked on "Record a payment", with how much of the
-- payment was counted against that line when it was saved. That much pays
-- that line; the rest, and a payment with no rows, pays the oldest charge
-- first, as before. The ledger stays the record of the money itself: a
-- payment's parts never add up to more than it.

CREATE TABLE "hand_payment_named_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_id" uuid NOT NULL,
	"rental_id" uuid NOT NULL,
	"payment_line_id" uuid NOT NULL,
	"named_line_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hand_payment_named_lines_once" UNIQUE("payment_line_id","named_line_id"),
	CONSTRAINT "hand_payment_named_lines_amount" CHECK ("hand_payment_named_lines"."amount_cents" > 0)
);
--> statement-breakpoint
ALTER TABLE "hand_payment_named_lines" ADD CONSTRAINT "hand_payment_named_lines_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hand_payment_named_lines" ADD CONSTRAINT "hand_payment_named_lines_rental_fk" FOREIGN KEY ("rental_id","operator_id") REFERENCES "public"."rentals"("id","operator_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hand_payment_named_lines" ADD CONSTRAINT "hand_payment_named_lines_payment_line_fk" FOREIGN KEY ("payment_line_id","operator_id","rental_id") REFERENCES "public"."ledger_lines"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hand_payment_named_lines" ADD CONSTRAINT "hand_payment_named_lines_named_line_fk" FOREIGN KEY ("named_line_id","operator_id","rental_id") REFERENCES "public"."ledger_lines"("id","operator_id","rental_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hand_payment_named_lines_rental_idx" ON "hand_payment_named_lines" USING btree ("operator_id","rental_id");--> statement-breakpoint

-- Only a payment a person entered can say what it was for (money from
-- Stripe is already tied to its debit's charges), only when it is entered
-- (the receipt says what it was for, and stays true), and only for a line
-- that can be owing: a charge, or money handed back. Its parts never add
-- up to more than the payment itself.
--
-- "When it is entered" is read from the payment line's own xmin, the
-- transaction that wrote it, not from a clock: two transactions can begin
-- in the same microsecond. So no other transaction can ever add to a
-- payment's parts, and the sum below needs no lock. A payment line written
-- inside a savepoint carries the savepoint's own id and is refused: the
-- payment and its parts are written straight in the one transaction.
CREATE FUNCTION "app"."check_hand_payment_named_line"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "ledger_lines" WHERE "id" = NEW.payment_line_id AND "kind" = 'payment'
      AND "created_by_user_id" IS NOT NULL AND "xmin" = pg_current_xact_id()::xid
  ) OR EXISTS (
    SELECT 1 FROM "payment_ledger_lines" WHERE "ledger_line_id" = NEW.payment_line_id
  ) OR NOT EXISTS (
    SELECT 1 FROM "ledger_lines" WHERE "id" = NEW.named_line_id AND "kind" IN ('charge', 'refund')
  ) THEN
    RAISE EXCEPTION 'a hand payment names what it is for as it is entered'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (
    SELECT sum("amount_cents") FROM "hand_payment_named_lines"
      WHERE "payment_line_id" = NEW.payment_line_id
  ) > (
    SELECT "amount_cents" FROM "ledger_lines" WHERE "id" = NEW.payment_line_id
  ) THEN
    RAISE EXCEPTION 'what a hand payment is for adds up to more than the payment'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "hand_payment_named_lines_checked"
  AFTER INSERT ON "hand_payment_named_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."check_hand_payment_named_line"();--> statement-breakpoint

-- The same rule from the other side: a payment that already said what it
-- was for is never then tied to a Stripe debit (the check above sees only
-- links made before the names).
CREATE FUNCTION "app"."refuse_stripe_link_to_named_payment"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "hand_payment_named_lines" WHERE "payment_line_id" = NEW.ledger_line_id
  ) THEN
    RAISE EXCEPTION 'a payment that named what it is for was entered by hand, not by Stripe'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "payment_ledger_lines_not_named"
  BEFORE INSERT ON "payment_ledger_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."refuse_stripe_link_to_named_payment"();--> statement-breakpoint

-- A record, not a draft (rule 11): added to, never changed or removed.
CREATE TRIGGER "hand_payment_named_lines_append_only"
  BEFORE UPDATE OR DELETE ON "hand_payment_named_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint
CREATE TRIGGER "hand_payment_named_lines_no_truncate"
  BEFORE TRUNCATE ON "hand_payment_named_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."reject_mutation"();--> statement-breakpoint

-- The business's own, and the Operator app's only: the admin logins get
-- nothing (rule 5).
ALTER TABLE "hand_payment_named_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hand_payment_named_lines" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON "hand_payment_named_lines" TO "web_app_role";--> statement-breakpoint
CREATE POLICY "hand_payment_named_lines_web_tenant" ON "hand_payment_named_lines" FOR ALL TO "web_app_role"
  USING ("operator_id" = "app"."current_operator_id"())
  WITH CHECK ("operator_id" = "app"."current_operator_id"());
