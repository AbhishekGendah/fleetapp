# Money review A: Stripe and debits

Started 10 Dec 2026. Docs only: no code, test, migration or package was
changed. Brief: docs/plans/fable-money-review-brief.md (Package A).
Branch: `ccr-46704b59-jjyhfo`.

## Progress

- [x] A1. Map a debit's life
- [x] A2. Doing it twice, or out of order
- [x] A3. Who is it for (tenancy)
- [x] A4. Money arithmetic
- [x] A5. Dates and time
- [x] A6. What gets written down
- [x] A7. Triage the known leftovers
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

## A4. Money arithmetic (rule 9)

Short answer: the sums are whole cents everywhere and add up. One real
problem is in *what* the cap measures against (finding A-05).

| Check | Result |
| --- | --- |
| **Anything that is not whole cents** | None. I searched the debit, payment, Stripe and scheduled-run code for `parseFloat`, `toFixed`, `Math.round`, division and multiplying by 100. The only division is splitting a charge over weeks (`instalmentShares`, weekly-debits.ts:54), which rounds down and gives the odd cents to the first weeks, so the parts always add up to the charge (tested: $100 over 3 weeks is $33.34, $33.33, $33.33). Amounts from Stripe must be whole numbers or the message is rejected (stripe-provider.ts:191-211, 280) |
| **The cap (owing less what is on its way)** | The sum is right (weekly-debits.ts:105-113) and tested. **But it measures against everything owing on the rental, not against the week being debited, and a week that needed no debit stays open for 7 days. A later charge marked "Invoice only, don't debit" is then debited under the week's name, with no notice: finding A-05 (High)** |
| **Under 50c** | Nothing is sent under Stripe's 50c minimum (weekly-debits.ts:112). No row is made, so the same week is looked at again each night for 7 days (which is what opens the door to A-05) |
| **When the cap makes the debit smaller** | The debit's breakdown still records each part at its full amount (known leftovers W2 and N14) |
| **GST on a debit's parts** | A debit carries no GST of its own. GST is on the charge lines; a payment line has GST of zero. Splitting a charge splits cents only. Nothing to round. Whether charge lines have the right GST is Package B |
| **Stripe's amounts** | We send our own row's amount and read Stripe's back as whole cents. A message is matched to a debit only if the amount agrees |
| **Currency: is a non-AUD message refused?** | **No, currency is never read back** (the debit, refund and dispute readers have no currency field: stripe-provider.ts:191-211, 280-292). In practice it cannot differ: we create every debit and bond page in AUD (stripe-provider.ts:343, 434, 448, 531) and an Australian bank debit can only be AUD. Finding A-09 (Low): check it anyway, it is one line of defence for free |
| **Part refunds** | Each refund is its own line for the amount Stripe moved, once per refund. A dispute after a part refund uses the amount the bank actually took. Tested (weekly-debits.test.ts:546) |
| **Negative or zero amount reaching Stripe** | Cannot happen: the database refuses a payment of zero or less, and under 50c nothing is reserved. Refund and dispute amounts must be above zero or the message is rejected |
| **A debit over the business's BECS limit** | Stripe's refusal is saved as Failed with Stripe's code and the reminder in Settings shows again (tested with a stand-in). Which code Stripe really sends is a guess in the code (`amount_too_large`, `payment_method_amount_too_large`, weekly-debits.ts:~227): **needs sandbox**. After the refusal the week is never tried again (known leftover W3), so the business must collect it another way |
| **The Stripe fee** | The fee is saved the first time Stripe shows one, whatever the debit's state, and never corrected (debit-outcome.ts:122-124). So a failed debit can show the fee of the attempt, which is the 13 Nov "Stripe fee $0.40" finding (known leftover W1). What a failed bank debit really costs the business, and where Stripe reports it, **needs sandbox**. Stripe's pricing page could not be opened from here: **unverified** |

## A5. Dates and time (rule 10)

Short answer: the time handling is sound. Daylight saving and timezone
changes cannot move a debit to the wrong day. The weak spot is the gap
between "once a night" and the recovery windows (A-01, A-02).

