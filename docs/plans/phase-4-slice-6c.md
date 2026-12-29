# Phase 4 slice 6, step 6c: the second try (detailed plan)

Status: **approved by Abhi 19 Dec 2026. Part 1 is on main and the dev
site since 29 Dec 2026 ("What part 1 built" below; migration 0075 has
run on the dev database and is never edited again); parts 2 and 3 are
next.**

The outline of this step is already approved (docs/plans/phase-4-slice-6.md,
"6c. The second try", 13 Dec 2026). This is that outline checked against
the code as steps 6a and 6b really built it, with the gaps filled. Where
it differs from the outline, it says so under "Changed from the outline".

Evidence: docs/reviews/2026-12-slice-6-stress-test.md (C3 "What a second
try costs", C4 cases R1 to R20, C7 the holiday calendar). Rules 1 to 3, 7,
9, 11, 14, 19, 20 and 28 to 34 apply.

## One-minute summary

Today, when a Renter's bank does not pay a debit, the app tells people and
then does nothing more. After this step:

1. **One automatic second try.** If the bank gave no reason (Stripe's
   `refer_to_customer`, often "not enough money"), the app books one more
   try a few working days later (default 3) and tells everyone the day. It
   takes only what is still owing for those charges, never more than the
   first debit asked for.
2. **One re-send of a debit that never left us.** A debit that never
   reached Stripe ("Not sent to Stripe") is sent once more, the night
   after that is certain. It never counts against the Renter.
3. **Two unpaid in a row stops the automatic debits.** When the two most
   recent debits on a Renter's direct debit both came back unpaid from the
   bank, automatic debits stop on that Renter's rentals until the business
   turns them back on.
4. **One email per Renter**, not one per car, when several cars' debits
   fail together.

## Decisions

Asked one at a time in chat on 19 Dec 2026; both are answered.

1. **Two in a row is counted per direct debit, not per rental.** A Renter
   has one direct debit for all their cars, and Stripe's "three unpaid in
   a row and we may cancel it" counts per direct debit. Tradeoff: a
   business Renter whose 5 cars bounce on one night gets no automatic
   second tries; in return there are not 5 more likely failures at A$2.50
   each and the direct debit survives. A Renter with one car sees no
   difference. **Decided by Abhi 19 Dec 2026: per direct debit.** (This
   replaces "that rental's" in decision 2 of 13 Dec.)
2. **One email per Renter listing every car**, instead of one per rental.
   It counts as one email toward each listed car's limit (3 in 7 days, 10
   in 30). **Decided by Abhi 19 Dec 2026: one per Renter.**

## The second try

**Booked with the failure.** In the same database step that records a
failure (the rental locked, where the notices are written today), a row
is written in a new table, `debit_retries`: which failed debit, the kind
(second try or re-send), the day, and what became of it. One per failed
debit and kind, by a unique rule, so Stripe's message arriving twice
books nothing more.

**Which failures.** Only where the "whose failure" table says a second
try may follow (today one code, `refer_to_customer`), only on a weekly or
one-off debit the app itself made, and only when the rental's own setting
is not 0. Never after a second try (so there is never a third), never a
bond payment, never a debit the business asks for with step 6d's button.

**The day.** The day the failure was recorded, on the business's
calendar, plus the rental's working days (Monday to Friday; no holiday
calendar, as approved). Counted with date-fns, already in the project.
Shown everywhere as "on or after".

**Made by the nightly run** on the first night on or after that day,
before that rental's ordinary debits, with the rental locked:

