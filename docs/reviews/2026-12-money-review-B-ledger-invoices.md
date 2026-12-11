# Money review B: Ledger, invoices and bonds

Started 11 Dec 2026. Docs only: no code, test, migration or package was
changed. Brief: docs/plans/fable-money-review-brief.md (Package B).
Branch: `ccr-46704b59-jjyhfo`.

## Progress

- [x] B1. The ledger is really append-only
- [x] B2. Who owes what (allocation)
- [x] B3. The nightly rent run
- [x] B4. GST
- [x] B5. Invoices and documents
- [x] B6. Bonds
- [x] B7. One-off charges and notices
- [x] B8. Tenancy and records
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
(packages/db/test/append-only.test.ts: 15 tests, all pass): the app login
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

## B3. The nightly rent run

Read: `packages/core/src/rent-blocks.ts`, `apps/web/src/lib/ledger/rent-job.ts`,
`block-rent-terms.ts`, `rentals/block-rates.ts`, the route
`app/api/cron/rent/route.ts`, migration 0042. Existing tests:
`packages/core` rent-block tests and `packages/db/test/block-rent.test.ts`
all pass.

### How it works

- Rent is counted in exact **24-hour blocks from the signed handover**.
  A long-term rental is charged a week (7 blocks) at a time, in advance;
  a short hire by the day.
- The run is once a day at 16:00 UTC (midnight in Perth, 2 or 3 am in
  Sydney). It adds a line for every period that has started and has no
  line yet, and a correcting line for any period whose cost has changed
  (early return, re-pricing, waiver).
- Each rental is done in its own transaction with the rental locked
  (`rent-job.ts:158-189`), and one rental failing never stops the others
  (`rent-job.ts:239-252`).
- Straight after a handover, return, waiver or signed rate change the
  same code runs for that one rental, so nobody waits for the night
  (`rent-job.ts:292`).

### The questions in the brief

| Question | Answer |
| --- | --- |
| Can a week be charged twice? | No. Three layers: the rental lock; a unique rule, one rent line per rental per period start (`0042:21`); and a guard that refuses a rent line overlapping another (`refuse_overlapping_block_rent`). Run twice in a night: the second adds nothing. Tested. |
| Part weeks | A fixed-term rental's last part week is charged by the day, each day a seventh of the week with the odd cents on the first days, so seven days always add back to the week exactly (`ledger.ts:309`). $350.05 a week: five days of $50.01 and two of $50.00. |
| Early return | The unused whole days of the week already charged come back as a credit. Proved in a throwaway run: three weeks of $350.00 charged, car back 16 days and 30 minutes after handover (inside the 60-minute grace), credit **$250.00** for five unused days. |
| Late return | The run keeps charging past the booked end until the return is recorded. |
| Rate change | A new rate starts from a block; for a long-term rental only at a week start. A period already charged at the old rate gets a correcting line for the difference, with GST following the original line. |
| The same period changed by hand | Once the Operator reverses any rent line of a period by hand, the run leaves that period alone for good ("left as changed"). This closed the 4 Nov finding where a hand reversal was undone the next night. |
| Late-night handover | The line is dated the day its period starts on the business's own calendar. Handover 11:30 pm Friday: every week is dated Friday. |
| Daylight saving | Blocks stay exactly 24 hours, so after the clocks change the week starts an hour earlier or later on the clock. A handover between midnight and 1 am then has weeks dated the day before for half the year. Amounts are unaffected. Note only (B-12). |
| A business skipped one night | The next run charges every period that is due and missing, so two weeks are caught up at once if needed. A returned rental is looked at for 60 days after its return. |
| Return or rate change while the run is running | Both take the same rental lock, so one waits for the other (closed the 4 Nov finding G2-1). |

### What I noticed

- **The run adds the lines; the documents come from the catch-up after
  it.** The nightly route runs rent first, then "invoices and receipts"
  (`route.ts:45-58`). So every weekly rent invoice made at night depends
  on the catch-up, and the catch-up stops for a whole business at the
  first rental that fails. Finding **B-02**.
- **The run still charges a suspended business's rentals.** The list of
  businesses with rent due looks only at rentals
  (`packages/db/migrations/0038_ledger.sql:140-142`), not at whether the
  business is suspended or archived. Known from the 4 Nov review (G3-6),
  still open; whether rent should stop for a suspended business is a
  product decision, listed under "Still open".
