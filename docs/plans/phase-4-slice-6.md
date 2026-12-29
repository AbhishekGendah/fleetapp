# Phase 4 slice 6: failed payments and money owing

Status: **approved by Abhi 13 Dec 2026. Step 6a is built and live on
the dev site (13 Dec 2026, "What 6a built" below). Step 6b part 1,
telling people, is built ("What 6b built, part 1" below); part 2, its
three leftovers, is next.**
It replaces the draft of 5 Nov 2026.

Workings and evidence for everything here:
docs/reviews/2026-12-slice-6-stress-test.md (steps C1 to C7).

Outline already approved: docs/plans/phase-4.md (slice 6, 3 Nov 2026).
Design: docs/design/06-money.md (failed payments, arrears). Builds on
slice 5 (weekly debits) and the money fixes since, all built. Rules 1
to 3, 7, 9, 11, 14, 19, 20 and 28 to 34 apply throughout.

## One-minute summary

When a Renter's bank does not pay a debit, today the app shows it on
the business's screens and does nothing else. This slice makes the app
act on it:

1. tell the business and the Renter, once, in plain words;
2. try once more a few working days later, where Stripe says that can
   work;
3. let the business debit what is owing with one button, charge by
   charge;
4. show one list of who owes what, how late, and how each amount will
   be collected (or that nothing is collecting it);
5. add a late fee, where the business has turned it on and the signed
   contract says so.

The old draft could not have been built as written: the database would
have refused a second try, and several of its rules would have blamed a
Renter for a failure that was ours or Stripe's. It is now built in six
steps, each reviewed by itself, with the foundations first.

## What changed in the review

- **Built in six steps, not one** (6a to 6f below). 6a changes no
  behaviour a business can see; it makes the rest safe.
- **Only one bank reason gets a second try.** Stripe's own pages name
  one reason where the direct debit is still good (the bank gave no
  reason, often not enough money). Every other reason ends the direct
  debit or cannot be fixed by waiting.
- **"Whose failure" is decided in one place.** The Renter's bank,
  Stripe refusing the business (its limit), or ours. The alert, the
  emails, the second try and the late fee all read it. Today the app
  looks for the wrong Stripe codes for "over your limit" (finding
  S6-01, confirmed by two independent checkers).
- **A second try is a numbered try on the same part.** The database
  allowed each part of a charge one debit for good; a second row was an
  error the nightly run did not catch.
- **No holiday calendar.** A second try counts weekdays. The library
  the old draft chose counts the wrong days for a bank debit and its
  data licence is not allowed by rule 32.
- **"Debit what's owing now" names its charges**, with the same tick
  list as "Record a payment". There is no amount-only debit.
- **The late fee is fairer and later.** Only where the Renter's bank
  was the reason, only after any second try has failed, never for a
  failure of ours or Stripe's.
- **The Owing list reads the same per-charge list as Overdue**, so the
  two cannot disagree, and says for every amount how it will be
  collected.
- **Limits on emails to a Renter**, from the regulators' debt
  collection guideline: how many, at what hours, and a subject line
  that gives nothing away.
- **A legal question that reaches past this slice** (L-01): an ongoing
  weekly rental to a person may be a regulated "consumer lease" since
  June 2023. For the lawyer before launch.
- **Migration numbers**: the next free one is 0072.

## Words used here

- **Part:** what a debit takes for one charge (a rent week, a one-off
  charge, or one instalment of a split). A debit is one or more parts.
- **Try:** one attempt to collect a part. A part can have a first try,
  one re-send, one second try, and tries the business asks for.
- **The list:** what "Record a payment" and Overdue show owing for
  each charge (the shared reader in
  `apps/web/src/lib/debits/debit-facts.ts` and `lateCharges` in
  packages/core).
- **Working day:** Monday to Friday, in the business's own timezone.
  No holiday calendar: Stripe sends a debit made on a holiday on the
  next banking day by itself.
- **On its way / booked:** a debit Stripe has but has not answered;
  a debit the app will make on a day that has not come.

## Whose failure (one table, read by everything)

Stripe's codes for an Australian bank debit, read on Stripe's own
pages 13 Dec 2026 (stress test C3). One named table in packages/core
holds this; nothing else decides it.

| Group | Stripe's code | Business told | Renter emailed | Second try | Can a late fee follow |
| --- | --- | --- | --- | --- | --- |
| The Renter's bank, direct debit still good | `refer_to_customer` | Yes | Yes | Once | Yes |
| The Renter's bank, direct debit ended | `debit_not_authorized`, `account_closed`, `no_account` | Yes, with "the direct debit has ended" | Yes, with the link to set up a new one | Never | Yes |
| The Renter's bank details | `invalid_routing_number` | Yes | Yes | Never | Yes |
| The bank, sensitive or unclear | `recipient_deceased`, `internal`, no code, any code not listed | Yes, in careful words | No | Never | No |
| Stripe refused the business | `charge_exceeds_source_limit`, `charge_exceeds_transaction_limit` | Yes, with what to do | No | Never | No |
| Ours | never sent, "needs checking in Stripe", Stripe disconnected | Yes | No | Never sent: one re-send. The others: never | No |

