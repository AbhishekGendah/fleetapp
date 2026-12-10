# Plan: money fixes before slice 6

**Status: approved by Abhi, 10 Dec 2026 ("Do everything you recommend"):
the plan, the five choices in the table, and question 1 (oldest charge
first). All four parts built, reviewed, merged into main and live on the
dev site, 10 Dec 2026.** Written 10 Dec 2026 from
docs/reviews/2026-12-money-review-A-stripe-debits.md.

## In one minute

The money review found four things that slice 6 (failed payments and
arrears) would be built on top of, so they are fixed first:

1. A debit can take money for a charge it was never meant to collect
   (finding A-05).
2. A debit Stripe did not answer is never asked for again (A-01).
3. The nightly run can be cut off or missed with nobody told (A-02).
4. Debits on their way when a Stripe account is disconnected are frozen
   for ever (known leftover W5).

Four parts, built and reviewed one at a time. Two new database tables and
two new scheduled jobs. Two screens gain a line of wording. No new
service, no new setting for you to fill in.

## Decided

- **Abhi, 10 Dec 2026:** a weekly debit only ever collects what it says it
  is for: that week's rent, plus charges the Renter was given notice of.

## A correction to what I told you

In the review I said that under this rule, a Renter who owes $500 for old
damage and pays this week's $350 rent by transfer would **not** be
debited. That was wrong as I described it. The ledger has always counted
every payment against the **oldest** unpaid charge first. So that
transfer pays down the old damage, the week's rent is still unpaid by the
books, and the debit for the rent still goes. The debit is still "for
what it says": the books show that week's rent as owing.

What the rule does change is finding A-05: a charge added **after** the
week's rent fell due can no longer be collected by that week's debit.

This leaves one real choice for you (question 1 below).

## Part 1: a debit only collects what it is for

Fixes A-05. Closes leftovers W2 and N14, and half of N3 and N6.

**Today.** The run asks "how much is owing on this rental?" and takes up
to the week's rent of it, whatever it is owing for. A week that needed no
debit is looked at again every night for 7 days.

**After.**

- Each part of a debit (the week's rent, a one-off charge, one part of a
  split) is measured against what is still owing **on that charge**, less
  any debit for it already on its way. The ledger already works out which
  charges are paid, oldest first; the debit run will use the same sum the
  overdue list and statements use.
- The debit is the total of its parts. Under 50c in total, nothing is
  sent (as now). As a second ceiling it still never exceeds everything
  owing on the rental less everything on its way; if that ceiling bites,
  the newest parts are cut first.
- Each part is recorded at the amount actually asked for, so a debit's
  breakdown always adds up to the debit.
- **A part is dealt with once.** When a part's turn comes and nothing is
  owing on it (or under 50c), that is recorded as "skipped: already paid"
  and it is never looked at again. Today nothing is recorded, which is
  what leaves the door open.
- "Debit on [date]" charges follow the same two rules.
- The "covered" wording on screens and in notice emails uses the same
  per-charge sum, so the screen, the email and the run always agree.

**Example, fixed.** Renter $350 in credit. Monday: rent charged, nothing
owing on it, the week is recorded as skipped. Wednesday: $200 cleaning
charge, invoice only. Wednesday night: the week is closed; nothing is
debited. The $200 waits to be paid by hand, as the invoice said.

**Database (needs your approval).** One new table, "debit part skips":
the business, the rental, the charge, which part, why (already paid, or
too small) and when. One row per part, never changed or deleted, the
business's own rows only (the same protections as the other money
tables), and a rule that a part cannot be both skipped and in a debit.
Each skip is written to the activity log as the system. A plan cannot be
changed once a part is skipped, the same as once a part is debited.

**Tests.** The three that would have caught A-05 (a later invoice-only
charge; a later "Debit on [date]" charge before its date; a charge
backdated to before the week). A debit smaller than its parts records
the smaller parts. A split moves on to the next part after one is
skipped. Business A cannot read business B's skips. The existing 184
tests still pass, with the cap tests updated to the new rule.

**As built (10 Dec 2026), where it differs from the above.**