- **A week's line appears up to a day after the week starts, dated the
  start day.** Week starts Friday 10 am; the line is added at the run in
  the early hours of Saturday, dated Friday. Right for the ledger, but it
  means one grace day is already used when the charge first appears
  (feeds B-03).
- The built-in charge type "Part-week rent" is never used by the run
  (it uses weekly or daily rent, `rent-job.ts:175-179`). Harmless;
  Note B-12.

## B4. GST (rule 9)

### How it works

- **Stored on every line, once.** A line's GST is one-eleventh of a
  taxable amount, to the nearest cent, and only when the business is
  registered on the line's own date (`packages/core/src/ledger.ts:81-92`,
  `money.ts:69`). $350.00 rent carries $31.82. It is never worked out
  again.
- **Treatment is per charge type** (taxable, GST-free, not subject to
  GST), changed in Settings. A change touches new lines only; existing
  lines keep the GST they were added with
  (`apps/web/src/lib/ledger/charge-types.ts:139-173`).
- **Registration date.** A line dated before the business's "registered
  from" day carries no GST; on or after, it does. For rent the line's
  date is the day its week starts.
- **A reversal** copies the amount and GST of its line exactly; the
  database refuses anything else (B1).
- **A correction to rent** (early return, re-pricing) follows the line it
  corrects: GST if the original had GST, none if it did not, whatever the
  business's registration or the type's treatment is today
  (`rent-blocks.ts:213-231`).
- **A document's GST is the sum of its lines' GST**
  (`packages/core/src/billing.ts:243`), so a document can never disagree
  with the ledger.
- **Payments, refunds and bond money carry no GST.**

### The questions in the brief

| Question | Answer |
| --- | --- |
| Does a document's GST equal the sum of its lines? | Yes, by construction; nothing is re-rounded at the document. |
| Rounding | Per line, to the nearest cent. A $100.00 week has $9.09. If half comes back as a $50.00 credit, the credit has $4.55, leaving $4.54 on the $50.00 kept, where one-eleventh of $50.00 is $4.55. One cent, from rounding each line. Normal practice; Note B-12 so the accountant is not surprised. |
| Treatment changed mid-rental | Old lines keep their GST; new lines use the new treatment; a correction follows its original. Correct. |
| Registered part-way through | Lines dated before the day: no GST. After: GST. A week that starts the day before registration carries no GST for all seven days. Whether a week spanning the date should be split is one for the accountant (added to docs/legal-notes.md by this review). |
| Credit notes | A credit note for a tax invoice is an "Adjustment note" and shows the GST taken off; for a plain invoice it is a plain credit note, whatever the business's GST status is on the day (`billing-documents.ts:268-292`). This closed the 4 Nov finding G8-1. |

### What I noticed

- **"Tax invoice" is decided by the day the document is issued; each
  line's GST by the line's own date.** They are usually the same day. They
  differ for a hand charge dated across the registration day. Business
  registers from 1 Jan. On 20 Dec it adds a $110.00 charge dated 5 Jan:
  the line carries $10.00 GST (registered on 5 Jan), but the document is
  issued 20 Dec, so it is titled plain "Invoice", which shows no GST. The
  reverse (charge back-dated to before registration, issued after) gives
  a "Tax invoice" with a $0.00 GST line, which is harmless. Part of
  finding **B-04**: both vanish if a hand charge cannot be dated outside
  a sensible window.
- **A credit that is taken back never reaches a document** (finding
  **B-01**), so the GST that comes back with it ($22.73 on a $250.00
  credit) is on the ledger but on no tax invoice.
- What a tax invoice must show by law (and the extra details needed at
  $1,000 or more) was settled in earlier phases and is in
  docs/legal-notes.md. I could not re-check it against the Tax Office's
  site from this session (blocked): **unverified** here.

## B5. Invoices and documents (rules 12 and 17)

### Numbering: no gaps, proven

Numbers do **not** come from a database sequence (a sequence skips a
number whenever a transaction fails). Each business has one counter row
per series ("Invoices and credit notes", default INV-1001; "Receipts",
default RCT-1). Issuing a document:

1. locks the rental;
2. takes the number by moving the counter on by one, which locks the
   counter row until the transaction ends
   (`apps/web/src/lib/billing/numbering.ts:58-78`);
3. makes the PDF, stores it, records its SHA-256, records the document
   and its lines;
4. commits everything together
   (`billing/billing-documents.ts:334-377`).

If anything fails, the counter moves back with the rest: no number is
used. Two documents at once queue on the counter row and take the next
two numbers.

