# Plan: a payment entered by hand can say which charge it is for

**Status: approved by Abhi 12 Dec 2026 and built the same day on the
working branch (see "As built" and "Review of the build" at the end).
It needs one database update (a new table, 0071), which runs by itself
when the branch is merged into main, and it changes what the debit run
takes in some cases.**

**This revisits a decision.** On 10 Dec 2026 Abhi answered "oldest charge
first" to Question 1 of docs/plans/money-fixes-before-slice-6.md. This
plan keeps that as the rule when nothing is said, and adds a way to say
otherwise. It comes from the review of the Overdue fix (finding 6, on
docs/launch-checklist.md under "Money review B").

## In one minute

When the business records cash or a bank transfer, the app has no idea
what the Renter was paying for. It always counts the money against the
oldest unpaid charge. Usually that is right. Sometimes it is plainly
wrong: the Renter hands over cash for today's toll invoice, and the app
uses it to pay down something else that was already being collected by
direct debit. The totals are right, but:

- the invoice the Renter just paid shows as **overdue**;
- a direct debit that was meant to collect the other charge takes
  **less, or nothing**, so money ends up owing with no debit booked for
  it and the business has to chase it by hand.

Slice 6 will email Renters and add late fees from the same numbers, so a
Renter who paid on time could be told they are late.

The fix: the "Record a payment" form gets a short list of what is owing,
with tick boxes. Tick what the payment is for and the money goes there.
Tick nothing and it works exactly as today. The debit run, Overdue and
"Owing since" all read the ticks from one shared place, so they cannot
disagree.

## What goes wrong today, with numbers

Rent is $350.00 a week, debited weekly. Grace days are 2.

