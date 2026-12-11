# Plan: Overdue that knows about direct debits

**Status: written 11 Dec 2026, waiting for Abhi's approval. Nothing is
built. No database update is expected.**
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
