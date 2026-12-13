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
   dispute gives back counts against that dispute; a payment entered by
   hand that said what it was for counts against the lines it named
   (see "A payment by hand that says what it is for" below); everything
   else paid by hand or credited pays off the oldest charges first, as
   on a statement. Each part is dealt with once: when its turn comes and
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
  is still owing is decided the way the debit run decides it (but for a
  debit the bank took back, further down): money a
  direct debit collected counts against the charges that debit was for;
  money paid by hand counts against the lines the business ticked for
  it; hand money with nothing ticked, and other credits, count against
  the oldest charge first. Overdue, "Owing since" and the debit run read this from one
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
  run never asks again for a week or a part it has already dealt with.
  What a dispute can change is the size of a later debit: for every
  charge a debit takes the lesser of the two readings (see "A debit
  never takes more for a charge" below), so after a dispute a debit can
  be smaller than it would have been, or be made where cash with nothing
  ticked went to the taken-back debt first. A refund the business
  itself makes in Stripe is different: it is owed from the day of the
  refund, like money handed back.
- Money paid by hand with nothing ticked pays the oldest charge first,
  even when that charge is being paid off by booked debits. So a new
  invoice paid in cash while an older split is still running pays down
  the split (its later debits take that much less) and the new invoice
  stays owing, and becomes overdue. Ticking the invoice when the cash is
  recorded avoids this (next section).
- Overdue is shown to the business only. A late fee or a message to a
  Renter (slice 6) must use only failures that came from the Renter's
  bank, never our own.

## A payment by hand that says what it is for

Built 12 Dec 2026 (docs/plans/hand-payment-names-its-charge.md). It
changes Abhi's 10 Dec answer "oldest charge first" only where the
business says otherwise.

- "Record a payment" on a rental lists what is owing, oldest first, the
  way Overdue decides which charge is the unpaid one: a one-off charge, a
  rent week with its corrections as one line, or money handed back (a
  refund made in Stripe) that is owed again. A line says so when a debit
  is on its way for it or booked for it. The business may tick any of
  them. The list shows everything owing, late or not: it does not set
  aside a debit that is on its way, so while one is at the bank and cash
  with nothing ticked has been paid, the list can show the money against
  the week being debited where Overdue shows it against a newer charge.
- The payment's money pays what was ticked, the oldest ticked line
  first, each for no more than the list shows as owing on it. What is
  left (the payment was more) pays the oldest charge first, or stays as
  credit.
- How much of the payment went to each ticked line is worked out once,
  as the payment is saved, under the rental's lock, from the same list
  the business ticked, and kept with the payment (approved by Abhi
  12 Dec 2026). From then on it is only read back. So paying exactly
  what the list shows for the ticked lines ends them at nothing with
  every other line as it was, and what a payment paid does not shift
  with anything entered later: more cash, a new charge, a correction, a
  later debit. A ticked line the money did not reach has nothing kept
  for it, and "For: …" names only what the payment paid.
- If a line a payment paid can no longer take that money (it was
  reversed, or a debit paid it as well), the money stays with the same
  debt if it can (see the dispute rule below, then the rest of that
  rent week) and otherwise pays the oldest charge first.
- A correction added to a rent week after the week was paid by a ticked
  payment is owing by itself; it does not pull the payment's money back
  off another charge. If the week's debit then collects it, the debit's
  money pays the correction.
- A payment with nothing ticked pays the oldest charge first, as before.
  Payments recorded before this was built are left as they were. Money
  with nothing ticked can still move when an older charge changes, as
  it always could.
- Only what is owing on that rental at the moment of saving can be
  ticked, checked on the server under the rental's lock. A line with
  nothing left owing since the form opened (paid, or reversed) refuses
  the whole payment with a message; nothing is quietly sent elsewhere. A
  tick on a rent week holds while any line of that week is still owing.
- What a payment paid is kept in its own table
  (`hand_payment_named_lines`: which payment line, which line it paid,
  how much), added in the same transaction as the payment and never
  changed. The database refuses a row added later, for a Stripe
  payment, for a line of another rental or another business, for a line
  that is not a charge or money handed back, for nothing or less, or
  that would make a payment's rows add up to more than the payment. To
  change what a payment was for, reverse it and record it again.
- A debit the bank took back in a dispute: Overdue shows its charge as
  owing again, so that is what the list shows and what is ticked (the
  line that took the money back is never in the list). The debit run
  still reads the charge as paid by the debit and the taken-back line
  as owing, so there the cash goes to the charge first and what the
  charge cannot take goes to the line that took its debit's money back,
  for no more than that debit had collected for that charge: a ticked
  toll takes none of what is owed for the week the same debit had paid.
- **A debit never takes more for a charge than the business is shown
  as owing on it, at the moment the debit is made** (approved by Abhi
  and built 13 Dec 2026). After a
  lost dispute the two readings can still count cash with nothing
  ticked against different lines of the same debt (the taken-back week
  re-priced afterwards, a charge entered later with an earlier date or
  dated in the future, a taken-back debit that had collected for
  another charge too). So what a debit may take for a charge is the
  lesser of the two (`chargeRoomOf` in
  `apps/web/src/lib/debits/debit-facts.ts`): the debit run's own
  reading keeps a charge whose debit was taken back from being debited
  again, and the business's reading keeps every other charge from being
  debited for more than "Record a payment" and Overdue show. With no
  debit taken back the two are the same sums, so nothing changes. What
  is so left undebited stays owing on the line the business is shown,
  in Overdue, and is collected by hand until slice 6's arrears list. A
  debit recorded that never reached the bank is dropped if the lesser
  reading no longer covers it: its amount cannot be changed, so nothing
  is taken for that charge by debit, the part the list still shows is
  collected by hand, and the charge reads as overdue at once (a debit
  of ours that was not sent counts as failed). A debit the bank already
  has is kept, like any debit on its way, even if the list has since
  fallen below it; the list shows it as on its way. A part of a charge
  whose earlier debit was taken back is still left out as "nothing
  owing" in the debit run's own reading while the list shows the charge
  owing (the taken-back part is not debited again). Overdue's "booked"
  money reads the same room, so it never counts on a debit for more
  than will be taken.
- The reader relies on a rent week being debited once (it is:
  `reserveWeeklyDebit`). A second debit on a week whose first was taken
  back would need the order of the rule above looked at again.
- A debit already on its way for a ticked line: once it clears, the
  debit's money is the money that pays that line, and the cash counts as
  paid on top, so it moves on (to the next ticked line if the cash was
  short of all of them, otherwise to the oldest charge, or to credit).
  The form warns before a payment is recorded while a debit is on its
  way.
- The debit run's two limits stand: a part takes no more than is owing
  on its own charge (in either reading, as above), and all debits
  together no more than the balance less what is on its way. A ticked payment stops shrinking
  debits for other charges, and shrinks or stops the debit for the
  charge that was ticked.
- The ledger row ("For: …"), the receipt ("Payment for: …") and both
  statements say what the payment paid, from one shared text. The
  activity log holds the IDs of the lines it paid, nothing else.
- Recording a payment and the debit run take the same lock on the
  rental, so the ticks are always checked, and the amounts worked out,
  against what is really owing.

## Failed payments

- No payment line was ever added (only a success adds one), so nothing
  is reversed: the charge simply stays owing and the Renter is in arrears.
  A refund or a dispute lost later adds a refund line.
- Operator: dashboard alert + immediate email. Renter: SMS + email.
- Auto-retry once after 3 working days (Monday to Friday, no holiday
  calendar; docs/plans/phase-4-slice-6.md), only where the Renter's
  direct debit is still good; if it fails again, stop and flag for the
  Operator.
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
- Failed payment retry: once, after 3 working days.
- Late fee: off.
- One-off charges: added to the next weekly debit.
- Bond instalments: off.
- Custom charge types: allowed.
