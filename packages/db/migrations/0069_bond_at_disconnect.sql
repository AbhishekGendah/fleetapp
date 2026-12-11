-- A bond payment under way when the business's Stripe account is
-- disconnected (docs/plans/bond-at-stripe-disconnect.md). One new status
-- for a Stripe page, and two functions replaced: no table or column changes.
ALTER TYPE "public"."checkout_status" ADD VALUE 'disconnected';--> statement-breakpoint

-- A Stripe page we opened still only moves forward, and its amount, address
-- and Stripe ID never change (as in 0043). The one new move: a bond page
-- still open, or finished with no payment recorded yet, becomes
-- "disconnected" once the business's Stripe account is, because Stripe will
-- never tell us how it ended. Only then, so a bug can never take bond that
-- is really on its way off a connected business's books. Statuses are
-- compared as text: the new one cannot be named as an enum in the update
-- that adds it.
CREATE OR REPLACE FUNCTION "app"."check_checkout_change"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF (to_jsonb(NEW) - 'status' - 'updated_at') <> (to_jsonb(OLD) - 'status' - 'updated_at') THEN
    RAISE EXCEPTION 'a Stripe page''s amount, address and Stripe ID never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NEW.status::text <> 'disconnected' THEN
    IF OLD.status::text <> 'open' THEN
      RAISE EXCEPTION 'a Stripe page can only go from open to finished or expired'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.purpose::text <> 'bond'
    OR OLD.status::text NOT IN ('open', 'complete')
    OR NOT EXISTS (
      SELECT 1 FROM "public"."stripe_accounts" "a"
      WHERE "a"."operator_id" = NEW.operator_id AND "a"."disconnected_at" IS NOT NULL)
    OR (OLD.status::text = 'complete' AND EXISTS (
      SELECT 1 FROM "public"."payments" "p"
      WHERE "p"."stripe_checkout_session_id" = NEW.stripe_checkout_session_id)) THEN
    RAISE EXCEPTION 'only an unfinished bond page of a disconnected Stripe account can be closed as disconnected'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- The businesses whose Stripe account is disconnected with something still
-- waiting on Stripe: a debit (0068), and now a bond payment by bank debit
-- still clearing or a bond page not settled (open, or finished with no
-- payment recorded). The follow-up closes each for the business to check.
-- Operator IDs only (rule 3). As in 0047 and 0063, the owner gets a read
-- policy on the table it now looks in, so this SECURITY DEFINER function
-- sees every business's pages; the app's own role is unchanged.
DO $$
BEGIN
  EXECUTE format(
    'CREATE POLICY "stripe_checkouts_owner_close_lookup" ON "stripe_checkouts" FOR SELECT TO %I USING (true)',
    current_user
  );
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "app"."operators_with_debits_to_close"() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT "a"."operator_id" FROM "public"."stripe_accounts" "a"
  WHERE "a"."disconnected_at" IS NOT NULL
    AND (
      EXISTS (
        SELECT 1 FROM "public"."payments" "p"
        WHERE "p"."operator_id" = "a"."operator_id" AND "p"."status" = 'pending')
      OR EXISTS (
        SELECT 1 FROM "public"."stripe_checkouts" "c"
        WHERE "c"."operator_id" = "a"."operator_id" AND "c"."purpose"::text = 'bond'
          AND ("c"."status"::text = 'open'
            OR ("c"."status"::text = 'complete' AND NOT EXISTS (
              SELECT 1 FROM "public"."payments" "p"
              WHERE "p"."stripe_checkout_session_id" = "c"."stripe_checkout_session_id"))))
    )
$$;