The database backs this with three guards (migration 0039): the counter
only ever moves on by exactly one once started; a document may only use a
number the counter has passed; and, checked at the moment of commit, a
number taken must have its document. Plus a unique rule: one document per
number per series per business.

Existing tests (`packages/db/test/billing.test.ts`, 7 tests;
`apps/web/test/billing.test.ts`, 7 tests; all pass) cover: a failed issue
uses no number; documents issued at the same moment get the next numbers
with no repeats or gaps; receipts number on their own; the starting
number can be set only until the first document.

### Immutability

- The PDF is stored once, with its SHA-256, in `issued_documents`, which
  nothing may change or delete (B1).
- `billing_documents` and its lines are add-only too. Each ledger line can
  be on one document only (unique rule), within its own rental and
  business.
- **Emails resend the stored copy.** Every "email again" path reads the
  stored PDF back (`readIssuedPdf`, used in `billing-queries.ts:89`,
  `charge-notice-run.ts:379`, `business-statements.ts:427`); none makes a
  fresh PDF for an issued document.
- A correction is a new document: a credit note (adjustment note) that
  points at the invoice it corrects.

### Statements and receipts

- A Renter statement is made on request for a date range and is not
  numbered; its figures are added up from the lines (B2).
- Each payment gets one receipt. A payment reversed after its receipt
  keeps the receipt; the statement shows both lines.

### What I noticed

- **One kind of correction has no document it is allowed on** (finding
  **B-01**). The app plans to put "a credit taken back" on an invoice
  (`packages/core/src/billing.ts:132-145`, `:188-204`), but the database
  guard lets an invoice carry charges only (`0039_billing.sql:145-149`).
  Issuing fails, every time, and because invoices are always tried first,
  that rental never gets another invoice, credit note or receipt. I
  proved this with a throwaway run (details in B-01).
- **The nightly catch-up has no per-rental safety**
  (`billing/billing-run.ts:162-172`): finding **B-02**.
- **A failed rent invoice email is still never retried** (4 Nov findings
  A4-10 and G3-4): the document is issued, the email fails, and the
  catch-up looks only for lines with no document. One-off invoices are
  retried (the notice catch-up); rent invoices are not. Listed under
  "Still open".
- **A receipt's "balance after it"** is the balance when the receipt is
  made, not straight after its payment: finding **B-10**.
- **Printed numbers can clash if the business sets both prefixes the
  same** (or both empty): invoice 1001 and, in time, receipt 1001 would
  print identically. Nothing checks one prefix against the other
  (`billing/numbering-input.ts:19-29`). Finding **B-11** (Low).