- No new table. A part left out is a row in the existing debit parts
  table with no debit, nothing taken and why (already paid, or under
  50c). Every count of a charge's parts already reads that table, so one
  rule covers "in a debit" and "left out", and the database already
  refuses a second row for the same part.
- **Whose money pays what.** The independent review of the first build
  found that counting everything oldest-first made the rest of a split
  read as "paid" by another debit's money. As built: money a debit
  collected counts against the charges that debit named; a rent week's own
  corrections count against that week; money paid by hand and other
  credits still pay the oldest charge first (your answer to question 1).
- **Money on its way never shortens or closes a part.** If a debit still
  at the bank (which may yet bounce) would cut a part, the part waits
  whole and is looked at again the next night: debited in full if that
  money bounces, or for what is left once it arrives. The first build
  took the part short and closed it, so the rest could never be debited;
  the review of parts 1 and 2 found it and two separate checkers
  confirmed it. Parts are taken in order (the week's rent first, then
  the oldest charge); once one has to wait, those after it wait too.
- What a won dispute gives back counts against that dispute, not against
  the oldest charge (same review).
- A week's debit that takes no rent (the rent was already paid) is
  described on the Renter's bank statement as charges, not rent, and on
  the rental's Payments card as "one-off charges only".
- The rental's Payments card lists each part that was not debited, with
  why (a rent week reads "Rent · week from …").
- A week that was closed as paid stays closed even if that payment is
  later reversed: the rent then shows as owing for the business to
  collect another way.

## Part 2: a debit Stripe did not answer is asked again

Fixes A-01. Closes W6 and W12.

**Today.** "Ask again" needs a second try within 23 hours; the run is
every 24, so it never happens.

**After.**

- A new **hourly follow-up job**. It only visits businesses that have a
  debit saved but not answered, so most hours it does nothing. Between 15
  minutes and 23 hours old it asks Stripe again with the same key, which
  can never make a second debit. That gives about 22 tries instead of
  none.
- Before asking again it re-checks everything the first ask checked: the
  business is not suspended, Stripe is ready, the rental is not paused,
  the car is still out (or the rental still open, for a one-off), and the
  same direct debit is still working (W12). If any fails it only looks
  the debit up at Stripe, as now.
- After 23 hours it looks the debit up and, if Stripe has none, marks it
  "not sent", as now. **It is still not retried automatically in this
  slice.** Retrying needs a database rule for "second attempt" that
  slice 6 also needs for bounced debits (leftover W3). It is designed
  once, in slice 6's plan. What changes now is that AGS is told (part 3).
- One debit that cannot be read from Stripe no longer stops the rest of
  that business's night (W6).
- Calls to Stripe from scheduled jobs get their own short limits (20
  seconds, one retry) instead of the library's 80 seconds and two
  retries.

**Tests.** Lose Stripe's answer at 18:00; the follow-up an hour later
asks again and the debit goes through, once. The job stopping between
saving and asking: the same. A rental paused, a car returned or a direct
debit cancelled in between: looked up, not asked again. A read that
fails: the others still run and the run reports it.

**As built (10 Dec 2026), where it differs from the above.**

- **Six times a day, not hourly.** The dev site's Vercel plan runs a
  scheduled job once a day at most, so the follow-up is listed six times,
  each once a day: 1.5, 2.5, 4.5, 7.5, 13.5 and 19.5 hours after the
  nightly debit run. All six land inside the 23 hours, even started an
  hour late (a test checks the list). Hourly is a one-line change once
  the site is on a plan that allows it (docs/launch-checklist.md).
- **Before asking again it also checks the money is still owing.** If
  the charge was reversed or paid another way since the first ask, Stripe
  is not asked; the debit is looked up and ends as "not sent" (found by
  the review; without it a reversed charge could still be debited).
- **A short-lived block does not end the debit.** If only the business
  cannot debit for now (suspended, Stripe not ready), the debit is looked
  up and kept for a later follow-up; it is marked "not sent" at 23 hours
  as before. A paused rental, a returned car or a cancelled direct debit
  still ends it at once.
- One new small database function lists the businesses with a debit not
  answered (IDs only): migration 0066.

**To check when building.** Vercel's page on scheduled jobs could not be
opened from this session. An hourly job needs a plan that allows it. If
ours does not, the follow-up runs every few hours instead; the design is
the same.

