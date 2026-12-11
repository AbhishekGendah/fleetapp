# Money review B: Ledger, invoices and bonds

Started 11 Dec 2026. Docs only: no code, test, migration or package was
changed. Brief: docs/plans/fable-money-review-brief.md (Package B).
Branch: `ccr-46704b59-jjyhfo`.

## Progress

- [x] B1. The ledger is really append-only
- [ ] B2. Who owes what (allocation)
- [ ] B3. The nightly rent run
- [ ] B4. GST
- [ ] B5. Invoices and documents
- [ ] B6. Bonds
- [ ] B7. One-off charges and notices
- [ ] B8. Tenancy and records
- [ ] B9. Findings, checkers, test gaps
- [ ] B10. Summary and finish

If this session is cut off: start a new one with the same prompt; it
resumes at the first unticked step.

## Summary for Abhi

Written at the end (step B10).

## B1. The ledger is really append-only (rule 11)

**Answer: yes, and the database enforces it, not just the app.** I built a
throwaway database from the real update files and read its own catalogue
(what each login may do, and every guard on each table). Nothing was read
from any real database.

### What each login may do to the money tables

| Table | Business app login | Sign-in login | Admin logins |
| --- | --- | --- | --- |
| Ledger lines | read, add | nothing | nothing |
| Bond movements | read, add | nothing | nothing |
| Billing documents and their lines | read, add | nothing | nothing |
| Issued documents (the PDFs' records) | read, add | nothing | nothing |
| Debit notices, debit items | read, add | nothing | nothing |
| Document numbering | read, add; change only prefix and next number | nothing | nothing |
| Charge types | read, add; change only name, GST treatment, archived | nothing | nothing |
| Debit plans | read, add; change only the plan fields | nothing | nothing |
| Activity log | read, add | add | add; read a few columns, never the details |

No login the apps use is granted "change" or "delete" on ledger lines,
bond movements, documents or notices. All four logins are plain logins:
not superusers, and none can step around the per-business lock.

### The guards behind the grants

Even a connection that grants do not stop (the database owner, which the
apps never use) is refused:

- **Change, delete, empty the table:** each of ledger lines, bond
  movements, billing documents, billing document lines, issued documents,
  debit notices, debit items and the activity log has a guard that refuses
  every update and delete, and a second that refuses emptying the table
  (packages/db/migrations/0000 `reject_mutation`, wired per table in 0032,
  0038, 0039, 0043, 0064).
- **Per-business lock:** every one of those tables has row-level security
  switched on and forced, with one rule for the business app:
  `operator_id` must equal the business set for this transaction, for
  reading and for adding. The catalogue shows no table with an
  `operator_id` where the lock is off or not forced.
- **The owner's extra rules** are read-only look-ups used by the guards
  themselves (`ledger_lines_owner_billing_lookup` and similar, 0039:209)
  and the retention job's rule on issued documents. The apps do not
  connect as the owner; each app refuses to start if its login owns the
  tables (docs/runbooks/database-roles.md).

Existing tests prove the same from the outside
(packages/db/test/append-only.test.ts: 7 tests, all pass): the app login
is refused an update and a delete, and so is a connection that grants do
not stop.

### The app code

I searched every file under `apps/` and `packages/` for an update or
delete of these tables. There is none. The only writers are:

- ledger lines: `apps/web/src/lib/ledger/ledger-records.ts` (hand charge,
  hand payment, reversal), `ledger/rent-job.ts` (rent and its
  corrections), `debits/stripe-ledger-lines.ts` (Stripe payments, money
  back);
- bond movements: `bonds/bond-records.ts`, `payments/renter-payment-records.ts`,
  `payments/stripe-money-back.ts`;
- documents: `billing/billing-documents.ts`, with the number from
  `billing/numbering.ts`.

All of them add rows only.

### The questions in the brief

| Question | Answer | Why |
| --- | --- | --- |
| Can a line be reversed twice? | No | A unique rule: one reversal per line (`ledger_lines_reversed_once`). Two people pressing Reverse at once: the second is refused by the database, and the app also takes the rental's lock first (`ledger-records.ts:241`). |
| Can a reversal be reversed? | No | Guard `check_ledger_reversal`: a reversal may not point at a reversal; the app never offers it (`packages/core/src/ledger.ts:209-216`). |
| Can a reversal differ from its line? | No | Same guard: same amount and same GST, same rental, same business. |
| Can a hand reversal undo a Stripe payment? | No | Guard `refuse_hand_reversal_of_stripe_line` (0063); Stripe money is undone only by Stripe's own refund or failure. |
| Can a reversal double-count? | No | A reversed line and its reversal cancel exactly: the balance counts the reversal as the opposite of its line (`ledger.ts:103-117`), and "who owes what" drops both (`ledger.ts:260-263`). |
| Is any balance stored? | No | Balance, Owing, overdue, bond held and every document total are added up from the lines each time (`ledger.ts:115`, `ledger.ts:142`, `bonds.ts:93`). A document stores its own total, which is right: the document is a fixed record of the day it was issued. |

### What I noticed (carried into the findings)

- A reversal is allowed on a rental in any state, including closed
  (`ledger-records.ts:241-248` checks the rental exists, not its state;
  adding a charge or payment does check, `:79`). That is probably meant
  (a mistake found late must be correctable), but it means a closed
  rental's balance can still move. Finding B-09 (Note).
- Taking back a credit is offered and saved, but its paperwork then
  fails. That is the worst finding of this review: B-01.
