# Money review A: Stripe and debits

Started 10 Dec 2026. Docs only: no code, test, migration or package was
changed. Brief: docs/plans/fable-money-review-brief.md (Package A).
Branch: `ccr-46704b59-jjyhfo`.

## Progress

- [x] A1. Map a debit's life
- [x] A2. Doing it twice, or out of order
- [x] A3. Who is it for (tenancy)
- [ ] A4. Money arithmetic
- [ ] A5. Dates and time
- [ ] A6. What gets written down
- [ ] A7. Triage the known leftovers
- [ ] A8. New findings, then checkers
- [ ] A9. Gaps in the tests
- [ ] A10. Summary and finish

If this session is cut off: start a new one with the same prompt; it
resumes at the first unticked step.

## Summary for Abhi

(Written at step A10.)

## A1. A debit's life

A debit is one row in the `payments` table. This is every state it can be
in and every way it moves, as the code stands on 10 Dec 2026. "Ledger" means
the Renter's record of what they owe and have paid. Slice 6 builds on this
table.

### The states

| State (what the screen says) | In the database | Counts as "on its way" when the next debit is capped? |
| --- | --- | --- |
| **Reserved** (shows as "Waiting for the bank") | `pending`, no Stripe ID | Yes |
| **On its way** ("Waiting for the bank") | `pending`, Stripe ID saved | Yes |
| **Paid** | `succeeded` | No (its payment line is on the ledger instead) |
| **Failed: refused by Stripe at once** | `failed`, Stripe's code, sometimes a Stripe ID | No |
| **Failed: bounced by the bank** | `failed`, Stripe's code, Stripe ID | No |
| **Failed: not sent** ("Not sent to Stripe") | `failed`, code `not_sent`, no Stripe ID | No |

The fourth status the table allows, `refunded`, is never set on a debit: a
refund or dispute adds ledger lines and leaves the debit "Paid".

### The moves

