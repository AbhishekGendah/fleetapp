-- What each billing document may carry, made to match what the app issues
-- (docs/plans/credit-taken-back-and-document-catch-up.md, money review B
-- finding B-01). One function replaced: no table, column or row changes.
--
-- Until now an invoice could carry charges only. But a credit that is
-- already on a credit note and is then taken back raises what the Renter
-- owes, so the app puts its reversal on the next invoice (review A4-7), and
-- the old rule refused it: that rental's documents could never be issued
-- again. Now:
--   invoice:     a charge, or the reversal of a credit;
--   credit note: a credit, or the reversal of a charge (was: any reversal);
--   receipt:     a payment (as before).
-- Anything the look-ups cannot find is refused too (IS NOT TRUE), where the
-- old rule let an unknown kind through to the foreign keys.
CREATE OR REPLACE FUNCTION "app"."check_billing_document_line"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  document_kind "billing_document_kind";
  line_kind "ledger_line_kind";
  reversed_kind "ledger_line_kind";
BEGIN
  SELECT kind INTO document_kind FROM "billing_documents"
    WHERE id = NEW.billing_document_id AND operator_id = NEW.operator_id;
  SELECT "line".kind, "reversed".kind INTO line_kind, reversed_kind
    FROM "ledger_lines" "line"
    LEFT JOIN "ledger_lines" "reversed"
      ON "reversed".id = "line".reverses_id AND "reversed".operator_id = "line".operator_id
    WHERE "line".id = NEW.ledger_line_id AND "line".operator_id = NEW.operator_id;
  IF (
    (document_kind = 'invoice'
      AND (line_kind = 'charge' OR (line_kind = 'reversal' AND reversed_kind = 'credit')))
    OR (document_kind = 'credit_note'
      AND (line_kind = 'credit' OR (line_kind = 'reversal' AND reversed_kind = 'charge')))
    OR (document_kind = 'receipt' AND line_kind = 'payment')
  ) IS NOT TRUE THEN
    IF line_kind = 'reversal' THEN
      RAISE EXCEPTION 'a % cannot carry the reversal of a % line', document_kind, reversed_kind
        USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'a % cannot carry a % line', document_kind, line_kind
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
