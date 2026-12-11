# Money

## Ledger (one per Renter; every line linked to a rental)

- Money follows the Renter who pays: a business Renter's rentals are its
  own, never its drivers' (docs/plans/business-renters.md). A driver who
  also rents on their own owes only on their own rentals.

- Line kinds: charge | payment | credit | refund | reversal.
- Charge categories: weekly_rent, part_week_rent, late_fee,
  fine_passthrough, fine_admin_fee, damage, excess, toll, cleaning, plus
  Operator-defined custom types.
- Each line: amount (cents), GST (cents), description, effective date,
  links (invoice, payment, fine, bond).
- Append-only; corrections are reversals. Balance = sum of lines.
- GST treatment set per charge type by the Operator.

## Bonds (one bond account per rental)

- In: bond payments, upfront or by instalments (e.g. an upfront amount
  then a weekly amount until full).
- Out: deductions (shown on the ledger as "paid from bond") and refunds.
- Held = in minus out, always visible.
- Can be paid by card or bank transfer (BECS limits may block large
  debits on new Stripe accounts).

## Payments

- method type: becs_debit | card | cash | bank_transfer (payto later).
- status: pending | succeeded | failed | refunded.
- Stripe IDs, Stripe fee, payout ID for reconciliation.
- Cash and bank transfers recorded manually with a reference.

## Weekly cycle (scheduled job, Operator timezone)

1. As each rent week starts (rent is charged in exact 24-hour blocks
   from the signed handover, docs/plans/review-fixes-batch-1.md), add
   the rent charge in advance (the nightly rent run).