| # | Move | What changes | What goes on the ledger | What guards it |
| --- | --- | --- | --- | --- |
| 1 | **Reserve a week's debit** (nightly run, 18:00 UTC) | New row, Reserved. Its parts go in `debit_items`. Logged as System. | Nothing | Rental locked first; the database allows one debit per rental, week and attempt (`payments_one_debit_per_week`); each charge part goes in one debit only (`debit_items_one_per_part`); amount capped at owing less on-its-way, skipped under 50c (debit-reserve.ts:250-322) |
| 2 | **Reserve a "Debit on [date]" charge** (nightly run) | New row, Reserved | Nothing | As 1, plus the database refuses a one-off part outside the notice the Renter was emailed (migration 0064, `check_debit_item`) |
| 3 | **Ask Stripe, Stripe says "made"** | Reserved → On its way; Stripe ID and fee saved | Nothing (BECS never clears at once) | Asked after the reserving transaction, with key `debit:{payment id}`; saved under the rental lock (debit-send.ts:105-132) |
| 4 | **Ask Stripe, Stripe refuses** | Reserved → Failed with Stripe's code | Nothing | Only if still Reserved (debit-outcome.ts:229-261). Checked: the answers that mean "busy, ask again" (Stripe's 409 and 429) are not treated as a refusal; they count as no answer (move 5). Every refusal is shown as "The bank did not pay it", even one that never reached the bank (finding A-03) |
| 5 | **Ask Stripe, no answer** (timeout, Stripe down) | Stays Reserved | Nothing | Left for recovery; never failed on a guess |
| 6 | **Recovery, ask again** (Reserved 15 minutes to 23 hours) | As 3 or 4, same key so Stripe gives its first answer | Nothing | Only while the business is not suspended, Stripe is ready and the rental is not paused. **Gap:** the nightly run comes 24 hours later, so this window is never met by the schedule (finding A-01). Does not re-check that the car is still out or the direct debit still usable (known leftover W12) |
| 7 | **Recovery, look it up** (Reserved over 23 hours, or it can no longer be made) | Found at Stripe: as Stripe says. Not found: → Failed "not sent", never sent again | A payment line if Stripe says it cleared | Matched by our payment ID in Stripe's metadata, only if amount, customer and direct debit agree (debit-run.ts:75-100) |
| 8 | **Stripe's message "processing"** | Reserved → On its way if our answer was not saved yet | Nothing | Business found from the event's account only; event ID recorded once in the same transaction; the debit read back from Stripe, never from the message |
| 9 | **Stripe's message "succeeded"** | On its way → Paid; fee saved | **Payment line** "Direct debit received" for exactly the debit's amount, dated the business's own day; then the receipt | One "settled" line per payment (unique index); the database checks the line matches the debit (`check_payment_ledger_line`) |
| 10 | **Stripe's message "failed"** | On its way → Failed with the bank's reason code | Nothing: the charge simply stays owing | Status only moves forward (`check_payment_change`). Nothing else happens today: no email, no retry (slice 6) |
| 11 | **"Not sent" later reported as succeeded** | Failed (not sent) → Paid | Payment line, as 9 | The one way back the database allows |
| 12 | **Refused or bounced, later reported as succeeded** | **Nothing.** Stays Failed | **Nothing, though the money was taken** | **Not guarded:** a log line only (debit-outcome.ts:154-160, 184-189); the database forbids Failed → Paid except from "not sent" (known leftover W11; see A2 for why it is very unlikely) |
| 13 | **Paid, then the bank bounces it later** | Nothing unless Stripe sends it as a dispute | Nothing unless a dispute | **Unknown:** whether Stripe ever moves a BECS debit from succeeded to failed needs the sandbox (known leftover W4) |
| 14 | **Refund made in Stripe** (full or part) | Debit stays Paid | A **refund line** per Stripe refund, of the amount moved; a refund Stripe could not make reverses that line | Once per Stripe refund ID (`payment_ledger_lines_once_per_object`) |
| 15 | **Dispute with the Renter's bank** | Debit stays Paid | Money withdrawn: a **refund line** of the disputed amount. Money given back: a **payment line** | Once per Stripe dispute ID and reason |
| 16 | **7-day sweep** (On its way over 7 days) | Read again from Stripe each night, applied as 9 or 10 | As 9 | Same code as the message, so never twice. The payment line is dated the day we noticed, not the day it cleared (finding A-04) |
| 17 | **Rental paused** | No new debit for that rental. A debit already at Stripe carries on | Nothing | Pause and the run both lock the rental. A week that starts while paused is never debited later, nor is one that started before the pause and was not yet debited (known leftover W7) |
| 18 | **Business suspended** | No new debits. Recovery and the 7-day sweep still finish what was started | As Stripe reports | `debitDayNow` (debit-run.ts:167-178). Weeks missed are not caught up (decision 4) |
| 19 | **Business's Stripe account disconnected** | **Everything stops.** Reserved and On-its-way debits stay "Waiting for the bank" for ever; Stripe's messages for that account are ignored | **Nothing, even if the bank paid** | **Not guarded** (debit-run.ts:279-282, payment-accounts.ts:427-430; known leftover W5, rated High in A7) |
| 20 | **A person presses Reverse on a line Stripe made** | Refused | Nothing | Database trigger `refuse_hand_reversal_of_stripe_line` |
| 21 | **Cash or transfer recorded while a debit is on its way** | The debit is unchanged | The cash payment line | Both lock the rental; the next debit's cap counts both |

### Moves nothing guards (carried into the findings)

- Move 6: asking again never happens on the nightly schedule, so a debit
  Stripe did not answer ends as "not sent" and is never tried again
  (finding A-01).
- Move 12: a "refused" answer is final in our records even if Stripe went
  on to take the money (known leftover W11). A2 explains why this is very
  unlikely: two requests at once are not answered with a refusal.
- Move 19: a disconnected account freezes its debits where they stand
  (known leftover W5).
- Move 13: needs Stripe's sandbox to know (known leftover W4).

## A2. Doing it twice, or out of order

Short answer: nothing here takes money twice or records it twice. One
safety net does not work as designed (asking Stripe again), which is
finding A-01.