- An unknown code is kept (the code only, never Stripe's free text) and
  treated as the cautious row, so a new Stripe code can never email a
  Renter or cost them a fee by accident.
- Plain words for the business, for example: "The Renter's bank did
  not pay it and gave no reason (often not enough money)"; "The bank
  account is closed. The direct debit has ended"; "Over your Stripe
  direct-debit limit. Ask Stripe to raise it"; "The bank says the
  account holder may have died".
- The Renter's own copy of their records never shows a Stripe code.

## The six steps

Each step is its own change with its own review, tests, checklist rows
and deploy. A later step is not started until the one before is live on
the dev site.

### 6a. Foundations (nothing new for a business to see)

1. **The "whose failure" table** above replaces the guessed codes
   (S6-01), with plain words for every code. The reminder in Settings →
   Payments follows Stripe's two real limit codes.
2. **How a failure arrived is recorded:** refused by Stripe when asked,
   reported later by the bank, or ours (review finding A-03). The
   failure code is written to the activity log and its shape is checked
   before saving (A-07).
3. **A payment is dated when Stripe says it cleared**, not when the app
   noticed (A-04). The time Stripe reported a failure is recorded too,
   beside our own time, each under an honest name.
4. **A part can be tried again.** Each part row gets a try number and
   a kind (first, re-send, second try, asked by the business). The
   database allows at most one first try, one re-send and one second
   try per part, any number asked by the business, and a new try only
   when every earlier try for that part has ended (failed, cleared or
   left out). "How many parts
   have been dealt with" counts parts, not rows, in all ten places
   that read it.
5. **A weekly debit's try is numbered** on the payment as well, so the
   existing "one debit per rental, week and attempt" rule refuses a
   duplicate. Saving a debit names the rule it expects to hit, so an
   unexpected clash is an error, not silence.
6. **"A debit failed" is read from a part's latest try.** Today it
   stays set for good, so a week whose second try cleared would still
   read as failed.
7. **A debit "not sent" must be final before anything tries again**
   (W13): either Stripe was never asked, or Stripe has been asked by
   our reference after the request window closed and has no such
   payment.
8. **A fixed order where one week is paid by two debits**, and the
   many-ledgers test widened to failed, pending and second-try debits
   and refunds made in Stripe (launch checklist 426, 432, 434).
9. **A one-off debit re-checks that the rental is open** once it holds
   the rental's lock (launch checklist 414).

No Renter is emailed and no debit is made differently after 6a. The
rental page's failure wording improves.

#### What 6a built (13 Dec 2026)

Migration `0072_debit_tries_and_failure_facts`. The choices made while
building, each the cautious one:

- **Whose failure** is decided by the code alone (the table above, in
  `packages/core/src/debit-failures.ts`). **How it arrived** is kept
  beside it as a fact: refused by Stripe, reported by the bank, ours, or
  not known. One of Stripe's two limit codes is always "refused by
  Stripe", however it arrives. A failure with no reason at all, or one
  on a debit whose answer never reached us, is "not known": it is never
  put on the bank by guesswork.
- **A failure code is saved only if it is shaped like a code** (lower-case
  letters, digits and underscores, up to 64). Anything else is saved as
  no code, by the app and by a rule in the database, so Stripe's free
  text can never be stored or logged.
- **Wording changed from the examples above** after reading Stripe's own
  pages again in the review: `refer_to_customer` reads "The Renter's
  bank did not pay it (for example not enough money, or the Renter
  stopped it)", because Stripe gives both causes and does not say which
  is likelier; the two limit codes read "Over your Stripe direct-debit
  limit for the week" and "Over your Stripe limit for a single direct
  debit", because only the weekly one frees up by itself. A code the
  app does not know is worded by how it arrived and never shows the
  code.
- **When it cleared.** Stripe's own time is the time of Stripe's message
  when the message tells of that outcome; otherwise Stripe's list of
  events is searched for it (inside limits: 1,000 events, 20 seconds).
  The payment's ledger line is dated by Stripe's time, or by the day the
  app recorded it when Stripe's time cannot be had. A failed search
  never stops the money being recorded. The pages say "cleared on" only
  with Stripe's time, and "recorded as cleared on" (the day only)
  otherwise.
- **"Not sent" is final** at once when Stripe was never asked, or when a
  look-up made at least 23 hours 15 minutes after the request finds
  nothing. Until then the nightly run looks it up again. One found at
  Stripe after all follows Stripe (on its way, cleared, or failed with
  Stripe's reason); found after it was final, AGS is told to check
  nothing was debited twice. **Debits marked "not sent" before this
  update are not final yet:** the first nightly run looks each up once
  (oldest first) and then makes it final or follows Stripe.
- **The database's own rules**, beyond the try rules of item 4: a
  failure's reason is replaced only when it was "not sent"; our own
  three reasons are always marked ours; Stripe's time of an outcome is
  written once; a payment that is no longer failed keeps nothing about
  a failure.
- **Left for step 6c's database update, on purpose** (no code makes a
  second try before then; found in the 6a review): which failure each
  kind of try may follow (a re-send only a debit never sent and final,
  a second try only a debit the Renter's bank did not pay), judged on
  "some earlier try", not "the try just before", so a debit the
  business asked for in between does not hide the cause; and a lock on
  the earlier tries' payments while the part rule reads them.

Review: three reviewers (database, money, Stripe side), then every
finding checked by two independent checkers. Nothing blocking; one
must-fix (a failed search for Stripe's time stopped a cleared payment
being recorded) and thirteen smaller ones fixed with tests; one found
not real; the rest are in docs/launch-checklist.md ("Slice 6 step 6a").

### 6b. Telling people

**The business**

- Needs attention's red Overdue line already lists a failed debit at
  once (built 11 Dec). This step adds the reason in plain words and
  what happens next: "We'll try again on or after Thu 19 Nov", "No
  automatic second try", "Ask the Renter for a new direct debit".
- New Needs attention kinds: "Direct debit ended" (a rental that is out
  whose direct debit the Renter or their bank cancelled, or a
  permanent failure ended) and "Refused: over your Stripe limit".
- An email to the business for each: Renter, rental, amount, reason,
  what happens next. It goes to the business's email in Business
  details, or the User's sign-in email if that is empty.
- A permanent failure and its "direct debit ended" are one alert and
  one email, not two.
- Not raised when the business itself ended the direct debit (a
  replacement).

**The Renter**

- Emailed only for the three "Renter's bank" rows of the table.
- The email says: the debit's amount and what it was for; that their
  bank did not pay it (never the bank's reason); the day of the second
  try ("on or after"), or that there will be none; how to pay instead
  (the business's "How to pay" text); the business's name and contact
  details. Where the direct debit ended: the link to set up a new one.
- Where this rental's signed contract has a late fee: the amount and
  when it could be added. Otherwise fees are never mentioned.
- Never a total owing and never the word "overdue": only facts about
  this debit, read from the ledger under the rental's lock.
- Subject: "About your payment to [business]".
- A business Renter: its contact's email, as invoices are. Never a
  driver.
- **Limits** (the regulators' guideline, stress test C5): at most 3
  failure emails in any 7 days and 10 in any 30 for a rental; past
  that the Renter's email is held, the row says so, and the rental
  page shows the business "Email to the Renter held: three already
  sent this week". Sent only between 7:30am and 9pm in the business's
  timezone. Failures recorded together go in one email.
- A failed bond payment (a Renter paying a bond by bank debit) is told
  the same way, with the Renter's payment link. No second try.
- SMS waits for a provider (approved 3 Nov). The rental page shows the
  Renter's phone for the business to call.

**Sent once**

- A notice row for each failed debit and reader is written in the same
  database step that records the failure, with the rental locked. A
  unique rule means Stripe's message arriving twice, or the follow-up
  reading the same failure, adds nothing.
- The follow-up job (six times a day) sends what is waiting and marks
  it sent. A send that fails is tried again for 3 days; then the
  dashboard is the record and the row says so.
- The row keeps which debit, which reader, when, and which wording
  version. Never the address or the text.
- Only the test inbox exists today. Real sending waits for Postmark,
  already a launch item for every email.

**Also in this step** (left by the money reviews)

- "Record this payment" from a failed or closed debit or bond payment
  opens "Record a payment" with that debit's charges ticked, and links
  the new payment to the closed one.
- "Payments to check" gets a "Checked" tick (who and when) and pages
  past 50.
- A charge whose debit the bank took back reads "Taken back by the
  bank", not "Already paid".

#### What 6b built, part 1: telling people (13 Dec 2026)

Migration `0073_failure_notices`. Step 6b is built in two parts, each
reviewed by itself. This part is "telling people". Part 2 (migration
0074) is the three leftovers under "Also in this step": "Record this
payment" from a closed debit, the "Checked" tick and paging on Payments
to check, and "Taken back by the bank".

The choices made while building, each the cautious one:

- **A notice is written with the failure, never later.** One row per
  failed payment, reader (the business, the Renter) and reason, in the
  same database step that records the failure as final, with the rental
  locked. The reason is part of it because one debit can fail twice: a
  debit we marked "not sent" that Stripe had after all and the bank
  then bounced is news again, and its first notice, if still waiting,
  is withdrawn. A debit that is only "not sent for now" (it will be looked up
  again) writes none until it is final. The Renter's row is written
  only where the table above says the Renter's bank was the reason. A
  bond payment gets one only when it was a bank debit that failed. A
  direct debit that ended gets one only when it went from working to
  ended while the Renter has a car out; never for one replaced by a
  newer one. It names the Renter's rental that is out longest, and one
  whose debits are paused only if no other is out. Where a debit under
  it failed with the reason about the account holder (the bank says
  they may have died), the Renter's address is never emailed about its
  end either.
- **One email, not two, for a failure that ends the direct debit.** The
  failed debit's email says the direct debit has ended, from the
  failure's own reason: it does not wait for Stripe's separate word of
  the end, which can arrive before or after. The direct debit's own
  notice waits 15 minutes; if the failed debit's notice is going in the
  same email it goes with it, and if that email already went it is
  marked "covered". It is covered only by an email that was really
  sent: where the failed debit's notice came to nothing (paid another
  way, held, no address, given up), the Renter is still told the direct
  debit ended, by itself. If the two arrive more than 15 minutes apart,
  two emails can go. A failed bond payment never says a direct debit
  ended: a bond is paid on Stripe's page, under none.
- **Sent by the follow-up job only** (six times a day), as a second
  part of that job, Renters first and then the business. What it cannot
  reach is counted for AGS's alert but never makes the job redo debits.
- **The business's email:** one per run, listing every problem waiting
  (up to 50; the rest go in the next run), at any hour, to the email in
  Business details or else its User's sign-in email. The subject names
  no Renter. A payment whose outcome is not known (cut off when Stripe
  was disconnected, not matching our record, cancelled in Stripe) is
  headed "to check", never "not paid". The reason is in plain words, except where the bank
  says the account holder may have died: an email can be read by more
  people than the rental's page, so it says "The reason is on the
  rental's page".
- **The Renter's email:** one per rental per run, covering the failures
  recorded together. Only between 7:30am and 9pm on the business's
  clock, and from 9am on a Saturday or Sunday (the plan said 7:30am
  every day; the guideline's weekend hours for phone calls are 9am to
  9pm, and the cautious reading is kept for email too). At most 3 in
  any 7 days and 10 in any 30 for a rental, judged when the email would
  go; past that the notice is held for good and the business's screens
  say so ("three already sent in the last 7 days", which is what is
  counted, where the plan had "this week"). Not sent, and the row says why, when: the rental's debits are
  paused; the Renter has no email address; the business has no phone or
  email in Business details for the Renter to answer to (a new state,
  "no contact": an email that leaves nobody to ask is not sent); the
  debit's charges were paid another way, or tried again, before the
  email could go; a new direct debit is already working or being
  checked; the bond is no longer to collect; the Renter is archived.
  All of that is decided at every run, at any hour, so the business's
  email never says "will be emailed" of a Renter who never will be;
  only the sending itself waits for the hours.
- **What the Renter is told:** the amount, what it was for (the
  charges' own words from the ledger), that their bank did not pay it,
  "We will not try this debit again automatically" (step 6c will give
  the day of the second try instead), the business's "How to pay" text,
  and the business's name and contact details. Never the bank's reason,
  a total owing, a fee, or the word "overdue". No late fee is mentioned
  until step 6f adds it to the contract.
- **A payments link goes in the Renter's email** only where the direct
  debit ended (and no new one is in hand) or a bond payment failed, and
  only while Stripe is offered to Renters. The system issues it (the
  activity log says so); like any new payments link it replaces the
  rental's earlier one (only one may be in play), lasts as long as any
  other, and needs the one-time code on a new device. It goes to the
  address read under the Renter's lock at that moment. The link is
  saved before the email is sent, as every link is (review KS-5), so a
  link that failed to save is never emailed. If the email then does not
  go, the link is cancelled at once so the rental's page never shows a
  link nobody holds, and the next run makes a new one. Known limit: the
  rental's earlier link has stopped working by then, until that next
  run a few hours later.
- **Sent once.** A row is taken (its try counted, with the time)
  before the email is sent and marked sent after. Two runs cannot both
  send: taking a row is one database step that succeeds only for a row
  still waiting that nobody took in the last 10 minutes, and a run
  sends only what it took. (The taking itself is not written to the
  activity log, an exception to rule 19: it is not a change a person
  would look up, and every change of state is logged.) An email
  that was sent but could not be marked (a crash in between) goes again
  at the next run: at least once, never silently lost. A send that
  fails is tried at each run for 3 days, then the row says "gave up"
  and the business's screens say to call. An archived business sends
  nothing and is no longer visited. A business with no address to be
  told at is reported to AGS at each run until its notices are given
  up.
- **What is kept:** which payment or direct debit, which reader, the
  failure reason (the code), the state, when it was sent, the tries,
  and the wording version (1).
  Never the address or the text. The activity log records each notice
  made, each change of state and each send as the system's.
- **Needs attention.** An Overdue line whose debit failed now says why
  and what happens next ("No automatic second try", or "Ask the Renter
  for a new direct debit"; "We'll try again on or after …" comes with
  step 6c). Two new red kinds: "Refused: over your Stripe limit" (one
  line for the business while a limit refusal is the latest try of
  money still late, opening Settings → Payments) and "Direct debits
  ended" (one line per Renter with a car out whose direct debit has ended and who
  has no new one working or being checked). Left out of
  "Direct debits ended": a rental whose debits the business has paused,
  everything while Stripe is not ready for the business, and a Renter
  whose Overdue line already says the direct debit ended (one alert,
  not two; once that money is paid the "ended" line takes over).
- **The rental's page.** Each failed debit says what happens next and
  where the Renter's email stands ("An email was sent to the Renter on
  …", "will be emailed", held, no address, no contact details, could
  not be sent, not emailed because it was no longer needed, or "The
  Renter is not emailed about this one"). A failed bond payment and an
  ended direct debit say the same; under an ended direct debit the line
  is about that direct debit only, never an older one's.
  The Renter's phone is shown with a Call link while anything failed or
  the direct debit ended (SMS waits for a provider).
- **A debit cancelled in the business's own Stripe account** is now
  heard at once (`payment_intent.canceled`) and fails with a reason of
  our own, "Cancelled in Stripe, so nothing was taken" (who cancelled
  it is not read), dated by Stripe's own time of the cancelling. How it arrived is "not known" (no bank
  reported anything), so it is never put on the Renter's bank: no email
  to the Renter, and later no second try or fee. A debit that failed at
  the bank and was cancelled afterwards keeps the bank's reason and
  the bank's day.

**Review (13 Dec 2026).** Deep review by three separate reviewers, each
finding then checked by two independent checkers. Nothing moved money
wrongly. Fixed, each with a test: two runs at once could both email the
business; a Renter could be left never told that their direct debit
ended while the page said they were; the business could be told "will
be emailed" of a Renter who never would be; a failed bond could be
worded as a direct debit ending; a debit failing a second time told the
business nothing; the email could go with no way to reach the business;
a notice of an older direct debit could show under a newer one; two
Needs attention lines for one failure; and smaller wording points.

Left as the approved plan has them, for the lawyer (launch checklist):
the limits are counted per rental, not per person; national public
holidays are not known to the app. Known limits written in the launch
checklist: a split charge whose failed instalment was paid by hand can
still email the Renter about that debit; the hours and the job's time
budget are checked per rental, not per second; the over-limit count
counts each failed try (only first tries exist until 6c); a direct
debit that failed its set-up checks also reads "Direct debit ended";
after a wrong-BSB failure the Renter's email carries no link for a new
direct debit, though the business is told to ask for one (what Stripe
does to the direct debit then is a sandbox check).

#### What 6b built, part 2: recording and ticking off (13 Dec 2026)

Migration `0074_payment_checks`. The three leftovers under "Also in this
step".

The choices made while building, each the cautious one:

- **A small table, not two columns.** `payment_checks` holds what the
  business said of a failed payment or a cut-off Stripe page: a plain
  "Checked" (who, when), or the entry it made by hand for the payment.
  The plan had "checked at and by whom" on `payments`; a Stripe page cut
  off by the disconnect is not a payment yet needs the tick, and the tie
  between a hand entry and its payment needs a home. Added to, never
  changed.
- **"Record this payment"** sits on the failed payment's own row on the
  rental. For a debit it opens the rental's "Record a payment" with the
  charges of that debit still owing already ticked; for a bond payment,
  "Record bond received". The entry is tied to the payment under the
  rental's lock, so a payment is recorded once. A reversed entry no
  longer stands for it, so it can be recorded again (and comes back to
  the list).
- **"In Stripe: it shows as paid in my Stripe account"** is a third
  choice of "How". The entry then keeps the payment's own method (direct
  debit or card) and must be for exactly the payment's amount. It stays
  the business's own entry: it can be reversed here, and nothing reads
  it as money Stripe told us of.
- **"Checked"** on Settings → Payments → Payments to check takes a row
  off the list, off the rental's Bond card note and off the Renter's
  page ("we could not confirm your bond payment"). It adds nothing to
  the rental and has no un-tick. A payment recorded from its own row
  leaves the list by itself. A plain "Record a payment" or "Record bond
  received" that names no payment ticks nothing off.
- **A cut-off Stripe page gets "Checked" only.** It has no payment of
  ours to tie an entry to: the bond is recorded as bond received, then
  the page is ticked off.
- **25 to a page**, as every other list (the plan said "pages past
  50"), with the shared Pager (new in packages/ui; the shared list uses
  it too).
- **"Taken back by the bank"**: a part left out because its charge's
  earlier debit was lost in a dispute now says "An earlier debit for
  this was taken back by the bank, so it is not debited again. If it is
  still owing, collect it another way", never "Already paid".

**Review (13 Dec 2026).** Deep review by three separate reviewers, each
finding then checked by two independent checkers. No way for one
business to reach another's records was found. Fixed, each with a test:

- A debit we have no record of sending ("Not sent to Stripe") could be
  recorded as found in Stripe, and Stripe's later news of the same debit
  would then have counted its money twice. Such a debit is the one
  failed payment that can still become a paid one, so it is never tied
  to a hand entry: no button, refused by the app and by the database.
- "Checked" could be pressed on a Stripe page the Renter could still pay
  on (it lasts an hour). The row now says when it can be ticked off, and
  the app refuses it until then.
- A debit cancelled in Stripe ("nothing was taken") opened as "In
  Stripe: it shows as paid", and its button never went away. Only a
  payment cut off by the disconnect and not yet checked opens that way
  or keeps its button with nothing owing.
- "Payment recorded", and warnings such as "held twice, refund one",
  vanished with the button as the page redrew. The pop-up and what it
  said are now kept when the button goes.
- The form opened at the whole debit even when part of its charge was
  already paid; it opens at what is still owing. A bond form no longer
  opens as "In Stripe" for an amount that is always refused.
- A rent week with a later correction lost its button once the week's
  first line was paid: the match is now by whole charge.
- The database now ties an entry only in the transaction that writes
  it, and the migration takes its locks at once, first.
- Wording: what "Checked" asks (naming the car and Renter, and what to
  do if it was paid); the list's instructions; the Bond card note points
  to the payment's own row; the refund note shows only for money found
  in Stripe; lines that were stale once a payment was recorded.

Judged not defects by both checkers and left: the unique rules without
the business's ID (IDs are unique by themselves), and filtering the
database rule's look-ups by business (the links already do).

Known limits, written in the launch checklist: "Checked" has no un-tick;
a failure that needs checking but was not cut off by a disconnect (not
matched, or cancelled in Stripe) is not on the Settings list; after a
tick the keyboard's place falls to the top of the page (the new count is
read out).

### 6c. The second try

Detailed plan, checked against the code as built:
docs/plans/phase-4-slice-6c.md (approved by Abhi 19 Dec 2026; part 1 of
3 built that day on the working branch, see "What part 1 built"). It
counts "two failures in a row" per direct debit, not per rental (Abhi,
19 Dec).

- **Which failures:** only `refer_to_customer` on a weekly or one-off
  debit the app made. Never a debit the business asked for with the
  button (they decide).
- **When:** the day the failure was recorded, in the business's
  timezone, plus the rental's setting in working days (default 3;
  0 to 5; 0 turns it off). Made by the nightly debit run on the first
  night on or after that day. Shown everywhere as "on or after".
