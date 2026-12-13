# Slice 6 plan, stress-tested (money review, Package C)

Started 13 Dec 2026. Documents only: no code, test, migration or package
is changed by this work. The plan it tests is
docs/plans/phase-4-slice-6.md (failed payments and arrears).

## Summary for Abhi

To be written when the steps below are done.

## Progress

- [x] C1. Is the plan still true? (names, rules and numbers checked against the code)
- [ ] C2. Fold in the two money reviews and everything left "for slice 6"
- [x] C3. Failure reasons, from Stripe's own documentation
- [x] C4. The design, attacked (with numbers)
- [ ] C5. Law and fairness
- [x] C6. Slices 7 and 8 checked against it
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

### C3. Failure reasons, from Stripe's own pages

Every fact here was read on Stripe's own pages on 13 Dec 2026; the
address follows each one. "Unverified" means no Stripe page says it.
"Needs sandbox" means only a run in Stripe's test mode can prove it.
Stripe was never contacted.

#### The reasons Stripe can give for an Australian bank debit

Stripe's pages list seven reasons from the bank and two from Stripe's
own limits (docs.stripe.com/declines/network-codes,
docs.stripe.com/payments/au-becs-debit/accept-a-payment,
docs.stripe.com/testing).

| Stripe's code | What Stripe says | The direct debit afterwards | What the app does |
| --- | --- | --- | --- |
| `refer_to_customer` | "A transient failure (for example, insufficient funds) and you can re-attempt to debit without collecting a new mandate". The bank gave no reason. Stripe's general list words the same code as "The customer has stopped the payment with their bank" | Still active | **Second try, once.** The only reason that gets one. Business and Renter are told |
| `debit_not_authorized` | "A permanent failure due to a restriction or block to debit the account" | Stripe ends it ("inactive") | **Never tried again.** A new direct debit is needed. Business and Renter told, in one message with "the direct debit has ended" |
| `account_closed` | "A permanent failure because the account has been closed" | Stripe ends it | The same |
| `no_account` | "A permanent failure because there's no account for the provided bank information" | Stripe ends it | The same |
| `invalid_routing_number` | "The routing number that your customer provided is incorrect" (the BSB) | Unverified | Never tried again. Business and Renter told: the bank details need checking |
| `recipient_deceased` | "The account of a potentially deceased individual" | Unverified | Never tried again. **The business only**, in careful words ("The bank says the account holder may have died"). No email to the Renter, no late fee |
| `internal` | "The payment failed." No more is said | Unverified | Never tried again automatically. The business only: nothing shows it was the Renter's doing |
| `charge_exceeds_source_limit` | Stripe's weekly limit for the business would be passed. "Retry the charge later, or contact us to request a higher processing limit" | Not affected | **The business only**: it is their limit with Stripe, not the Renter. No Renter email, no late fee, no automatic second try |
| `charge_exceeds_transaction_limit` | One debit is over the business's limit for a single payment | Not affected | The same |
| Any code not in this table | | | Never tried again. The business only. The code itself is kept (codes only, never Stripe's free text) so it can be added here |
| Ours: never sent, "needs checking", Stripe disconnected | | | The business only. A debit never sent gets one re-send the next night (C4, R8) |

Three things follow that the old plan did not have:

- **Stripe has no "not enough money" code for Australian bank debits.**
  It arrives as `refer_to_customer`, which can also mean the Renter told
  their bank to stop the payment. The app cannot tell the two apart, so
  its words to the business are "The Renter's bank did not pay it and
  gave no reason (often not enough money)". The app's table of plain
  words today has entries for `insufficient_funds` and
  `bank_account_restricted`, which Stripe does not list for Australia,
  and none for `refer_to_customer` (finding S6-01 below).
- **Only one reason is worth a second try.** The three "permanent"
  ones end the direct debit at Stripe, so a second try could not even
  be sent.
- **A permanent failure is also a cancelled direct debit.** Stripe
  sends both messages. The business gets one alert that says both.

#### What a second try costs, and the risk in it

- Stripe charges the business **A$2.50 for each failed bank debit**
  and A$2.50 for each disputed one, GST included
  (stripe.com/au/pricing/local-payment-methods). The app sets each
  business up so Stripe takes fees from the business
  (`apps/web/src/lib/payments/stripe-provider.ts:368`), and Stripe's
  table says the failed-payment fee is then paid by the connected
  account (docs.stripe.com/connect/direct-charges-fee-payer-behavior).
  Whether a second try we start that fails costs another A$2.50 is not
  said in words: unverified, assumed yes. So a failed second try costs
  the business A$5 in all.
- For debits a business makes itself, Stripe's pages set no limit on
  second tries, no waiting time and no consent step (checked across
  every page listed at the end; unverified that no unwritten limit
  exists). Stripe's own subscriptions product retries a failed
  Australian bank debit "a maximum of 4 times, no more than 30 days
  after the original payment attempt"
  (docs.stripe.com/payments/au-becs-debit). One second try is well
  inside that.
- **Three failures in a row can end the direct debit.** The agreement
  the Renter accepts says "Stripe reserves the right to cancel the
  drawing arrangements if three consecutive drawings are dishonoured by
  your financial institution" (stripe.com/au/legal/becs-dd-service-agreement).
  With a second try, three in a row can be reached in about nine days:
  week 3 fails, week 4 fails, week 3's second try fails. Without one it
  takes three weeks. This is put to Abhi in C9: stop a rental's
  automatic debits after two failures in a row until the business
  turns them back on.
- The same agreement says "The Merchant may charge additional dishonour
  fees in accordance with your agreement with the Merchant". So a late
  fee is allowed for by Stripe's wording, but only if the rental
  contract provides for it (C5).
- The agreement says nothing about trying a failed debit again: no
  right to, no number, no notice. It does promise "at least 30 days'
  notice in writing of any changes to the terms of the drawing
  arrangements". Whether a second try on a new day, or "Debit what's
  owing now", is such a change is unverified: for the lawyer (C5).
- A second try is a new debit of its own at Stripe, with its own
  reference, never the old one sent again: Stripe may cancel a payment
  "confirmed too many times" (docs.stripe.com/payments/paymentintents/lifecycle).

#### W4: can a debit that was paid later turn into a failure?

Stripe's pages describe one way only: a **dispute**. "For up to 7
years, a customer can dispute an Australia BECS Direct Debit payment
through their bank on a 'no questions asked' basis"; it cannot be
contested, there is no appeal, the dispute fee is not refunded, and
only whole payments can be disputed
(docs.stripe.com/payments/au-becs-debit). The app already handles a
dispute. A paid debit going back to "failed" with no dispute is not
described anywhere for Australia: **unverified**. The database refuses
that change today and the follow-up alerts AGS if Stripe ever reports
it; that stays. Needs sandbox: Stripe's test account for a dispute
(`pm_auBecsDebit_dispute`) run once against the dev site.

#### Timing

- "It takes up to 2 business days to receive the final success or
  failure notification after initiating a debit." Debits made on a
  non-business day or after 6:30pm Melbourne time go the next business
  day (docs.stripe.com/payments/au-becs-debit). The nightly debit run
  is at 4am or 5am Melbourne time, well before the cut-off.
- So a week charged Monday and debited that night is known to have
  failed by about Wednesday. With the second try three working days
  later it is made the next Monday and known by Wednesday: nine days
  after the week began. No late fee can be decided before then (C4,
  F1).

#### What the Renter is told by Stripe

- "The Australia BECS Direct Debit scheme recommends notifying
  customers when a mandate is established and each time you debit their
  account. Stripe automatically sends these emails by default."
  "Stripe's default pre-debit email is sent the day before the account
  is debited." (docs.stripe.com/payments/au-becs-debit). So the Renter
  gets Stripe's email for every debit, a second try and "Debit what's
  owing now" included.
- Stripe sends **nothing** when a debit fails ("Stripe doesn't send a
  receipt if a payment fails or gets declined", docs.stripe.com/receipts).
  The failure email is the app's to send.
- The scheme's guideline of 14 days' notice before a debit "isn't
  mandatory" (same page).
- Unverified, needs sandbox: which account's email settings switch
  Stripe's emails on for a business's direct charges, whether they are
  sent in test mode, and how they read for a debit made the same night.

#### Limits

- "The default per-transaction limit is 10,000 AUD." "The default
  weekly volume limit is 10,000 AUD across your Australia BECS Direct
  Debit payments." "If you need higher limits, contact support."
  (docs.stripe.com/payments/au-becs-debit). At $350 a week that is 28
  rentals; the 29th debit of the week is refused. Every second try
  counts toward it.
- Unverified: whether each connected business has its own limit (the
  natural reading for direct charges), how a platform asks for a
  business's limit to be raised, and whether the refusal comes back at
  once or later as a failed payment. Needs sandbox for the last; the
  first two are a question for Stripe support before launch (launch
  checklist).

#### Finding

**S6-01 · Medium · Being checked by two independent checkers ·
The app looks for the wrong Stripe codes for "over your limit"**

- **What is wrong.** The app recognises a debit refused over the
  business's Stripe limit by the codes `amount_too_large` and
  `payment_method_amount_too_large`. Stripe's pages give
  `charge_exceeds_source_limit` and `charge_exceeds_transaction_limit`
  for Australian bank debits. The code comment says the codes were a
  guess "to be confirmed in the sandbox run".
- **How it happens.** A business with 29 rentals at $350. The 29th
  weekly debit takes the week past $10,000 and Stripe refuses it. The
  rental's page shows "The bank did not pay it" (the Renter's bank is
  blamed for the business's own limit) and the reminder in Settings →
  Payments, which exists to say "ask Stripe to raise your limit", never
  appears. Once slice 6 is built on this, that Renter would also get a
  "your payment failed" email and could be charged a late fee.
- **Evidence.** `packages/core/src/weekly-debits.ts:416-419` (the two
  codes), `:433-441` (anything else reads "The bank did not pay it"),
  `apps/web/src/lib/debits/debit-queries.ts:279-297` (the reminder asks
  for those two codes only); Stripe: docs.stripe.com/testing ("fails
  with a `charge_exceeds_source_limit` error due to the payment amount
  causing the account to exceed its weekly payment volume limit") and
  docs.stripe.com/error-codes, read 13 Dec 2026.
- **Fix.** In step 6a, replace the guessed codes with Stripe's two,
  give every code in the table above its own plain words, and sort
  each code into "the Renter's bank", "Stripe refused the business" or
  "ours" in one place that the alert, the emails, the second try and
  the late fee all read.
- **Test that would catch it.** A table test that every code Stripe
  lists for Australian bank debits has plain words and a "whose
  failure" answer, and that the two limit codes show the reminder and
  never the Renter's email; then Stripe's two test bank accounts for
  the limits, once in the sandbox.

Pages read (all 13 Dec 2026): docs.stripe.com/payments/au-becs-debit;
…/au-becs-debit/accept-a-payment; …/au-becs-debit/set-up-payment;
docs.stripe.com/declines/network-codes; docs.stripe.com/error-codes;
docs.stripe.com/testing; docs.stripe.com/billing/revenue-recovery/smart-retries;
docs.stripe.com/payments/paymentintents/lifecycle; docs.stripe.com/receipts;
docs.stripe.com/connect/disputes;
docs.stripe.com/connect/direct-charges-fee-payer-behavior;
docs.stripe.com/api/mandates/object;
stripe.com/au/legal/becs-dd-service-agreement; stripe.com/au/legal/becs;
stripe.com/au/pricing/local-payment-methods;
support.stripe.com/questions/bank-debits-transaction-size-and-weekly-volume-limits.

### C4. The design, attacked

Each part of the old plan was walked through with real amounts against
the code as it is. "Hole" means the old plan would have done the wrong
thing or could not be built; the answer beside it is what the refreshed
plan does. Rent is $350 a week unless said. "The list" is what "Record
a payment" and Overdue show.

#### The second try (the old plan's "retry")

| # | Scenario | Old plan | Refreshed plan |
| --- | --- | --- | --- |
| R1 | Week 3's $350 debit bounces Monday. The Renter pays $100 cash on Tuesday, ticked for week 3. Second try Thursday | "Capped at what is owing less what is pending": by the whole balance, not by the week | Sized by the shared rule for that week: the list shows $250 on week 3, so $250 is taken. Paid in full: nothing is taken and the try is recorded as "nothing owing". Cash with nothing ticked that the list counts against an older week leaves week 3 at $350, and $350 is taken: it matches what the business is shown |
| R2 | The database, as it stands | Hole: a second part row for the same week is a unique-rule error the debit run does not catch, so that rental's whole night fails; ten readers would count the week as two parts | Step 6a: a part can have numbered tries, one live at a time; "parts dealt with" counts parts, not rows; proved on a filled database before anything uses it |
| R3 | A one-off charge ("Debit on 3 Dec", $180) bounces on 5 Dec; second try three working days later, 10 Dec | Hole: the database refuses a one-off part more than 7 days after its notice date | The failure email to the Renter states the new day and is recorded as a fresh notice for that charge; the second try needs that notice. No email sent (no address, or the send failed for 3 days): no automatic second try for that charge; the business is told |
| R4 | The second try for week 3 lands on day 8 to 12 of the week | Hole: only weeks begun in the last 7 days are debited | The 7-day rule is for first tries (no surprise catch-up). A second try was announced to the Renter with its day, so it is exempt, for 7 days after its day; then it lapses |
| R5 | Week 3 bounces; the car is returned the next day | Hole: the night does not visit a rental that is back | The night also visits rentals with a second try due, while the rental is out or back (not closed, not cancelled) and the direct debit is active |
| R6 | Week 3's second try (Thursday) and week 4's first debit (Wednesday) | Not considered | Two separate debits a day apart, $700 in all, each for its own week. Kept separate on purpose: one can clear when both cannot. The failure email names the day, so the Renter knows a debit is coming. The cap still holds: all debits together never exceed what is owing less what is on its way |
| R7 | Week 3 bounces, the second try clears | Hole: "a debit failed" stays set on the week for good, so a later $50 correction to week 3 is "overdue at once" | "Failed" is read from the part's latest try. Cleared: not failed |
| R8 | The first debit was ours ("not sent"), then it is sent again and bounces at the bank | One retry in all, so the Renter's bank is never tried twice | Two separate allowances: one re-send of a debit that was never sent (the next night, while the week is inside its 7 days), and one second try after the Renter's bank refuses. At most three tries on a part, never two for the same reason |
| R9 | A debit recorded but dropped unsent because the list fell below it ($80 toll, list now $30) | Nothing: the $30 is never debited (found 13 Dec) | It is a failure of ours, so the re-send allowance applies: the next night's try is sized afresh and takes $30 |
| R10 | The business's Stripe weekly limit is reached (Stripe's default is $10,000 a week across all bank debits: 29 rentals at $350) and Stripe refuses the 29th | "Over the limit" listed as not retried, but recorded like a bank failure, so the Renter would be emailed and could be charged a late fee | Step 6a keeps "refused by Stripe" apart from "the bank did not pay". Refused: the business is told at once and what to do; no Renter email, no late fee, no automatic second try (the limit will not have moved). "Debit what's owing now" once Stripe raises it |
| R11 | Direct debit replaced by a new bank account between the bounce and the second try | Uses the active one | Kept. Direct debit cancelled: no second try; the business is told why |
| R12 | Debits paused for a payment arrangement on the second try's day | "Not made later" | Not made while paused. Resumed within 7 days of the day: made (the business turned debits back on). After that it has lapsed |
| R13 | Stripe says "failed", we try again, then Stripe says the first one was paid after all | Not considered | Stripe's pages do not describe this for bank debits (C3). If it ever happens both are recorded (today's alert to AGS stays, and "record this payment" puts the money on the ledger as credit to refund). Before a re-send of a "not sent" debit, Stripe is asked once more whether it has it |
| R14 | Week 3 was debited with a $50 cleaning charge "with the next weekly debit", and the $400 debit bounces | One retry of "the failed debit's amount" | One second try carrying a try for each part, each sized afresh; the cleaning charge's part only with its fresh notice (R3), otherwise rent alone |
| R15 | Part 2 of a 4-part split bounces | Not considered | Part 2 gets its second try; parts 3 and 4 carry on with their weeks. Money on its way still never shortens a part |
| R16 | Week 3 cleared; the rent job later adds a $50 correction to week 3 | Not considered: nothing ever collects the $50 | Shown on the Owing list as "Not being collected"; "Debit what's owing now" can take it as a new try on week 3. So two cleared debits for one week become possible, which is why 6a gives the money reader a fixed order first (CL:426, CL:434) |
| R17 | When is the second try's day? | "The failure's day (Stripe's time)" | Stripe's time of the failure is not kept. The day we recorded the failure, in the business's timezone, plus the rental's working days. Honest name in the code and on screen ("on or after") |

Added after reading Stripe's pages (C3):

| # | Scenario | Old plan | Refreshed plan |
| --- | --- | --- | --- |
| R18 | Which failures get a second try? | "Not enough money" and others where waiting may help | Only Stripe's `refer_to_customer` (the bank gave no reason). Every other reason: none |
| R19 | Week 3 fails, week 4 fails, week 3's second try fails: three in a row inside nine days | Not considered | Stripe may cancel the direct debit after three in a row, and each failure costs the business A$2.50. Put to Abhi in C9: after two failures in a row at the Renter's bank, the rental's automatic debits stop until the business turns them back on |
| R20 | The bank's reason is that the account holder may have died | The Renter is emailed "your payment failed" | The business only, in careful words. No email, no second try, no fee |
| R21 | A permanent failure (account closed) | Two alerts: the failure, then "direct debit cancelled" | One alert that says both, and one email to the Renter with the link to set up a new direct debit |

#### Debit what's owing now

| # | Scenario | Old plan | Refreshed plan |
| --- | --- | --- | --- |
| D1 | The business types $400 with weeks 2 and 3 owing | Hole: a debit with no parts. Overdue would still show both weeks late while it is on its way, and when it cleared the money would pay the oldest charge, not what was meant | The same tick list as "Record a payment": the business ticks what the debit is for; it carries a part for each ticked charge, oldest ticked first, sized by the shared rule |
| D2 | Week 3 already has $350 on its way | "Owing less pending" in total | The line shows "$350 on its way" and cannot be ticked |
| D3 | Two phones press at once for week 3 | "A database rule allows one pending owing-now debit per rental": cannot be built as written, and would also stop a second, different week | One live try per part. The second press finds week 3's try already there: "A debit for this is already on its way". A different week on the second phone is fine |
| D4 | A one-off charge with no notice, or before its day | Recommended to cap it out | Not offered: it shows "Give notice first". With a current notice whose day has come: can be ticked |
| D5 | Week 1 (never debited automatically), or a week skipped by a pause | Covered by amount | Can be ticked: its first try |
| D6 | Debits are paused, the business is suspended, the direct debit is not active, the rental is closed | Refused | Refused, each with its own plain reason |
| D7 | It bounces | Never retried automatically | Kept. The business and the Renter are told as for any bank failure |
| D8 | A charge whose debit the bank took back (lost dispute) | Not considered | Never offered: the shared rule gives it no room (the Renter disputed it). Collected by hand |
| D9 | Does the Renter get warning? | Not considered | Stripe emails the customer when each debit is made (C3). Whether a debit outside the weekly schedule needs notice in advance is put to Abhi in C9 with what the Direct Debit Request says (C5) |

#### The late fee

| # | Scenario | Old plan | Refreshed plan |
| --- | --- | --- | --- |
| F1 | Grace is 2 days. Week 3 is charged Monday, its debit bounces Wednesday, the second try is due the next Monday | Fee on Thursday, with a second try still to come | No fee while a debit for the week is on its way or a second try is still to come. If the second try clears: no fee (put to Abhi in C9) |
| F2 | The week is unpaid because we never sent the debit, Stripe refused it, or Stripe was disconnected | A fee | Never. The fee needs the Renter to be the one who did not pay |
| F3 | The Renter pays cash on day 3 of a 2-day grace | A fee | A fee: the week was late. Dated the day it is added |
| F4 | The Renter paid on day 2, the business enters it on day 4, dated day 2 | A fee stays | Recording a payment dated inside the grace days for a week that has a fee asks "Reverse the $25 late fee?" (yes by default). The same when a debit's payment is dated before the fee (A-04, fixed first) |
| F5 | $0.40 is left on week 3 (under Stripe's 50c minimum) | A $25 fee | No fee when less than the fee itself is owing on the week |
| F6 | A $25 fee is added; the car comes back early and week 3 is credited $200 | Fee stays | Fee stays: $150 was late. Reversing week 3 altogether offers to reverse its fee |
| F7 | Six weeks unpaid | Six fees | Six fees ($150), one per missed week as approved, each needing its own missed week. Flagged for the lawyer: a fee far above the real cost of a late payment may not be enforceable (C5) |
| F8 | The fee line itself is unpaid | Not said | Never attracts a fee: rent weeks only |
| F9 | Debits paused for an arrangement | Not said | No fee for a week that falls late while paused |
| F10 | The week is late only because the bank took a paid debit back | Not said | Put to Abhi in C9 with the lawyer's note; recommendation: no fee |
| F11 | Who adds the fee? | "The daily rent run", through a function that needs a signed-in User | A system-added charge (actor "system" in the activity log), decided under the rental's lock, once per rent week by a unique rule |
| F12 | Older rentals | "Read off" | Off unless the rental's own copy of the settings has the fee on **and** its signed contract's template has the late-fee field. Turning it on changes new rentals only |
| F13 | A rental without weekly rent in advance | Not said | No late fee: "a missed rent week" has no meaning there |
| F14 | A business Renter | Not said | The same rule; the fee's invoice goes to the business Renter's contact, never to a driver |
| F15 | GST | The type's treatment | Kept; the accountant confirms how a late fee is treated (C5) |

#### The Owing list

| # | Scenario | Old plan | Refreshed plan |
| --- | --- | --- | --- |
| O1 | How late is "late"? | A new function with its own bands | The same per-charge list Overdue reads (`lateCharges`), so the two can never disagree. Bands from days late in the business's own calendar days: not yet late; 1 to 7; 8 to 14; 15 to 30; over 30. Tested at 7/8, 14/15 and 30/31, in Perth and Sydney and across a daylight-saving change |
| O2 | A debit on its way; a debit booked for a day to come | "Pending covers the oldest first" (wrong) | Each counts against its own charges and is shown apart ("On its way", "Booked"), never as late |
| O3 | A Renter owing $700 on one rental and $120 in credit on another | One row | One row for the Renter, each rental under it. Credit on one rental is not set against another (moving credit between rentals is not built); the credit is shown as a note |
| O4 | Money nothing will collect by itself | Not said | Every owing charge says how it will be collected. "Not being collected" is the list's most useful line |
| O5 | 500 Renters, two years of weeks (about 150,000 ledger lines) | "Adds up every ledger line on each visit … fine for v1" | Find the rentals with a balance above zero by one database sum, then read only those in full. Measured in the database tests at 500 Renters with a time limit that fails the build; reads never name rows one by one (the 65,000 limit) |
| O6 | A page or a column? | A new page in the navigation | The Renters list already shows Owing and an Overdue badge. The new page is the collection worklist (bands, how each will be collected, last payment), reached from Home's "Owing" count and from Renters, with no seventh navigation item. A mockup is made and shown first (rule 34) |
| O7 | A closed rental still owing; a bond never confirmed after a Stripe disconnect | Listed / not said | Both listed, the second as "To check" |

#### Telling people

| # | Scenario | Old plan | Refreshed plan |
| --- | --- | --- | --- |
| N1 | Stripe's "failed" message arrives twice, or the follow-up reads the same failure | A notice row "made before sending" | The notice rows are written in the same step that records the failure, with the rental locked; a unique rule per debit and reader means a second message adds nothing |
| N2 | The email cannot be sent | Retried by the debit run for 3 days | Retried by the follow-up (six times a day) for 3 days; then the dashboard is the record and the row says so |
| N3 | Which failures tell the Renter? | Any but "not sent" | Only a failure at the Renter's bank. Never ours, Stripe's refusal, the business's limit, a disconnect or "needs checking" |
| N4 | What does the Renter's email say? | The amount, "their bank did not pay it" | The debit's amount and what it was for; that the bank did not pay it (never the bank's reason); the day of the second try, or that there will be none; how to pay instead; the business's name and contact. Never a total "you owe" figure and never the word overdue: only facts about this debit |
| N5 | Where does the business's email go? | Not said | The business's own email from Business details; if empty, the User's sign-in email |
| N6 | A business Renter | Not said | Its contact's email, as invoices are; never a driver |
| N7 | Email at all? | Assumed | Only the test inbox exists today (Postmark is a launch item). Everything is built and tested against it; real sending is a launch gate, as for every other email |
| N8 | A failed bond payment (a Renter paying a bond by bank debit) | Slice 4 left it here | Told the same way: the business, and the Renter with their payment link. No second try (the Renter starts a bond payment themselves) |
| N9 | The direct debit is cancelled by the Renter or their bank | Alert and email | Kept, once per direct debit. Not when the business itself ended it (a replacement, or slice 7's cancel at closing) |

#### What this changes in the plan

- The slice is built as six steps, each its own reviewed change, in
  this order: 6a foundations (no screen changes), 6b telling people,
  6c the second try, 6d "Debit what's owing now", 6e the Owing list,
  6f the late fee.
- "Debit what's owing now" names its charges; there is no amount-only
  debit anywhere in the app.
- One rule sizes every debit: the shared room for each charge, and the
  cap on the whole rental.



### C6. Slices 7 and 8 checked against it

Both plans were written on 5 Nov against the old slice 6. Neither was
rewritten: each now opens with a section "Checked against slice 6
(13 Dec 2026)" listing where it no longer fits, for its own refresh
before it is built.

| Plan | What no longer fits |
| --- | --- |
| Slice 7, closing a rental | Migration numbers (0054 is long gone; next free after slice 6). Closing must wait for a second try that is booked or on its way. No late fee after closing, and closing lets the late-fee check run first. A deduction names its charge now (its "counted oldest-first" note is out of date). A payment on a closed rental is refused today; slice 6's "record this payment" needs it too, so whichever is built first opens it. Ending the direct debit at closing must not raise slice 6's "cancelled" alert |
| Slice 8, profit and the dashboard | Migration numbers. "Debits failed this week" must count a week once even when both tries failed ($350, not $700) and leave out failures that were not the Renter's bank. Late fees are income when charged. Stripe's A$2.50 fee for a failed or disputed debit is a running cost that the app does not read yet (needs sandbox) |

Nothing in either plan stops slice 6 being built first, and nothing in
slice 6 needs either of them.