1. **A paid invoice shows overdue, and the rent debit comes up short.**
   Friday 4 Dec: the week's rent of $350.00 is charged in the morning.
   Later that day the business adds an $80.00 toll invoice ("invoice
   only") and the Renter pays the $80.00 in cash on the spot. The app
   counts the cash against the rent, because the rent was added first.
   That night the debit takes only $270.00 for the rent. The toll stays
   owing, is never debited (invoice only), and shows "$80.00 overdue"
   from Monday 7 Dec. The Renter paid everything they were asked for.
2. **Cash for a new invoice eats a split.** A $400.00 repair is split
   over 4 weekly debits of $100.00. The first has been paid, so $300.00
   is left, with 3 debits booked. A $200.00 toll invoice is added and
   the Renter pays it in cash. The app counts the cash against the
   repair (older). The next debit takes $100.00, the last two take
   nothing ("Already paid, so nothing was taken"), and the $200.00 toll
   shows as overdue with no debit booked for it.
3. **A waiting debit can be dropped.** Rare: a week's debit has been
   recorded but not yet sent to the bank when cash for a newer invoice
   is recorded. The cash is counted against the week, so the app
   decides the week is paid and drops the debit. The invoice stays
   owing. (Already on the launch checklist as an older fault.)

In all three the balance is correct. What is wrong is which charge the
app thinks is paid, and everything that follows from that.

## The rule, after this plan

- A payment entered by hand **may** name one or more things that are
  owing on that rental. Its money pays those first (the oldest ticked
  one first).
- Whatever is left of the payment after that, and any payment with
  nothing ticked, pays the oldest charge first, as now.
- Nothing else changes: a direct debit's money still counts against the
  charges that debit was for; credits the app makes itself still work
  as now.
- Payments already recorded stay as they are (oldest first). Nothing is
  rewritten.

The same three examples, with the right box ticked:

1. The $80.00 pays the toll. The debit takes the full $350.00 rent.
   Nothing is overdue.
2. The $200.00 pays the toll. The repair's three debits of $100.00 go
   ahead as booked.
3. The cash pays the invoice. The week's debit is sent as normal.

### What changes in what the debit run takes

This is the part to read carefully, because it is money leaving Renters'
bank accounts.

- A ticked payment **no longer shrinks debits for other charges**. In
  the examples above the debit run takes more than it would today
  ($350.00 not $270.00; three parts not one). That is the intended
  effect: those debits were wrongly short.
- A ticked payment **does shrink or stop the debit for the charge that
  was ticked**, the same way an unticked payment does today when that
  charge happens to be the oldest.
- The two safety limits in the debit run are **not touched**: a debit
  part never takes more than is still owing on its own charge, and all
  debits together never take more than the rental's balance less what
  is already on its way. So no tick can make the app debit more than
  the Renter owes, or debit a charge the Renter was not given notice
  of.

## What the business sees

On the rental's Money card, "Record payment" opens the same form with one
new section. Sketch at phone width:

```
Record a payment
* Required

Amount *          [ $200.00        ]
How *             [ Cash          v ]
Reference         [                ]
Date received *   [ 12 Dec 2026    ]

WHAT IS IT FOR?
Tick nothing and it pays the oldest charge first.

[ ] Repair · 20 Nov · $300.00 owing
    3 debits of $100.00 still to come
[x] Toll · 2 Dec · $200.00 owing

Pays the ticked charge in full.

[ Record payment ]
```

- The list is everything still owing on this rental, oldest first,
  worked out the way the Overdue screens decide which charge is the
  unpaid one (everything owing is listed, late or not; see "Review of
  the build", point 4). A week's rent and its corrections are one line.
  If nothing is owing the section is not shown.
- A line with a debit on its way says so ("a debit of $350.00 is on its
  way for this"), because ticking it may mean the Renter pays twice.
  The existing warning at the top of the form stays.
- Ticking fills in the Amount with the total of the ticked lines, until
  the business types its own amount. (Today the Amount starts as the
  whole balance, which is easy to leave in by mistake.)
- One line under the list says what will happen, as it is typed: "Pays
  the ticked charges in full", "$50.00 more than the ticked charges:
  the rest pays the oldest charge first, or stays as credit", or
  "$120.00 short of the ticked charges: the oldest ticked one is paid
  first".
- The section is not required and has no asterisk (rule 28). There is
  no new typed field, so rule 31 has nothing to format. It is built
  from the shared tick box in packages/ui; if a "tick list" piece is
  needed it is added to packages/ui and the component catalogue first
  (rule 29).
- The bond's "Record bond received" form uses the same shared form. It
  does not get this section: a bond is not a charge on the ledger.

After saving:

- In the rental's ledger list the payment's row says what it was for
  ("For: Toll, 2 Dec").
- The **receipt** says the same. A receipt is a fixed document, so this
  is the Renter's proof of what their payment was counted against.
- On a **statement** the payment's row says the same, for a single
  Renter and for a business Renter.
- A payment with nothing ticked reads exactly as today.

A picture mockup of the changed form in the agreed look is shown to Abhi
before the form is coded (first build step).

## What gets built

1. **Mockup** of the changed form, for Abhi's okay.
2. **Database update 0071: a new table** that records, for a hand
   payment's ledger line, each ledger line it was for. One row per tick.
   - It belongs to the Operator: operator_id NOT NULL, row-level
     security enabled and forced, the Operator app may read and add
     only, the admin logins get nothing (rules 1, 2, 5).
   - It is added to, never changed or removed, enforced by the database
     the same way the ledger is (rule 11).
   - The database itself refuses a row that links lines of two
     different rentals or two different Operators (the same kind of
     link the debit tables already use), a row whose "payment" line is
     not a payment, and the same tick twice.
   - No money is stored in it. The ledger stays the only record of
     amounts (rules 9, 11).
3. **The shared reader** (apps/web/src/lib/debits/debit-facts.ts) reads
   these rows along with the rest, and turns each ticked payment into
   "this line's money is for these charges", the mechanism debits
   already use (`DirectedMoney`). Both readings use it: the debit run's
   and the one for Overdue and "Owing since". One place, so they cannot
   drift apart. No change is expected in packages/core's sums; the
   existing function already handles "what its charges cannot take pays
   the oldest".
4. **Recording** (`recordPayment`): inside the lock it already takes on
   the rental, it works out what is owing now, checks every tick
   against that, and writes the payment line and its rows together or
   not at all. The activity log entry for the payment also lists the
   ticked lines' IDs (IDs only, rule 7; rule 19).
5. **The form and its action**: the tick list, the same Zod schema on
   the device and the server, the wording above.
6. **The wording on the ledger list, the receipt and both statements**,
   from one shared piece of text.
7. **Demo data**: one made-up Renter gets a ticked payment, so the
   result can be seen on the dev site.
8. **Docs**: docs/design/06-money.md, the slice 6 plan (its arrears
   notes say "oldest first"), docs/legal-notes.md, the launch checklist
   and the test checklist.

## The awkward cases, and what happens in each

- **The payment is more than the ticked charges.** The rest pays the
  oldest charge first, or sits as credit if nothing else is owing.
- **The payment is less.** The oldest ticked charge is paid first.
- **A ticked charge was paid or reversed between opening the form and
  saving.** Nothing is saved. The form says "One of the charges you
  ticked is no longer owing. Check the list and try again." Safer than
  quietly sending the money somewhere else.
- **A ticked charge is reversed later.** The payment's money can no
  longer go there, so it pays the oldest charge first, or becomes
  credit. Nothing needs fixing by hand.
- **The payment itself is reversed.** Its ticks die with it: a reversed
  payment brings no money, so there is nothing to direct.
- **The business ticked the wrong thing, or forgot to tick.** Reverse
  the payment and record it again. The ticks cannot be edited
  afterwards (see choice 4).
- **A debit is on its way for the ticked charge.** The form warns. If
  the debit then clears, its money cannot pay a charge that is already
  paid, so it pays the oldest charge first or becomes credit: the
  Renter has paid twice and the balance shows it. If it fails, the
  charge is paid by the cash and is not overdue.
- **A debit is booked for the ticked charge** (a split, "debit on
  [date]"). The later debits take that much less, as they would today.
- **A debit the bank took back in a dispute.** Overdue shows the
  original charge as owing again (the rule from 11 Dec), so that is
  the line the business ticks. A ticked charge therefore stands for
  itself, its week's corrections, and the line that took its debit's
  money back, in both readings. Without this the debit run and Overdue
  would file the same cash against different things. (Found while
  reviewing this plan; it gets its own tests.)
- **A refund the business made in Stripe** is owed from the day of the
  refund and appears in the list as its own line, so it can be ticked
  like any other.
- **An older charge is added later, back-dated.** It does not pull
  money away from what a ticked payment named. Unticked money does
  move to it, as today.
- **A payment for a week that has not been charged yet** (paid in
  advance). There is nothing to tick yet. It is recorded unticked: it
  pays anything older first, and what is left waits as credit and
  stops that much of the next debit. Not changed by this plan; see
  "Not in this plan".
- **Two people record at the same moment**, or the debit run is working
  on the rental: recording happens inside the rental's lock, so the
  ticks are checked against what is really owing at that instant.
- **A business Renter with several cars.** Payments are recorded per
  rental, as today, and the list shows that rental's charges only.

## Choices made (push back on any)

1. **Tick the charge, rather than "keep booked debits' money aside".**
   The other fix on the launch checklist was to have hand money skip
   charges that have debits booked. That is a guess about what the
   Renter meant, it only fixes example 2, and it would be wrong when a
   Renter pays cash to clear a split early. Ticking records what was
   actually said. Tradeoff: it relies on the business ticking; if they
   forget, the result is today's behaviour, no worse.
2. **Several ticks per payment, not one.** One transfer often covers
   the rent and an invoice. Tradeoff: a slightly longer form than a
   single drop-down.
3. **Unticked means oldest first; the choice is not forced.** Most hand
   payments are for the one thing that is overdue, where both give the
   same answer. Tradeoff: nothing makes the business stop and think,
   so the list is always shown when anything is owing.
4. **Ticks are fixed once recorded.** To change them, reverse the
   payment and record it again. The receipt is a fixed document that
   says what the payment was for; ticks that could change later would
   let the app and the receipt disagree. Tradeoff: a correction leaves
   three lines on the ledger (payment, reversal, payment) and a second
   receipt.
5. **No amount per tick.** The payment fills the ticked charges oldest
   first. Tradeoff: the business cannot say "$100 to this and $100 to
   that" when neither is paid in full; it records two payments for
   that. In return the parts can never fail to add up to the payment.
6. **A separate table, not a new column on the ledger.** The ledger
   table stays exactly as it is. Tradeoff: one more read whenever
   Overdue or the debit run looks at a rental (noted on the launch
   checklist with the other extra reads).
7. **Old payments are left alone.** Nobody recorded what they were for,
   and guessing would rewrite history.
8. **The receipt and statement say what the payment was for.**
   Tradeoff: none found; it is the Renter's own charges on their own
   rental, nothing new is disclosed.

## Tests

Required by the rulebook for the ledger, money and tenant isolation.

- **Sums (packages/core):** ticked money pays its charges first; the
  rest pays the oldest; a reversed payment directs nothing; a reversed
  charge takes nothing; several ticks fill oldest first; and one check
  run over many made-up ledgers that what is owing across all charges
  always adds up to the balance, whatever is ticked.
- **The reader:** the three examples above, in both readings; a ticked
  rent week with a correction; the dispute case, lost and then won; a
  payment recorded between two reads of the reader counts for nothing
  until its line is seen.
- **Against a real database:** recording with ticks writes the line,
  the rows and the log entry together; a tick for a line of another
  rental, of another Operator, already paid, reversed, or of a kind
  that cannot be owing (another payment, say) is refused and nothing
  is saved; **Operator A cannot read or
  add Operator B's rows**, through the app and against the database
  directly; the rows cannot be changed or deleted; the debit run takes
  $350.00 in example 1 and three parts in example 2; Overdue is empty
  in both; the receipt carries the wording and its hash is stored.
- **In a real browser** (apps/web e2e): record a ticked payment by
  keyboard and at phone width; the Amount follows the ticks; the stale
  tick message; the ledger row wording; axe-core accessibility check;
  the download-size budget (raised only on purpose, with the reason).
- **Each test is proven to bite**: the line it guards is broken on
  purpose once to see the test fail.

## Review

Money and tenancy, so the deep review: every finding checked by two
independent checkers, every bug fixed gets a test. The review is asked
in particular to try to make the debit run take more than is owing, to
make the two readings disagree, and to reach another Operator's rows.

## The legal side

- **Whose choice it is (for the lawyer, Package C).** The general rule
  in contract law is that the person paying may say which debt a
  payment is for when they pay; if they do not, the person paid may
  choose; if neither does, the earliest debt is paid first, and a
  contract can set its own order. This was read from a general legal
  summary, not from an Australian case or a lawyer, so treat it as
  **unverified** (source below). If it holds, "always oldest first"
  could not honour a Renter who says "this is for invoice 12", and
  this plan lets the business do so. The contract wording the earlier
  note asked for becomes: "unless you tell us what a payment is for,
  it is counted against your oldest unpaid charge first". For the
  lawyer to confirm and word.
- **Consumer law.** Telling a Renter they are overdue, or charging a
  late fee (slice 6), on an invoice they paid would risk being
  misleading. This plan removes the main way that could happen. It
  cannot remove it where the business does not tick; the receipt
  shows the Renter what was recorded.
- **Privacy.** Nothing new is collected or sent anywhere. The receipt
  and statement name the Renter's own charges on their own rental. The
  activity log holds line IDs only.
- **Stripe, Spam Act.** Nothing is sent to Stripe and no message is
  sent to anyone by this change.
- **Record keeping.** What a payment was for is kept permanently with
  the payment and printed on its receipt.

Source for the first point: "Must a creditor obey debtor's direction as
to which of several debts a payment is to be put towards", The
Australian Professional Liability Blog, lawyerslawyer.net, 30 May 2012,
read 12 Dec 2026 as a search summary only (the page itself was not
opened).

## Not in this plan

- Changing a payment's ticks without reversing it (choice 4).
- Saying a payment is for a week that has not been charged yet. Today
  that needs the debits paused for the week, or the payment recorded
  after the week is charged. Worth its own look with slice 6.
- Slice 6's "record this payment" from a failed or closed debit: it
  should arrive with that debit's charges already ticked. This plan
  gives it the means; slice 6 builds the button.
- Credits and refunds entered by hand: the app has none today.
- B-04 (limits on a hand charge's date), still for Abhi to decide.
- Money review Package C.

## Self-review before showing this

Checked as a senior engineer would, and changed where needed:

- **Tenancy:** the ticked IDs come from the form, so they are request
  input. They are never trusted: each must be found among what is
  owing on that rental as read inside the Operator's own transaction,
  and the database refuses cross-rental and cross-Operator links as a
  second layer.
- **Money:** no amount is stored outside the ledger and no ledger line
  changes. The balance is the same with or without ticks; only which
  charge counts as paid moves. The debit run's two limits are
  unchanged, so it cannot over-collect.
- **Found and fixed in the plan:** the dispute case above (the two
  readings would have disagreed); a stale tick is refused rather than
  silently redirected; the Amount starting as the whole balance.
- **Against the docs:** it changes the 10 Dec answer and says so at the
  top; rules 11 and 12 are why ticks cannot be edited; rule 14 is not
  touched (no setting is added).
- **Still to confirm while building, not assumed:** that the debit run
  and `recordPayment` take the same lock on the rental, so the two
  cannot interleave. If they do not, that is fixed first and reported.

## As built (12 Dec 2026)

Built as planned, with these points decided or found while building.

- **The mockup.** Made before the form was coded (the artifact "Record
  a payment: what is it for?"), but the form was coded in the same
  sitting, before Abhi had looked at it. The built
  form follows it; wording and layout are easy to change if he wants
  them different. Two small differences from the mockup: the note for a
  split reads "$300.00 of this is booked for direct debits still to
  come" (the mockup said "3 debits of $100.00 still to come"; the
  amount is what the app knows for certain), and each line shows its
  name, its own words and "$X owing" on three short rows.
- **Where the list sits.** Straight under Amount (as in the mockup),
  above How, Received on and Reference; the sketch in this plan had it
  last. It is next to the box it fills in.
- **The table** is `hand_payment_named_lines`: which payment line,
  which line it was for, nothing else. The database itself allows a
  row only in the same transaction that adds the payment line (so ticks
  can never be added to, or changed on, an old payment), only for a
  payment a person entered (never one from Stripe), and only for a
  charge or for money handed back (a refund made in Stripe, owed
  again).
- **Money handed back can be ticked.** A refund the business made in
  Stripe is owed again as its own line, so it is in the list.
- **No amount per tick** (choice 5). A payment's ticks are one
  instruction: "pay these, oldest first, with the whole payment". How
  that is counted changed after the review (see "Review of the build"):
  a ticked payment is counted after all other money, in the order the
  payments were entered, and each ticked line is paid in turn.
- **A tick is checked against what is owing**, worked out the way
  Overdue decides which charge is unpaid, under the rental's lock, and
  the whole payment is refused if any tick fails. A tick on a rent week
  holds while any line of that week is still owing.
- **The dispute case** needed one more step than planned: a tick on the
  line that took a debit's money back also stands for the charges that
  debit had paid (the plan had only the other direction). Found by the
  reader's own tests.
- **The Amount** follows the ticks for as long as it still holds what
  the form put there (what it opened with, or the ticked total). Once
  another amount is typed it is left alone. Unticking everything puts
  back the amount the form opened with.
- **After a refused save** (a ticked charge was paid meanwhile) the list
  is brought up to date and the message stays on screen; the Amount
  keeps what it held, and the line under the list says what the payment
  would now do.
- **The lock, confirmed.** The debit run (when it puts a debit together
  and again just before it sends it) and "Record payment" lock the same
  rental row in the same way, so they always run one after the other.
  Nothing needed fixing.
- **The sums in packages/core did change**, which this plan had not
  expected ("What gets built", step 3). The review found that the
  existing mechanism counts money that is for particular charges before
  the oldest-first money, which is right for a debit and wrong for a
  ticked payment. The core now lets such money say it is counted last.
  With no ticked payment on a rental the sums are exactly as before
  (every earlier test still passes unchanged). See "Review of the
  build", point 1.
- **A library for checking a rule over many made-up cases**
  (fast-check 4.11.0, MIT) was added to the test tools of the core and
  of the web app, rather than hand-building one (rule 32).
- **Tidied on the way** (told to Abhi): the helper that links a table
  to a ledger line was in the debit tables' file; it is now shared with
  the new table. The bond's "Record bond received" form lost a
  "warning" option nothing used. The receipt and statement are now
  built in two steps (what is printed, then the PDF), so their wording
  can be tested.
- **Noticed, not changed:** two near-identical helpers lock a rental
  for a money change (`lockOpenRental` in the ledger code,
  `lockPaymentRental` in the bond code). They take the same lock; one
  helper would be tidier. On the launch checklist.

What the tests cover: the plan's three examples in both readings and
against a real database with the bank's stand-in (the debit takes
$350.00, not $270.00; the split keeps $300.00 to debit; nothing is
overdue); short, over and several ticks; refusals (another rental,
another business, already paid, reversed, a payment line); reversing
the payment or the ticked charge; a debit the bank took back, lost and
won; a debit on its way; the receipt and both statements' wording;
tenant isolation through the app and against the database; the table
being add-only; 100 made-up ledgers at a time checked for "owing always
adds up to the balance"; 2,000 made-up ledgers at a time (with earlier
cash, weeks with corrections, a debit the bank took back, and up to
three ticked payments paying exactly, less or more) checked for the
list's promise; and the form in a browser at phone width and
by keyboard, with the accessibility check and the download budget
(unchanged at 400 KB). Each was seen to fail with its line broken on
purpose. Not covered: the PDF file's own text is not read back (no test
in the app reads PDF text); the wording is tested on what is handed to
the PDF maker. "Three parts go ahead" in example 2 is tested as "$300.00
is still there for the debit run to take and still booked", not by
running three weeks of debits.


## Review of the build (12 Dec 2026)

Money and tenancy, so the deep review: one reviewer for the money, one
for tenancy and security, then two independent checkers who each worked
every finding through for themselves, and a fix with a test for every
bug.

**What was found and fixed**

1. **Ticked money could pay a charge nobody ticked (the serious one).**
   The build counted a ticked payment before the ordinary oldest-first
   money. If cash with nothing ticked had already part-paid a ticked
   line, the ticked payment took that room and pushed the earlier cash
   onto the next oldest charge. Example: a week of $350.00, $100.00
   cash with nothing ticked, a $60.00 toll, an $80.00 toll; tick the
   week and the $80.00 toll and pay the $330.00 the list showed. The
   build left $60.00 owing on the ticked toll and called the unticked
   toll paid. Fixed: a ticked payment is counted after all other money,
   and ticked payments in the order they were entered. This needed a
   small change to the shared sums in packages/core, which the plan had
   not expected; with no ticked payment on a rental the sums are the
   same as before (both checkers compared old and new over many made-up
   ledgers and found no difference).
2. **After a debit the bank took back, a tick could take another
   charge's money.** A debit of $430.00 for a week and an $80.00 toll
   was taken back; a payment ticked for the toll and for a new $200.00
   charge sent $280.00 to the taken-back money, and the debit run still
   read the new charge as owing. Fixed: a tick reaches the taken-back
   money only for what the debit had collected for that charge, and
   only after every ticked charge's own lines are paid.
3. **A correction added to a ticked week later** pulled the payment's
   leftover back off an older charge it had paid. Fixed: a tick is for
   the week's lines that existed when the payment was entered.
4. **The list and Overdue can differ while a debit is on its way.**
   Left as it is, on purpose: the list shows everything owing, late or
   not, and does not set aside a debit at the bank. The plan's wording
   ("as the Overdue screens count it") was corrected. On the launch
   checklist.
5. **A stale tick on a week was refused** although the week's
   correction was still owing. Fixed: a tick on a week holds while any
   line of that week is owing. A line that is not a charge is refused
   in the app before the database would refuse it.
6. **A Stripe payment could be linked to a line that already had
   ticks**, in the reverse order of the guard the database had. Fixed
   in 0071 (not yet applied anywhere), with a test.
7. **Smaller things, fixed:** a length limit on the ticked lines a form
   may send; the message for a refused tick was not shown; the "For:"
   lookup now also matches the rental; two ticked payments entered in
   the same instant are counted in the ledger's order; a ticked line
   always counts for its own payment whatever the clocks say.

**Known and left, each on docs/launch-checklist.md**

- One limit remains, and needs a charge dated in the future (B-04,
  still Abhi's to decide): if such a charge is debited and the bank
  takes the debit back before the charge's date, cash with nothing
  ticked is paid, and a later charge is ticked and paid in full, the
  debit run can read that ticked charge as part owing. The total owing
  is right. Kept as a test so a change is noticed.
- With a debit already clearing for a ticked line, the cash counts as
  paid on top and moves on. The form warns first.
- A statement made after a ticked charge was reversed still says
  "(for ...)"; a receipt ticked for money handed back prints Stripe's
  own wording; the line under the list is read out too often by a
  screen reader.
- Database update 0071 briefly blocks writes to the ledger while it
  adds its links. Fine on the dev database; merge it away from the
  nightly jobs.

**Looked for and found clean:** the debit run never takes more than the
balance; no money is lost or counted twice; the two readings always
add up to the same total; recording a payment never makes any line owe
more; recording a payment and the debit run take the same lock;
reversals, credits and won disputes; another business can neither name
nor read these rows (row rules enabled and forced, add-only, IDs only
in the log).

**How it was checked.** The reviewers' examples are now tests. A check
over 2,000 made-up ledgers at a time (earlier cash, weeks with
corrections, a debit the bank took back, up to three ticked payments
paying exactly, less or more, then more money afterwards) holds the
list's promise in the business's view and "a ticked, paid charge has
nothing left to debit" in the debit run's. The code was broken on
purpose 20 ways; a test failed each time. The two checkers ran their
own checks over about 400,000 and 900,000 ticked payments; what they
found is the limit above and the three cases below. Full checks on the finished branch: 2,025 automatic tests,
typecheck, lint, duplicates, format, both builds, and all 255 web
browser tests in the three groups CI runs them in.

**Still open after the second round of checking (12 Dec), so the
branch is not merged.** One of the two checkers called the fix ready;
the other found three more small cases, each worked through and
confirmed. In all three the total owing is right and the business's
own screens are right or nearly so, but the debit run can count the
money against a different charge:

- **A short payment ticked for two charges, the older of which the bank
  had taken back.** Week $350.00 debited, then taken back; toll $80.00;
  tick both and pay $350.00. The business's view: week paid, toll
  $80.00 owing (right). The debit run's view: toll paid, $80.00 of the
  taken-back money owing. So the run would skip the toll's own debit.
  This came in with the fix for point 2.
- **A debit that collects a ticked week's later correction.** An older
  $80.00 toll is owing; a week is paid by ticked cash; a $50.00
  correction is added to that week and the week's debit collects it.
  Both views then show the toll with $30.00 owing and the correction
  with $50.00 owing, where it should be the toll with $80.00. This came
  in with the fix for point 1.
- **Two payments ticked for the same taken-back charge, the second for
  more than was left on it.** What the second pays beyond the charge
  goes to the oldest charge in the business's view but stays on the
  taken-back money in the debit run's.

It also noted that the order of two ticked payments, and which of a
week's lines a tick stands for, are worked out from the time each line
was entered, which is exact only to the millisecond and is the time a
save began, not the time it finished.

**What these have in common, and the choice for Abhi.** The build
works out afresh, every time anything looks at a rental, how much of a
ticked payment goes to each ticked line. Each fix so far has made that
working-out cleverer, and each has left a new corner. The sounder
design is to write down, at the moment the payment is saved (under the
rental's lock, from the very list the business ticked), how much of it
went to each ticked line, and from then on simply read that. What a
payment paid then never shifts, the order of payments stops mattering,
the first and third cases above go away, the shared sums in
packages/core go back to exactly what is on main, and the second case
gets a small fix of its own. It changes one thing this plan said: the
new table would hold dollar amounts (how much of the payment went to
each line), where the plan said "no money is stored in it". The
business still only ticks; it never types an amount per charge (choice
5 is unchanged for them), and the database would refuse parts that add
up to more than the payment. Waiting for Abhi's answer before anything
is merged.

Not from this work, noted on the launch checklist: the Renters list
browser test fails if every web browser test is run in one go (its
Renter lands on a second page); CI runs three groups, where it passes.
One timing test of the debit run and "Pause" taking turns failed once
while the machine was busy with the checkers and passed every time
after.