- **Booked at the moment of failure:** a second-try row is written in
  the same step as the failure and the notices: which debit, the day,
  and what became of it (booked, made, nothing owing, lapsed, stopped).
  One per failed debit, by a unique rule. The Owing list, the email
  and the late fee all read this row.
- **How much:** each part is sized afresh by the shared rule the
  nightly run uses: no more for a charge than the list shows, and no
  more in all than the balance less what is on its way. A Renter who
  paid $100 cash for that week is debited $250. Paid in full, or under
  Stripe's 50c minimum: no debit, recorded as "nothing owing".
- **A new debit of its own** at Stripe, with its own reference; the
  old one is never sent again.
- **Which direct debit:** the Renter's active one that night. None
  active: no second try, and the business is told why.
- **A one-off charge's part** needs a fresh notice: the failure email,
  which states the new day, is recorded as that notice, and it must
  have gone at least the one-off notice days before the second try's
  day. No email in time (no address, held by the limit, the send
  failed, or the second-try setting is shorter than the notice days):
  the second try carries the rent only and the business is told the
  charge was left.
- **A second try** waits for the Renter's email about the failure (Abhi,
  29 Dec 2026; the outline first said a rent week did not wait). It is
  made the first night after the email has gone, on or after its day;
  an email that ends unsent holds nothing up.