2. Two hours later the debit run creates a debit for the scheduled
   amount (NOT the whole balance) on the Operator's connected account
   using the Renter's mandate. Only weeks that started in the last 7
   days, never the first week (docs/plans/phase-4-slice-5.md).
   A debit only collects what it is for
   (docs/plans/money-fixes-before-slice-6.md, part 1): each part (the
   week's rent, a one-off charge, a split's share) takes no more than is
   still owing on its own charge, and the whole debit no more than is
   owing on the rental less what is pending. What is owing on a charge:
   money a debit collected counts against the charges that debit named;
   a rent week's own corrections count against that week; what a won
   dispute gives back counts against that dispute; everything else paid
   by hand or credited pays off the oldest charges first, as on a
   statement. Each part is dealt with once: when its turn comes and
   nothing (or under 50c) is left to take for it, it is recorded as left
   out, with why, and never looked at again, so a charge added later is
   never collected under an earlier week's or charge's name. Money still
   on its way (a debit that may yet bounce) never shortens a part or
   closes it: a part it would cut waits whole, with every part after it
   (the week's rent first, then the oldest charge), and is debited in
   full if that money never arrives, or for what is left if it does.
3. Pending up to 3 business days; Stripe's messages set succeeded or
   failed. Only a success puts a payment line on the ledger.

- One-off charges (fines, damage): invoice only, not debited (default,
  decision 2 of slice 5 as changed on 9 Nov 2026) | with the next weekly
  debit | taken now on their own | split over 2 to 12 weekly debits.
- Stripe's own pre-debit notification emails stay on: the business's own
  Stripe settings (Settings → Payments asks it to leave them on).

## Overdue

What counts as overdue (the red line in Needs attention, the Overdue
badge on a Renter, "days late"), built 11 Dec 2026
(docs/plans/overdue-and-direct-debits.md):

- Each rental is worked out on its own, charge by charge. Which charge
  is still owing is decided the way the debit run decides it: money a
  direct debit collected counts against the charges that debit was for;
  money paid by hand, and other credits, count against the oldest charge
  first. Overdue, "Owing since" and the debit run read this from one
  shared place (`apps/web/src/lib/debits/debit-facts.ts`).
- Of what is owing on a charge, some is not due yet:
  - a debit for it is on its way at the bank. That money is set aside
    for its own charge before money paid by hand is counted, because
    that is how it will stand once the debit clears; so a charge the
    Renter paid by hand meanwhile is not called late;
  - or it is a one-off charge booked for a debit (with the next weekly
    debit, on its own date, or split), the Renter has been emailed the
    notice, its window has not passed, and the debit run would really
    take it (the business can debit, the rental is open for that kind of
    debit and not paused, the Renter's direct debit works). Booked money
    is counted after money paid by hand, because the debit run takes
    less for a charge that hand money has already paid down.
- What is left is late. A charge with something late is overdue at once
  if a debit for it has failed (of any kind, ours included), and
  otherwise once more than the grace days have passed since its date.
- The amount shown is the late part only. Days late count from the
  oldest overdue charge's own date; a debit that fails on the charge's
  own day reads "due today".
- A debit the bank takes back in a dispute: the charges it had paid are
  owing again from their own dates (so usually overdue at once, counted
  from the charge's date, not from the day the bank took the money), for
  Overdue and "Owing since". Winning the dispute undoes this. The debit
  run is not changed by a dispute: it never asks again for a week or a
  part it has already dealt with. A refund the business itself makes in
  Stripe is different: it is owed from the day of the refund, like money
  handed back.
- Money paid by hand always pays the oldest charge first, even when that
  charge is being paid off by booked debits. So a new invoice paid in
  cash while an older split is still running pays down the split (its
  later debits take that much less) and the new invoice stays owing, and
  becomes overdue. The totals are right; the business may need to tell
  the Renter which charge the cash went to.
- Overdue is shown to the business only. A late fee or a message to a
  Renter (slice 6) must use only failures that came from the Renter's
  bank, never our own.

## Failed payments

- No payment line was ever added (only a success adds one), so nothing
  is reversed: the charge simply stays owing and the Renter is in arrears.
  A refund or a dispute lost later adds a refund line.
- Operator: dashboard alert + immediate email. Renter: SMS + email.
- Auto-retry once after 3 business days; if it fails again, stop and
  flag for the Operator.
- Optional late fee after a grace period (off by default).
- Arrears screen with ageing.

## Documents

- Invoice per weekly charge, emailed automatically. Sequential per
  Operator, no gaps. Tax invoice format when the Operator is
  GST-registered (ABN, GST amount).
- Receipt per payment. Statement on demand for any date range.
- Issued invoices never change; corrections use credit notes.
- What each document carries: an invoice carries charges and any credit
  taken back after it was on a credit note (so what is put back on the
  account is documented); a credit note carries credits and any charge
  taken back after it was on an invoice; a receipt carries one payment.
  A line and its reversal that were never on a document get none: they
  cancel out. The database refuses any other kind of line on each
  document (update 0070); "after it was on a document" is the app's own
  rule (`pendingDocuments` and `needsDocument` in packages/core).
- The nightly catch-up issues what is waiting one rental at a time, the
  longest-waiting first. A rental whose document cannot be made is
  logged (IDs only) and skipped, the rest carry on, and the business is
  reported as failed so AGS is told. After a charge, payment or reversal
  on screen, the message says when its own document could not be made
  ("Its invoice could not be made just now; it will be tried again
  tonight."), or that other paperwork for the rental is waiting.

## Stripe notes

- Connect (Accounts v2) with each Operator on the full Stripe dashboard,
  direct charges on the Operator's account (phase 4 decision 1). The
  mandate is set up on Stripe's page through the Renter's payments link;
  we never see bank details.
- New accounts have default BECS limits per transaction and per week.
- Stripe's DDR agreement has written-notice rules for changing drawing
  arrangement terms: until Stripe confirms, a rate rise for a Renter
  paying by direct debit starts at least 30 days after they sign (slice 5
  decision 3); a fall any week.

## Operator settings (defaults)

- Invoices emailed automatically: yes.
- Failed payment retry: once, after 3 business days.
- Late fee: off.
- One-off charges: added to the next weekly debit.
- Bond instalments: off.
- Custom charge types: allowed.
