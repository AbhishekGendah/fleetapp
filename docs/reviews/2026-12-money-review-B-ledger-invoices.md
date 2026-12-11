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
- [x] B9. Findings, checkers, test gaps
- [x] B10. Summary and finish

If this session is cut off: start a new one with the same prompt; it
resumes at the first unticked step.

## Summary for Abhi

**In one minute.** The ledger, the numbering and the bond account are
sound. I proved from the database itself that no login the apps use can
change or delete a ledger line, a bond entry or an issued document; that
invoice numbers cannot skip or repeat; and that one business cannot reach
another's money records. All 662 existing tests in this area pass. But
the paperwork that hangs off the ledger has two real holes, and Overdue
is not ready for slice 6 to build late fees on.

**Findings: 12.** Critical 0 · High 2 · Medium 3 · Low 4 · Note 3. The
two High and three Medium were each checked by two independent checkers
who tried to prove them wrong and could not (ten checks, none refuted).

### Confirmed findings, worst first

1. **B-01 (High). Taking back a credit can stop a rental's paperwork for
   good.** If the Operator reverses a credit that already has its credit
   note (for example the $250.00 for unused days after an early return),
   the app tries to put it on an invoice, the database refuses, and from
   then on that rental gets no invoice, credit note or receipt at all.
   The screen still says "saved". A later one-off charge on it is never
   invoiced, so never debited. Proved in a throwaway run.
2. **B-02 (High). One stuck rental can stop a whole business's nightly
   invoices.** Every weekly rent invoice made at night comes from one
   catch-up job, and it gives up on a business at the first rental that
   fails. The rentals after it get no invoice that night, while their
   rent debits carry on. AGS gets an email; the business is told nothing.
3. **B-03 (Medium). Overdue does not know about direct debits.** A week's
   rent whose debit is still clearing shows as "overdue" once the grace
   days pass, every week, for every Renter on direct debit. The plan said
   slice 5 would fix this; it did not. Slice 6's late fee would charge
   these Renters.
4. **B-05 (Medium). After a failed debit, Overdue counts the wrong
   week.** Week 1's debit fails, week 2's is paid: Overdue says week 2 is
   the unpaid one, so "days late" is a week short and the rental can drop
   off the Overdue list.
5. **B-04 (Medium). A hand charge can be dated any day.** Dated next
   week: Owing and a statement to today disagree. A slip of the year:
   "overdue, 365 days late" at once. Across a GST registration day: GST
   on the line, plain "Invoice" on the paper.
6. **Low:** B-06 some money updates rely on one tenancy layer, not two ·
   B-08 a document that cannot be made is silent to the business · B-10 a
   receipt's "balance after it" is the balance when it was made · B-11
   invoices and receipts can print the same number if given the same
   prefix.
7. **Notes:** B-07 four things the bond needs in slice 7 · B-09 a closed
   rental can still be corrected (decide in slice 7) · B-12 six small
   things.

### What holds (proved, not assumed)

- **Append-only:** the business app may only read and add ledger lines,
  bond entries, documents and notices; the database refuses any change,
  delete or emptying even from its owner. A line can be reversed once,
  exactly, and a reversal can never be reversed.
- **No stored balances:** Owing, bond held and every total are added up
  from the lines each time.
- **Rent:** a week cannot be charged twice (three separate safeguards);
  early returns, part weeks and rate changes come out to the cent.
- **Numbering:** a locked counter, not a sequence; a failed issue uses no
  number; two at once take the next two.
- **Documents:** stored once with a fingerprint, never changed; emails
  resend the stored copy.
- **Bonds:** held is always in minus out, and cannot go below nothing.
- **Notices:** a one-off charge cannot be debited before its notice day;
  the database itself refuses.
- **Tenancy:** every money table has its business, the per-business lock
  is on and forced, and the Admin logins are granted nothing on them.

### Could not be verified from this session