- **It lapses, never fires late.** Not made while the business is
  suspended, the rental's debits are paused, or the rental is closed or
  cancelled. If that clears within 7 days of the day, it is made; after
  7 days it lapses and the money shows as "Not being collected".
- **The nightly run visits it.** A second try is exempt from "only
  weeks begun in the last 7 days", and a rental that is back (not
  closed) is visited while it has one booked.
- **A debit never sent gets one re-send** the first night after it is
  final, while its week is inside the 7 days. This is separate from
  the second try and never counts against the Renter. It covers a
  debit dropped unsent because the list fell below it (found 13 Dec).
- **At most three tries on a part by the app**, never two for the same
  reason: first, one re-send, one second try.
- **If the second try fails:** no more automatic tries. The business is
  told; the Renter is told there will be no further try and how to pay.
- **Two failures in a row** (decided by Abhi 13 Dec): when a rental's
  two most recent debits both failed at the Renter's bank, its
  automatic debits stop until the business turns them back on. The
  business is told at once, on Needs attention and by email, with the
  resume button on the rental. A second try still booked lapses as for
  any pause. It is logged with the actor "system".
- **Setting:** Settings → Payments, "Try a failed debit again after
  [3] working days". Copied onto each rental (rule 14); a rental made
  before this is built reads the default, 3.