- Each failed try in B-01 stores a PDF first
  (`billing-documents.ts:358`) that then belongs to no document. Whether
  file housekeeping removes these was not checked (files are outside this
  review's scope).

## B6. Bonds

Read: `packages/core/src/bonds.ts`, `packages/db/src/schema/bonds.ts`,
migration 0032 (and the bond parts of 0041, 0063, 0069),
`apps/web/src/lib/bonds/*`, the bond parts of
`payments/renter-payment-records.ts` and `payments/stripe-money-back.ts`.
Existing tests: `packages/db/test/bonds.test.ts` (4),
`apps/web/test/bonds.test.ts` (5), `bond-lock-order.test.ts` (9),
`bond-at-disconnect.test.ts`; all pass.

### How it works

- The bond is its own account, separate from the ledger: a list of
  entries (received, refunded, deducted, reversal), add-only like the
  ledger (B1). **Held = received − refunded − deducted**, with a reversed
  entry cancelled exactly (`bonds.ts:93-102`). Never stored.
- Bond money carries no GST and is never counted in Owing.

### The questions in the brief

| Question | Answer |
| --- | --- |
| Does held always equal in − out? | Yes; one function works it out everywhere (`bonds.ts:93`), and the database works out the same sum in its own guard (`0032_bonds.sql:51-59`). |
| Can more go out than is held? | Not today. The database refuses any entry that would leave held below nothing (`0032:60-62`), and the app checks first (`bond-records.ts:178`). |
| Two at once? | The database guard alone is **not** enough for two entries at the same moment: each would add up the bond without seeing the other, and both could pass. What makes it safe is that every writer first takes the rental's lock, so they go one after the other: hand entry (`bond-records.ts:105`), correction (`:168`), Stripe's bond payment and Stripe's money back (both through `lockPaymentRental`, `bond-records.ts:57`). Tested both ways round in `bond-lock-order.test.ts`. |
| Lock order | Always the rental first, then anything else (payment, page). A hand entry and Stripe's news for the same bond cannot deadlock; tested. |
| Cash and Stripe for the same bond | If the cash is recorded while a Stripe page is open, the page is expired. If both still land, the app records Stripe's once and says the bond is held twice, so the business can refund one. Tested. |
| Card bond, then a refund | The refund is made in Stripe; Stripe's news adds a "refunded" entry tied to that payment, capped at the payment's amount by a database guard (`check_bond_payment`). A Stripe entry is never offered for hand correction (`bonds.ts:105-115`). |
| Refund or deduction by hand | **Not built yet** (slice 7). There is no screen or code path that adds a hand "refunded" or "deducted" entry. So "bond out can never exceed bond held under two at once" is true today because nothing by hand takes bond out. |
| Interaction with debits | None by design: a debit never touches the bond, and the bond never pays a charge. |
| Interaction with closing a rental | Closing is slice 7. Nothing in the app sets a rental to "closed" today, so "closed with a bond still held" cannot happen yet. |

### What I noticed (for slice 7; finding B-07, Note)

1. **Every new bond writer must take the rental's lock first.** When
   slice 7 adds hand refunds and deductions, the "never below nothing"
   promise rests on that lock, not on the database guard. A test like
   `bond-lock-order.test.ts` should be written for each new writer.
2. **Hand correction of a Stripe bond entry is stopped by the app only.**
   The ledger has a database guard for the same thing (migration 0063,
   `refuse_hand_reversal_of_stripe_line`); the bond does not. The app
   never offers it, so this is belt-and-braces, worth adding when slice 7
   touches the bond table.
3. **A correction is allowed on a rental in any state**
   (`bond-records.ts:168-180` has no state check; receiving money does,
   `:109`). Same as the ledger (B-09). Slice 7 should decide whether a
   closed rental's bond can still be corrected.
4. **A deduction is two entries in two accounts** (bond "deducted", ledger
   "payment" or similar). Slice 7 must write both in one transaction
   under the rental lock, or the bond and the ledger can disagree.

## B7. One-off charges and notices

Read: migrations 0064 and 0065 (the guards), `apps/web/src/lib/billing/charge-notices.ts`,
`charge-notice-run.ts`, `ledger/ledger-records.ts`, the plan
docs/plans/one-off-charge-notice.md. Review A already triaged this
area's 23 known leftovers; this step re-checks the money rules only.
Existing tests: `packages/db/test/one-off-notice.test.ts` and
`apps/web/test/one-off-notice.test.ts` (39 tests between them, with the
weekly debit tests); all pass.

### How it works

A one-off charge (cleaning, damage, a fee: any charge that is not for a
rent period) gets its own invoice at once. That invoice is always
emailed. The email is the Renter's notice: it states the amount and the
first day it can be debited, at least 3 days on (more if the rental's own
settings say so). Only then may a debit include it.

### The questions in the brief

| Question | Answer |
| --- | --- |
| Can a one-off charge be debited before its notice date? | No. The database refuses a debit part for a one-off charge unless a notice exists for the plan as it stands, and the debit's day (on the business's own calendar) is on or after the notice date (`0065_debit_parts_left_out.sql:60-70`). The app checks first; the database is the backstop. Tested: refused with no notice, a day early, after it lapsed, and when dated ahead. |
| Can it be debited with no notice at all? | No, same guard. If the email fails or the Renter has no email, there is no notice and no debit; the nightly run tries the email once more, then asks the business. |
| Can the notice be backdated? | No. The database takes the email's send time only from the last hour, and counts the days itself from that time on the business's calendar (`0064:65-97`). Fewer than 3 days is refused whatever the settings say. |
| Can two notices exist? | Yes, as history: notices are add-only. A plan points at one current notice. A new one is given when the old lapses (7 days after its date) or the plan changes; the old one stays on record and no longer counts. Recording a notice and changing the plan at the same moment was tested in both orders. |
| What if the plan changes after the notice? | Any change of plan or number of weeks clears the notice in the database itself (`0064:131-139`), so the changed plan cannot be debited on the old email. Once any part is in a debit the plan can no longer change. |
| Can the charge's amount or date change after the notice? | No: a ledger line never changes (B1). The only move is to reverse the charge, after which nothing is owing on it and it is not debited. |
| Timezone | Notice days and the debit's day are both counted on the business's calendar, in the database. Tested with a moment that is one day in UTC and another in the business's zone. |
| Does rent need a notice? | No: a line for a rent period (including a correction to rent) is debited as rent, as the direct debit agreement says. Tested. |

