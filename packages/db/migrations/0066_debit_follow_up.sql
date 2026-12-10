-- A debit Stripe did not answer is asked again (docs/plans/money-fixes-before-slice-6.md,
-- part 2; money review finding A-01). The follow-up job runs between the
-- nightly debit runs and visits only the businesses with a debit saved but
-- not answered: reserved (its request time set), still pending, with no
-- Stripe ID saved, on a Stripe account still connected. Operator IDs only
-- (rule 3); the owner's read policy on payments is 0063's.
CREATE FUNCTION "app"."operators_with_debits_unanswered"() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT "p"."operator_id" FROM "public"."payments" "p"
    JOIN "public"."stripe_accounts" "a" ON "a"."operator_id" = "p"."operator_id"
  WHERE "p"."status" = 'pending' AND "p"."purpose"::text <> 'bond'
    AND "p"."requested_at" IS NOT NULL AND "p"."stripe_payment_intent_id" IS NULL
    AND "a"."disconnected_at" IS NULL
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."operators_with_debits_unanswered"() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."operators_with_debits_unanswered"() TO "web_app_role";