### 6d. Debit what's owing now

- On the rental's Money card, when the Renter has an active direct
  debit and the business is ready for Stripe payments.
- **The same tick list as "Record a payment".** The business ticks
  what the debit is for. Beside each line: what the list shows owing,
  and "$350 on its way" or "Booked for Thu 19 Nov" where a debit
  already covers it (those cannot be ticked).
- **What can be ticked:** a rent week, including one never debited
  (week 1, a week skipped by a pause) and one whose tries are used up;
  a one-off charge with a current notice whose day has come. A one-off
  charge without one shows "Give notice first". A charge whose debit
  the bank took back is never offered.
- **The amount is the ticked lines**, each sized by the shared rule.
  At least Stripe's 50c. "Are you sure?" names the Renter, the amount
  and the charges.
- **One live try per part** stops two phones: the second press gets "A
  debit for this is already on its way". A different week on the
  second phone is fine.
- **The Renter is emailed at once** by the app: the amount and what it
  is for. Stripe sends its own notice as well.
- Reserved, sent and recorded as every debit is (reserve, then ask
  Stripe after the database step, our own reference), with the User as
  the actor (rule 19).
- **Refused**, each with its own plain reason: debits paused, the
  business suspended, the direct debit not active, the rental closed
  or cancelled, nothing owing.