## Part 3: the run tells someone when something did not work

Fixes A-02. Closes W10, W11 and N1.

**After.**

- The run checks its clock **between rentals**, not only between
  businesses, and stops cleanly. A business it could not finish is
  written down, and the hourly follow-up job finishes it. Nothing is done
  twice (the same rules as today).
- **Every scheduled run is recorded**: which job, when it started, when
  it finished, how many it did and what went wrong. A new small **daily
  check** emails AGS when a run from the last day has no finish, or never
  started.
- These now count as problems and go in the alert email, by our own IDs
  only: a debit with no answer by the end of the run, a debit marked "not
  sent", a debit that could not be read, a debit found at Stripe that
  does not match ours (W10), a refused debit Stripe later says succeeded
  (W11, today a log line only), and a one-off part the database refused
  (N1).

**Database (needs your approval).** One new table, "job runs": job name,
start, finish, counts and the IDs of businesses not finished. No personal
information. It belongs to the platform, not to a business; the web app
can only add a run and finish its own, through two narrow database
functions.

**At launch, not in this slice.** A check that lives inside the app
cannot notice the whole host being down. An outside "heartbeat" monitor
(the run pings it; it emails if the ping stops) covers that. It is one
more service to choose, so it goes on the launch list with the other
production monitoring. It would be sent no personal information.

**Tests.** A first Stripe call that uses up the budget: the second rental
is not started and the business is reported as not finished. A run record
with no finish makes the check send the alert. Each new kind of problem
appears in the alert.

**As built (10 Dec 2026), where it differs from the above.**

- **The table and its three functions** (migration 0067). "Job runs"
  holds the job's name, start, finish, counts and the IDs of businesses
  not finished. The web app cannot read or write the table itself, only
  through three database functions: start a run, finish a run, and list
  the runs since a time (for the daily check). A run can never be changed
  after it is finished, or deleted. There is no clean-up of old rows yet
  (a few rows a day; docs/launch-checklist.md).
- **The daily check** runs at 21:00 UTC (5am Perth) and looks back over
  the last day: for each scheduled job it expects at least one run that
  started and finished. A run with no finish, or a job with no run,
  emails AGS.
- **What the follow-up finishes.** A business the nightly run did not
  reach, or stopped part-way through, is finished by the next follow-up.
  A business whose run *broke* (an error) is not tried again that day; it
  is in the alert email, and the next night's run does it.
- **Two kinds of alert.** Problems found during a nightly run go in that
  run's one alert email. A problem found when Stripe sends a message
  (a refused debit that Stripe later says was paid, W11) is emailed to
  AGS at once. Both carry our own IDs only.
- **W11 is an alert only.** The money is still recorded by hand by the
  business; the app does not put it on the ledger by itself.
- **A debit found at Stripe that does not match ours (W10)** now ends as
  failed with the words "Needs checking in Stripe: it does not match our
  record", instead of waiting for ever.
- The file clean-up job's run is recorded too. It still sends no email
  of its own when one of its steps fails, but such a run is now left
  "not finished", so the next morning's check tells AGS.

**Review of part 3 (10 Dec 2026).** Read by a separate reviewer, each
finding then checked by two independent checkers. No way found to debit
twice or to lose a debit for good; every finding was "a night late, with
an alert". Fixed, each with a test:

- **A run that broke was written down as "finished, nothing left".** The
  follow-up then believed there was nothing to finish. Now a run with a
  part that stopped on an error is left "not finished": the follow-up
  looks at every business with debits due, and the daily check reports
  it.
- **The daily check could miss a job that never started** when
  yesterday's run had started a moment late (it looked back 26 hours).
  It now looks back 20 hours for "did it start today", and a test reads
  the real schedule to keep the two in step.
- **A business that both failed in part and ran out of time** was not
  handed to the follow-up. It now is.
- **The follow-up needed the run records to do anything.** If they cannot
  be read it now looks at every business instead of none.
- **A follow-up that started within 10 minutes of a nightly run later
  cut off** hid that cut-off. Only a run that started after the 10
  minutes now counts as having dealt with it.
- **A run whose start could not be written down** lost what it left. The
  start is now written with the finish.