| Situation | What happens | Safe? |
| --- | --- | --- |
| **The nightly run twice at once** | Each run locks the rental before reserving. The second waits, then finds the week's slot taken (one debit per rental, week and attempt; one per charge part) and reserves nothing. It sees the first run's row as under 15 minutes old and leaves it alone. Tested ("runs two at once and still asks once") | Yes |
| **The run and a Stripe message at the same moment** | Both lock the rental first, then the debit, so one waits for the other. Whoever is second sees what the first recorded; the payment line can be added once only (one line per payment and reason). Tested in both orders | Yes |
| **The same Stripe message twice** | The message's ID is saved in the same database step as its effect (payment-accounts.ts:443), so a repeat is ignored, and a message whose step failed is not marked done. Even without that, each effect can be recorded once only | Yes |
| **A message we cannot act on yet** (a refund or dispute for a payment we have not recorded) | We answer "not ready" and Stripe sends it again later; it is not marked done (stripe-late-refund test) | Yes |
| **Messages out of order: "failed" after "succeeded"** | We never trust what the message says. We read the debit's state from Stripe at that moment and apply that, so an old message cannot move a debit backwards. The database also refuses Paid → anything | Yes |
| **Refund or dispute before "succeeded" reaches us** | The refund line is recorded against the debit straight away; the payment line follows when "succeeded" arrives or the 7-day sweep reads it. For a few days the ledger can show the refund without the payment (the Renter looks like they owe more). It corrects itself | Yes, with a short wrong balance |
| **Crash between reserving and asking Stripe** | The row stays Reserved. Next night it is 24 hours old, so we do not ask again; we look for it at Stripe, find nothing and mark it "not sent". It is never tried again | Safe (no money moves), but the week is not collected: **finding A-01** |
| **Stripe took the request but our reply was lost** | Stripe's later message is matched to the Reserved row by our own ID that we put on the debit, and only if the amount, the Renter's Stripe customer and the direct debit all agree (debit-outcome.ts:38-90). Failing that, the next night's look-up finds it the same way | Yes. Two parts need the sandbox (known leftovers W9, W10) |
| **Same key used again when it should be** | Asking again uses the same key (`debit:` plus our payment ID, stripe-provider.ts:543), so Stripe gives its first answer and never makes a second debit | Yes, but see next row |
| **Same key used again with a different request** | The debit's description holds the car's rego and the week in the business's timezone. If either changed between the first ask and the ask-again (a car swap, a timezone change), Stripe refuses the repeat as "same key, different request". Our code treats that as "no answer", then looks it up. No second debit | Yes |
| **Two requests with the same key at the same instant** | Stripe answers the second with "busy" (409). The Stripe library retries twice, then reports an error that our code counts as "no answer", not a refusal (checked in the installed library: `stripe/cjs/Error.js:7-30`, `RequestSender.js:212`). So the second sender never marks the debit Failed | Yes. I suspected a bug here and proved myself wrong |
| **Key not reused when it should not be** | After 23 hours the key may be gone at Stripe, so we never ask again; we only look up. That rule is right. The trouble is the schedule: see A-01 | Yes |

**Unverified:** Stripe's own pages (how long a key is kept, the 409
answer) could not be opened from this session: docs.stripe.com is blocked
here. The behaviour above was read from the Stripe library installed in
the project (version 23.0.0), checked 10 Dec 2026. Confirm in the sandbox.

### Locks

- **Order.** Every debit path takes the rental first, then the debit:
  reserving (debit-run.ts:249), saving Stripe's answer and applying a
  message or a re-read (debit-outcome.ts, through `lockPaymentRental`),
  refunds and disputes (stripe-money-back.ts:147-149), pause and resume
  (debit-pause.ts:26), changing a charge's plan (debit-plans.ts:133, under
  the rental). That is the agreed order (docs/plans/business-renters.md,
  "Lock order": the rental is always first) and the same one
  `bond-lock-order.test.ts` proves for bonds.
- **Modes.** The rental is locked "no key update" (the shared `ROW_LOCK`),
  so adding rows that point at it is not blocked. The debit row itself is
  locked the stronger way, FOR UPDATE (debit-outcome.ts:111), on purpose
  and commented. That is safe today because every row that points at a
  debit (its items, its ledger links) is added by a step that already holds
  the rental. Note for slice 6: anything new that adds a row pointing at a
  debit must take the rental first too, or it can deadlock.
- **Stripe is never called while rows are locked.** Reserve, then call,
  then save, in separate steps. Good.
- **Tests run today** (10 Dec 2026, Postgres 17 in Docker): the web app's
  8 debit and Stripe test files, 124 tests, all pass, including the
  two-connection lock-order tests for debit against cash, pause, a one-off
  charge and Stripe's message against the re-read.

## A3. Who is it for (tenancy, rules 1 to 4)

