# Slice 6 plan, stress-tested (money review, Package C)

Started 13 Dec 2026. Documents only: no code, test, migration or package
is changed by this work. The plan it tests is
docs/plans/phase-4-slice-6.md (failed payments and arrears).

## Summary for Abhi

To be written when the steps below are done.

## Progress

- [ ] C1. Is the plan still true? (names, rules and numbers checked against the code)
- [ ] C2. Fold in the two money reviews and everything left "for slice 6"
- [ ] C3. Failure reasons, from Stripe's own documentation
- [ ] C4. The design, attacked (with numbers)
- [ ] C5. Law and fairness
- [ ] C6. Slices 7 and 8 checked against it
- [ ] C7. The holiday library decision
- [ ] C8. The plan rewritten and reviewed
- [ ] C9. Decisions for Abhi, one at a time
- [ ] C10. Stop: planned, waiting for approval

## Workings

(Each step's workings are added below as it is done.)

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