- **With payments switched off, the check said "the debit run has not
  started" every day.** The debit run and the follow-up now write down a
  run that had nothing to do. The follow-up is also now expected at least
  once a day.
- Left as it is on purpose: the alert email is sent before the run is
  written down as finished (a run cut off while emailing then reads as
  unfinished and is looked at again; the other order could lose the
  alert). An unfinished run near the edge of the check's look-back may be
  reported two days running, never missed.

## Part 4: a disconnected Stripe account

Fixes W5. Closes W8.

**Today.** Every debit of that business still "Waiting for the bank"
stays that way for ever. We can no longer ask Stripe about it.

**After.**

- When an account is disconnected, each of its debits still waiting is
  closed as **"Failed: Stripe was disconnected before we heard back"**.
  This is our reason, not the Renter's, like "not sent": slice 6 will
  never email a Renter or add a fee for it.
- Settings → Payments, which already says the account is disconnected,
  also lists those debits: "These were on their way when Stripe was
  disconnected. Check each in your Stripe account. If it was paid, record
  it as a payment on the rental." Each links to its rental.
- AGS gets the alert email (counts and IDs only).
- Done one rental at a time, each locked first, straight after the
  disconnect is recorded and again by the follow-up job, so one missed
  the first time is caught.
- The debit run also skips an archived business (W8).

**Why "failed" and not "waiting".** We will never hear how it ended. A
clear "check this" with a way to record the payment is honest. "Waiting"
for ever is not, and it would count against that rental's later debits
for ever.

**Screens.** Settings → Payments and the rental's Payments card each gain
wording, in the agreed look, with browser, keyboard, phone-width and
accessibility tests, and their rows in the test checklist when built.

**Not in this part.** Leftover W14 (an account removed in Stripe sends no
message at all, so we never learn it is gone). It needs one sandbox check
first: what Stripe answers when we read a removed account. Then "several
failed reads in a row means disconnected" reuses this part.

**As built (10 Dec 2026), where it differs from the above.**

- **One more small database update than the plan named** (migration
  0068). It adds no table and no column, only two look-up functions: one
  lists the businesses that have a waiting debit on a disconnected
  account (IDs only, for the follow-up job), and the "who has debits
  due" function now leaves out an archived business for new debits.
- **An archived business** gets no new debit, but a debit already on its
  way is still followed to its end.
- **The Settings → Payments list is called "Debits to check"** and shows
  the newest 50. Each shows the car, the Renter, the amount, what it was
  for and when it was asked for, with a "Check in Stripe" label, and
  opens the rental's Money tab. **An item cannot be ticked off yet**: it
  stays listed after the business has checked it. A "Checked" tick is on
  the launch list (it fits slice 6, which builds the screens for failed
  debits).
- **The rental's Payments card** shows such a debit as failed with:
  "Stripe was disconnected before we heard back. Check it in your Stripe
  account; if it was paid, record it as a payment".
- **AGS is emailed** once per debit closed, at once when it happens from
  Stripe's message, or in the follow-up's alert.
- If closing one debit fails, the others are still closed and the next
  follow-up tries the one left.

**Review of part 4 (10 Dec 2026).** Read by a separate reviewer, each
finding then checked by two independent checkers. Nothing High or Medium
in what was built; the close-out touches only the debit and the log, is
done once, and never the ledger. Fixed, each with a test:

- **A debit reserved in the moment Stripe was disconnected** was later
  listed as one "to check in Stripe", where it never existed. Now the run
  stops making debits for a business as soon as it is disconnected,
  suspended or archived part-way through, and one already reserved but
  never sent is marked "not sent".
- **Every "Debit on [date]" debit read "One-off debit · one-off charges
  only"** on the rental's Payments card (from part 1's review fix). The
  extra words now show only on a week's debit that took no rent.
- **"Debits to check"** now says "Showing the newest 50 of N" only when
  there are more than it shows.
- **The notice run** (the email that tells a Renter a one-off charge will
  be debited) now also stops for an archived business, by the same one
  rule the debit run uses.
- Four tests that proved less than they said were tightened.

Found and written down, not fixed here (docs/launch-checklist.md):