Short answer: I found no way for one business's Stripe message, payment
ID or nightly run to touch another business's rows. Two things are
weaker than the rulebook asks (finding A-06, and known leftover W5).

### Stripe's messages

| Question | Answer | Evidence |
| --- | --- | --- |
| Is the business found only from the message's Stripe account? | Yes. The account ID on the signed message is looked up by one narrow database function; nothing inside the message chooses the business | payment-accounts.ts:420-426; migration 0040 (`app.operator_for_stripe_account`) |
| Are IDs inside the message trusted? | No. Our payment ID on a debit is only a pointer: it is looked up inside the business already chosen, and used only if the amount, the Renter's Stripe customer and the direct debit all match. A Stripe page's rental and Renter IDs are checked too: the rental must be this business's and the Renter must be that rental's. The link ID is tied to the same Renter and business by the database | debit-outcome.ts:38-90; renter-payment-records.ts:440-456; migration 0041:72 |
| Can business A's message touch business B's rows? | No. Everything runs with the database told "this is business A", and the database itself hides B's rows (forced row-level security). Tested: "never applies an event on one business's account to another's debit" | weekly-debits.test.ts:792 |
| Unknown Stripe account | Ignored, answered OK so Stripe does not keep sending | payment-accounts.ts:424-426 |
| Suspended business | Its messages are still applied. Right: the money moved whether or not AGS suspended them | no suspension check in the message path, by design |
| Archived business | Same as suspended. The nightly debit run does not check "archived" at all (known leftover W8) | migration 0063:321-331 |
| Disconnected Stripe account | Every message is ignored, so a debit already on its way is never finished in our records (known leftover W5, rated High in A7) | payment-accounts.ts:427-430 |
| Signature | Checked on the raw text of the message before anything is read from it. Stripe's library applies its usual 5-minute time limit. No signing secret set: 404. No signature: 400. Wrong signature: 400. Any error: 500 and nothing recorded | api/stripe/events/route.ts:24-40; stripe-provider.ts `readEvent`; `stripe/cjs/Webhooks.js:15` |

### The nightly run

| Question | Answer | Evidence |
| --- | --- | --- |
| Secret compared safely? | Yes: both sides are hashed and compared in constant time | cron-auth.ts:7-18 |
| Fails closed when unset? | Yes: the app refuses to start without a secret of at least 32 characters | env.ts:65 |
| One business at a time, context set explicitly? | Yes: the list of businesses comes from a narrow database function that returns IDs only, then each is worked in its own context | due-operators.ts:14-16, 36-63; debit-run.ts |
| Can anything else start a debit? | No. The scheduled route is the only caller of the debit run. No screen or button sends a debit | only import of `runDebitJob` is api/cron/debits/route.ts |

### The database

Read in migrations 0040, 0041, 0043, 0063 and 0064: every money table
(`stripe_accounts`, `stripe_events`, `renter_stripe_customers`,
`payment_mandates`, `payments`, `stripe_checkouts`, `debit_plans`,
`debit_items`, `payment_ledger_lines`, `debit_notices`) has row-level
security both enabled and forced, is granted to the web app's role only
(read and add, plus a few named columns to change; never delete), and is
not granted to the admin app at all.

**Tests run today** (10 Dec 2026): `schema-guards`, `tenant-isolation`,
`admin-app-rights`, `weekly-debits`, `one-off-notice`, `renter-payments`
and `payment-accounts` in `packages/db`: 7 files, 60 tests, all pass.

### What is weaker than the rulebook

- **Finding A-06 (Low).** Rule 1 says every query names the business.
  About a dozen money queries name only the row's own ID and lean on the
  database's row-level security alone, for example locking and updating a
  debit (debit-outcome.ts:109, 195, 252), pausing a rental's debits
  (debit-pause.ts:32, 43), updating a plan (debit-plans.ts:170), and the
  direct debit look-ups by Stripe's ID (renter-payment-records.ts:247,
  389, 398, 460, 483, 496; stripe-tidy-up.ts:70). Nothing leaks today,
  because the second layer holds. But the rule exists so that one layer
  failing is not enough.
- **Note.** The business has the full Stripe dashboard, so it can make
  payments on its own Stripe account that carry our labels. The worst it
  can do is record, in its own books, money that really was paid through
  its own Stripe. It could already record that by hand. No finding.
