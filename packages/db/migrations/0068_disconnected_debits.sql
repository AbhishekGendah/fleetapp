-- A disconnected Stripe account's debits (docs/plans/money-fixes-before-slice-6.md,
-- part 4; money review leftovers W5 and W8). Functions only: no table or
-- column changes.

-- The businesses whose Stripe account is disconnected with a debit still
-- waiting: Stripe no longer answers for them, so the follow-up closes each
-- as failed for the business to check. Operator IDs only (rule 3); the
-- owner's read policy on payments is 0063's.
CREATE FUNCTION "app"."operators_with_debits_to_close"() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT "p"."operator_id" FROM "public"."payments" "p"
    JOIN "public"."stripe_accounts" "a" ON "a"."operator_id" = "p"."operator_id"
  WHERE "p"."status" = 'pending' AND "p"."purpose"::text <> 'bond'
    AND "a"."disconnected_at" IS NOT NULL
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."operators_with_debits_to_close"() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."operators_with_debits_to_close"() TO "web_app_role";--> statement-breakpoint

-- The businesses with debits to do tonight, as in 0064, except that an
-- archived business gets no new debit (W8), like a suspended one. A debit
-- already made is still finished for it: that money really moved.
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
  SELECT DISTINCT "d"."operator_id" FROM "public"."debit_plans" "d"
    JOIN "public"."operators" "o" ON "o"."id" = "d"."operator_id"
    JOIN "public"."stripe_accounts" "a" ON "a"."operator_id" = "d"."operator_id"
  WHERE "d"."notice_id" IS NOT NULL
    AND "o"."suspended_at" IS NULL AND "o"."archived_at" IS NULL
    AND "a"."disconnected_at" IS NULL AND "a"."becs_debit_payments" = 'active'
    AND (SELECT count(*) FROM "public"."debit_items" "i"
      WHERE "i"."ledger_line_id" = "d"."ledger_line_id") < coalesce("d"."weeks", 1)
$$;