- **Never tried again automatically.** A failure is told as any other.

### 6e. The Owing list

- **A worklist, not a new navigation item.** The Renters list already
  shows an Owing column and an Overdue badge. This page is reached
  from Home's new "Owing: N Renters, $X" and from Renters. Its path
  goes in lib/paths.ts. **A mockup in the agreed look is made and shown
  to Abhi before it is built** (rule 34).
- **One row per Renter owing**, on the shared list that is a table on
  wide screens and cards on phones (`DataList`): name, total owing,
  how late (not yet late; 1 to 7; 8 to 14; 15 to 30; over 30 days),
  last payment, and their rentals under them.
- **How late** comes from the same per-charge list Overdue reads, in
  the business's own calendar days. The two can never disagree.
- **Every owing charge says how it will be collected:** "Debit on its
  way", "Debit booked for [date]", "Trying again on or after [date]",
  or **"Not being collected"** with why (second try failed; no direct
  debit; debits paused; over your Stripe limit; taken back by the bank;
  a week the debits skipped; the rental is closed). From each: "Debit
  what's owing now" or "Record a payment" with that charge ticked.
- Money on its way or booked is shown apart and never counted as late.
- A Renter with credit on another rental: the credit is shown as a
  note, not set against the debt (moving credit between rentals is not
  built).
- Closed and cancelled rentals that still owe are listed. A bond never
  confirmed after a Stripe disconnect is listed as "To check".
- Sort by amount or oldest; filter by how late (nuqs, as other lists).
- **Worked out from the ledger every time** (rule 11), and fast: one
  database sum finds the rentals that can owe anything (a balance
  above zero, or a debit on its way or booked); only those are read
  in full. A test proves the short-cut never hides a rental the full
  reading would list. Measured in the database tests with 500 Renters
  and two years of weeks, with a time limit that fails the build.
- AGS admin sees none of it (rule 5).
- **Demo data** gains a failed debit, a second try booked, a late fee
  and Renters owing in each band, so every screen can be looked at on
  the dev site (today it has no debit at all).

### 6f. The late fee (last, and off by default)

- **Settings → Payments:** "Charge a late fee" (off) and the amount
  (money box). Copied onto each rental (rule 14): turning it on changes
  new rentals only. The help text says the amount should reflect what
  a late payment really costs the business, and to check it with an
  adviser.
- **Only if the contract says so:** a new merge field "Late fee" for
  contract templates prints the amount and the grace days. A rental
  gets late fees only if its signed contract's template has that field
  (`mergeFieldsUsed`). The template page warns when the setting is on
  and the field is missing.