- Each part of the failed debit (the week's rent, each one-off charge) is
  sized afresh by the same shared rule every debit uses: no more than is
  still owing on that charge, and no more in all than the rental owes
  less what is already on its way.
- **Never more than the failed debit asked for that part.** If a $50
  correction was added to the week after the failure, the second try
  still takes at most the $350 the Renter was told about.
- A Renter who paid $100 cash for that week is debited $250. Paid in
  full, or under Stripe's 50c: no debit, and the row says "nothing
  owing".
- It is a new debit of its own at Stripe, with its own reference. The old
  one is never sent again. It uses the Renter's working direct debit that
  night.
- Stripe is asked after the database step, as for every debit. If the
  answer is lost, the follow-up job asks again as the same request, as it
  does today.

**When it is not made that night.**

| That night | What happens |
| --- | --- |
| The business is suspended, archived or not ready for Stripe payments | Waits. Looked at again each night |
| The rental's automatic debits are paused or stopped | Waits |
| Money already on its way covers it for now | Waits |
| The rental is closed or cancelled | Waits (it cannot clear, so it lapses) |
| 7 days after its day, still not made | **Lapsed**, with the reason. The money shows as not being collected |
| The Renter has no working direct debit | **Stopped** at once. The business is told to ask for a new one |
| The failed debit is no longer failed (Stripe had it after all) | **Stopped** |

A second try is exempt from "only weeks begun in the last 7 days", and a
rental that is back (not closed) is still visited while it has one
booked. A lapse is also worked out by the screens themselves, so a
business that is suspended never reads "We'll try again" about a day
long past.

**A one-off charge's part needs its own notice.** The Renter's failure
email states the second try's day. When that email goes, the time is
recorded on the second try's row. A one-off charge is included in the
second try only if that email went at least the rental's one-off notice
days (never under 3) before the day. Otherwise the second try takes the
rent only, and the business is told the charge was left to collect
another way. The database checks this itself, as it checks first tries.
A second try is not made until the Renter's email about the failure has
gone (Abhi, 29 Dec 2026; before that the plan said a rent week did not
wait): see "The second try waits for the Renter's email" below.

**If the second try fails:** no more automatic tries. The business is
told it was the second try; the Renter is told there will be no further
try and how to pay.

## The re-send

A debit marked "Not sent to Stripe" becomes final only once Stripe was
never asked, or a late look-up finds nothing (built in 6a). At that
moment a re-send is booked for that night. It is made only while a first
try could still be made: the rent week began in the last 7 days, and each
one-off charge is still inside the notice the Renter was emailed. Sized
afresh, so a debit dropped unsent because part of it had been paid by
hand now takes what is left. One per part for good. It is ours, so the
Renter is not emailed and it never counts toward two in a row.

## Two unpaid in a row

**The rule.** Look at the debits made on the Renter's current direct
debit that the bank has answered (cleared, or reported unpaid by the
bank), newest first. If the newest two were both unpaid, automatic
debits stop. Debits that never reached the bank (not sent, refused over
the business's Stripe limit, cut off by a disconnect) are skipped: they
neither make a run of two nor break one.

**When it is applied.**

- In the same step that records the second failure, for the rental whose
  debit failed.
- Straight after, for that Renter's other rentals, each under its own
  lock.
- Again by the nightly run before it makes any debit for a rental, so if
  the step above was interrupted nothing is debited in between.

**What "stopped" is.** The rental's existing "automatic debits paused"
switch, set by the system, with a new mark that the app did it. The
activity log records it with the actor "system". The business turns
debits back on with the existing Resume button. A rental the business
resumed is not stopped again until a newer debit fails.

**What follows a stop.**

- No new weekly debit, one-off debit, re-send or second try. A second try
  already booked waits and lapses after its 7 days. If the business turns
  debits back on inside those 7 days it is made that night, and Resume's
  "are you sure?" says so.
- Rent weeks that begin while stopped are not debited later, as for any
  pause.
- **The Renter is still emailed** about the failure. (A pause by the
  business holds the Renter's email; a stop by the app does not.) The
  email says their direct debits are on hold and to contact the business.
- **The business is told at once:** a red Needs attention line per
  Renter ("Automatic debits stopped · two debits in a row not paid"),
  the rental's page with the reason and the Resume button, and its next
  problems email.
- The Resume wording warns that Stripe may cancel a direct debit after
  three unpaid debits in a row.

## One email per Renter

The follow-up job gathers a Renter's waiting failure notices across all
their rentals and sends one email: each car, its failed debit, what it
was for, and whether and when it will be tried again. Every rule built in
6b is kept and still decided per rental (hours, 3 in 7 days and 10 in 30,
paused, no address, nothing left owing). A car at its limit is left out
of the email and its notice is held, as now. The email counts as one
toward each car it lists. The Renter's rentals are locked in a fixed
order, so two runs can never block each other.

## Settings

Settings → Payments: **"Try a failed debit again after [3] working
days"**. Digits only, one digit, 0 to 5; 0 turns it off. Copied onto each
rental when it is made (rule 14). A rental made before this reads 3.
Changing it on a rental that is already out is not built: pausing is the
per-rental control.

## What people see

- **Rental page, under a failed debit:** "We'll try again on or after
  Thu 24 Dec"; then "Tried again on Thu 24 Dec" beside the new debit,
  which is titled "Second try"; or "No second try was needed: it was paid
  another way"; or "The second try was not made: [reason]"; or "No second
  try: the Renter has no working direct debit". Where a one-off charge
  was left out: "The second try takes the rent only: [charge] was left.
  Collect it another way".
- **A debit not sent:** "We'll send it again tonight", then "Sent again
  on [day]" or why not.
- **Needs attention:** the Overdue line says the second try's day. A
  failed debit stays Overdue until the second try is on its way. New red
  line: "Automatic debits stopped".
- **The Renter's email:** "We will try again on or after Thu 24 Dec
  2026, and no later than Thu 31 Dec 2026." or that there will be no
  further try. Never the bank's reason, a total or a fee.
- **The business's email:** each item's next step, and stops.

Every screen uses the existing packages/ui pieces. No new page.

## Database changes (migration 0075)

One migration, backwards compatible with the code that is live while it
runs, with a lock timeout, its table locks taken first, not merged while
the nightly jobs run.

- **`debit_retries`:** the failed debit, kind, day, state (booked, made,
  nothing owing, lapsed, stopped), the reason it ended, the debit it
  made, and when the Renter was emailed its day. Unique per failed debit
  and kind. The database's own rules: it starts booked; a second try only
  follows a debit failed with a code that allows one, a re-send only one
  never sent and final; once it is no longer booked it never changes;
  "made" always names its debit. Never deleted.
- **`debit_stop_notices`:** one row per automatic stop, so the business's
  email about it is sent once (same rules as the 6b notice tables).
- **`rentals`:** one new yes/no column, "paused by the app". Cleared by
  the database whenever debits are resumed, so the live code cannot leave
  it standing.
- **The part rule (`app.check_debit_item`), replaced:** what 6a left for
  this step. A second-try or re-send part needs its booked row and its
  window; it checks which failure each kind follows, on "some earlier
  try"; it locks the earlier tries' payments while it reads them; and a
  one-off charge's second try needs the Renter's email in time.
- **Which businesses the nightly run visits** now includes one with a
  second try or re-send due, and the notice job one with a stop to tell.
- Both new tables: `operator_id NOT NULL`, links that include it,
  row-level security on and forced, the web app's login only, no grant
  to admin.
- The setting lives in the existing settings document.

The "whose failure" table stays in packages/core. The database must know
which code allows a second try, so a test proves the two agree on every
code.

## Tests

- **Second try:** made once, on the right day, across a weekend and a
  daylight-saving change, in Perth and Sydney; sized after cash ($250,
  and nothing); never more than the failed part; never after a second
  try, a limit refusal, an ended direct debit or our own failure; waits
  while suspended or paused and lapses after 7 days; the run twice makes
  one; a returned rental still gets it; the one-off part with and
  without its email in time; the lost-answer recovery.
- **Re-send:** once, only when final, only inside the week's 7 days and
  the notice; never emails the Renter.
- **Two in a row:** stops on the second; skipped debits neither make nor
  break a run; a Renter with several cars; a new direct debit starts
  clean; resumed is not re-stopped until a newer failure; the Renter is
  still emailed; told once.
- **One email per Renter:** several cars in one email; a car at its limit
  left out and held; two runs at once send one.
- **Database:** every rule above refused when broken; the filled-database
  proof that the migration works on existing rows.
- **Money (deep review, two independent checkers per finding):** the
  many-ledgers test with second tries and re-sends: no debit ever takes
  more for a charge than the list shows, or more in all than the balance
  less what is on its way.
- **Tenant isolation:** business A cannot read or book B's second tries
  or stops; a failure on A's Stripe account cannot stop B's rental.
- **Browser (rule 33):** the setting's box (keyboard, phone width), the
  rental page's new lines, the Needs attention line; axe; budgets.
- **First:** Stripe's stand-in gets a clock (launch checklist), so a
  repeated request is forgotten after 24 hours as at Stripe.

## Legal notes (go in docs/legal-notes.md when built)

- Already for the lawyer before any live business: that the contract and
  the Direct Debit Request allow a second try on a new day, and the
  notice it needs. The setting can be set to 0 if the answer is no.
- The failure email is the notice for a one-off charge's second try: it
  states the charge, the day and the last day. For the lawyer with the
  one-off notice wording already listed.
- Stopping debits and telling the Renter they are "on hold" is a fact
  about the service, not a demand. No fee is added.
- Records: second tries and stops are kept 7 years with the ledger.

## Changed from the outline

Each is the cautious reading. Say if any should change.

- **Never more than the failed debit asked for** (the outline said only
  "sized afresh").
- **The Renter's email also gives the last day** ("no later than"), so it
  is a complete notice.
- **A re-send only follows a first try.** A second try that itself never
  reaches Stripe is not sent again; the business is told.
- **No working direct debit: stopped at once**, as the outline says, not
  held for 7 days in case a new one arrives.
- **A stop by the app does not hold the Renter's email.** A pause by the
  business still does.
- **The two-in-a-row count** skips debits the bank never saw.
- **Not looked back:** failures recorded before this goes live get no
  second try or re-send.

## Senior review of this plan

- **Money:** nothing is written to the ledger by a failure, a booking, a
  lapse or a stop. Every debit made here is sized by the one shared rule,
  capped per charge, by the failed amount and by the whole rental.
- **Never twice:** one row per failed debit and kind; booked to made
  happens once, under the rental's lock, checked by the database; one
  live try per part (6a); a re-send only after "not sent" is final; each
  debit has its own reference at Stripe.
- **Locks:** the rental first, then the debit, as everywhere. Stripe is
  never called with rows locked. Only the notice job ever holds more than
  one rental's lock, always in the same order.
- **Tenancy:** bookings are made inside the business's own transaction
  from Stripe's account (rule 3); every query names the business; forced
  row-level security on both new tables.
- **Activity log (rule 19):** every booking, second try, re-send, lapse
  and stop, with the actor "system". Codes and IDs only (rule 7).
- **Found and fixed while planning:** a pause set by the app would have
  silenced the Renter's failure email; counting per rental would have let
  a 5-car Renter reach 10 unpaid in a row; a correction added after the
  failure would have been taken by the second try unannounced; a stop and
  a "we'll try again" line could have contradicted each other; a business
  that resumed would have been stopped again at once; the lost-answer
  recovery would have refused a second try on a rental that is back.

## Known limits (go in docs/launch-checklist.md when built)

- A one-off charge is left out of the second try when the Renter's email
  goes the day after the failure early in the week (a failure recorded
  after about 3:30pm on a Monday or Tuesday, Perth time), or when the
  rental's notice days are longer than the second-try days. The business
  is told each time.
- Public holidays are not known: a second try can land on one and is
  taken the next banking day by Stripe.
- A part that has to wait on the second try's night while another part
  is taken is not tried again by the app.
- Still open in Stripe's sandbox: whether a failed second try costs the
  A$2.50 again, and the whole cycle (fail, email, second try, clear; fail
  twice).

## How it is built

Three parts, each reviewed by itself (deep review, two independent
checkers per finding), each with its checklist rows:

1. The stand-in's clock; migration 0075; booking, the second try and the
   re-send; the setting; the screens' wording.
2. Two unpaid in a row.
3. One email per Renter and the new email wording.

Then merged to main with Abhi's say-so (migration 0075 on the dev
database), and tried on the dev site with Stripe's failing test account.

## What part 1 built (19 Dec 2026)

Migration `0075_debit_retries` (run on the dev database with the merge, 29 Dec 2026).
Built: the stand-in's clock, the booking, the second try, the re-send,
the setting, and the wording on the rental's page, Needs attention and
both emails. Parts 2 (two unpaid in a row) and 3 (one email per Renter)
are still to build.

The choices made while building, each the cautious one:

- **Booked in the failure's own step, and never able to undo it.** The
  booking is written inside the step that records the failure. If the
  database's own rules refuse it, only the booking is undone: the
  failure is always recorded and reads "No automatic second try".
- **Which try belongs to a part** is read from the part's own rows: a
  second try or re-send is made only for the parts the failed debit is
  still the latest try of.
- **The database checks every step itself.** A later try is refused
  without its booked row, outside its days, after a failure that does
  not allow that kind, or (for a one-off charge) without the Renter
  emailed in time. A row is marked made only by a debit reserved a
  moment ago whose parts are all its own.
- **Clocks.** A week's rent on a second try goes by the app's own clock
  for its day, as every weekly debit does. A one-off charge's part is
  also held to the database's clock, as its first try is.
- **When the Renter was told** is recorded by the database's clock at
  the moment their email is marked sent. If that record cannot be made,
  the email still counts as sent and the charge is simply left out.
- **A booked try while debits are paused** reads "A second try is
  booked, but automatic debits are paused: it is made only if they are
  resumed before [last day]" ("before", because that day's run comes in
  the night). Resume's question says a booked second try will then be
  made, and when. A re-send promises nothing of a resume: a week that
  began before the resume is not debited.
- **The Renter's email, per debit.** Each failed debit in the email says
  for itself whether it will be tried again (the plan's part 3 then
  puts every car in one email): "We will try again on or after [day],
  and will not start a new try after [last day]." A one-off charge the
  second try will not carry is named: "but not for this debit's part
  of: [charge]. We will not try that part again automatically." A debit
  of one-off charges only that would all be left out is told as not
  tried again.
- **A charge left out of a try that was made** shows under the failed
  debit while it is still owing: "Left out of the second try: [charge].
  Collect that part another way". The business is not emailed again
  about it (the Owing list of step 6e will carry it).
- **Old tests.** Tests that proved a debit never sent was never sent
  again now prove it is sent again once, as a new debit.

### What the review found and changed (19 Dec 2026)

Deep review: three separate reviewers (money, database and tenancy,
wording and tests), and every finding checked by two independent
checkers. Nothing critical or high; no path that reaches another
business's data; no ordinary sequence that debits twice. Every finding
was confirmed by both checkers. What was changed, each with a test:

- **A second try is stopped if Stripe later says the failed debit was
  paid, or is on its way again** (only possible if someone asks Stripe
  for the same debit a second time in the business's own Stripe
  account; the app never does). Before, the booked try would still have
  been made. AGS is alerted in both cases.
- **A debit sent again, whose first then turns out to be at Stripe
  after all and paid:** both may be taken. It cannot be prevented (it
  needs Stripe's own look-up to miss a debit for a day), so AGS is
  alerted by name to have one refunded.
- **A one-off charge's own second try is made on a rental not yet
  picked up,** as its first try was. Before, it would have waited and
  lapsed after the Renter was told a day.
- **No second try is booked for a one-off charge's own debit that could
  never be made:** its day would come before the notice a one-off
  charge needs could run (the setting at 1 or 2 working days, or the
  rental's notice days longer than the wait). Before, a day was shown
  to the business and the try was then stopped.
- **If the database refuses a one-off charge's part on the night, the
  rent is still tried again alone,** and AGS is told.
- **The day a try is judged by is the day its debit is dated,** taken
  from one reading of the clock in the business's own timezone.
- **The database now also holds:** a part is never tried again for
  more than the failed debit asked for it; a second try follows only a
  first try or its re-send, a re-send only a first try; where more than
  one booked row could match, always the same one is taken.
- **The Renter is still emailed when the second try was made before
  their email could go** (a short setting and a failure late in the
  day). It says "We tried this debit again on [day]", never "We will
  not try this debit again". Before, the email was withdrawn and a
  second debit could reach their bank with no word from us.
- **Nothing is promised that the night will not do.** The business's
  line and the Renter's email no longer give a day for a try the
  rental is no longer open for; a paused, closed or no-direct-debit
  hold is said on the rental's page; a second try that will leave its
  one-off charges out says so beforehand ("for the rent only"); money
  left out of a try that was made reads "Tried again on [day], without
  what is still owing here: collect it another way" on Overdue.
- **Smaller wording:** "The second try was not paid either" only when
  the bank refused it (otherwise "This was the second try. No more
  automatic tries"); a debit "not sent" still being checked says it is
  sent again once that is certain; a reason no screen could ever show
  was removed.
- **Rule 19:** recording that the Renter was told a second try's day is
  now written to the activity log.

Left as they are, with the reason:

- A booking the database refuses is logged, not alerted. It cannot
  happen by design (the same rule is on both sides, proven by a test
  for every failure code); reporting it would mean threading a new
  return through the three money paths that record a failure. Listed
  in docs/launch-checklist.md for when log alerts are set up.
- The app's tests give Stripe's stand-in the real time; the stand-in's
  own tests cover its clock.
- The many-ledgers money test tries a failed part again with the shared
  sizing rule itself (never more than failed, never more than is
  owing), not through the night's own step; that step is proven
  against the stand-in instead (cash paid in between, the cap, two
  runs at once, a real booking to its real day, a Sydney business).

### The second try waits for the Renter's email (29 Dec 2026)

The review showed what "a rent week does not wait for the email" meant
with a short setting: the second try could be made before the Renter
had heard of the first failure. Put to Abhi with a recommendation to
wait; his answer (29 Dec 2026): "do what you feel is best then merge".
Built as recommended:

- **The rule.** A second try is not made while the Renter's email about
  the failed debit is still waiting to go. It is made at the first
  nightly run after the email has gone, on or after its day. The second
  try is the Renter's chance to put money in the account, and they can
  only take it once they have heard.
- **The wait ends by itself.** The email goes in the next hours a
  Renter may be emailed (7:30am to 9pm), or ends without being sent (no
  address, held by the limits or a pause, given up after 3 days). Once
  it has ended either way nothing more is waited for, so a Renter who
  cannot be emailed still gets the second try, with Stripe's own notice
  only. The 7 days after the try's day are unchanged: a try still
  waiting then lapses.
- **No working direct debit still stops it at once,** before the email
  is waited for, as before. The email, composed after, then says
  truthfully that the debit will not be tried again and carries the way
  to set up a new direct debit. (The first build waited here; the
  review showed the email would then promise a try the next run
  stopped.)
- **The database holds it too** (migration 0075, still not applied
  anywhere when this was added): a second try's debit is refused while
  the Renter's notice of the failure is waiting.
- **Wording.** "We'll try again on or after [day]" stays true. Resume's
  question says a booked try is made "at the next nightly run", and adds
  "after the Renter has been emailed about it" only where that email is
  still to go, never of one that ended unsent.
- **Reviewed** by a separate reviewer, each finding checked by two
  independent checkers. No way to take money twice or early; the wait
  ends well before the try's 7 days (an email goes or ends within about
  3 days). Fixed from it: the two wording points above, a log line if a
  try ever lapses while its email never went, and tests for each.
- **Known limits.** A Renter whose email ended unsent (no address, held
  by the limits or by a pause, given up) still has the rent tried
  again, with Stripe's own notice only. A business the night left
  unfinished is finished by a daytime run, which can make a try a few
  hours after the email went, not the next night.
- **Taken out.** The path that kept a Renter's email alive when the try
  had been made first can no longer arise and is removed; the wording
  "We tried this debit again on [day]" stays as a guard.

## Not in this step

"Debit what's owing now" (6d), the Owing list (6e), the late fee (6f),
SMS, changing a rental's second-try days after it starts.
