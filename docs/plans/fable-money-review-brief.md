# Brief: money review and slice 6 refresh (for Fable sessions)

Written 10 Dec 2026. Docs only: no session following this brief changes
code, tests, migrations or packages. Nothing here is built until Abhi
approves.

## For Abhi (read this, then paste a prompt)

Three packages, each a separate session, each saves its work as it goes.
Run them in this order. Each fits one reset; if you only have one, run A.

| Order | Package                            | Why this order                                                    |
| ----- | ---------------------------------- | ----------------------------------------------------------------- |
| 1     | **A: Stripe and debits review**    | Riskiest code: real money moving. Slice 6 builds directly on it.  |
| 2     | **B: Ledger and invoices review**  | The record of money. Slices 6, 7 and 8 all read from it.          |
| 3     | **C: Slice 6 plan, stress-tested** | Uses what A and B found, then asks you the decisions it needs.    |

Effort: medium is fine for all three. A is the one worth "high" if you
can spare it.

**Prompts to paste** (one per new session, in the fleetapp repo):

- A: `Read docs/plans/fable-money-review-brief.md and do Package A from start to finish, in order. Follow its ground rules and CLAUDE.md. Docs only, change no code. Save and push after every step. Finish with the short phone summary the brief asks for.`
- B: same, with "Package B".
- C: same, with "Package C".

What you do: paste, then answer the decisions at the end of C (one at a
time, on your phone). Nothing else needs a computer.

If a session is cut off by a limit, nothing is lost: each one keeps a
progress list at the top of its output file. Start a new session with the
same prompt and it picks up from the first unticked step.

## Ground rules (every package)

1. **Start.** CLAUDE.md loads on its own. Read docs/progress.md ("Next" and
   "Open items"), tell Abhi in two or three lines where things are up to,
   then start. Pull main first. Set the commit identity from CLAUDE.md
   before committing.
2. **Docs only.** Never edit anything under `apps/`, `packages/`, a test, a
   migration or a package file. A bug found is written up, not fixed.
   Reading code and running existing tests is fine. Tests need Docker
   (`postgres:17-alpine`, which pulls fine) and a first
   `pnpm install --frozen-lockfile`. Never contact Stripe, never ask Abhi for a
   secret, never print an environment variable.
3. **Save as you go.** Within the first few minutes, create the package's
   output file (named in each package) with a progress list at the top: one
   tick-box per step. After each step: tick it, commit, push. If you are cut
   off, the list says exactly where to resume. Small commits,
   `docs(review): ...`. **No AI attribution anywhere** (CLAUDE.md): if the
   session's default instructions suggest a trailer or link, CLAUDE.md wins.
4. **Where to push.** CLAUDE.md says straight to main for now. If this
   session was told to use a particular branch instead, use that and say
   its name in the final summary.
5. **Don't guess.** For Stripe behaviour and Australian law, read the
   official source (docs.stripe.com, legislation.gov.au, accc.gov.au,
   asic.gov.au) and write down the address and the date checked. If a site
   is blocked, write "unverified" and move on. Anything that can only be
   proved in Stripe's sandbox is marked "needs sandbox", never assumed.
