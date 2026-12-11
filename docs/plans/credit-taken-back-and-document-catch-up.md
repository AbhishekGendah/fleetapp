# Plan: a credit taken back, and the nightly paperwork

**Status: approved by Abhi 11 Dec 2026 ("Yes"), including database
update 0070. Built and reviewed the same day on branch
`ccr-46704b59-jjyhfo`, then merged into main (Abhi: "Yes"); update 0070
has run on the dev database. See "As built" and "Review" at the end.**
Fixes findings B-01, B-02 and B-08 of
docs/reviews/2026-12-money-review-B-ledger-invoices.md.

## In one minute

Two holes in the paperwork that hangs off the ledger, found in money
review B. No money is taken wrongly by either, but invoices stop.

1. **A credit taken back jams a rental's paperwork for good.** The app
   wants to put it on an invoice; the database only lets an invoice carry
   charges. Every try fails, and nothing else is issued for that rental
   again.
2. **One rental that fails stops the whole business's nightly invoices.**
   The nightly job that makes the weekly rent invoices gives up on a
   business at the first rental that goes wrong.

And one thing that hid both: when a document cannot be made, the screen
still says "saved" and names no problem.

The fix is three small parts: one database update so the two sides
agree, the nightly job given the same per-rental safety the rent run
already has, and an honest message. No new screen, setting or service.

## What goes wrong today

**Part 1's example.** $350.00 a week. Three weeks charged ($1,050.00, on
INV-1001). The car comes back early; the app credits five unused days,
$250.00, on adjustment note INV-1002. The Operator decides the credit was
a mistake and presses Reverse. The balance goes back up by $250.00, which
is right. The paperwork for it fails behind the scenes, and keeps failing:
a $120.00 cleaning charge added next gets no invoice, so the Renter is
never told and it is never debited.

**Part 2's example.** A business has 30 cars out. One rental is stuck
(as above, or for any other fault that repeats). Each night the job
starts on that business's rentals, reaches the stuck one and stops. The
rentals after it get no rent invoice that night, though their rent is
still debited. AGS gets an email that says a business failed, not which
rental or that others were skipped. The business is told nothing.

## Part 1: a taken-back credit goes on an invoice

