# Money review A: Stripe and debits

Started 10 Dec 2026. Docs only: no code, test, migration or package was
changed. Brief: docs/plans/fable-money-review-brief.md (Package A).
Branch: `ccr-46704b59-jjyhfo`.

## Progress

- [x] A1. Map a debit's life
- [ ] A2. Doing it twice, or out of order
- [ ] A3. Who is it for (tenancy)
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
| 4 | **Ask Stripe, Stripe refuses** | Reserved → Failed with Stripe's code | Nothing | Only if still Reserved (debit-outcome.ts:229-261). **Gap:** every "invalid request" answer counts as a final refusal, including ones that mean "ask again" (finding A-01) |
| 5 | **Ask Stripe, no answer** (timeout, Stripe down) | Stays Reserved | Nothing | Left for recovery; never failed on a guess |
| 6 | **Recovery, ask again** (Reserved 15 minutes to 23 hours) | As 3 or 4, same key so Stripe gives its first answer | Nothing | Only while the business is not suspended, Stripe is ready and the rental is not paused. **Gap:** the nightly run comes 24 hours later, so this window is never met by the schedule (finding A-02). Does not re-check that the car is still out or the direct debit still usable (known leftover W12) |
| 7 | **Recovery, look it up** (Reserved over 23 hours, or it can no longer be made) | Found at Stripe: as Stripe says. Not found: → Failed "not sent", never sent again | A payment line if Stripe says it cleared | Matched by our payment ID in Stripe's metadata, only if amount, customer and direct debit agree (debit-run.ts:75-100) |
| 8 | **Stripe's message "processing"** | Reserved → On its way if our answer was not saved yet | Nothing | Business found from the event's account only; event ID recorded once in the same transaction; the debit read back from Stripe, never from the message |
| 9 | **Stripe's message "succeeded"** | On its way → Paid; fee saved | **Payment line** "Direct debit received" for exactly the debit's amount, dated the business's own day; then the receipt | One "settled" line per payment (unique index); the database checks the line matches the debit (`check_payment_ledger_line`) |
| 10 | **Stripe's message "failed"** | On its way → Failed with the bank's reason code | Nothing: the charge simply stays owing | Status only moves forward (`check_payment_change`). Nothing else happens today: no email, no retry (slice 6) |
| 11 | **"Not sent" later reported as succeeded** | Failed (not sent) → Paid | Payment line, as 9 | The one way back the database allows |
| 12 | **Refused or bounced, later reported as succeeded** | **Nothing.** Stays Failed | **Nothing, though the money was taken** | **Not guarded:** a log line only (debit-outcome.ts:154-160, 184-189); the database forbids Failed → Paid except from "not sent" (finding A-01, known leftover W11) |
| 13 | **Paid, then the bank bounces it later** | Nothing unless Stripe sends it as a dispute | Nothing unless a dispute | **Unknown:** whether Stripe ever moves a BECS debit from succeeded to failed needs the sandbox (known leftover W4) |
| 14 | **Refund made in Stripe** (full or part) | Debit stays Paid | A **refund line** per Stripe refund, of the amount moved; a refund Stripe could not make reverses that line | Once per Stripe refund ID (`payment_ledger_lines_once_per_object`) |
| 15 | **Dispute with the Renter's bank** | Debit stays Paid | Money withdrawn: a **refund line** of the disputed amount. Money given back: a **payment line** | Once per Stripe dispute ID and reason |
| 16 | **7-day sweep** (On its way over 7 days) | Read again from Stripe each night, applied as 9 or 10 | As 9 | Same code as the message, so never twice. The payment line is dated the day we noticed, not the day it cleared (finding A-09) |
| 17 | **Rental paused** | No new debit for that rental. A debit already at Stripe carries on | Nothing | Pause and the run both lock the rental. A week that starts while paused is never debited later, nor is one that started before the pause and was not yet debited (known leftover W7) |
| 18 | **Business suspended** | No new debits. Recovery and the 7-day sweep still finish what was started | As Stripe reports | `debitDayNow` (debit-run.ts:167-178). Weeks missed are not caught up (decision 4) |
| 19 | **Business's Stripe account disconnected** | **Everything stops.** Reserved and On-its-way debits stay "Waiting for the bank" for ever; Stripe's messages for that account are ignored | **Nothing, even if the bank paid** | **Not guarded** (debit-run.ts:279-282, payment-accounts.ts:427-430; finding A-03, known leftover W5) |
| 20 | **A person presses Reverse on a line Stripe made** | Refused | Nothing | Database trigger `refuse_hand_reversal_of_stripe_line` |
| 21 | **Cash or transfer recorded while a debit is on its way** | The debit is unchanged | The cash payment line | Both lock the rental; the next debit's cap counts both |

### Moves nothing guards (carried into the findings)

- Move 4 and 12 together: a "refused" answer is final in our records even
  when Stripe went on to take the money.
- Move 6: asking again never happens on the nightly schedule.
- Move 19: a disconnected account freezes its debits where they stand.
- Move 13: needs Stripe's sandbox to know.