| Check | Result |
| --- | --- |
| **When the run happens** | The debit run is at 18:00 UTC every day (apps/web/vercel.json), two hours after the rent run at 16:00 UTC. That is 2 am in Perth and 4 am or 5 am in Sydney. At that moment every Australian timezone is on the same calendar day, and none is near midnight |
| **Which day a debit counts for** | "Today" for notice dates is the business's own calendar day at the time of the run (debit-run.ts:177). A cleared debit's payment line is dated the business's day when Stripe says it happened (debit-outcome.ts:217). Exception: when we learn it from the look-up or the 7-day sweep it is dated the day we noticed (debit-run.ts:130): finding A-04 (Low) |
| **Weeks that start near midnight** | A rent week is an exact 7 × 24 hour block from the moment of handover, compared as exact instants, never as calendar days (weekly-debits.ts:69-80). Midnight does not matter. Exactly one week is ever inside the 7-day look-back |
| **Daylight saving (Sydney changes, Perth does not)** | No effect on which week is debited (exact instants). The business's "today" at 18:00 UTC is the same date either side of the change. The debit's description shows the week's date in the business's own timezone (tested for Perth and Sydney in one run) |
| **A business changes timezone** | Notice dates are stored as plain dates and compared with "today" at 18:00 UTC, which is the same date in every Australian timezone, so nothing moves. The description of a debit not yet answered changes, which Stripe refuses as "same key, different request"; we treat that as no answer and look it up (safe, see A2) |
| **"Two hours after"** | Nothing forces the rent run to have finished first. If it failed for a business, the debit run finds no charge for the week and does nothing; the next night's rent run charges it and the debit follows two hours later. Safe |
| **The 15-minute and 23-hour windows** | Under 15 minutes old: left alone. 15 minutes to 23 hours: ask Stripe again. After that: look it up only. **The run comes every 24 hours, so "ask again" is never reached**: finding A-01 (High) |
| **The 7-day windows against a long outage** | A rent week is debited only within 7 days of its start (decision 3: older weeks stay owing and are never debited later). If the nightly run does not happen, or does not reach a business, for 7 nights, that week silently drops out of automatic debit. The run emails AGS when it fails, but **only the run itself can send that email**: if it never starts, or is cut off by the 5-minute limit, nobody is told: finding A-02 (Medium) |
| **The 7-day sweep** | A debit on its way for over 7 days is read again from Stripe every night until it settles. Safe to repeat. A bank debit normally settles in a few business days (**unverified**, Stripe's page blocked), so this only fires when a message was lost |
| **The 10-minute clock margin** (known leftover W17) | The look-up asks Stripe for the Renter's debits made since 10 minutes before we reserved ours. It would only miss one if Stripe's clock were more than 10 minutes behind ours, which does not happen with cloud servers that sync their clocks. If it ever did, the debit would be marked "not sent" and then corrected to Paid when Stripe's success message arrives (move 11). Low |

## A6. What gets written down (rule 7, rule 19)

Short answer: no bank details, tokens or raw Stripe replies are logged or
stored. The activity log has some holes, and one sentence shown to Renters
is no longer true.

### Rule 7: nothing private in logs, errors or records

| Where | What I found |
| --- | --- |
| **Server logs** | Every log line in the debit, payment and Stripe code carries our own IDs plus the error's class name and Stripe's short code, through one shared helper (`describeErrorForLog`). No names, emails, account numbers, payment links or Stripe's own error text. The Stripe message's body is never logged |
| **Errors shown on screen** | Fixed wording only ("Stripe could not be reached…"); Stripe's own text is never shown |
| **What we store about a bank account** | Nothing. Only Stripe's IDs for the customer, the direct debit and the payment, the method type, and Stripe's short failure code |
| **The failure code** | Stored as free text exactly as Stripe sent it (schema/payments.ts:160), then copied into the activity log and the Renter's data export. Stripe's codes are short fixed words, so this is safe today, but nothing checks the shape. Part of finding A-07 |
| **Emails** | The one-off charge invoice email states "your account ending 1234". The four digits are read from Stripe when the email is made and never saved by us. Already written up in docs/legal-notes.md (one-off charge notice, "Privacy"). Fine |
| **The dev outbox** (dev site only) | Holds whole emails: the Renter's name and email address, the last four digits, and working payment links, and the admin app can read it. Made-up data only, by rule. Keep it that way: it must never be switched on in production. Note only |
| **What goes to Stripe** | The Renter's name and email, the car's rego and the week in the debit's description, and our own IDs. Already disclosed (docs/legal-notes.md, the services table and "Bond and direct debit") |
| **The privacy sentence on the payments step** | The Renter is told "Your bank or card details go straight to Stripe: [business] never sees or keeps them" (packages/core/src/privacy-notice.ts:45). The business has the full Stripe dashboard, where it can see the BSB, the last digits and the account name. The Operator's payments page was corrected for exactly this on 4 Nov (review KS-9); this sentence was missed. **Finding A-08 (Low)** |

### Rule 19: is every change in the activity log, with the right actor?

| Change | Logged? | Actor |
| --- | --- | --- |
| Debit reserved | Yes (amount, purpose) | system. Right |
| Debit refused, or marked "not sent" | Yes, with the code | system. Right |
| Debit cleared or bounced | Yes (status, amount) **but without the failure code** when it bounced (debit-outcome.ts:197-205) | system. Right |
| Stripe's ID and fee saved on a debit | **No**, when the status does not change at the same time (debit-outcome.ts:190-196) | n/a |
| Payment, refund and dispute lines on the ledger | Yes, through the ledger's own logging | system. Right |
| Pause and resume | Yes; the reason stays on the rental, not in the log | user. Right |
| A charge's debit plan set or changed | Yes | user. Right |
| Direct debit set up on Stripe's page | Yes | renter_link. Right |
| Bond paid on Stripe's page | Yes | system, though it is the same Renter visit as the row above. Inconsistent (renter-payment-records.ts:283 against :403) |
| Stripe page opened | Yes (purpose, amount) | renter_link. Right |
| Stripe page saved, finished or expired (`stripe_checkouts` rows) | **No** (stripe-checkouts.ts:71-123) | n/a |
| Renter's name or email sent to Stripe again | **No** (stripe-tidy-up.ts:131-154) | n/a |
| Automatic notice counters | **No** (known leftover N7) | n/a |
| Stripe account status changes | State changes yes; other saved values no | system. Right |

No Stripe message or nightly job is ever recorded as a "user". The gaps
above are **finding A-07 (Low)**: rule 19 says every change is logged, and
for slice 6 the failure code in the log matters (it decides who is told
what).

## A7. The known leftovers, triaged

Every unticked item in the three lists in docs/launch-checklist.md, in the
order they appear there. "Still true" was checked against today's code by
a separate reader and then by me. "Feeds slice 6" means slice 6 (failed
payments, retries and arrears) would be built on top of it, so it must be
settled first.

**The count:** 44 items. 1 High (W5), 1 High if the sandbox says so (W4),
11 Medium, the rest Low, Note or a decision for the lawyer. **20 feed
slice 6.** 5 need the sandbox.

### Database transactions (4)

| # | Leftover | Still true today? | Severity | Needs sandbox? | Feeds slice 6? | Recommended action |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | Production starts on a fresh database, never a copy of dev | To do at launch (a step, not code) | Note | No | No | Keep on the launch list |
| D2 | Confirm on production's start-up logs that both apps passed the transaction check | To do at launch | Note | No | No | Keep on the launch list |
| D3 | The start-up check tests only one copy of the database driver, so the 11 Nov fault could come back unnoticed in the pages' copy | Yes (packages/db/src/client.ts:56-102) | Medium | No | No | Add the first-use check before the first real business. It guards tenancy itself |
| D4 | Pool size, start-up timeouts, `close()` hiding an error, old `txid_current()`, Neon's connection limit | Yes (role-check.ts:78-80, transaction-check.ts:37) | Low | No | No | Do together with D3 |

### Weekly debits leftovers (17)

| # | Leftover | Still true today? | Severity | Needs sandbox? | Feeds slice 6? | Recommended action |
| --- | --- | --- | --- | --- | --- | --- |
| W1 | A failed debit shows "Stripe fee $0.40" | Yes (debit-outcome.ts:122-124) | Medium | **Yes** | **Yes** | Sandbox: what does a failed bank debit cost and where is it reported. Then save the fee only for a debit that cleared, and show a failure fee separately |
| W2 | A one-off charge or part in a debit the cap made smaller counts as fully collected | Yes (debit-reserve.ts:281-286) | Medium | No | **Yes** | Fix with A-05: cap each part against what is still owing on that charge |
| W3 | A failed debit's parts count as debited, so nothing can put them in a second debit; the attempt number never goes past 1 | Yes (migration 0063:30) | Medium today, **the centre of slice 6** | No | **Yes** | Settle in slice 6's plan before any code: how a retry is numbered and how its parts are recorded. A-01 needs the same answer |
| W4 | Can a bank debit go from "succeeded" back to "failed" at Stripe? | Unknown | High if it can (we would show Paid for money that bounced, and the database refuses the move) | **Yes** | **Yes** | Sandbox test with Stripe's test account numbers before slice 6 |
| W5 | Debits on their way when a Stripe account is disconnected are never finished or flagged | Yes (debit-run.ts:279-282; payment-accounts.ts:427-430) | **High** | Partly | **Yes** | Before launch: on disconnect, flag each debit still on its way as "check in Stripe", tell the business and AGS, and stop counting it as on its way for ever |
| W6 | One failed read from Stripe while finishing earlier debits skips that business's whole night | Yes (debit-run.ts:149-160, 283) | Medium | No | **Yes** | Catch errors one debit at a time. If the read keeps failing, the business gets no debits at all, and after 7 nights weeks are lost |
| W7 | Pause then resume skips a week that began before the pause and was not yet debited | Yes (weekly-debits.ts:79) | Low | No | **Yes** | Decide in slice 6's plan (it stays owing; should arrears chasing pick it up?) |
| W8 | The debit run checks suspended but not archived | Yes (migration 0063:321-331) | Low | No | No | Add the check with W5 |
| W9 | Matching a message by our own ID needs the direct debit to be on the debit's latest charge | Unknown | Medium if wrong (a lost reply would not be recovered) | **Yes** | **Yes** | Sandbox test |
| W10 | A debit found at Stripe that does not match ours (amount, customer or direct debit differ) leaves ours waiting for ever, no alert | Yes (debit-outcome.ts:84-89) | Medium | No | **Yes** | Alert AGS and mark it for checking by hand |
| W11 | A debit Stripe refused that later succeeds only writes a log line | Yes (debit-outcome.ts:154-160) | Medium (very unlikely, see A2) | No | **Yes** | Send the AGS alert email; let the database record it as paid |
| W12 | Asking again does not re-check that the car is still out and the direct debit still usable | Yes (debit-run.ts:102-115) | Low (asking again never runs today: A-01) | No | **Yes** | Fix together with A-01 |
| W13 | A "not sent" debit that Stripe is in fact processing is not re-read by the 7-day sweep | Yes | Low | No | **Yes** | Include it in the sweep |
| W14 | Removing a business's Stripe account in Connect sends no message; Settings shows the old state for ever | Yes (payment-accounts.ts:131-134, 178-181, 236-239) | Medium | Found there | No (but it is how W5 starts) | Treat a failed read of the account as disconnected after a set number of nights |
| W15 | Settings briefly says "Stripe has limited this account" straight after onboarding | Unknown | Low | **Yes** | No | Sandbox: find the status code, add it to the still-checking list |
| W16 | The admin site shows every business as "Stripe not ready" | Yes (apps/admin/src/lib/operators/queries.ts:108, 214) | Low | No | No | Read the new table. Outside Package A's code; a small fix |
| W17 | The look-up's 10-minute clock margin | Yes | Low | No | No | Leave as is (see A5); close it |

### One-off charge notice leftovers (23)

| # | Leftover | Still true today? | Severity | Needs sandbox? | Feeds slice 6? | Recommended action |
| --- | --- | --- | --- | --- | --- | --- |
| N1 | A one-off part the database refuses is only logged, so AGS gets no alert | Yes (debit-reserve.ts:317-320) | Low | No | **Yes** | Count it in the run's problems |
| N2 | The safety catch catches every database check, not only the notice rule | Yes (debit-reserve.ts `unlessRefused`) | Low | No | No | Narrow it to the notice rule's own error |
| N3 | "Email invoice again" on a charge already covered still says it will be debited; two charges can both count as covered by the same money | Yes | Medium (the Renter is told something untrue) | No | **Yes** | Fix before the first real business |
| N4 | The database lets every part of a split be debited from the notice date; the code spaces them a week apart | Yes (migration 0064:184-186) | Low | No | No | Make the database rule as strict as the code |
| N5 | A charge planned with the next weekly debit, on a rental with no week to debit, gets a new notice email about every week | Yes | Low | No | **Yes** | Stop after one lapse with no possible debit |
| N6 | Whether a charge is "covered" depends on the whole rental's balance | Partly | Low | No | **Yes** | Same root as A-05; settle them together |
| N7 | The automatic notice counter changes without an activity log line | Yes | Low | No | No | Part of finding A-07 |
| N8 | Restarting automatic notices does not lock the rental first | Yes (charge-notices.ts:358-372) | Low | No | No | Lock the rental first |
| N9 | The lawyer confirms the 3-day minimum notice and the email's wording | Open | Decision | No | **Yes** (retries need notice rules too) | Package C / lawyer |
| N10 | Reading the account's last four digits with Accounts v2 | Unknown | Low (if it fails, no email, so no debit: fails safe) | **Yes** | No | Sandbox test |
| N11 | No browser test for "Invoice not sent" and Email invoice again | Yes | Low | No | No | Add the test |
| N12 | An email that bounces after sending keeps its notice | Yes | Low | No | **Yes** | Decide once bounces are recorded; slice 6's failure emails need the same |
| N13 | Notice counted in calendar days (23:59 gives about 2 days 5 hours) | Yes | Decision | No | No | Package C / lawyer |
| N14 | A one-off debit capped at what is owing records the full charge | Yes (debit-reserve.ts:402-417) | Medium | No | **Yes** | Same as W2 |
| N15 | If recording the notice fails after the email went, the Renter is emailed again with a new date | Yes | Low | No | No | Accept, or record before sending |
| N16 | The two "who has work" database functions name some businesses with nothing to do | Partly | Note | No | No | Leave |
| N17 | PayTo will need its own read of the last digits | Later | Note | No | No | Leave until PayTo |
| N18 | Invoices issued by the earlier code show "Invoice not sent" until the first notice run | Dev site only, one-off | Note | No | No | Check the dev site, then tick |
| N19 | Dev site only: a debit reserved by the earlier code could be sent without its notice | Dev site only | Note | No | No | Check the dev site has none pending, then tick |
| N20 | Two parts of a split can be debited a day apart after a late weekly debit | Yes | Low | No | **Yes** | Slice 6 retry timing must not make this worse |
| N21 | Two sends of an invoice at once can each record a notice | Yes (charge-notices.ts:299-339) | Low | No | No | Lock the rental before sending |
| N22 | The notice run looks things up one row at a time | Yes | Note | No | No | Leave until it is slow |
| N23 | Later: an AGS check for unusual one-off debits, and a Renter "I dispute this" button | Not built | Note | No | Partly | Leave |

### Still open from the 4 Nov review (not in the three lists)

A separate reader re-checked the payments and money parts of
docs/reviews/2026-11-04-full-code-review.md. Most are fixed. Still open,
all in Package B's area (so one line each here):

- A4-9: a reversed damage charge still shows as charged on the damage page.
- G4-1: a damage charge stays on the wrong Renter after it is cleared.
- A4-10 and G3-4: a failed invoice email is never retried and is not
  counted in the nightly alert.
- G3-6: the rent run still charges and invoices a suspended business.
- G3-2: the nightly list of businesses has no fixed order and no rotation
  (see finding A-02).
- KS-4: old rentals are treated as needing a direct debit (put off on purpose).
