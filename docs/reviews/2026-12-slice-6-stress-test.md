# Slice 6 plan, stress-tested (money review, Package C)

Started 13 Dec 2026. Documents only: no code, test, migration or package
is changed by this work. The plan it tests is
docs/plans/phase-4-slice-6.md (failed payments and arrears).

## Summary for Abhi

To be written when the steps below are done.

## Progress

- [x] C1. Is the plan still true? (names, rules and numbers checked against the code)
- [ ] C2. Fold in the two money reviews and everything left "for slice 6"
- [ ] C3. Failure reasons, from Stripe's own documentation
- [ ] C4. The design, attacked (with numbers)
- [ ] C5. Law and fairness
- [ ] C6. Slices 7 and 8 checked against it
- [x] C7. The holiday library decision
- [ ] C8. The plan rewritten and reviewed
- [ ] C9. Decisions for Abhi, one at a time
- [ ] C10. Stop: planned, waiting for approval

## Workings

(Each step's workings are added below as it is done.)

### C1. Is the plan still true? (checked against the code, 13 Dec 2026)

Every statement the plan of 5 Nov makes about the code was checked by a
read-only pass over the code as it is on main (after the hand-payment
merge). What had drifted, most important first. File and line are given
so each can be checked.

| # | The plan said | What is true today | Evidence |
| --- | --- | --- | --- |
| 1 | The database update is number 0065 | 0065 to 0071 exist; the next free number is **0072** | `packages/db/migrations/` |
| 2 | A second try's part is allowed once "the notice date has come" | A debit part for a one-off charge must also fall inside its notice window, which ends 7 days after the part's week. A second try three working days after a bank failure usually lands after that, so the database would refuse it | `0065_debit_parts_left_out.sql` (`check_debit_item`); `packages/core/src/one-off-notice.ts:43, 78-99` |
| 3 | "`debit_items` allows one part per charge today, so the retry's part needs that rule widened" | True, and worse than it reads: the rule is one row per (charge line, part number) for good, and a failed part and a part left out both use the slot. A second row is a unique violation, which the debit run does not catch: the whole rental's debit fails | `packages/db/src/schema/debits.ts:194`; `apps/web/src/lib/debits/debit-reserve.ts:353-365` |
| 4 | "Slice 5's unique rule (rental, week, attempt) refuses a second retry" | That rule covers weekly debits only. One-off debits and a new "owing now" debit have no such rule. `attempt` is never set by any code (every row is 1) | `packages/db/src/schema/payments.ts:193-195, 211-217` |
| 5 | "A database rule allows one pending owing-now debit per rental" | Cannot be built as written: an index condition may not compare the new purpose as text in the update that adds it | `payments.ts:191-192` |
| 6 | The retry day counts from "the failure's day (Stripe's time)" | Stripe's time of the failure is not kept. `settled_at` on a failed debit is the moment we handled it | `apps/web/src/lib/debits/debit-outcome.ts:128-146, 254-280` |
| 7 | "Not sent" is found "after 23 hours" | Also after 15 minutes when the debit can no longer be made, and at once at a Stripe disconnect | `debit-run.ts:92-121, 434-450`; `packages/core/src/weekly-debits.ts:368-370, 403-409` |
| 8 | Our own failures are "never sent" and "Stripe disconnect" | The list (`OWN_FAILURE_CODES`) also has "does not match ours". It does **not** have the business's own limit (`amount_too_large`, `payment_method_amount_too_large`), a refusal by Stripe when asked, or a failure with no code. Finding A-03 stands | `weekly-debits.ts:396-400, 416-419` |
| 9 | Late fees "checked with the existing `missingMergeFields`" | Wrong function: that one lists fields with no data. "Does the template contain this field" is `mergeFieldsUsed`; the template warning uses `missingRentTermFields`. No late-fee field exists yet | `packages/core/src/contracts.ts:319-334, 617-627` |
| 10 | The Owing page uses "RecordList: a table on wide screens, cards on phones" | `RecordList` is cards only. The table that becomes cards is `DataList`, which Rentals, Renters and Cars use | `packages/ui/src/components/record-list.tsx`, `data-list.tsx` |
| 11 | "Money pending by debit covers the oldest owing charges first" | Money on its way counts against its own charges, not the oldest; money booked for a debit whose day has not come is also set aside | `packages/core/src/ledger.ts:337-360`; `apps/web/src/lib/debits/debit-standing.ts:172-199` |
| 12 | The late fee is added by "the daily rent run" with "a built-in late_fee type" | The type exists (taxable by default). But there is no way for the system to add a charge: `addCharge` needs a signed-in User and an open rental; the rent run visits only weekly-rent rentals that are out, or back within 60 days; nothing links one ledger line to another | `apps/web/src/lib/ledger/ledger-records.ts:175-205`; `rent-job.ts:192-220` |
| 13 | A late fee is "collected as a one-off charge (slice 5's default)" | The default is now "Invoice only, don't debit", so a late fee would never be debited unless the business chose otherwise on that rental | `weekly-debits.ts:29`; `packages/core/src/settings.ts:156` |
| 14 | Grace days "are copied onto each rental … older ones read off" | Every rental already carries the grace days in its copy of the settings (the whole settings document is copied), chosen when the setting only changed what Overdue showed. Older rentals read the default 2 | `apps/web/src/lib/rentals/rental-records.ts:204-205`; `settings.ts:249-254` |
| 15 | Each email "sent once … a failed send retried by the debit run" | Nothing exists to reuse: no outbox, no once-only rule, and the only email transport today is the test inbox (Postmark is not set up). Every operational email today goes to AGS, never to the business; which business address to use is not decided | `packages/email/src/email-sender.ts`; `packages/db/src/schema/contracts.ts:187-210` |
| 16 | "How to pay" is on Settings → Payments | It is edited under Settings → Invoices and printed on invoices only | `settings.ts:174`; `apps/web/src/app/settings/invoices/` |
| 17 | A direct debit cancelled by the bank: alert and email (new) | Confirmed nothing exists: the status changes and the activity log is written; nobody is told | `apps/web/src/lib/payments/renter-payment-records.ts:489-520` |
| 18 | "Take it now is gone" | Gone from the rental page ("Debit on [date]"), but the label "Take it now" is still shown in Settings for the default collection choice | `weekly-debits.ts:34`; `apps/web/src/lib/settings/choice-setting-input.ts:42-46` |
| 19 | A new "Owing" page | The Renters list already has an "Owing" column and an Overdue badge fed by the shared reader. A separate page would repeat it | `apps/web/src/app/renters/renter-list.tsx:213-219`; `apps/web/src/lib/debits/debit-standing.ts:233-258` |
| 20 | (not said) | The demo data has no direct debit, debit or failure at all; the stand-in bank exists only in tests | `apps/web/src/lib/demo-data/demo-money.ts:50-80` |

**What the debit run assumes that a second try collides with** (none of
it in the old plan):

- "Dealt with" counts every part row, failed and left out included, and
  ten places read it: which week is due, which one-off parts are due,
  booked money, "waiting for debit", the notice run, which rentals and
  businesses the night visits (`rentalsToDebit` needs no part dealt
  with; `operators_with_debits_due` counts parts), the notice's "parts
  before", and "no plan change once a part exists"
  (`debit-facts.ts:496-502` and its callers).
- Only rent weeks begun in the last 7 days are debited
  (`DEBIT_LOOKBACK_DAYS`); a second try is usually 8 to 12 days after
  the week began.
- The night does not visit a rental that is back, or a business with no
  rental out, so a second try there would never be made.
- "A debit failed" stays set on a charge for good, even after a later
  debit for it clears (`failedChargeIdsOf`, `debit-facts.ts:531-538`).
- The database refuses failed → succeeded except for "not sent".
- A debit with no parts is invisible per charge: Overdue would still
  show its charges as late while it is on its way, and when it clears
  its money pays the oldest charge first. So "Debit what's owing now"
  must name its charges, as every other debit does.

**Checked and still true**: debits are `payments` rows with parts; a
failed debit never had a ledger line; a bounce after success arrives as
a dispute; the request key is the payment row's own ID; "not sent" that
later proves paid becomes paid; the suspended, archived and paused
checks; settings live in one document checked by Zod, copied whole onto
each rental; `paymentGraceDays` (default 2, 0 to 30); `lateCharges` in
packages/core; the built-in `late_fee` type; nuqs for list filters;
packages/ui has every piece named except as corrected above.

**The two unticked leftovers** (N1 and N14, from C2): N1's fix is in
the code (a refused one-off part is in the alert to AGS,
`debit-problem-reports.ts`); N14 is closed by update 0065 (a capped
part records what was taken). Both are ticked on the launch checklist
with this work.

### C2. What the two money reviews and the later fixes left for slice 6

Collected by a read-only sweep of both review files, the launch
checklist (CL), the fix plans since (money fixes, bond at disconnect,
Overdue, hand payment), design 06, the legal notes and the progress
notes, 13 Dec 2026. "CL:289" means line 289 of docs/launch-checklist.md
as it stood that day. Each item is given one of four answers:

- **First**: fixed as its own small change before the slice's main work
  (the plan's "Before slice 6" part, step 6a).
- **In it**: the slice handles it, in the step named.
- **Abhi** / **Lawyer** / **Sandbox**: needs a decision, a lawyer's
  wording, or a run against Stripe's test system.
- **Leave**: not this slice's; stays on the launch checklist.

**Retry and failed debits**

| Item | Where | Answer |
| --- | --- | --- |
| W3: a failed debit's parts count as "debited", so the week is never tried again; how a retry is numbered and its parts recorded | CL:289, review A triage | First (6a): a part may be tried again, one live try at a time |
| A-01 leftover: a debit "not sent" is never sent again | CL:354 | In it (6c): one more try the next night, ours not the Renter's |
| Never send again, chase or fee a debit closed as "Stripe was disconnected" or "needs checking in Stripe" | CL:370, legal notes | In it: a hard rule in 6a's "whose failure" table |
| A-03: a refusal by Stripe (or over the business's limit) reads "The bank did not pay it" | CL:379 | First (6a): refusal, bounce and "ours" kept apart; decides who is told what |
| A-07: the failure code is not in the activity log; its shape is not checked before saving | CL:382 | First (6a), the failure-code part; the rest of A-07 stays on the launch list |
| The request key is the payment row's own ID (the old plan's key format is stale) | slice 5 plan | Plan corrected (C1) |
| W4: can a bank debit go from paid back to failed? | CL:290 | Answered from Stripe's pages in C3; proved in the sandbox run at the end |
| W1: what a failed bank debit costs and where Stripe reports it | CL:286 | Sandbox; 6b shows a failure fee apart only once proved |
| W9: matching by our ID needs the direct debit on the latest charge | CL:295 | Sandbox |
| W13: a "not sent" debit sitting at "processing" is not re-read | CL:300 | First (6a): it must be final before a second try |
| W7: pause then resume skips a week begun before the pause | CL:293 | In it (6e): it stays owing and shows on the Owing list as "not being collected"; never caught up automatically (slice 5 decision 3) |
| A debit over the business's own limit: never tried again | review A | In it: business only, no retry, no Renter email, no fee; "Debit what's owing now" once the limit is raised |
| W11 leftover: "record this payment" from a debit that later proved paid | CL:357, CL:369 | In it (6b) |
| A dropped unsent debit leaves the part still owing uncollected (hand money, or the 13 Dec rule) | CL:411 | In it (6c): the second try books what is still owing |
| A fixed order where a week can be debited twice (`sharesByPaymentLine`, `sharesOfPart`) | CL:426, CL:434 | First (6a), with the many-ledgers test widened to failed, pending and second-try debits (CL:432) |
| N20: split parts debited a day apart | CL:331 | In it (6c): a second try never takes a part the same night's ordinary debit takes |
| A one-off debit does not re-check the rental is open under the lock | CL:414 | First (6a) |
| A run that broke with an error is not tried again that day | CL:355 | Leave (alerted to AGS already; revisit with the hourly follow-up) |
| Launch gate: failure emails, retry and "Debit what's owing now" before a live business uses weekly debits | CL:146 | This slice |

**Late fee**

| Item | Where | Answer |
| --- | --- | --- |
| A-04: a payment learned late is dated the day we noticed, so a fee could be charged for a payment that was on time | CL:380 | First (6a) |
| B-04: a hand charge can be dated any day (a slip of the year is "365 days late" and would attract a fee at once) | CL:417 | Abhi (asked in C9); the late fee counts rent weeks only, so a hand charge never attracts one |
| Only failures from the Renter's bank; never while money is on its way or before a booked debit's day | CL:404, legal notes | In it (6f): the rule is written out in the plan |
| Decided and built: days late count from the charge's own date | Overdue plan | Binds 6f |
| A few cents left under Stripe's 50c minimum are aged as unpaid | CL:406 | In it (6f): no fee when less than the fee itself is owing on the week |
| After a lost dispute the week reads as late from its own date | CL:410, legal notes | Abhi (C9), with the lawyer: recommend no fee for a week the Renter had paid until the bank took it back |
| Unticked hand money can leave a paid invoice looking late | hand-payment plan | In it (6f): the fee counts rent weeks, and a hand payment can name the week; contract wording to the lawyer |
| GST on late fees; fees must rest on the contract | phase 4 plan | Accountant and lawyer (C5) |

**Debit what's owing now**

| Item | Where | Answer |
| --- | --- | --- |
| Never a one-off charge before its notice date (choice made 12 Nov; the database refuses it) | progress notes | Binds 6d |
| A debit never takes more for a charge than the list shows; no more in all than the balance less what is on its way | design 06 | Binds 6d and 6c: both size their parts with the shared rule |
| "Record a payment" lists what is owing without setting aside money on its way | CL:424 | In it (6d): the debit form shows "on its way" beside each line and never offers it again |
| N3 and N6: "covered" depends on the whole balance; "Email invoice again" can still say a covered charge will be debited | CL:312, CL:315 | Leave (before the first real business), unchanged by this slice |
| N5: a "next weekly debit" charge with no week to debit is re-noticed weekly | CL:314 | Leave |

**Owing list and Overdue**

| Item | Where | Answer |
| --- | --- | --- |
| Age bands read the same per-charge list Overdue does (`lateCharges`) | CL:405 | In it (6e) |
| Money nothing collects automatically must show: a week closed as "already paid" whose payment was reversed; a credit taken back; money left by the 13 Dec rule; parts left out for good; a week part-debited after cash with nothing ticked | CL:358, CL:443, CL:435 | In it (6e): every owing charge says how it will be collected: "Debit on its way", "Debit booked", "Trying again [date]" or "Not being collected" |
| "Already paid, so nothing was taken" beside a charge shown as owing | CL:435 | In it (6b): reads "Taken back by the bank" there |
| A bond never confirmed after a Stripe disconnect | CL:362 | In it (6e): shown as something to check |
| "Record this payment" opens with the late charge ticked | CL:421 | In it (6b, 6e) |
| A week not yet charged cannot be ticked (rent paid ahead is credit) | CL:423 | Leave: asked with slice 7's credits |
| Closed rentals with money owing stay listed | phase 4 plan | In it (6e) |
| Measure with a realistic history; reads that name rows one by one fail past about 65,000 | CL:84 | In it (6e): measured in the database tests with 500 Renters |
| "Payments to check" has no "Checked" tick and shows the newest 50 | CL:359 | In it (6b) |
| "Record this payment" must cover bond payments, link to the closed payment, and say when a refund in Stripe will not be seen | CL:360, CL:364 | In it (6b) |

**Emails and notices**

| Item | Where | Answer |
| --- | --- | --- |
| Today a failed debit sends nothing | review A | In it (6b) |
| A failed bond payment's emails | phase 4 plan | In it (6b) |
| N12: an email that bounces keeps its notice | CL:322 | Leave until Postmark bounces are recorded; the dashboard is the record |
| N9: lawyer on the 3-day notice; a retry needs a notice rule too | CL:319 | Lawyer (C5): the failure email states the retry date |
| The Renter is never told a payment failed when we do not know | bond-at-disconnect plan | Binds 6b |
| Anything that acts on Overdue decides under the rental's lock | CL:409 | Binds 6b, 6c, 6f |

**Database and code rules that bind the slice**

- Lock order: the rental first, then the debit; Stripe is never called
  while rows are locked (review A; business-renters plan).
- Every new query names the business (A-06, B-06 stay on the launch
  list for the older queries).
- Each part is dealt with once (update 0065); money on its way never
  shortens a part. The second try works with both (6a).
- The shared reader and the "is this rental open for a debit" rules are
  reused, never copied (Overdue plan).
- A database update that takes a table lock sets a lock timeout and is
  not merged while the nightly jobs run (CL:419).

**Tests owed that this slice takes on**: the many-ledgers test with
failed, pending and second-try debits and refunds in Stripe (CL:432);
two disputes on one debit, a Renter with two rentals (one on its way,
one late), a "next weekly debit" charge against the database (CL:412);
a refund or dispute before "succeeded" for a debit (CL:386); the
browser-test helper that records debits without parts (CL:415). The
rest stay on the launch list.

**Already decided by Abhi and binding here**: the outline of 3 Nov (one
retry after 3 business days, late fee off by default and only by
contract, "Debit what's owing now", the Owing list); a payment counts
only when Stripe says it succeeded; only weeks begun in the last 7 days
are debited automatically, and a paused or suspended business's weeks
are never caught up (9 Nov); one-off charges need notice (12 Nov); a
weekly debit collects only what it says it is for, and a week closed as
"already paid" stays closed (10 Dec); close and tell, never guess, at a
Stripe disconnect (11 Dec); money on its way is never overdue, even a
second try, and a failure of any kind is overdue at once on the
business's screens (11 Dec); a hand payment can name its charge (12
Dec); a debit never takes more for a charge than the list shows (13
Dec).

**A small mismatch found by the sweep**: the money-fixes plan says its
parts closed leftovers N1 and N14, but the launch checklist still shows
both unticked (CL:310, CL:324). To be checked against the code in C1
and the checklist corrected.

### C7. The holiday calendar (rule 32)

The plan of 5 Nov chose the `date-holidays` library at 3.37.0 to count
"banking days" by the business's own state. Checked again 13 Dec 2026
(`npm view`, the package's own files installed outside the repo, and
the Reserve Bank's and Stripe's pages read first-hand). That choice no
longer stands, for four reasons.

1. **State holidays are the wrong calendar for a bank debit.** Money
   between banks settles on the Reserve Bank's system, which the
   Reserve Bank says is open "on days when banks generally are open for
   business in Sydney or Melbourne" and closed only "on weekends and on
   the following public holidays where they are observed in NSW and
   Victoria: New Year's Day, Australia Day, Good Friday, Easter Monday,
   Anzac Day, King's Birthday, Christmas Day and Boxing Day"
   (rba.gov.au/payments-and-infrastructure/rits/business-hours.html,
   read 13 Dec 2026). WA Day, the NSW Bank Holiday, Melbourne Cup Day
   and the rest do not stop a debit. Counting them would only delay a
   second try for no reason.
2. **The licence does not meet rule 32, and the earlier plan misread
   it.** The package's licence file says its holiday data is CC BY-SA
   (share-alike), drawn from Wikipedia; only the short licence field
   said CC-BY-3.0 at 3.37.0, and since 3.38.1 the field itself reads
   `(ISC AND CC-BY-SA-4.0)`. Two packages it brings are also off the
   list (`prepin`, Unlicense; `argparse`, PSF-2.0). Rule 32 allows MIT,
   Apache-2.0, BSD and ISC.
3. **It is already behind.** WA's holiday changes for 2028 (law passed
   21 Oct 2026) are not in the latest release, so five WA weekdays are
   wrong for 2028; it has no regional days; one-off days need a new
   release. One maintainer; the installed tree is 47 MB, not the 11 MB
   the plan said; version 4 needs Node 26 (the repo runs Node 24).