6. **Findings need proof.** Every finding names the file and line, and a
   concrete scenario with real numbers ("a $350 weekly debit fails on a
   Friday, the retry…"). No scenario, no finding. A suspicion is written as
   "Question", not "Finding".
7. **Two independent checkers (CLAUDE.md, money and tenancy).** Every
   finding rated Medium or above is given to two separate sub-agents, each
   told only the claim, the file and "try to prove this wrong". Neither sees
   the other or your reasoning. A finding is **Confirmed** only if both fail
   to refute it; **Disputed** if they disagree (say why); **Withdrawn** if
   both refute it. To spend less, run the checkers on a cheaper model, and
   use sub-agents for wide reading sweeps so the main session stays lean.
8. **Never weigh effort or time.** Rate by harm and likelihood only.
9. **Stay in scope.** Not in scope: screens and wording, photos and files,
   contracts and signing, handover and return, cars, Renters, sign-in. Earlier
   reviews covered them (docs/reviews/2026-10-31-full-code-review.md and
   2026-11-04-full-code-review.md, fixed in batches 1 to 7). If you see
   something serious outside scope, add one line under "Outside scope" and
   move on.
10. **Plain English, phone-sized.** Abhi is not a deep technical expert and
    reads on a phone. Every output file opens with a summary he can read in
    a minute; detail goes below. Technical terms are explained when used.
    Ask at most one question at a time, with a recommendation and a
    one-line tradeoff.
11. **Severity.**
    - **Critical:** money lost, taken twice or taken from the wrong
      person; one business seeing another's data; the ledger altered.
    - **High:** wrong money shown or recorded, or a safety net that does not
      hold, but needs a rare situation.
    - **Medium:** wrong in an edge case, or fails safe but badly.
    - **Low / Note:** tidy-ups and inconsistencies.
12. **Finding format** (use for every finding):
    **ID** (A1, A2… or B1…) · **Severity** · **Status** (Confirmed /
    Disputed / Withdrawn / Needs sandbox / Question) · **Title in plain
    words** · **What is wrong** · **How it happens** (the scenario) ·
    **Evidence** (file:line) · **Fix, in a paragraph, no code** · **Test
    that would catch it** (what it sets up and what it expects).
13. **Finish.** Update docs/progress.md (one entry; the open items you
    created or closed). Anything deferred goes in docs/launch-checklist.md.
    Anything needing disclosure or action goes in docs/legal-notes.md
    (privacy and the Australian Privacy Principles, consumer law, the Spam
    Act, Stripe's terms, record keeping). Final message to Abhi: at most 15
    lines: what was found (counts by severity), the three worst in one line
    each, what you need him to decide, what to do next.

## What already exists (don't rediscover it)

- A debit is a row in `payments`; `debit_items` says which charge or
  instalment it covers. The nightly run is `/api/cron/debits`; Stripe's
  messages arrive at `/api/stripe/events`. A debit is reserved in a
  transaction, Stripe is called after it, and only a success writes a
  payment line to the ledger (slice 5 decision 2).
- A debit that was reserved but never made at Stripe is marked failed with
  `DEBIT_NOT_SENT_CODE` after 23 hours; a 7-day sweep re-reads old ones.
- Each business has its own Stripe account (Connect, Accounts v2, direct
  charges); we find the business from `event.account` (rule 3).
- One-off charges are invoiced at once and debited only on or after their
  notice date, enforced by the database (migration 0064).
- Docs to read before judging: docs/design/06-money.md,
  docs/plans/phase-4.md (decisions), docs/plans/phase-4-slice-5.md (and its
  "Senior review" near line 493), docs/plans/one-off-charge-notice.md,
  docs/runbooks/database-roles.md. The 4 Nov review's "Payments and
  Stripe" and "Money, invoices and the nightly run" sections: for each item,
  check in the code whether it was fixed, and only report it again if not.

---

## Package A: Stripe and debits review

Output: `docs/reviews/2026-12-money-review-A-stripe-debits.md`

Code to read (about 3,800 lines, all of it):

- `apps/web/src/app/api/stripe/events/route.ts`,
  `apps/web/src/app/api/cron/debits/route.ts`, `apps/web/src/lib/cron-auth.ts`
- `apps/web/src/lib/debits/*` (run, reserve, send, outcome, queries, plans,
  rental-debits, stripe-ledger-lines, plan-notices, money-back, pause)
- `apps/web/src/lib/payments/*` (stripe-provider, stripe-checkouts,
  stripe-money-back, stripe-tidy-up, stripe-settings, payment-accounts,
  renter-checkout, renter-payment-records, business-day)
- `packages/core/src/weekly-debits.ts`, `direct-debits.ts`,
  `payment-accounts.ts`
- Schema and migrations: `packages/db/src/schema/{payments,debits,payment-accounts}.ts`,
  migrations 0040, 0041, 0043, 0063, 0064
- Callers: `apps/web/src/app/settings/payments/*`,
  `apps/web/src/app/rentals/[rentalId]/payments-actions.ts`,
  `apps/web/src/app/r/[token]/payments-*`
- Tests that exist: `weekly-debits.test.ts`, `debit-fixtures.ts`,
  `renter-payments.test.ts`, `stripe-late-refund.test.ts`,
  `stripe-provider.test.ts`, `payment-accounts.test.ts`,
  `bond-lock-order.test.ts`

Steps (tick each in the output file):

- [ ] **A1. Map it.** Write a plain-English table of a debit's life: every
      state a `payments` row can be in, every way it moves (reserve, send,
      Stripe success, failure, dispute, refund, 23-hour recovery, 7-day
      sweep, pause, suspension, "not sent" later reported as succeeded), and
      what writes to the ledger at each. Mark any move that nothing guards.
      This table is a deliverable: slice 6 will be built on it.
- [ ] **A2. Doing it twice, or out of order.** For each of these, say what
      happens and whether the code is safe: the nightly run twice at once;
      the run and a Stripe message at the same moment; the same Stripe
      message twice (rule 20: processed event ids); messages arriving out of
      order (failed after succeeded, refund before succeeded, dispute
      before succeeded); a crash between reserving and asking Stripe; Stripe
      accepting the request but our reply being lost; the idempotency key
      reused or not reused when it should be. Check lock order and lock
      modes against `bond-lock-order.test.ts`.
- [ ] **A3. Who is it for (tenancy, rules 1 to 4).** Webhook: is the business
      found only from `event.account`, never from anything inside the event
      we do not verify (metadata ids)? Unknown, suspended, archived or
      disconnected accounts? Signature checked on the raw body, with a time
      limit, failing closed? The cron route: secret compared safely, failing
      closed when unset? Every query scoped by the session's business or by
      explicitly set tenant context, one business at a time? Can a payment id
      from business A's event ever touch business B's rows? Do the database
      grants and forced row-level security on every money table hold (read
      the migrations; run the structural tenancy test)?
- [ ] **A4. Money arithmetic (rule 9).** Search for anything that is not
      integer cents (`parseFloat`, `toFixed`, `Math.round` near money,
      division, a `number` that may hold dollars). Check: the cap
      (owing less pending), the under-50c rule, GST rounding on a debit's
      items, Stripe's amounts and currency (is a non-AUD event refused?),
      partial refunds, a negative or zero amount reaching the provider, the
      BECS limit refusal path, and the Stripe fee reading (the 13 Nov
      sandbox finding about "Stripe fee $0.40" on a failed debit).
- [ ] **A5. Dates and time (rule 10).** Which day a debit counts for, in the
      business's own timezone; weeks that start near midnight; daylight
      saving (Sydney changes, Perth does not); a business changing timezone;
      "two hours after the charge day"; the 23-hour and 7-day windows against
      a long outage; the 10-minute clock margin noted in the leftovers.
- [ ] **A6. What gets written down (rule 7, rule 19).** Logs, error text,
      activity log values, emails and the dev outbox: any bank detail,
      mandate detail, token, Renter personal data or raw Stripe payload? Does
      every create, update and change of a debit write the activity log with
      the right actor (user, admin, system, renter_link)?
- [ ] **A7. Triage the known leftovers.** Take every unticked item under
      "Weekly debits leftovers" (17), "One-off charge notice leftovers" (23)
      and "Database transactions" (4) in docs/launch-checklist.md. One table
      row each: still true in the code today? Severity? Needs sandbox? Feeds
      slice 6 (so must be settled before it is built)? Recommended action.
- [ ] **A8. New findings, then checkers.** Write up everything from A2 to A6
      in the finding format. Run the two independent checkers on every Medium
      and above. Update statuses.
- [ ] **A9. Gaps in the tests.** List money paths with no test, and for each
      Confirmed finding the exact test that would have caught it.
- [ ] **A10. Summary and finish.** Summary at the top of the file, ranked
      list of Confirmed findings, the "needs sandbox" list for Abhi, then the
      ground-rule 13 finish.

---

## Package B: Ledger, invoices and bonds review

Output: `docs/reviews/2026-12-money-review-B-ledger-invoices.md`

Code to read:

- `packages/core/src/ledger.ts`, `bonds.ts`, `billing.ts`,
  `business-statement.ts` (and their tests)
- `apps/web/src/lib/ledger/*` (rent-job, rental-balances, charge-types,
  operator-gst, next-rent, block-rent-terms, daily-rate-waiver,
  ledger-queries, ledger-records, ledger-input, balance-text)
- `apps/web/src/lib/billing/*` (charge notices and their run), and wherever
  invoices, receipts, credit notes and statements are made: start with
  `grep -ril invoice apps packages --include=*.ts`
- `apps/web/src/lib/bonds/*`, `apps/web/src/lib/money/*`
- Schema and migrations: `packages/db/src/schema/{ledger,billing,bonds}.ts`,
  migrations 0032, 0038, 0043, 0064
- Callers: `rentals/[rentalId]/{charge-form,bond-actions,bond-card}`,
  `settings/charges`, `settings/invoices`
- Tests: `ledger.test.ts`, `bonds.test.ts`, `bond-lock-order.test.ts`

Steps:

- [ ] **B1. The ledger is really append-only (rule 11).** Prove it from the
      database, not the app: which grants, triggers and policies stop an
      update or delete by each database role (web, admin, auth, owner)? Is
      there any code path that updates or deletes a ledger line, even
      "just a link"? Can a line be reversed twice? Can a reversal be
      reversed? Can a payment or refund line be reversed in a way that
      double-counts? Is the balance ever stored rather than added up?
- [ ] **B2. Who owes what (allocation).** `owingCharges` pays off oldest
      charges first. Walk through with numbers: credits, refunds, reversals,
      bond deductions, pending debits, part payments, a charge reversed after
      being paid, a Renter in credit, two rentals for one Renter, a business
      Renter and its drivers (money follows the Renter who pays). Look for
      any case where the Owing figure, the invoice and the statement could
      disagree.
- [ ] **B3. The nightly rent run.** Exact 24-hour blocks from the signed
      handover; part weeks; early return credit; a rate change mid-rental
      (rule 14: terms are snapshotted); the unique rule that stops charging
      a period twice (rule 20) with the run twice, in parallel, and after a
      crash halfway; a rental handed over late at night; daylight saving; the
      run skipping a business (suspended, archived, errors) and catching up
      later without double or missing weeks.
- [ ] **B4. GST (rule 9).** Stored on each line? Computed only when the
      business is registered on that line's date? Rounding when an amount is
      split across items or instalments; a charge type's treatment changed
      later (new lines only); credit notes carry the right GST; sums of line
      GST equal the invoice's GST in every case.
- [ ] **B5. Invoices and documents (rules 12 and 17).** Numbers sequential
      per business with no gaps: how is the number taken? (A database
      sequence leaves gaps when a transaction rolls back; a locked counter
      row does not. Say which this is and test it by reasoning through a
      failed save and two at once.) Immutable once issued: PDF plus SHA-256
      stored, no update path, changes are a new version or credit note.
      Statements and receipts the same. Emails of documents resend the stored
      copy, never regenerate it.
- [ ] **B6. Bonds.** Held = in minus out, always; a deduction or refund can
      never exceed what is held (also under two at once); lock order; a bond
      paid by card then refunded; the interaction with debits and with
      closing a rental (slice 7 depends on this).
- [ ] **B7. One-off charges and notices.** The 3-day notice and migration
      0064's rule: any way to debit before the notice date, or to skip the
      notice, or to send two notices? What if the date is changed after the
      notice went out? What if the business's timezone differs from the
      Renter's?
- [ ] **B8. Tenancy and records (rules 1, 2, 5, 19).** For every money table
      in the ledger, billing and bonds schemas: `operator_id NOT NULL`, row
      level security enabled and forced, correct role grants, links that
      include `operator_id`. Admin has no access to Renter money data. Every
      change writes the activity log.
- [ ] **B9. Findings, checkers, test gaps.** As A8 and A9.
- [ ] **B10. Summary and finish.** As A10.

---

## Package C: Slice 6 plan, stress-tested and refreshed

Output: edit `docs/plans/phase-4-slice-6.md` in place (git keeps the old
version) and add `docs/reviews/2026-12-slice-6-stress-test.md` for the
workings.

Read first: the existing plan (368 lines), the findings files from A and B
(if they exist; if not, say so and work from the code), `docs/design/06-money.md`,
slices 7 and 8 (`phase-4-slice-7.md`, `phase-4-slice-8.md`), and the code
slice 6 builds on (`apps/web/src/lib/debits/{debit-run,debit-outcome,debit-reserve}.ts`,
`apps/web/src/lib/ledger/rent-job.ts`, `packages/core/src/ledger.ts`).

Steps:

- [ ] **C1. Is the plan still true?** The plan was last updated 12 Nov. Check
      every statement it makes about the code: names (`overdueOf`,
      `DEBIT_NOT_SENT_CODE`, `paymentGraceDays`, `businessDayOf`), the
      unique rules it relies on, the next free migration number (look in
      `packages/db/migrations`; the plan says 0065), where settings live,
      what slice 5 actually built. List anything that has drifted and fix
      the plan.
- [ ] **C2. Fold in the review.** For each Confirmed finding and each
      "feeds slice 6" leftover from A and B: say whether slice 6 must fix it
      first, handle it itself, or can leave it. Put the answer in the plan as
      a "Before slice 6" section (fixes that come first, as their own small
      changes) and in the build steps.
- [ ] **C3. Failure reasons, from the source.** The plan retries only
      "waiting may help" failures. From Stripe's official BECS Direct Debit
      documentation, list every failure code and what it means, and sort
      each into: retry once / never retry / tell the business only. State the
      address and date checked. Check Stripe's own rules on retrying a failed
      BECS debit and on notifying the customer. Anything unverified is marked
      "needs sandbox".
- [ ] **C4. The design, attacked.** Look for holes in each part, with
      numbers: the retry (a Renter pays cash between failure and retry; the
      direct debit is replaced; the business is suspended or paused; the
      rental ends; two failures in one week); "Debit what's owing now" (a
      one-off charge before its notice date; a pending debit already
      covering it; two phones; part payments); the late fee (a week credited
      later; a reversed rent charge; a Renter who pays on day 3 of a 2-day
      grace; a business Renter; GST on the fee); the arrears list (age bands
      across month ends and timezones; credits; two rentals; business Renters
      and their drivers; how the page behaves with 500 Renters, which means
      measuring the query in tests, not guessing); the notices (sent exactly
      once, a failed send retried, nothing private in the email or logs).
- [ ] **C5. Law and fairness.** Research and write down, with sources and
      dates: late fees as a possible penalty or unfair term under the
      Australian Consumer Law; the BECS Direct Debit Request and what it
      must say about retries, ad hoc debits and notice; the ACCC/ASIC debt
      collection guideline (how often and how a person may be contacted about
      a debt, which applies to the arrears emails); hardship; Spam Act for
      the emails now and the SMS later; privacy for what the arrears list
      and notices hold; record keeping. Put what the business must be told
      into docs/legal-notes.md. If the wording needs a lawyer, say so.
- [ ] **C6. Slices 7 and 8.** Check slices 7 (closing a rental, bond refund)
      and 8 (profit per car, dashboard) against slice 6 as refreshed: closing
      with money owing, a failed retry in flight when the rental closes, a
      bond deduction against a charge a late fee also covers, profit per car
      including late fees and reversed ones. Fix dependency notes in their
      plans; do not rewrite them.
- [ ] **C7. The library decision.** The plan wants `date-holidays` (CC-BY-3.0
      data, one maintainer). Re-check today (npm: latest version, release
      date at least 14 days ago, licence, maintenance, size) and compare with
      the alternative of a small yearly list taken from government data.
      Rule 32 applies. Give a recommendation and tradeoff.
- [ ] **C8. Rewrite and self-review.** Update the plan: status and date at
      the top, a "What changed in the 10 Dec review" list, corrected steps and
      tests, the new database changes (check the migration number), and the
      legal notes. Then review it as a senior engineer would (security,
      tenancy, money correctness, edge cases, contradictions with the docs)
      and fix what you find, before showing anyone. Update the test list: new
      tests for every Confirmed finding it absorbs.
- [ ] **C9. Decisions for Abhi.** Write the open decisions (the plan's four
      plus any new ones), each with a recommendation and a one-line tradeoff,
      most important first. In chat, ask them **one at a time**, waiting for
      each answer, and record his answers in the plan with the date. If he
      does not answer a decision, leave it open in the plan; do not decide
      for him.
- [ ] **C10. Stop.** Do not start building. Finish with ground rule 13 and
      say plainly: "Slice 6 is planned and waiting for your approval."
