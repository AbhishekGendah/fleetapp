# Plan: a credit taken back, and the nightly paperwork

**Status: written 11 Dec 2026, waiting for Abhi's approval (it includes
database update 0070). Nothing is built.**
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
