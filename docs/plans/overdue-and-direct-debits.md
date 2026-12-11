# Plan: Overdue that knows about direct debits

**Status: approved by Abhi and built 11 Dec 2026, on the branch (not yet
merged into main). No database update. See "As built" and "Review" at
the end.**
Fixes findings B-03 and B-05 of
docs/reviews/2026-12-money-review-B-ledger-invoices.md.

## In one minute

"Overdue" (the red line in Needs attention, the Overdue badge on a
Renter, "days late") is worked out from the ledger alone. It was built
before direct debits existed, and the two were never joined up. So
today:

- a week's rent that is simply **on its way** from the bank shows as
  overdue, every week, for every Renter on direct debit;
- a charge **booked for a later debit** (a split's later parts, a
  "debit on [date]" charge) shows as overdue before its debit day;
- a debit that **failed** is not flagged any sooner than anything else;
- after one failed week and one paid week, Overdue points at the
  **wrong week**, so it counts the days late a week short.

No money is taken wrongly by any of this today: Overdue is only shown to
the business. But slice 6 plans to email Renters and charge a late fee
from this same calculation, so it has to be right first.

This plan gives Overdue the same facts the debit run already uses, from
one shared place, so the two can never disagree.

## What goes wrong today, with numbers

Rent is $350.00 a week, grace days are 2 (the default).

1. **Money on its way (B-03).** Week starts Friday 4 Dec. The debit is
   asked for that night. The bank pays on Wednesday 9 Dec. From Monday
   7 Dec until Wednesday the dashboard says "$350.00 overdue · 3 days
   late", though nothing is wrong.
2. **Booked for later (found while writing this plan; same cause).** A
   $400.00 repair is split over 4 weekly debits of $100.00. Three days
   after it is added, the whole $400.00 shows as overdue, and what is
   left of it stays overdue for a month while it is paid exactly as
   agreed. The same
   happens for a few days to any charge set to "debit on [date]",
   because its notice (3 days or more) is longer than the grace days.
3. **A failed debit (B-03).** With grace days set to 7, a debit that the
   bank refuses on day 3 is not shown as overdue until day 8.
4. **The wrong week (B-05).** Week 1 (1 Mar): debited, the debit fails.
   Week 2 (8 Mar): debited and paid. Week 1 is the unpaid one. Overdue
   counts all money against the oldest charge, so it treats week 2's
   payment as paying week 1 and reports week 2 as unpaid: "2 days late"
   on 10 Mar, which is inside the grace days, so the missed week drops
   off the Overdue list altogether. The truth is 9 days late.

## The rule, after this plan

For each rental, each charge that is still owing is looked at in turn.