### What I noticed

- **A one-off charge with no invoice is never debited.** That is the
  right way to fail, and it is what happens to every later one-off charge
  on a rental hit by **B-01**: no invoice, so no email, so no notice, so
  no debit, and nothing tells the business why.
- **A hand charge's date is free** (B-04). The notice rules do not use
  that date at all, so a charge dated far in the past is not debited any
  sooner. Good.
- `loadChargeNotices` reads today's date from the server clock directly
  (`charge-notice-run.ts:126`) and `waiveDailyRate` likewise
  (`ledger/daily-rate-waiver.ts:104`), where the rest of the money code is
  handed the time. It makes those two harder to test at a date boundary;
  no wrong money found. Note B-12.

## B8. Tenancy and records (rules 1, 2, 5, 19)

Checked two ways: the catalogue of a throwaway database built from the
real update files (as in B1), and the code of every money query.
Existing tests: `packages/db/test/tenant-isolation.test.ts` (10),
`schema-guards.test.ts` (10), `admin-app-rights.test.ts` (3),
`role-check.test.ts` (5), plus the "keeps it from other Operators and the
admin app" test in each of the ledger, bonds, billing and notice files;
all pass.

### The checklist

| Check | Result |
| --- | --- |
| Every money table has `operator_id`, never empty | Yes: ledger lines, bond movements, billing documents and their lines, document numbering, issued documents, charge types, debit plans, notices and items. (The one table in the whole database where it may be empty is Stripe's raw event list, covered in review A.) |
| The per-business lock is on **and forced** | Yes for every table that has an `operator_id`: the catalogue lists none where it is off or not forced. |
| The lock's rule | One rule per table for the business app: the row's business must be the business set for this transaction, for reading and for adding. |
| Links between money rows carry the business too | Yes. A ledger line's rental, charge type, damage record and the line it reverses; a document's rental, its PDF record and the invoice it corrects; a document line's document and ledger line; a bond entry's rental, payment and the entry it reverses; a notice's plan, rental and PDF: each is tied by id **and** business (and rental where it applies), so a row can never point into another business. |
| The Admin logins | Granted nothing on any money table. On the activity log they may add rows (as Admin only) and read six plain columns (who, what kind of thing, when), never the details. So Admin cannot read a Renter's money. |
| Narrow "which businesses have work" functions | The nightly jobs learn only business ids from functions that run with the owner's rights (`operators_with_rent_due`, `operators_with_unbilled_lines`, `operators_with_charge_notices_due`); each returns ids and nothing else, and only the business app may call them. Then each business is done in its own transaction with its own business set (rule 3). |
| Activity log | Every writer I read logs in the same transaction as the change: a ledger line (kind and amount only, no description, rule 7), a bond entry, a document, a notice, a numbering or charge type change, with the right actor (User for hand entries, system for the nightly runs and Stripe's news). |

### What is weaker than the rulebook

Rule 1 says every query names the business from the session. These do
not; they pick a row by its id alone and rely on the database's lock
(the second layer) to keep businesses apart:

- `apps/web/src/lib/ledger/charge-types.ts:163` and `:196-198` (the
  update; the read just before it does name the business);
- `ledger/daily-rate-waiver.ts:112`;
- `billing/charge-notices.ts:336` (pointing a plan at its notice);
- `contracts/issued-documents.ts:220` (the rental lock taken when a PDF
  is recorded);
- and, from review A and the 11 Dec note, look-ups in
  `payments/renter-payment-records.ts:262, 404, 413, 480, 503, 516` and
  `debits/debit-outcome.ts:121, 224, 271`, `debits/debit-pause.ts:32, 43`,
  `debits/debit-plans.ts:170`.

In every case the row was found a moment earlier by a query that did
name the business, or the lock would refuse it anyway, so I found no way
to cross businesses. But it is one layer where the rule asks for two.
Finding **B-06** (Low), the same family as A-06.

Two smaller points, both Notes (B-12):

- "Who made this" links (`created_by_user_id` on ledger lines and bond
  entries, and the like on documents and notices) point at the User by id
  only, not id and business. The id always comes from the signed-in
  session, so it cannot be another business's User in practice.
- The database's "a number taken must be used" guard allows a document
  to carry any number below the counter, including one below the
  business's starting number. The app never does this, and the unique
  rule stops a repeat.