4. **The government list is no help.** data.gov.au marks its public
   holidays dataset inactive; its newest year is 2025. No other npm
   package qualifies (the candidates either do not exist, were last
   released in 2019, or have wrong dates).

And a holiday does no harm anyway: Stripe says a debit "created on a
non-business day or after the cutoff time" is "processed on the
following business day" (docs.stripe.com/payments/au-becs-debit, read
13 Dec 2026). A second try that lands on Good Friday is simply taken on
the Tuesday.

**Recommendation: no holiday calendar. Count weekdays, with
`addBusinessDays` from `date-fns`** (already in the repo, pinned 4.4.0,
MIT), in the business's own timezone. The setting reads "Try a failed
debit again after [3] working days", and every date shown to a Renter
or the business reads "on or after [date]".

- Tradeoff: around Easter and Christmas a second try can reach the
  Renter's bank a day or two sooner, counted in real banking days, than
  a holiday-aware count would. Never sooner than three weekdays. In
  return there is no holiday data to license, keep current or get
  wrong, and nothing new is installed.
- Second choice, if exact banking days are ever wanted: the Reserve
  Bank's rule (weekdays except the eight days above when both NSW and
  Victoria observe them), as a short list checked yearly against the
  Reserve Bank's page. Not the state-by-state library.
- Rule 32's "say why when nothing is installed": the browser's and
  date-fns's weekday count does the job; a holiday library would count
  the wrong days and its data licence is not allowed.

This replaces decision 1 of the old plan (which asked Abhi to accept a
data licence). It is put to him in C9 as a recommendation. The outline
in docs/plans/phase-4.md and design 06 say "3 business days ... the
Operator's state public holidays"; both are corrected with the plan.

