# Money review B: Ledger, invoices and bonds

Started 11 Dec 2026. Docs only: no code, test, migration or package was
changed. Brief: docs/plans/fable-money-review-brief.md (Package B).
Branch: `ccr-46704b59-jjyhfo`.

## Progress

- [x] B1. The ledger is really append-only
- [x] B2. Who owes what (allocation)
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

## B2. Who owes what

### The rules, as built

- **Balance (Owing)** = charges + refunds − payments − credits, with a
  reversal counted as the exact opposite of its line
  (`packages/core/src/ledger.ts:103-117`). It counts every line, whatever
  its date.
- **Which charge is unpaid** has two rules:
  - *Oldest first* (`owingCharges`, `ledger.ts:246`): everything paid or
    credited pays off the oldest charge first. Used by Overdue, the
    Renters list, the dashboard.
  - *Debit money pays its own charges first* (`owingChargesWith`,
    `ledger.ts:256`): what a direct debit collected goes to the charges
    that debit named, then oldest first. Used only by the nightly debit
    run to decide what to debit.
- **An invoice** shows what was charged, never what has been paid since.
  **A receipt** shows one payment and "balance after it". **A statement**
  shows the lines dated inside its range, with an opening and a closing
  balance (`ledger.ts:186-206`).

### A walk-through with numbers

A $350.00 a week rental.

| Date | Line | Amount | Balance |
| --- | --- | --- | --- |
| 1 Mar | Rent, week 1 | +$350.00 | $350.00 |
| 3 Mar | Payment, bank transfer | −$350.00 | $0.00 |
| 8 Mar | Rent, week 2 | +$350.00 | $350.00 |
| 10 Mar | Cleaning | +$120.00 | $470.00 |
| 12 Mar | Payment, cash | −$200.00 | $270.00 |

- Owing on the rental page: **$270.00**.
- Oldest first: week 1 paid; week 2 has $200.00 against it, so $150.00
  owing; cleaning $120.00 owing. $150.00 + $120.00 = **$270.00**.
- Statement 1 to 31 Mar: opening $0.00, closing **$270.00**.
- Invoices: week 2's still says $350.00, cleaning's $120.00. Right: an
  invoice is a fixed record of the charge.

All three agree. The existing tests cover this shape
(`packages/core/src/ledger.test.ts`, `overdue.test.ts`).

### Where they can disagree

1. **A hand charge dated in the future or far in the past.** The charge
   form takes any date (`apps/web/src/lib/ledger/ledger-input.ts:20`); a
   hand payment may not be dated in the future
   (`money/manual-payment-input.ts:26`), so the two forms already differ.
   A $200.00 charge added today but dated 20 Dec: Owing says $200.00 now,
   its invoice goes out today, but a statement to today closes at $0.00.
   Dated 1 Jan 2020 instead: it is "overdue" the moment it is saved, by
   about six years. Finding **B-04**.
2. **The two "which charge is unpaid" rules give different ages.** Week 1
   ($350.00, 1 Mar) is debited and the debit fails. Week 2 ($350.00,
   8 Mar) is debited and paid. The debit run rightly says week 1 is
   unpaid. Overdue uses oldest first, so it says week 1 is paid and
   week 2 is owing: same $350.00, but it counts the days late from 8 Mar,
   not 1 Mar, so it is a week short. Nothing charges money on that age
   today; slice 6's late fee will. Finding **B-05**.
3. **Money on its way by direct debit is not known to Overdue at all.**
   A week's rent that is being debited shows as overdue once the grace
   days pass, although nothing is wrong. Finding **B-03**.
4. **A receipt's "balance after it"** is the whole balance at the moment
   the receipt is made, not the balance straight after that payment
   (`billing/billing-documents.ts:311`). They differ when the receipt is
   made later by the nightly catch-up and other lines were added in
   between. Finding **B-10**.

The bond is a separate account (B6): money held as bond is never counted
in Owing, and a bond payment never pays a charge.