**Which charges are still owing** is decided the way the debit run
decides it (Abhi's decision of 10 Dec): money a direct debit collected
counts against the charges that debit was for; money paid by hand, and
other credits, count against the oldest charge first.

Of what is owing on a charge, some may be **not due yet**:

- **On its way:** a debit for it has been asked for and the bank has not
  answered yet.
- **Booked for a debit:** it is a one-off charge set to be debited (with
  the next weekly debit, on its own date, or split over weeks), the
  Renter has been emailed the notice, the debit day for that part has
  not passed, and the debit run would really take it (for example the
  Renter's direct debit is working and the rental's debits are not
  paused; the checks are the debit run's own, not a second list).

What is left is **late**. A charge with something late is overdue:

- **at once**, if a debit for it has failed (the grace days do not
  apply: the money was asked for and did not come);
- otherwise once more than the grace days have passed since its date,
  exactly as now.

The amount shown as overdue is the late part only. "Days late" still
counts from the oldest overdue charge's date. "Owing" (the balance) does
not change anywhere: this plan changes only what counts as overdue and
which charge counts as the unpaid one.

Three smaller cases, so they are not left to chance:

- **A debit the bank takes back later** (a dispute the Renter wins)
  makes its charge owing again. It follows the ordinary rule, which by
  then is nearly always "overdue now".
- **A booked debit whose day passed without it being taken** (debits
  paused, the Renter's direct debit cancelled) stops counting as booked,
  so the charge follows the ordinary rule.
- **A debit that fails on the charge's own day** (only our own failures
  can be that quick) is overdue with no days to count. The line reads
  "due today" instead of "0 days late". The "1 day / N days late"
  wording is written out in two places today (the Renter page's overview
  and its strip); it becomes one shared piece.

The four examples above, after the fix:

1. Not overdue from Monday to Wednesday. If the bank refuses it, it is
   overdue that day.
2. Never overdue while the instalments are taken as agreed. If the
   second $100.00 fails, $100.00 is overdue at once; the last $200.00 is
   still not due.
3. Overdue on day 3.
4. "Oldest due 1 Mar · 9 days late", $350.00.

## What gets built

**Part 1: one place that knows what is owing on each charge (B-05).**
The debit run's private way of reading "what each debit collected for
which charge" moves into one shared reader. The debit run, Overdue (the
dashboard and Needs attention), the Renters list's Overdue badge, the
Renter and business pages, and the rental page's "Owing since" all read
through it. There is then no second way to ask the question.

**Part 2: not due yet, and failed (B-03).** The shared reader also
gives, for each charge: what is on its way, what is booked for a debit
that is not due yet, and whether a debit for it has failed. "Booked" is
decided by the debit run's own notice rule and its own "can this rental
be debited" checks, not by a copy of them. The Overdue calculation
(`overdueOf` in packages/core) takes these and applies the rule above.

**Part 3: the slice 6 plan is corrected.** It says a failed debit
already becomes overdue at once ("slice 5 makes a failed debit overdue
… through `overdueOf`"). It will say that this plan built it, and carry
the two notes under "For slice 6" below.

No screen is added and no screen's layout changes (so no mockup). What
changes is which rentals appear as Overdue, their amounts and their days
late.

**Database:** no update is expected; everything needed is already
stored. The lists read these facts for the whole business in a fixed
number of reads, never one per rental. If the build shows a list needs
an index to stay quick, that is a database update, and I will stop and
ask first. The existing launch-checklist item about Overdue's speed for
a very large business still stands.

**Tenancy:** the shared reader takes the business from the signed-in
session, like every other read, with the database's own row rules
behind it.

## Choices I have made (say if you disagree)

1. **Money on its way is never overdue, even a second try.** When slice
   6 adds the automatic retry, a retry on its way takes the charge off
   the Overdue list until the bank answers; if it fails again the charge
   is back at once. Tradeoff: the red line disappears for the few days a
   retry is clearing, although that money is already late. The other way
   round (stay red until paid) would have the business chasing a Renter
   whose payment is already in the bank's hands.
2. **A failed debit of any kind counts, including our own failures**
   (a debit we never managed to send, or one closed when Stripe was
   disconnected). For the business the answer is the same: the money is
   not coming by itself. Tradeoff: the Overdue line does not say whose
   fault it was; the rental's Payments card already does.
3. **Days late counts from the charge's own date, not from its debit
   day.** A "debit on 15 Nov" charge dated 10 Nov whose debit fails
   reads as late since 10 Nov. Tradeoff: a few days more than strictly
   fair for one-off charges; rent, which is what a late fee will count,
   is exact. Giving every part of every charge its own due day would be
   a much larger change for little gain.
4. **A charge booked for a debit whose invoice email never went is
   treated as an ordinary charge** (overdue after the grace days). It
   cannot be debited until the Renter is told, so it does need the
   business's attention. The nightly run keeps trying to email it, and
   once it goes the charge counts as booked.
5. **Nothing new is shown on the Overdue line.** I considered adding
   "$X on its way" beside it. The rental's Money tab already says "Debit
   of $X pending since …", and the dashboard line stays short.

## Tests

Every one fails today and passes after.

- **Pure logic** (`packages/core/src/overdue.test.ts`): a charge three
  days old with a debit on its way is not overdue; the same charge with
  a failed debit, one day old, is overdue; part on its way and part
  late shows only the late part; a split with one part failed and the
  rest booked; the two-week example (oldest due 1 Mar, 9 days late);
  money paid by hand after a failed debit clears it; nothing changes
  for a Renter with no direct debit (the existing tests keep passing
  untouched); a debit the bank took back; a failure on the charge's own
  day ("due today").
- **Against the database** (`apps/web/test/overdue.test.ts`): the
  dashboard list leaves out a rental whose only owing charge has a debit
  on its way, and lists it the day that debit fails; a split charge is
  not listed while its parts are taken on time; a booked charge on a
  rental whose debits are paused is listed after the grace days; the
  Renters list badge and the Renter page agree with the dashboard for
  the same rental; another business's debits never change this
  business's answer.
- **The debit run is unchanged:** its existing tests (weekly debits,
  one-off notices, debit room) pass without edits to what they expect,
  which proves moving its reader did not change what it debits.
- **In a browser** (`apps/web/e2e/overdue.e2e.ts`): Needs attention does
  not list a rental whose debit is pending, using the Stripe stand-in
  the weekly-debit browser tests already use.

## Review, and what else gets updated

- Reviewed as money: a separate reviewer, then every finding checked by
  two independent checkers; each bug found gets a test.
- docs/design/06-money.md: the Overdue rule, in the words above.
- docs/plans/phase-4-slice-6.md and docs/plans/look-slice-2-overdue.md:
  corrected to point here.
- Test checklist: the Overdue rows (Needs attention, the kind filter,
  the grace-days setting, the Renters list badge, the Renter and
  business pages) updated and set back to "Not tested"; new rows for
  "debit on its way is not overdue", "failed debit is overdue at once"
  and "a split is not overdue while paid as agreed".
- docs/launch-checklist.md: B-03 and B-05 ticked; the slice 6 notes
  below added.
- docs/legal-notes.md, docs/progress.md.

## Legal side

- **Consumer law (misleading conduct).** Today Overdue is shown to the
  business only, so nothing misleading reaches a Renter. This fix is
  what makes it safe for slice 6 to tell a Renter "your payment is
  overdue" or charge a late fee: neither may happen while the Renter's
  debit is on its way or before a booked debit's day.
- **Privacy.** Nothing new is collected, shown or sent. The business
  sees the same people and amounts it could already see, on fewer or
  different lines.
- **Stripe's terms.** Nothing is sent to Stripe and no debit changes.
  How many days a bank debit takes to be paid or refused is Stripe's to
  say; their pages could not be opened from the cloud session, so "a few
  days" above is **unverified**. The fix does not depend on the number:
  it reads each debit's own state.

## For slice 6 (notes this plan leaves behind)

- A late fee, and any "your debit failed" message to a Renter, must use
  only failures that came from the Renter's bank, not our own (a debit
  never sent, a Stripe disconnect). This plan's Overdue list, shown to
  the business, counts both.
- The arrears list's age bands (1 to 7 days and so on) must read the
  same shared reader, so "how long" matches Overdue.

## Not in this plan

- **Limiting a charge's date (B-04):** still Abhi's decision
  (recommended: not in the future, not before the rental began). A
  charge dated years back is still "overdue" by years the moment it is
  saved.
- **Telling anyone about a failed debit, the retry, the late fee, the
  arrears list:** slice 6.
- **The one-off charge notice run's "one stuck rental stops the rest"
  fault** (found 11 Dec): on the launch checklist.

## As built (11 Dec 2026)

Built as planned. What differs from the plan, or was decided while
building:

- **Where things live.** The shared reader is
  `apps/web/src/lib/debits/debit-facts.ts` (what each debit did to each
  charge) with `debit-standing.ts` beside it (each rental's lines plus
  "on its way", "booked" and "failed"). The rules for "is this rental
  open for a debit" moved into packages/core
  (`isRentalOpenForDebit`, `canPlanBeDebited`, `plannedPartsLeft`), and
  the debit run, the notice run and Overdue all call them. The Overdue
  calculation is `overdueOf` and `lateCharges` in
  `packages/core/src/overdue.ts`; its debit facts are a required
  argument, so no caller can leave them out by accident.
- **The database tests are in a new file**,
  `apps/web/test/overdue-debits.test.ts` (the plan said
  `overdue.test.ts`, which keeps its existing tests untouched). The
  existing pure-logic tests each gained a "no debits" argument; what
  they expect did not change.
- **A failed rent debit covers the whole week.** A correction added to
  a week after its debit failed is overdue at once with the week, not
  after its own grace days: the debit run treats the week and its
  corrections as one charge, so Overdue does too.
- **"Booked" is only believed when the debit would really go.** A
  charge booked for a debit counts as not due only while the notice the
  Renter was emailed still covers it, the business can make debits (not
  suspended, Stripe connected), the rental is open for that kind of
  debit and not paused, and the Renter's direct debit still works. Each
  check is the debit run's own.
- **"Owing since" for a Renter with several rentals** is the earliest
  owing day across their rentals, each worked out by its own debits, and
  shows only when the Renter owes overall (as before).
- **A part left out of a debit as under Stripe's 50 cents** is aged as
  an ordinary unpaid charge. On the launch checklist to decide with
  slice 6.
- **Wording.** "due today", "1 day late", "9 days late" now come from
  one place for the dashboard, the Renter page and the badge (the badge
  keeps its shorter "Overdue · 9 days").
- **No index was needed**, so no database update. The lists read the
  business's debit parts and plans in a fixed number of reads. The
  launch-checklist item to measure Overdue's speed for a very large
  business now names these reads too.
- **Money on its way is set aside before money paid by hand** (from the
  review). A debit at the bank is kept for its own charge first, as it
  will stand once it clears, so a charge the Renter paid by hand
  meanwhile is not called late. Money only booked for a later debit is
  counted after hand money, because the debit run takes less for a
  charge hand money has already paid down.
- **A debit the bank takes back** (the plan's first "smaller case") is
  built as the plan says, for a dispute: the charges it paid are owing
  again from their own dates, for Overdue and "Owing since". The debit
  run's own reading is left as it was, so what it debits next does not
  change. A refund the business makes in Stripe is owed from the day of
  the refund (the ordinary rule for money handed back).
- **Found beside the work, not fixed** (docs/launch-checklist.md, under
  "Money review B"): a one-off charge's own debit does not re-check the
  rental's status at the moment it is put together (it is checked before
  and again before sending, so no money moves); the browser tests'
  older debit helper records debits without their per-charge parts; "the
  next part of a split" is still worked out in two places.

## Review (11 Dec 2026)

Reviewed as money: a separate reviewer read the whole change, then two
independent checkers each re-worked every finding by hand. All seven
findings were confirmed by both; none was High. The moved debit-run code
was compared line by line with what it replaced and found to behave the
same, and the tenancy of every new read was checked.

Fixed, each with tests that fail without the fix:

1. **A charge paid by hand while a debit was on its way could show as
   overdue** (Medium). $350.00 rent at the bank, a $200.00 invoice paid
   by transfer: the transfer was counted against the rent, and the
   invoice was called late until the debit cleared. Money on its way is
   now set aside for its own charge first.
2. **Money the bank took back was given fresh grace days and counted
   from the wrong day** (Medium; against this plan). The app records a
   lost dispute as a new line dated that day, so the week showed as
   owing only from then. It is now owing again from its own date. The
   earlier test had modelled a shape the app never writes; it is
   replaced, and the real path is tested against the database.
3. **A debit clearing between two of the reads could show its charge as
   overdue for one page load** (Low). It now counts as still on its way
   for that answer.
4. **An export of every Renter named every rental in each read** (Low;
   it would fail only past about 65,000 rentals). Past 1,000 rentals the
   whole business is read instead.

A second reviewer then read the four fixes. The reviewer compared the
debit run's readings with the version before and found them unchanged
(20,000 made-up cases gave identical results), traced every order in
which a debit can settle between the reads, and found one more fault,
which a new database test reproduces and which is fixed:

5. **After a lost dispute on one part of a split, with some of the
   charge paid by hand, the parts still booked could cover money the
   debit run would not take** (Medium, introduced by fix 2), hiding a
   shortfall until the split ended. A booked debit now counts for no
   more than the debit run itself will take for that charge
   (`chargeRoomOf`, shared with the run).

Not fixed, on docs/launch-checklist.md under "Money review B":

- **For Abhi to decide before slice 6:** money paid by hand always pays
  the oldest charge first, even one being paid off by booked debits, so
  a new invoice paid in cash while an older split is running can show
  as overdue (the split's later debits take that much less).
- "A debit failed" is kept per charge, not per dollar (Low): in two
  corner cases more is shown as overdue at once than strictly failed.
  Slice 6 needs failure per part anyway.
- Anything that acts on Overdue (slice 6's emails and late fee) must
  decide under the rental's lock, not on the screens' unlocked read.
- The debit run's own reading of a lost dispute, and a refund the
  business makes in Stripe: to confirm with slice 6.
- One older fault found in passing (a debit not yet sent can be dropped
  when cash arrives for a different charge), and two places that read
  more than they need.