- **A missed rent week gets one fee when all of these are true:**
  1. the rental's own settings have the fee on and its contract has
     the field;
  2. the week's rent shows at least the fee's own amount still owing
     on the list, and its grace days have passed (the rental's own
     copy of the grace days, counted from the charge's date);
  3. nothing for the week is on its way, booked, or waiting for a
     second try or a re-send;
  4. the Renter's bank was the reason: the week's latest try failed in
     one of the three "Renter's bank" rows; or the week was never
     debited because the Renter has no direct debit (none was ever set
     up, or the Renter or their bank ended it);
  5. the rental's debits are not paused, and the rental is out or back
     (not closed or cancelled).
- **Never** where the app was meant to debit the week and did not try
  (paused, suspended, skipped, over the Stripe limit, never sent),
  where the failure was ours or Stripe's, or where the direct debit
  stopped working because the business disconnected Stripe.
- **Never for a week the Renter had paid until their bank took the
  debit back** (a dispute). The business can add a charge by hand.
- **Rent weeks only.** Never on a fee, a toll, a fine or any charge
  entered by hand. A rental without weekly rent gets none.
- **Added by the system**, not a User: a new system path adds the
  charge (actor "system" in the activity log), decided with the rental
  locked, in the nightly run after outcomes are read. The run visits
  every rental that is out or back and has the fee on, whether or not
  a debit is due. A unique rule
  allows one fee per rent week for good, so a re-run adds nothing and a
  reversed fee is not added again.
- **It is a one-off charge:** its own invoice, emailed at once, dated
  the day it is added. It is collected the way the rental collects
  one-off charges (the default is "Invoice only"), with notice like any
  other.
- **Taken back when it should not have been charged:** recording a
  payment dated inside the grace days for a week that has a fee asks
  "Reverse the $25 late fee?" (yes by default). Reversing a rent week
  altogether offers the same. A week later part-credited keeps its fee.
- **Switched on only after** the lawyer's answer on the wording and on
  L-01, and the accountant's on GST (launch checklist).

## Screens

Rental page (failure reason and what happens next; "Debit what's owing
now"); Needs attention (two new kinds); Settings → Payments (second-try
days, late fee); the Owing page (mockup first); Home ("Owing");
"Payments to check" (Checked); the template page's late-fee warning.
All from existing packages/ui pieces. Every new field follows rules 28
and 31: the days box takes digits only and stops at one digit; the fee
is the shared money box.

New emails in packages/email, from the shared layout: debit not paid
(business; Renter), no further try (Renter), direct debit ended
(business; Renter), over your Stripe limit (business), bond payment not
paid (business; Renter), a debit you were not expecting ("Debit what's
owing now", Renter).

## Database changes (migrations from 0072)

One migration per step that needs one. Each is backwards compatible,
proved on a filled database, sets a lock timeout where it takes a
table lock, and is not merged while the nightly jobs run.

- **6a.** `debit_items`: try number and kind; the unique rules above;
  the part trigger checks "every earlier try has ended". `payments`:
  how the failure arrived; Stripe's own time of the outcome. The
  functions and views that count "parts dealt with" count parts.
- **6b.** `debit_failure_notices` (debit, reader, state, tries, sent
  at, wording version; unique per debit and reader).
  `mandate_end_notices` (one per direct debit). `payment_checks`
  (migration 0074): what the business said of a failed payment or a
  cut-off Stripe page, in place of "checked at and by whom" on
  `payments` (see "What 6b built, part 2").
- **6c.** `debit_retries` (the failed debit, kind, due day, what became
  of it, the debit it made; unique per failed debit and kind). The
  one-off notice rule accepts the failure email as a fresh notice. The
  part rule (`app.check_debit_item`) also checks which failure each kind
  of try follows and locks the earlier tries' payments while it reads
  them (see "What 6a built").
- **6d.** A new payment purpose for a debit the business asked for;
  who asked.
- **6e.** An index only if the measurement asks for one.
- **6f.** `late_fees` (the rent charge line and the fee line it made;
  unique on the rent charge line; added to, never changed).
- Every new table: `operator_id NOT NULL`, links that include
  `operator_id`, row-level security on and forced, the web app's login
  only, no grant to admin.
- Settings (second-try days, late fee and amount) live in the existing
  settings document (Zod, packages/core/src/settings.ts). Grace days is
  the existing `paymentGraceDays`.

## Tests

- **Whose failure:** every code Stripe lists has plain words and a
  row; the two limit codes show the reminder and never email a Renter;
  an unknown code emails nobody but the business.
- **Tries:** a second row for the same part and kind is refused; a new
  try while one is live is refused; "parts dealt with" unchanged by a
  second try in all ten readers; the filled-database proof.
- **Second try:** made once, on the right day, across a weekend and a
  daylight-saving change, in Perth and Sydney; sized after cash ($250,
  and nothing); never for an ended direct debit, a limit refusal or
  our own failure; skipped while suspended or paused and lapsed after
  7 days; the run twice makes one; a failed second try makes no third;
  a one-off part only with its fresh notice; a returned rental still
  gets its second try; two failures in a row stop the debits.
- **Money (deep review, two checkers per finding):** the many-ledgers
  test with failed, pending, second-try and business-asked debits: no
  debit ever takes more for a charge than the list shows, or more in
  all than the balance less what is on its way.
- **Debit what's owing now:** two presses make one debit; a line on
  its way cannot be ticked, on the server as well as the screen; a
  one-off without notice refused; each refusal reason.
- **Notices:** once each when Stripe's message arrives twice; a failed
  send retried, then given up after 3 days; the 3-in-7 and 10-in-30
  limits; the hours; nothing private in the email, the subject or the
  logs (rule 7); a business Renter's driver is never emailed.
- **Late fee:** off by default; only with the contract field; once per
  week (run twice adds one; reversed is not re-added); none while a
  debit or second try is to come; none for our failures, a limit
  refusal, a paused rental or a skipped week; none under the fee's own
  amount; none after a dispute; GST per the type; the reversal offer.
- **Owing list:** the bands to the day (7/8, 14/15, 30/31), Perth and
  Sydney, across a daylight-saving change; "how it will be collected"
  for every case; credits and reversals; a Renter with two rentals;
  500 Renters inside the time limit.
- **Tenant isolation:** business A cannot see B's Owing list, notices,
  second tries or late fees; a failure on A's Stripe account cannot
  email B's Renter or book a second try on B's rental.
- **Browser (rule 33):** the Owing page at 375px and wide, keyboard
  only, filters; "Debit what's owing now" with its tick list and "Are
  you sure?"; the settings forms; axe (WCAG 2.2 AA); download budgets
  for the new page and the rental page.
- **Tests owed from the reviews** that this slice takes on: two
  disputes on one debit; a refund or dispute before "succeeded"; the
  browser-test helper that records debits without parts.

## Needs Stripe's sandbox (before any live business)

Nothing below is assumed; each is proved on the dev site with Stripe's
test bank accounts and written up.

- How a limit refusal arrives (at once or later) and under which code.
- That Stripe's list of events gives the time a debit cleared or failed
  for a business's own account, and whether Stripe's newer events list
  can be asked for one payment's events (the search 6a built looks
  through every payment the business took since the debit).
- What a debit cancelled in the business's own Stripe account sends,
  and when.
- That each failure code is where the app reads it.
- What a failed debit costs and where Stripe reports the A$2.50.
- Whether Stripe's own emails reach the Renter for a business's direct
  charges, and how they read.
- A dispute, end to end; whether a paid debit can ever turn to failed
  without one (Stripe's pages do not say).
- Which Stripe time gives the day a debit cleared when read later.
- The whole cycle: fail, email, second try, clear; fail twice.

## Legal notes (in docs/legal-notes.md with this plan)

- **Consumer lease (L-01):** for the lawyer before launch.
- **Late fees:** by contract only; unfair contract terms and the
  penalty rule; GST for the accountant; the late fee stays off until
  answered.
- **Second try and "Debit what's owing now":** the Direct Debit
  Request and the rental contract must allow them; the notice each
  needs.
- **Telling the Renter:** facts only, no bank reason, limits on how
  often and when, the business named with its contact (Spam Act s 17).
- **Hardship:** the business can pause debits, which stops second
  tries, emails and fees; said in the Operator help text.
- **Credit reporting:** the app reports nothing to anyone.
- **Records:** notices, second tries and late fees are kept 7 years.

## Decisions

Asked one at a time in chat on 13 Dec 2026; both are answered.

1. **A late fee only where the Renter's bank was the reason, and only
   after any second try has failed.** The outline of 3 Nov said one fee
   per missed week after the grace days, for every Renter. Tradeoff:
   fewer fees and later ones; in return no Renter is charged for a
   failure that was ours or Stripe's, or while the app is still trying.
   **Decided by Abhi 13 Dec 2026: yes, only the Renter's bank.**
2. **After two failed debits in a row at the Renter's bank, stop that
   rental's automatic debits until the business turns them back on.**
   Stripe may cancel a direct debit after three in a row, and each
   failure costs the business A$2.50. Tradeoff: a Renter who would
   have had the money next week is not debited until the business
   presses resume; in return the direct debit survives and nobody
   pays for debits that were going to fail. **Decided by Abhi 13 Dec
   2026: yes, stop and tell.**

Chosen without asking, because the choice was clear (Abhi's standing
instruction of 8 Nov). Say if any should change:

- No holiday calendar: weekdays only (stress test C7).
- No late fee for a week the Renter had paid until their bank took it
  back.
- The Renter's email never gives the bank's reason.
- The Owing list is its own worklist page, with no new navigation item.
- The business's emails go to the Business details email, else the
  User's sign-in email.
- "Debit what's owing now" emails the Renter at once and waits for no
  notice period, for charges already invoiced or scheduled.
- SMS waits for a provider (as approved).
- The second try stays on by default at 3 working days (as approved),
  now that Stripe's A$2.50 for a failed try is known; the business can
  turn it off.

## Senior review of this plan

- **Money:** nothing is added to or taken from the ledger on a failure.
  Every debit this slice makes (second try, re-send, the business's
  button) sizes each part by the one shared rule and is capped by the
  whole rental, so no Renter is debited twice for the same money. A
  late fee is an ordinary charge line with its own GST, once.
- **Idempotency:** one second try per failed debit and one live try per
  part, both by database rules; our own reference per debit at Stripe;
  notices unique per debit and reader, written with the failure; one
  late fee per rent week for good. Every job can run twice.
- **Locks:** the rental first, then the debit; Stripe is never called
  while rows are locked; anything that acts on "overdue" decides under
  the rental's lock, not on a screen's unlocked read.
- **Tenancy:** Stripe events are matched by account (rule 3); jobs set
  one business at a time; every new query names the business; new
  tables have forced row-level security; admin has no grant.
- **Activity log (rule 19):** every notice, second try, stop, button
  press and late fee is logged, with the actor "system" for what the
  app does by itself. Never an address, a reason from the bank in a
  Renter's words, or any bank detail (rule 7).
- **Found and fixed while refreshing:** the database would have refused
  every second try; a second try for a one-off charge would have been
  refused by the notice window; a returned rental's second try would
  never have been made; a limit refusal would have emailed the Renter
  and cost them a fee; "failed" would have stuck to a week whose second
  try cleared; a debit with no parts would have left its charges
  showing as late and paid the wrong charge; three failures inside
  nine days could have ended the direct debit; a Renter could have had
  four emails in nine days, one at 3:30am.
- **Edge cases:** a Renter who changes bank between the failure and
  the second try; a split charge with one part failed; a correction
  added to a week already paid; six weeks unpaid (six fees, flagged
  for the lawyer); a business Renter; a rental with no weekly rent; a
  Renter owing on one rental and in credit on another.
- **Scale:** the Owing list is measured at 500 Renters with a limit
  that fails the build; no read names rows one by one.
- **Still open, honestly:** everything under "Needs Stripe's sandbox";
  the bank debit scheme's own rules could not be read (the payments
  network's site was not reachable); the lawyer's answers.

## Not in this slice

- SMS to Renters (no provider yet).
- Payment plans as their own feature, collections, or reporting to a
  credit agency.
- Moving credit from one rental to another.
- Closing a rental with money owing (slice 7: it stays on the Owing
  list).
- Money totals on the dashboard beyond the Owing count (slice 8).
- May a charge entered by hand be dated any day (B-04): stays on the
  launch checklist; the late fee counts rent weeks only, so it cannot
  attract one.