- **A bond being paid by bank debit when Stripe is disconnected** has the
  same problem this part fixed for debits, and is worse: it stays "on its
  way" for ever and the business cannot record the bond by hand. It was
  there before this slice. It needs its own short plan (bond wording, one
  more database look-up), so it is for your approval.
- **Stripe's "paid" news landing in the same second as the disconnect**:
  the debit is closed as "to check" and AGS is emailed, but the money is
  not put on the ledger by itself. Same rule as W11 (alert only).

## Choices I have made (say if you disagree)

Under your standing instruction of 8 Nov these are the obvious ones:

| Choice | Chosen | The tradeoff |
| --- | --- | --- |
| A week skipped as already paid stays closed, even if that payment is later reversed | Closed for good | A payment recorded by mistake and then reversed leaves that week to be collected by hand. The other way reopens the door A-05 came through |
| How often to ask Stripe again | Every hour | One more scheduled job, which does nothing most hours |
| Automatic retry of a "not sent" debit | Not in this slice; with slice 6 | Until slice 6, a debit Stripe never answered for a whole day is collected by hand, but AGS is now told the same night |
| A disconnected account's waiting debits | Closed as failed, with a to-do for the business | A debit the bank does pay shows as failed until the business records it |
| Noticing a run that never started | Inside the app now; an outside monitor at launch | Until launch, a full host outage would not be noticed by the app itself |

## Question 1 (answered 10 Dec 2026: oldest charge first)

**When a Renter with an older unpaid charge pays by hand, what does that
payment count against?**

- **Oldest charge first (recommended).** This is how the ledger, the
  statements and the overdue list already work. One rule everywhere.
- **This week's rent first.** The Renter's transfer "for rent" stops the
  rent debit.

Tradeoff: with oldest first, a Renter who owes for old damage and pays
"this week's rent" by transfer is still debited the rent, because their
transfer went to the older debt. With rent first, the ledger would have
to count payments one way for debits and another way for statements and
overdue, or change everywhere, which is a much bigger change to money
that is already live and belongs in the ledger review (Package B).

## What this needs from the sandbox

None of it blocks approving the plan. Before part 2 is called done:
that Stripe's message can be matched to our debit by our own ID (W9), and
what Stripe answers to the same key sent twice at once. Before part 4:
what Stripe sends, if anything, when an account with debits on their way
is disconnected.

## What is not in this slice

- Retrying failed or "not sent" debits, late fees, failure emails,
  arrears: slice 6.
- The six Low findings (A-03, A-04, A-06 to A-09) and A-10: on the launch
  list, a separate small slice.
- Leftover W14 (above), W1 and W4 (sandbox first), and the one-off notice
  leftovers not named above.

## How it will be built

- Order: part 1, then 2, 3, 4. Each is its own set of small commits.
- Each part gets the deep review the rulebook asks for on money: every
  finding checked by two independent checkers, and every bug fixed gets a
  test.
- Two migrations (the two tables; the changed "who has debits due"
  database function and a new one for the follow-up job). No migration
  already applied is edited. **As built: four** (0065 the debit parts,
  0066 the follow-up's look-up, 0067 job runs, 0068 the disconnected
  look-up and the archived rule). None is applied anywhere until the
  branch is merged into main.
- No new dependency. No new environment variable. Two new entries in
  apps/web/vercel.json (the hourly follow-up and the daily check).
- My own review of this plan before showing it: tenancy (the new
  business table has forced row-level security and an isolation test; the
  platform table is reached only through narrow functions); lock order
  (the rental first, always, one rental per step); doing it twice (a skip
  and a close-out can each happen once only; asking again reuses the same
  key and never runs after 23 hours); money (a debit can never be more
  than is owing on its own parts, or on the rental overall); rule 19
  (every new change is logged as the system); rule 7 (alerts carry IDs
  only).

## Legal side

- Part 1 removes a debit that would have gone against what the Renter's
  invoice said (docs/legal-notes.md, money review A).
- Parts 2 to 4 make the business's records match what really happened at
  the bank more often, and tell someone when they may not.
- **For the lawyer (Package C):** the rental contract or the statement
  should say in plain words that a payment is counted against the oldest
  unpaid charge first, since that decides whether a rent debit still goes.
- Nothing new is sent to Stripe or anywhere else.
