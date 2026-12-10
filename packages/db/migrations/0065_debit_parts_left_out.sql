-- A debit only collects what it is for (docs/plans/money-fixes-before-slice-6.md,
-- part 1; money review finding A-05). A part of a debit (a rent week, a
-- one-off charge, one instalment of a split) is dealt with once: it goes
-- into a debit at the amount asked for it, or, when its turn comes and
-- nothing is left to take for it, it is recorded here as left out: no
-- debit ("payment_id" null), nothing taken ("amount_cents" 0) and why
-- ("left_out_reason"). Every count of a charge's parts already reads this
-- table, so a part left out is never looked at again and a charge added
-- later is never collected under its name.
CREATE TYPE "public"."debit_left_out_reason" AS ENUM('nothing_owing', 'under_minimum');--> statement-breakpoint
ALTER TABLE "debit_items" DROP CONSTRAINT "debit_items_amount";--> statement-breakpoint
ALTER TABLE "debit_items" ALTER COLUMN "payment_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "debit_items" ADD COLUMN "left_out_reason" "debit_left_out_reason";--> statement-breakpoint
ALTER TABLE "debit_items" ADD CONSTRAINT "debit_items_amount" CHECK (("debit_items"."payment_id" is null and "debit_items"."amount_cents" = 0 and "debit_items"."left_out_reason" is not null)
        or ("debit_items"."payment_id" is not null and "debit_items"."amount_cents" > 0 and "debit_items"."left_out_reason" is null));--> statement-breakpoint

-- A debit's item is a charge of its rental, in a debit (never a bond) or
-- left out of one. A debit's parts never add up to more than the debit
-- asks for (each is recorded at what is taken for it, from this update on;
-- the 0064 code recorded what was planned, so a debit it has to cut short
-- is refused until the new code is live). A one-off part needs its plan's
-- current notice to cover it on the day, as in 0064, whether it is debited
-- or left out: for one left out the day is today on the business's
-- calendar, so a part can't be closed before the Renter's notice starts.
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
$$;