The app's plan is right and stays: taking back a credit raises what the
Renter owes, so it belongs on an invoice. The invoice already words it
properly: the Operator's reason, then `(takes back "Rent 21 Mar ..." on
INV-1002)`, with the amount and its GST.

What changes is the database's rule for what a document may carry:

| Document | Today | After |
| --- | --- | --- |
| Invoice | charges only | charges, **or a reversal of a credit** |
| Credit note | credits, or any reversal | credits, or a reversal **of a charge** |
| Receipt | payments | payments (no change) |

The credit note row is tightened at the same time, so the database and
the app describe exactly the same thing in both directions. The app
never puts any other reversal on a credit note today, so nothing that
works now stops working.

In the example, the Operator's Reverse then produces tax invoice
INV-1003 for $250.00 (GST $22.73), and the cleaning charge gets INV-1004
as it should.

**Rentals already stuck** (only made-up ones on the dev site can be)
un-jam by themselves: the next nightly run, or the next charge or
payment on that rental, issues what was waiting.

## Part 2: the nightly paperwork carries on past a failure

The nightly job is given the same shape as the rent run and the debit
run:

- **Each rental on its own.** A rental that fails is logged (our record
  IDs only, never a name or amount) and counted; the job moves to the
  next rental.
- **The business is still reported as failed** at the end if any rental
  failed, so AGS's alert email still goes. Nothing is hidden; less is
  lost.
- **A fixed, fair order:** the rental that has waited longest first.
  Today the order is whatever the database happens to return.
- **The clock is checked between rentals**, not only between businesses.
  If the run's time is up part-way through a business, it stops cleanly
  and says which business is unfinished; the next night carries on. This
  is the same rule the debit run got in the fixes of 10 Dec.
- **What was issued is still emailed.** Today, if a rental's second
  document fails, its first (already issued) is never emailed. After:
  whatever was issued before the failure is emailed as usual.

## Part 3: say so when a document could not be made

After a charge, payment or reversal, if the paperwork for it could not
be made, the message on screen changes from the usual

> Charge added. Owing $470.00.

to

> Charge added. Owing $470.00. Its invoice could not be made just now;
> it will be tried again tonight.

("Its receipt" for a payment, "Its paperwork" for a reversal.) The line
on the rental already shows "On INV-1004" once a document exists, so a
line without it is visibly still waiting.

## Choices I have made (say if you disagree)

1. **The database changes, not the app's plan.** The other way round
   (put a taken-back credit on a credit note) would mean a credit note
   that raises what is owed, which reads backwards to a Renter.
2. **Tighten the credit note rule in the same update.** Tradeoff: one
   more thing the database refuses, but it then matches the app exactly,
   and the next mismatch of this kind cannot hide.
3. **Within one rental, the order stays: invoices, then credit notes,
   then receipts.** A credit note has to point at its invoice, and
   numbers should follow the order things happened. So a failed invoice
   still holds up that one rental's later documents; it no longer holds
   up anyone else's, and it is reported.
4. **Longest-waiting rental first.** Tradeoff: a rental that keeps
   failing is tried first every night; it costs one failed try and is
   then passed.

## Database update 0070 (needs your approval)

One update, no new table or column, no existing row touched:

- Replaces the guard on document lines with the table above. It checks
  the line being added and, for a reversal, the kind of line it reverses
  (looked up within the same business).

It can go live before or after the new app code: the app's plan does not
change, so neither order can refuse something that works today. The
per-business lock, the add-only rule and the numbering guards are not
touched.

## Tests

Every one fails today and passes after.

- **Database** (`packages/db/test/billing.test.ts`): an invoice accepts
  a reversal of a credit and refuses a reversal of a charge; a credit
  note accepts a reversal of a charge and refuses a reversal of a credit
  or of a payment; another business's lines are still refused.
- **Part 1, whole flow** (`apps/web/test/billing.test.ts`): three weeks
  charged, early return, credit note; reverse the credit; expect an
  invoice for $250.00 with GST $22.73, its wording naming the credit and
  INV-1002; then a one-off charge gets its own invoice and its email.
- **Part 2**: two rentals of one business waiting; the first one's PDF
  cannot be stored; the second still gets its invoice; the run reports
  the business as failed. A rental whose second document fails still has
  its first emailed. The clock running out between rentals stops cleanly
  and names the business as unfinished. Order: longest wait first.
- **Part 3**: the three messages, by making the issue fail.
- The existing 662 tests in the area keep passing, and the test that
  applies every update file in order covers 0070.

Part 3's wording is not given a browser test: the failure cannot be
caused from a browser without breaking the test's file store for every
other test. It is tested at the server action instead.

## Review, and what else gets updated

- Reviewed as money: a separate reviewer, then every finding checked by
  two independent checkers; each bug found gets a test.
- docs/design/06-money.md: the "what each document carries" rule.
- Test checklist: one new row (reverse a credit after an early return;
  expect an invoice naming it) and the rows for adding a charge,
  recording a payment and reversing a line updated for the new message,
  set back to "Not tested". Part 2 cannot be tried by hand; its row says
  so.
- docs/launch-checklist.md: B-01, B-02 and B-08 ticked; what is listed
  below under "Not in this plan" added.
- docs/legal-notes.md, docs/progress.md.

## Legal side

- **GST.** This closes the gap where money put back on a Renter's account
  had no document. Whether an increase like this should be titled "Tax
  invoice" or "Adjustment note" under the GST rules is a question for
  the accountant; the Tax Office's site could not be opened from this
  session, so it is **unverified**. The amounts and GST are the same
  either way; only the title would change.
- **Privacy.** Nothing new is collected, shown or sent. The new log
  lines carry our record IDs only.

## Not in this plan

- **Collecting the amount put back.** The $250.00 is owed again, but its
  week was already dealt with by the debit run, so it is collected by
  hand until slice 6's arrears list exists. Slice 6 must show it.
- **The title of an invoice across a change of GST status** (a credit
  from when the business was registered, taken back after it no longer
  is). Rare; goes with B-04 and the accountant's answer above.
- **Overdue and direct debits (B-03, B-05), and limiting a charge's
  date (B-04):** their own piece, next.
- **A rent invoice whose email failed is never emailed again** (open
  since 4 Nov): stays on the launch checklist.

## As built (11 Dec 2026)

Built as planned, with these differences and additions.

- **Part 1.** Database update 0070 replaces one database function; no
  table, column or row changes. Unknown look-ups (a line or document
  the business does not have) are refused, as before. The PDF needed no
  change: a line that takes something back already names it and the
  document it was on; a test now pins that wording for a credit taken
  back.
- **Part 2.** As planned. Added: a rental whose documents were issued
  but whose emailing step broke (not one email being turned away, which
  was always handled) is logged and counted as failed too, so AGS is
  told; before, that also stopped the whole business. "Longest wait"
  is measured by the rental's oldest recent line on no document, which
  includes lines that will never get one (a charge reversed before its
  invoice); such a rental costs one look.
- **Part 3, changed after review.** The plan's message said "its" of
  whatever failed. A rental's documents are issued in order, so the one
  that failed may not be the one for the change just made. As built:
  "Its invoice (receipt, paperwork) could not be made just now; it will
  be tried again tonight." is said only when the change's own document
  is the one still to come; when the change's document was made, or it
  needs none (a charge reversed before it was ever invoiced), and
  something else for the rental failed, the message ends "Other
  paperwork for this rental could not be made just now; it will be
  tried again tonight." Both show as a warning. After a charge, the
  "Invoice emailed … debit on …" sentence is left out only when the
  charge's own invoice was not made.
- **Part 3's test.** The plan said "tested at the server action". The
  action itself needs a signed-in session, which the database tests do
  not have, so the test calls the function the three actions call
  (`issueAndAnswer`), handing it the saved change exactly as they do.
  What is left untested is each action's own few lines: the word it
  passes ("invoice", "receipt", "paperwork") and, for a charge, adding
  the "Invoice emailed …" sentence.
- **New shared rule.** `needsDocument` (packages/core) answers "will a
  document still carry this line?" for one line; a test holds it to the
  planner across every kind of line and reversal.
- **Files.** `packages/db/migrations/0070_document_line_kinds.sql`;
  `apps/web/src/lib/billing/billing-run.ts`,
  `ledger-change-answer.ts` (new), `billing-documents.ts` (an issued
  document now lists its lines);
  `apps/web/src/app/rentals/[rentalId]/money-actions.ts`;
  `packages/core/src/billing.ts`. Tests:
  `packages/db/test/billing.test.ts`,
  `apps/web/test/billing-catch-up.test.ts` (new; the plan named
  `billing.test.ts`, but each of these tests needs a business of its
  own), `apps/web/test/billing-pdf.test.ts`,
  `packages/core/src/billing.test.ts`.

## Review (11 Dec 2026)

Reviewed as money. A separate reviewer read the whole change against
this plan; then two independent checkers, working apart, tried to prove
each of its findings wrong and attacked each fix. No finding was
refuted. No High finding.

Fixed, each with a test that fails without the fix:

1. **The warning could name the wrong document (Medium).** It was
   decided from "did anything for this rental fail", so a charge whose
   invoice had been made could still be told "Its invoice could not be
   made" when a waiting receipt failed after it, and the "Invoice
   emailed …" sentence was then dropped. Now decided from the change's
   own line (see "As built", Part 3).
2. **A reversal that needs no paperwork was told its paperwork could
   not be made (Low to Medium).** Same cause, same fix.
3. **When issuing and emailing both failed, the emailing failure was
   lost (Low).** It is now logged (record IDs only) before the issuing
   failure is raised.
4. **Test gaps (Low).** Added: a business that both fails and runs out
   of time is named as failed and unfinished; a rental whose emailing
   step broke is counted; a receipt refuses a reversal of a payment; the
   database rule refuses another business's line even for the
   database's owner, who can see every row.
5. **Wording and names (Notes).** Two comments that claimed more than
   the code does were corrected; a variable named `now` that was not a
   time was renamed.

Confirmed and left as they are, on purpose:

6. **The database rule is slightly looser than the app's.** It checks
   the kinds of line; that the reversed line was already on a document
   is the app's rule alone. Safe: it only refuses less than the app
   would ever ask for. docs/design/06-money.md says so.
7. **"Longest wait" counts lines that never get a document.** Such a
   rental is looked at first each night for 60 days and costs one look.
8. **The emailing step is not retried for a rent invoice.** Already on
   docs/launch-checklist.md (A4-10, G3-4).
9. **Part 3 is tested one level below the screen's action** (see "As
   built").
10. **Two narrow cases where the message can still be off.** If the
    nightly run issues the change's document at the very moment the
    business saves it and something else then fails, the message says
    "Its invoice could not be made" though it was. And if nothing about
    the rental could be read at all, a change that needs no paperwork is
    told "Other paperwork … could not be made" though nothing may be
    waiting. Both need a failure at an exact moment and correct
    themselves on the next look at the rental.
11. **A business reported as failed adds nothing to the run's count of
    documents issued**, though its other rentals' documents were issued
    (the debit run counts the same way).

Found next door, not fixed (on docs/launch-checklist.md):

12. **The nightly run that sends missing one-off charge notices** has
    the shape B-02 had: one rental whose documents cannot be issued
    stops that business's remaining notices for that night.

Checks on the final code: typecheck, lint, duplicate detector, format
and both builds pass; 1,900 automatic tests pass (494 pure logic, 375
database, 947 Operator app, 46 admin app, 26 email, 12 shared pieces);
the Operator app's browser tests for money, invoices, debits and
overdue pass (27). Each new test was shown to fail with its fix taken
out.