- How many days a bank debit takes to clear (B-03's example): Stripe's
  pages are blocked here. **Unverified.**
- What a tax invoice must show: the Tax Office's site is blocked here.
  The earlier notes in docs/legal-notes.md stand; **unverified** again.

### What Abhi must decide

1. **Fix B-01 and B-02 now, before slice 6?** Recommended: yes, together,
   as one small plan (it needs a database update, so the plan comes to
   you first). Tradeoff: slice 6 starts a little later, but it sends more
   invoices and notices, and would lean on paperwork that can jam.
2. **Should Overdue be fixed (B-03, B-05) as the first step of slice 6,
   or as its own piece first?** Recommended: its own piece first, since
   the dashboard is already wrong today. Tradeoff: one more approval.
3. **May a charge be dated in the future (B-04)?** Recommended: no; today
   or earlier, and not before the rental began. Tradeoff: a charge for
   something next week has to wait until next week.

### What to do next

Approve a fix plan for B-01 and B-02 (I will write it for your approval;
it touches the database). Then the Overdue piece with B-04. Then Package
C (the slice 6 plan), after Stripe's and the regulators' websites are
allowed in the cloud environment's network settings.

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

## B9. Findings

Twelve findings. Every one rated Medium or above (B-01 to B-05) was sent
to two independent checkers. Each was told only the claim and the files,
and asked to prove it wrong; neither saw the other's answer or my
reasoning. A finding is Confirmed only if both failed to refute it.
**All ten checks came back "not refuted"**, so all five are Confirmed;
where a checker found my wording too strong, the finding below now says
it their way. The Low ones and the Notes are my reading only, as the
brief allows.

| ID | Severity | Status | In one line |
| --- | --- | --- | --- |
| B-01 | High | Confirmed | A credit taken back after its credit note blocks every later invoice, credit note and receipt for that rental |
| B-02 | High | Confirmed | The nightly paperwork stops for a whole business at the first rental that fails |
| B-03 | Medium | Confirmed | Overdue does not know about direct debits: money on its way shows as overdue |
| B-04 | Medium | Confirmed | A hand charge can be dated any day, past or future |
| B-05 | Medium | Confirmed | Two rules for "which week is unpaid" give Overdue the wrong age after a failed debit |
| B-06 | Low | My reading only | Some money updates rely on one tenancy layer, not two |
| B-07 | Note | For slice 7 | Four things the bond needs when refunds and deductions are built |
| B-08 | Low | My reading only | When a document cannot be made, the business is told nothing |
| B-09 | Note | Question for Abhi | A closed rental's lines and bond entries can still be reversed |
| B-10 | Low | My reading only | A receipt's "balance after it" is the balance when the receipt was made |
| B-11 | Low | My reading only | Invoices and receipts can print the same number if given the same prefix |
| B-12 | Note | My reading only | Six small things worth knowing |

### B-01 · High · Confirmed

**A credit taken back after its credit note blocks every later invoice,
credit note and receipt for that rental.**

**What is wrong.** The app and the database disagree about where "a
credit taken back" belongs. The app puts it on the rental's next invoice
(it raises what the Renter owes). The database only lets an invoice carry
charges. So the invoice can never be saved. And because the app always
tries a rental's invoices before its credit notes and receipts, nothing
else is issued for that rental either, ever again.

**How it happens.** Proved in a throwaway run against a real test
database (the test file was deleted afterwards and never committed):

1. A $350.00 a week rental. Three weeks charged: $1,050.00, on tax
   invoice INV-1001.
2. The car comes back 16 days and 30 minutes after handover. The rent run
   adds a $250.00 credit for the five unused days; it goes on adjustment
   note INV-1002. Balance $800.00.
3. The Operator decides the credit was wrong and presses Reverse on it.
   The app offers the button and saves the reversal. Balance $1,050.00.
   The screen says it is saved, with the new balance, and names no
   document.
4. Behind that, issuing the paperwork failed with the database's refusal:
   "a invoice cannot carry a reversal line". It is logged for AGS only.
5. The Operator then adds a $120.00 cleaning charge. Saved; again no
   invoice, and no hint why. With no invoice there is no email, so no
   notice, so the $120.00 is never debited.
6. That night the catch-up tries again and fails again, and the same
   every night after.

The same happens on a rental that is still out (a credit can come from a
signed rate change or a waiver): from then on none of its weekly rent
gets an invoice, while its rent debits carry on.

**What it costs.** No money is taken wrongly. But the Renter gets no tax
invoice for money they are asked for (and, for rent, are debited for);
the $250.00 put back on their account, with its $22.73 of GST, is on no
document; later one-off charges are silently never collected; and B-02
turns one such rental into a problem for the whole business.

**Evidence.**

- `packages/core/src/billing.ts:132-145` and `:188-204`: a reversal of a
  credit that is already on a document is added to the next invoice's
  lines.
- `packages/db/migrations/0039_billing.sql:145-151`: an invoice may carry
  only `charge` lines; anything else is refused. No later update changes
  this guard.
- `apps/web/src/lib/billing/billing-documents.ts:132-143`: invoices are
  always planned first; `:239-246` is the insert that is refused.
- `packages/core/src/ledger.ts:209-216`: any line that is not a reversal
  and not already reversed is offered for reversal, a credit included
  (the button: `apps/web/src/app/rentals/[rentalId]/money-card.tsx:223`).
- Only a credit already on a credit note does this. One reversed before
  its credit note was made needs no document and causes no trouble.
- `apps/web/src/lib/billing/billing-run.ts:89-100` and
  `apps/web/src/app/rentals/[rentalId]/money-actions.ts:80-84`: the
  failure is caught and logged; the Operator's message simply names no
  document.
- The only existing test of this case is of the planning function alone
  (`packages/core/src/billing.test.ts`), which never meets the database.

**Fix.** Make the two agree, in the database's favour of the app's plan:
a new database update that lets an invoice carry a charge, or a reversal
of a credit; and lets a credit note carry a credit, or a reversal of a
charge (today it accepts any reversal, which is looser than it should
be). Then check that the invoice's PDF words a taken-back credit clearly
("Credit of 21 Mar taken back"). Any rental already stuck will issue its
waiting documents on the next run once the update is in. Fix B-02 with
it, so that no single rental can ever block the rest again.

**Test that would catch it.** In `apps/web/test/billing.test.ts`, against
the real test database: charge three weeks, return early, issue (credit
note), reverse the credit, issue again: expect an invoice for $250.00
carrying the reversal, GST $22.73; then add a one-off charge and expect
its own invoice. And in `packages/db/test/billing.test.ts`: an invoice
accepts a reversal of a credit and refuses a reversal of a charge.

### B-02 · High · Confirmed

**The nightly paperwork stops for a whole business at the first rental
that fails.**

**What is wrong.** The nightly catch-up, which issues every invoice,
credit note and receipt still waiting, goes through a business's rentals
one after another with nothing to catch a failure. The first rental that
fails ends the catch-up for that business for the night. The rent run
does this properly (one rental failing never stops the rest); the
catch-up does not.

It matters more than "catch-up" suggests: the nightly rent run only adds
the rent lines. **Every weekly rent invoice made at night comes from this
catch-up.**

**How it happens.** A business has 30 rentals out. One of them is stuck
(B-01, or a PDF that cannot be stored, or any fault that repeats). Each
night the rent run adds 30 weeks' rent over the week. The catch-up lists
the rentals with lines waiting, in whatever order the database returns
them, and starts issuing. When it reaches the stuck rental it throws.
The rentals after it in the list get no invoice that night. The next
night the same rental fails again. Because the order is not fixed, which
rentals miss out can change from night to night: it is a matter of
chance, not the same victims every time. In my proof run a second rental
of the same business, charged its first week, was left with no invoice.

The business's rent debits are not affected (rent needs no notice), so
Renters after the stuck one are debited each week with no invoice sent.

**What softens it.** AGS is told: the run counts the business as
failed, answers with an error and emails AGS each night
(`jobs/due-operators.ts:80-88`, `jobs/nightly-run.ts`). The email names
the part ("invoices and receipts") and how many businesses failed, not
which rental, and not that other rentals were skipped. Nothing tells the
business. A skipped rental still gets its documents if someone adds a
charge or payment to it by hand (that issues for the one rental), and
the notice run that follows issues for rentals with a one-off charge
waiting for its notice; neither is a safety net for plain weekly rent. A rental whose waiting lines are older than
60 days drops out of the catch-up's list, so a stuck *returned* rental
stops blocking the others after 60 days; a stuck rental that is still
out never does.

**Evidence.**

- `apps/web/src/lib/billing/billing-run.ts:162-172`: the loop, with no
  try and catch per rental.
- `billing-run.ts:111-136`: the list of rentals, with no order.
- `apps/web/src/app/api/cron/rent/route.ts:45-55`: rent first, then the
  catch-up; `apps/web/src/lib/ledger/rent-job.ts:262-284`: the nightly
  rent run issues no documents itself (only the one-rental version used
  straight after a handover or return does, `:292-307`).
- Compare `rent-job.ts:239-252`: the rent run's own per-rental safety.

**Fix.** Give the catch-up the same shape as the rent run: each rental
in its own try, a failure logged (ids only) and counted, the rest
carried on with, and the business reported as failed at the end so AGS
is still told. List the rentals in a fixed order. Within one rental,
consider letting a failed invoice not stop that rental's receipts.

**Test that would catch it.** In `apps/web/test/billing.test.ts`: two
rentals of one business with rent waiting; make the first one's issue
fail (a storage stand-in that refuses one rental's PDF); run the
catch-up; expect the second rental's invoice to exist and the run to
report one failure.

### B-03 · Medium · Confirmed

**Overdue does not know about direct debits: money on its way shows as
overdue.**

**What is wrong.** "Overdue" is worked out from the ledger alone. A
direct debit only reaches the ledger when the bank has paid it, days
after it was asked for. So for those days the week's rent looks unpaid,
and if it is still clearing once the grace days pass (2 by default) the
rental is listed as Overdue on the dashboard and the Renter is badged
Overdue on the Renters list and their own pages, although nothing has
gone wrong. The other half is missing
too: a debit that has failed does not make the rental overdue at once;
it waits out the grace days like any other.

The overdue plan said this would be added with direct debits (slice 5),
and the slice 6 plan is written as if it was. It was not: the two
reminders are still in the code.

**How it happens.** Rent $350.00, week starting Friday 4 Dec. The line
is dated Friday. The debit is asked for that night or the next. The bank
pays it on Wednesday 9 Dec (how many days a bank debit takes is Stripe's
to say; their pages were blocked from this session, so the exact number
is **unverified**, but it is days, not hours). From Monday 7 Dec until
the payment lands, the dashboard says "$350.00 overdue, 3 days late".
With every Renter on direct debit, every rental does this every week.

**What it costs.** Today: a dashboard that cries wolf weekly, so a real
missed payment is lost in the noise. In slice 6: the late fee is planned
to charge "after the grace days" using this same calculation, which
would charge a late fee to Renters whose debit is simply on its way.
That would be money wrongly charged, which is why this must be settled
before slice 6 is built.

**Evidence.**

- `packages/core/src/overdue.ts:29-49`: the reminder ("direct debits
  plug in here") and the calculation, which reads ledger lines only.
- `apps/web/src/lib/dashboard/overdue-rentals.ts:40-56` (same reminder)
  and `apps/web/src/lib/renters/renter-list-status.ts:160`: the callers,
  with no debit filter.
- `docs/plans/look-slice-2-overdue.md:39-42` and `:119-121`: promised
  for slice 5. `docs/plans/phase-4-slice-6.md:50-52`: assumes it.
- The payment line for a debit is written when Stripe reports it paid
  (`apps/web/src/lib/debits/stripe-ledger-lines.ts`), not when it is
  asked for.

**Fix.** Build what the plan promised, before slice 6: Overdue is given,
with the lines, what is on its way by debit for each charge and which
debits have failed. A charge covered by a debit on its way is not
overdue. A charge whose debit failed is overdue from that moment,
whatever the grace days. Use the same "which charge" rule as the debit
run (B-05). Update the slice 6 plan to say this is a first step of it,
not something already there.

**Test that would catch it.** In `packages/core/src/overdue.test.ts`: a
charge three days old with a debit on its way for it: not overdue; the
same charge with a failed debit, one day old: overdue. In
`apps/web/test/overdue.test.ts`: the dashboard list leaves out a rental
whose only owing charge has a debit on its way.

### B-04 · Medium · Confirmed

**A hand charge can be dated any day, past or future.**

**What is wrong.** The date box on "Add a charge" accepts any real date.
A hand payment may not be dated in the future; a charge has no limit
either way. The date is not decoration: it decides the charge's place on
statements, its age for Overdue, and whether it carries GST.

**How it happens.**

- *Future.* Today, 11 Dec, the Operator adds a $200.00 charge dated
  20 Dec. Owing goes up by $200.00 at once and its invoice is emailed
  today. A statement to today (the form's default) closes $200.00 lower
  than Owing, because statements go by date; one run to 20 Dec or later
  agrees again.
- *A slip of the year.* The Operator types 11 Dec **2025**. Unless the
  Renter happens to be in credit, the charge is "overdue, 365 days late"
  the moment it is saved, at the top of the dashboard. In slice 6 it
  would attract a late fee at once.
- *GST.* A business registers for GST from 1 Jan. On 20 Dec it adds a
  $110.00 charge dated 5 Jan. The line carries $10.00 GST (registered on
  the line's date), but the document is issued on 20 Dec, so it is a
  plain "Invoice", which shows no GST. The ledger says GST was charged;
  the Renter's paper does not.

**Evidence.**

- `apps/web/src/lib/ledger/ledger-input.ts:16-21`: `effectiveOn` is "a
  date", nothing more (`apps/web/src/lib/vehicles/amount-input.ts:9-13`).
- `apps/web/src/lib/money/manual-payment-input.ts:26`: the payment
  form's "not in the future" rule, for contrast.
- `apps/web/src/lib/ledger/ledger-records.ts:193-199`: GST from the
  typed date. `apps/web/src/lib/billing/billing-documents.ts:291`: "tax
  invoice" from the issue day.
- `packages/core/src/ledger.ts:186-206` (statement by date), `:115`
  (balance ignores dates), `packages/core/src/overdue.ts:38-40` (age
  from the date).
- No database rule limits the date.

**Fix.** Limit the date in the one schema the form and the server share:
not after today, and not before the rental began (its booking or
handover day). If Abhi wants charges dated ahead (question below), then
instead keep them out of Owing and off an invoice until their day. With
the date limited to today or earlier, also title the document by its
lines' dates, or simply refuse a charge dated before the business's GST
registration day once it is registered.

**Test that would catch it.** In `apps/web/test/ledger.test.ts`: a
charge dated tomorrow is refused with a message on the date box; one
dated before the rental began is refused; one dated today is saved.

### B-05 · Medium · Confirmed

**Two rules for "which week is unpaid" give Overdue the wrong age after
a failed debit.**

**What is wrong.** The debit run counts a debit's money against the
charges that debit was for. Overdue counts all money against the oldest
charge first. After one failed week and one paid week they point at
different weeks.

**How it happens.** Week 1, $350.00, dated 1 Mar: debited, the debit
fails. Week 2, $350.00, dated 8 Mar: debited, paid. The truth, and what
the debit run says: week 1 is unpaid. Overdue puts week 2's $350.00
against week 1, so it reports week 2 as the unpaid one: the right
$350.00, but "oldest due 8 Mar", a week too young. On 10 Mar the truth
is 9 days late; Overdue says 2 days late, which with 2 grace days is not
overdue at all.

**What it costs.** Today: a missed week can drop off the Overdue list
for days after the next week is paid. In slice 6: a late fee "per missed
rent week after the grace days" would be charged late, or against the
wrong week.

**Evidence.**

- `packages/core/src/ledger.ts:246-248` (oldest first) and `:256-300`
  (debit money to its own charges first).
- `packages/core/src/overdue.ts:38`: Overdue uses oldest first; so does
  the "oldest owing since" date on the rental's money
  (`apps/web/src/lib/ledger/ledger-queries.ts:196`).
- `apps/web/src/lib/debits/debit-room.ts:197-258`: the only caller that
  passes the debit's own charges.
- `apps/web/src/lib/debits/debit-reserve.ts:262-359`: week 2's debit asks
  for week 2 only, never the arrears, so the example is an ordinary one.
- `packages/core/src/ledger.test.ts:109-127` already shows the two rules
  giving different answers; it is known in the pure logic, not carried
  through to Overdue.
- The rule itself was Abhi's decision on 10 Dec
  (docs/plans/money-fixes-before-slice-6.md): debit money counts against
  the charges the debit named, hand money against the oldest. The gap is
  only that Overdue has not been given it.

**Fix.** One rule everywhere: give Overdue (and the Renters list, and
anything slice 6 adds) the same "debit money pays its own charges first"
information the debit run uses, through one shared loader, so there is
no second way to ask the question. Do it with B-03; they touch the same
function.

**Test that would catch it.** In `packages/core/src/overdue.test.ts`:
the two-week example above; expect oldest due 1 Mar and 9 days late.

### B-06 · Low · My reading only

**Some money updates rely on one tenancy layer, not two.** The places
are listed in B8: each picks a row by id alone and leans on the
database's per-business lock. No way to cross businesses was found.
**Fix:** add the business to each `where`; add the structural test
suggested for A-06 (fail when a query on a money table names no
business), so it cannot creep back. **Test:** that structural test.

### B-07 · Note · For slice 7

**Four things the bond needs when refunds and deductions are built.**
Listed in B6: every new writer takes the rental lock first (the database
guard alone does not stop two at once); add a database guard against
hand correction of a Stripe bond entry, as the ledger has; decide
whether a closed rental's bond can be corrected; write a deduction's two
entries (bond and ledger) in one transaction. Added to the launch
checklist so slice 7's plan picks them up.

### B-08 · Low · My reading only

**When a document cannot be made, the business is told nothing.** After
a charge, payment or reversal the app tries to issue the paperwork and,
if that fails, logs it and carries on
(`apps/web/src/lib/billing/billing-run.ts:89-100`). The message on
screen is the normal "saved" one without a document's name
(`money-actions.ts:80-84`). For a one-off charge that means the Renter
was not told and it will not be debited, and the Operator has no way to
know. **Fix:** when a document was expected and none was issued, say so
in the message ("The invoice could not be made just now; it will be
tried again tonight") and show "No invoice yet" on the charge's row.
**Test:** make issuing fail in `billing.test.ts`; expect the wording.

### B-09 · Note · Question for Abhi

**A closed rental's lines and bond entries can still be reversed.**
Adding a charge or payment is refused on a closed rental; a reversal is
not (`ledger/ledger-records.ts:241-248`, `bonds/bond-records.ts:168-180`).
Nothing closes a rental yet (slice 7), so this is a decision to make
there: either a closed rental is frozen (and a late mistake means
reopening it, logged), or corrections stay allowed (and "closed" does
not mean "final").

### B-10 · Low · My reading only

**A receipt's "balance after it" is the balance when the receipt was
made.** `apps/web/src/lib/billing/billing-documents.ts:311` uses the
whole ledger at that moment. Usually the receipt is made seconds after
its payment, so it is the same thing. It differs when the receipt is
made later (by the nightly catch-up after a failure, or a Stripe payment
recorded late) and other lines were added in between: a $350.00 payment
on Monday whose receipt is made Tuesday night, after Tuesday's $120.00
cleaning charge, says "balance after this payment $120.00" where the
balance straight after it was $0.00. **Fix:** label it "Balance on
[date]" with the issue date, which is true whenever it is made. **Test:**
a receipt issued after a later charge states the date with the balance.

### B-11 · Low · My reading only

**Invoices and receipts can print the same number if given the same
prefix.** Each series checks its own prefix only
(`apps/web/src/lib/billing/numbering-input.ts:19-29`). With both set to
"A-" (or both empty), invoice A-1001 and, in time, receipt A-1001 exist.
They are different documents with different titles, so this is
confusing, not wrong. **Fix:** refuse a prefix the other series already
uses. **Test:** saving the second series with the first's prefix is
refused.

### B-12 · Note · My reading only

Six small things, none needing a decision:

1. **One cent of GST from rounding each line.** A $100.00 week ($9.09
   GST) with a $50.00 credit ($4.55) leaves $4.54 on the $50.00 kept,
   where one-eleventh of $50.00 is $4.55. Worth one line to the
   accountant.
2. **Daylight saving and very late handovers.** In states with daylight
   saving, a handover between midnight and 1 am has its weeks dated a
   day earlier for half the year (B3). Amounts are unaffected.
3. **Two functions read the server clock directly**
   (`billing/charge-notice-run.ts:126`, `ledger/daily-rate-waiver.ts:104`)
   where the rest is handed the time. Harder to test at midnight.
4. **"Who made this" links carry the User's id only**, not id and
   business (B8).
5. **The "number must be used" guard accepts any number below the
   counter** (B8).
6. **The built-in charge type "Part-week rent" is never used** by the
   rent run (B3).

### Outside scope (one line each, as the brief asks)

- Each failed try in B-01 stores a PDF that then belongs to no document;
  whether file housekeeping removes it was not checked.
- The catch-up issues a rent invoice but a failed *email* of it is never
  retried (4 Nov, still open; listed below).

### Still open from the 4 Nov review (re-checked in this area)

| 4 Nov ID | What | Now |
| --- | --- | --- |
| A4-9 | A reversed damage charge still shows as charged on the damage record | Still open: the damage record's look-up reads charges by their damage link, and a reversal carries none |
| A4-10, G3-4 | A rent invoice whose email failed is never emailed again | Still open (one-off invoices are retried; rent invoices are not) |
| G3-6 | The rent run charges a suspended or archived business's rentals | Still open; a product decision (`packages/db/migrations/0038_ledger.sql:140-142`) |
| G2-1 | A return or rate change during the rent run | Fixed: both take the rental lock |
| G8-1 | A credit note's title and GST after the business's GST status changes | Fixed: it follows the invoice it corrects |
| (rent) | A hand reversal of rent undone by the next run | Fixed: the period is left as changed |

### Test gaps

What exists is solid: 493 pure-logic tests, 83 database tests and 86 app
tests in this area all pass, including tests with two connections at
once for numbering and for the bond's lock order. The gaps:

**The test that would have caught each Confirmed finding** is given with
each finding above.

**Money paths with no test today**

| Path | Why it matters |
| --- | --- |
| **A credit reversed after its credit note, against the real database** | B-01. The planning function is tested alone; the database guard is tested alone; nothing runs them together |
| **One rental failing in the nightly document catch-up** | B-02. The rent run has this test; the catch-up does not |
| **Overdue with a debit on its way or failed** | B-03, B-05. No test mixes debits and Overdue |
| **A charge dated in the future or before the rental** | B-04 |
| **GST across the registration day** | Lines dated either side are tested in the pure logic; no test issues documents across the day (title against line GST) |
| **A rate change correction's GST after the charge type's treatment changed** | Reasoned correct in B4 (follows the original); untested |
| **Two reversals of the same line at the same moment** | The unique rule is tested with one connection; no two-connection test, though the rental lock and the unique rule both cover it |
| **Daylight saving in the rent run** | Blocks are tested in a zone without daylight saving (Perth); nothing runs a Sydney rental across the change |
| **A receipt made late** | B-10 |
| **The catch-up after 60 days** | A line older than the look-back is "left to the Operator"; nothing tests that it is, or shows the Operator anything |
| **A business suspended mid-week** | G3-6: no test either way |
