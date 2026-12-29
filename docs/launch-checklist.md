# Before launch

Everything that must be done before the first real Operator goes live.
Nothing here is optional. Each item says why, and where the detail is.
Add to this list whenever something is relaxed or put off "until launch".

## Undo what was relaxed for testing

- [ ] **Admin sign-in time limits back on.** Relaxed on 30 Oct 2026 at
      Abhi's request so he is not signed out while testing: two weeks without
      use and 30 days at most, instead of the approved 30 minutes and 8 hours.
      To restore: in `packages/auth/src/login-policy.ts`, set `ADMIN_SESSION`
      back to `ADMIN_SESSION_AT_LAUNCH` (one line), and make sure the
      session-limit tests still say 8 hours.

- [ ] **Demo data tool off on the live site.** Settings → Demo data
      (added 2 Nov 2026 for testing) fills a business with made-up records. It
      refuses to run unless APP_STAGE is not production and email goes to the
      test inbox, and the live site has neither. Before launch, check on the
      live site that Settings shows no Demo data card and
      /settings/demo-data says page not found; consider removing the tool
      (`apps/web/src/lib/demo-data`, `apps/web/src/app/settings/demo-data`).

## Full security review

- [ ] **A complete security review of both apps before launch**, by
      someone other than whoever built it, covering at least:
  - tenancy: every table, every query, row-level security, and the
    functions that cross Operators (`app.operators_with_file_housekeeping_due`,
    `app.vehicles_not_in_catalogue`, `app.correct_vehicle_make_model`,
    `app.renter_link_for_token`, `app.operators_with_abandoned_renter_submissions`,
    `app.delete_abandoned_renter_submissions`, `app.operators_with_licence_scans_added_before`),
    and the Renter link pages and actions;
  - sign-in: time limits (above), lockouts, authenticator, recovery codes,
    password reset, remembered devices, session cookies;
  - the admin site: what it can read and change, and that it still cannot
    read Renter personal data (rule 5), including through the activity log
    once Renters exist (see progress.md);
  - files: buckets private, upload checks, link lifetimes, identity
    documents apart and every view logged;
  - secrets: all in Vercel/Bitwarden, none in code, `BETTER_AUTH_SECRET`
    backed up;
  - dependencies up to date with no known vulnerabilities;
  - logs: no personal data, tokens or licence details (rule 7).
- [ ] **Simultaneous-action leftovers from the business Renters reviews**
      (decided with Abhi 9 Nov 2026: from slice 4 on, only clashes that
      lose, duplicate or wrongly change money or data were fixed at once;
      the rest wait for the pre-launch whole-app review). None loses data;
      each at worst shows one person an error or slightly stale wording:
  - a payments link's greeting name is read before the Renter is locked;
  - `sendPaymentsLink` reads the rental without locking it;
  - the FOR UPDATE lint rule misses `sql.raw(...)` and a `.for()` argument
    held in a variable;
  - a phone's queued photo refused because its checklist was signed on
    another phone is dropped without a note on that phone;
  - a direct database write within one Operator could point a copied
    damage mark at another of its own marks (no database check);
  - a refund made in the business's own Stripe dashboard on a charge that
    isn't ours, while one of its bond pages awaits a payment, retries for
    up to 3 days and logs alerts (noise only). A bond page left "open"
    because its expired message was never applied, or a finished page whose
    payment was never recorded, keeps that true for longer: nothing sweeps
    stale open pages yet;
  - the Renter's "The business has just recorded your bond" message also
    shows when nothing is payable online for another reason (their own
    payment from another tab, or a direct debit, still on its way);
  - a bond page refused or expired by the "still owing" check writes no
    Log line;
  - a business trading under exactly its contact's own name can't sign
    (the signer-is-the-business check);
  - slice 5 statements: if the statement email goes out but recording the
    send fails, the screen says "not emailed" and Email again sends a
    second copy to the same contact;
  - slice 5 statements: the 7-year "records kept until" date ignores a
    business's own statements, so one made for a long-idle business could
    be binned at the next retention run; while the 0061 code was still
    running, a statement for a retired business was not refused (its PDF
    would never be binned);
  - anything further the whole-app review finds of this kind (the lock
    order and lock modes are in docs/plans/business-renters.md).

## Settings and services for production

- [ ] Measure Home and Needs attention with a realistic history (hundreds of
      rentals, years of ledger lines): Overdue reads every non-cancelled
      rental's ledger lines on each load (look slice 2, 7 Nov 2026). If slow,
      let the database leave out rentals whose lines sum to zero (still worked
      out from the ledger, rule 11).
      Since the Overdue fix (11 Dec 2026) the same loads, and the Renters
      list, also read every debit part and debit plan of the business (a
      fixed number of reads, not one per rental); measure those too. A read
      that names rows one by one (the Renters of an export, the rentals
      with a charge booked for a debit) fails outright past about 65,000
      of them; an export stops at 10,000 Renters today.
- [ ] Production Vercel projects have `APP_STAGE=production` for every
      environment (Production and Preview). Branch previews on the dev
      projects accept sign-ins from their own *.vercel.app address (added
      7 Nov 2026 so Abhi can try previews); with `production` nothing beyond
      APP_URL/ADMIN_URL is ever trusted (tested in apps/web/test/preview-origins.test.ts).
- [ ] Stripe in live mode: the AGS platform account verified, Connect's
      platform profile filled in, live keys in the production Vercel project
      only (PAYMENTS_TRANSPORT=stripe), and the live event destination's
      secret. Never the stand-in (the app refuses it in production).
      Consider a restricted live key with only what the app uses (accounts,
      account links, and later payments) instead of the full secret key.
- [ ] Stripe Connect branding for live mode: the product's name, icon and colour
      (Settings → Connect → Branding), so businesses see it on Stripe's
      onboarding pages instead of the sandbox's name.
- [ ] Roll the Stripe sandbox secret key (Developers → API keys → Roll key) and
      update Vercel and Bitwarden: it was shown in a chat screenshot on
      3 Nov 2026. Sandbox only, so left for now by Abhi's choice.
- [ ] The live event destination for connected accounts (v1 Checkout and
      mandate events, thin) and its secret (STRIPE_CONNECT_WEBHOOK_SECRET) in
      the production Vercel project; without it Renters are not offered
      Stripe's page. It also needs the events added in review fixes batch 2:
      v1.checkout.session.expired, v1.refund.created, v1.refund.updated,
      v1.refund.failed, v1.charge.dispute.funds_withdrawn,
      v1.charge.dispute.funds_reinstated and v1.account.application.deauthorized;
      the platform destination needs v2.core.account.closed. Weekly debits
      (Phase 4 slice 5) add v1.payment_intent.processing,
      v1.payment_intent.succeeded and v1.payment_intent.payment_failed to the
      connected-accounts destination (sandbox first, then live).
- [ ] The four database logins on the live Neon database made with
      docs/runbooks/database-roles.md (never Neon's "Add role" screen). The
      apps refuse to start if a login could bypass row-level security.
- [ ] `APP_STAGE=production` in the production Vercel project. The app now
      refuses to start with a live Stripe key unless it is set, and refuses a
      test key when it is (review A5-9).
- [ ] Before slice 5 goes live, in Stripe's sandbox (they couldn't be tried
      from the cloud session, which can't reach Stripe): that refund and
      dispute events arrive as thin events from the connected-accounts
      destination; which event a business disconnecting sends with Accounts
      v2; and that detaching a replaced direct debit's bank account sends
      "mandate updated" with it inactive (docs/plans/review-fixes-batch-2.md).
- [ ] Weekly debits (Phase 4 slice 5): the full cycle once in Stripe's sandbox
      on the dev site before any live business uses them: Stripe's test bank
      accounts for a debit that clears, one that fails and one that is
      disputed; the debit run asked twice with the same key gives one debit;
      which code Stripe gives for a debit over the BECS limit (the app reads
      `amount_too_large` and `payment_method_amount_too_large`,
      `OVER_LIMIT_FAILURE_CODES` in packages/core, and the reminder in
      Settings → Payments follows it; **Stripe's own pages give
      `charge_exceeds_source_limit` and `charge_exceeds_transaction_limit`,
      finding S6-01 of 13 Dec, fixed 13 Dec 2026 in slice 6 step 6a**; the sandbox
      still has to show how the refusal arrives); that a debit's PaymentIntent carries
      its mandate on its latest charge (the app checks it before matching a
      message that came before Stripe's answer was saved); and that Stripe's
      fee is on the charge's balance transaction when it clears.
- [ ] Before a live business uses weekly debits: "Debit what's owing now"
      (slice 6), so a business that wants week 1 or an older week debited
      can, and slice 6's failure emails and retry. Until then a failed debit
      shows only on the rental's Stripe card.
- [ ] Weekly debits' pause dates from the resume's own activity log entry
      (`debitsResumedAt`): weeks begun while paused are not debited later.
      Consider a `debits_resumed_at` column on rentals instead, so the rule
      no longer reads the log (a schema change, so left for Abhi to approve).
- [ ] A Renter's bond refunded by hand (cash or transfer) can't be recorded
      yet: refunds come with Phase 4 slice 7. Until then a cancelled booking
      still holding a cash bond shows "Bond to refund" and stays on the
      dashboard.
- [ ] Stripe's answer on paper Direct Debit Requests entered by the business
      (docs/legal-notes.md, Renter direct debit) read, and the app changed
      only if Stripe allows it and the lawyer agrees.
- [ ] Drop the four unused Stripe columns on the operators table (from
      Phase 1; replaced by stripe_accounts in Phase 4 slice 3) in a
      migration after the code that stopped reading them is deployed.
- [ ] No rolling the code back past business Renters slice 3 once a
      Business rental contract template exists: older code doesn't know the
      `business_contract` template kind, so its Contracts settings and
      sending would meet a kind it can't read. If a roll-back is ever
      needed, archive those templates first (or roll forward instead).

- [ ] The nightly rent run then issues every business's invoices one at a
      time, inside one 300-second call. Before many businesses are on the
      platform, measure how long it takes and split it (e.g. one call per
      business through a queue) well before it gets near the limit.

- [ ] Production buckets: the old-copies clean-up rule at 7 days, not 30
      (docs/legal-notes.md, Stored files). Uploads first land under `incoming/`
      and are moved once checked: the app's storage login needs read, write,
      copy and delete there too, and a bucket rule removing `incoming/` objects
      older than 2 days is a cheap backstop (review A7-6: set it on dev too,
      batch 7).
- [ ] Production buckets: the app's storage login may copy an object onto
      itself with storage class GLACIER_IR (the nightly move of year-old
      checklist photos, batch 7). Check the first night's run on dev
      (`longTerm` in the clean-up's answer) once dev has a year-old rental.
- [ ] Browser tests still to add (batch 7, review A10-9): the Renter's
      submitted-details review, the insurance policy page, the damage page on
      its own, the admin business page's Suspend and Reactivate, and the
      Renter's details form filled in and sent at phone width, and the
      "Account paused" page checked for accessibility by a test login whose
      business is paused.
- [ ] Link codes (batch 7 review): once Postmark is in, tell an address it
      refused (bounced or blocked) apart from "we don't know", so the Renter
      can be told to ask for a new link rather than to try again; and give
      failed sends their own limit, since a failed send now hands its code
      back and does not count toward the 3 an hour.
- [ ] Removed insurance-policy papers (not on a car's record) can't yet be
      brought back from a screen: they are kept 5 years, recoverable only
      by AGS. Add a Bring back on the policy page (batch 7, left for later).
- [ ] Email templates off `@react-email/components` (packages/email): npm
      marks it no longer supported (last release 1.0.12, Apr 2026). Its
      makers moved everything into one `react-email` package in 6.0.0
      (MIT, released weekly); the change is the import path, the components
      and `render` stay the same. Pin the newest release at least 14 days
      old (6.11.3 on 5 Nov 2026; 6.11.6 from 12 Nov), swap the imports in
      the 15 template files, compare the rendered emails, and check the
      server bundle size (the package also carries its preview tool).
- [ ] Google Places: a production project and key with higher caps, and an
      in-app daily limit per Operator (progress.md, Open items).
- [ ] Google logo image in place of the "Powered by Google" text, and the
      storage carve-out confirmed on Google's policy page (docs/legal-notes.md).
- [ ] Postmark set up; `EMAIL_TRANSPORT=dev_outbox` never set in
      production (the test inbox holds working links). Set `APP_STAGE=production`
      in both production Vercel projects: the apps then refuse to start on the
      test inbox.
- [ ] Sign-in rate limit shared by all servers (Better Auth `rateLimit`
      storage "database": a small table and login-role grants, plan first).
      Today each server counts on its own; the password and code lockouts
      already hold in the database, so this is a second layer (review C6).
- [ ] Link the generated third-party licences file
      (/third-party-licences.txt, built with each app) from the terms or
      privacy page (docs/legal-notes.md, Libraries used).
- [ ] Renovate pull requests are being reviewed weekly (Renovate installed
      1 Nov 2026, "Renovate only", scan and alert; its Dependency Dashboard is
      issue #3 on GitHub).
- [ ] Browser tests run on Ubuntu 24.04 in CI because Playwright 1.56 does
      not support 26.04: move to ubuntu-latest when Playwright is upgraded
      (with the browser it needs; Renovate groups these).
- [ ] Forgot-password replies take the same time for every address (send
      in the background once Postmark is in).
- [ ] Separate production database and buckets, with real Renter data only
      there (CLAUDE.md, Development environment).
- [ ] The production database set up with docs/runbooks/production-database.md:
      its own Neon project in Sydney, the four logins, the owner address in
      GitHub's secrets only, Abhi's Neon account on two-step sign-in.
- [ ] Production's point-in-time restore window set to at least 7 days, and
      one test restore onto a throwaway branch done before launch (then every
      three months; runbook).
- [ ] A production "Migrate and deploy" job using a GitHub Environment
      `production` (its own owner address, Vercel project IDs, and Abhi's
      approval before it runs); today's job serves dev only (runbook).
- [ ] Apps put live only by GitHub's "Migrate and deploy" job: Vercel token
      in GitHub's secrets, project IDs in its variables, and Vercel's own
      deploys from `main` turned off in each app's vercel.json (batch 6).
- [ ] Switch from pushing to main to branches and pull requests (CLAUDE.md).
- [ ] Admin password reset built (progress.md, Open items).
- [ ] `OPS_ALERT_EMAIL` set in the production Vercel project to an AGS inbox
      someone reads (the nightly run's failure alert). Required: the app will
      not start without it.
- [ ] An alert on the production web app's logs for "A Stripe refund or
      dispute is waiting for its payment to be recorded" (worded so since
      weekly debits, slice 5), sent to the same AGS inbox. Such a refund or
      dispute is never taken as handled while a bond payment or a reserved
      debit of the business could still be recorded; past
      Stripe's three days of resending, AGS resends the event from the
      business's Stripe dashboard once the payment is in. The log line holds
      Stripe's and the app's ids only. There is no Operator-facing notice of
      it yet (no record to hang one on without a new table).

## Database transactions (11 Nov 2026 fix)

- [ ] Production starts on its own fresh database (already planned), never
      a copy of the dev one: dev records made 5 to 11 Nov 2026 may be half
      saved, because transactions weren't held together then (see
      docs/runbooks/database-roles.md).
- [ ] In the full security review, confirm on the production deployment's
      start-up logs that both apps passed the transaction check, and that
      the production database URL's proxy keeps a transaction on one
      connection (Neon's pooled address does, in transaction mode).
- [ ] From the fix's two reviews: the start-up check tests only the
      start-up bundle's own copy of the driver, not the pages' or route
      handlers' copies, so a return of cross-copy pool sharing would pass it
      (the per-driver pool key and its unit test are the real guard). Add a
      once-per-pool check on first use, or a preview smoke test of a
      withTenant read-then-write against Neon.
- [ ] Also from the reviews: if a pool `max` is ever set, keep it above 1;
      give the start-up checks a connect/statement timeout; don't let a
      failing `close()` hide the original error; replace the deprecated
      `txid_current()` with `pg_current_xact_id()`; watch Neon's connection
      limit (one pool per driver copy per URL); browser tests use
      node-postgres, so run the built app through Neon once before launch.

## Weekly debits leftovers

From the weekly debits review (Phase 4 slice 5, 9 Nov 2026), not blocking:

- [ ] Found in the sandbox (13 Nov 2026): a debit that failed ("The bank account is closed") showed "Stripe fee $0.40", read from the failed charge's balance transaction. Check in Stripe what a failed BECS debit really costs the business (no fee, or a separate failure fee) and show that instead.

- [x] A one-off charge or instalment in a debit that the cap made smaller counts as fully collected; check the rest really was paid another way, or plan it again. Fixed 10 Dec 2026 (docs/plans/money-fixes-before-slice-6.md, part 1): each part is measured against what is owing on its own charge, and money on its way makes a part wait, never go short.
- [ ] A failed debit's items count as debited: slice 6 must handle its retry, as the debit_items unique rule (charge line, instalment) blocks putting them in a second debit.
- [ ] Confirm in the sandbox whether a BECS PaymentIntent can go succeeded → failed (the app expects a later bounce as a dispute).
- [x] Pending debits on a disconnected Stripe account are never resolved or alerted. Fixed 10 Dec 2026 (docs/plans/money-fixes-before-slice-6.md, part 4): closed as failed, listed under Settings → Payments "Debits to check", AGS emailed.
- [x] One Stripe read error in finishEarlierDebits skips that business's whole night of debits. Fixed 10 Dec 2026 (docs/plans/money-fixes-before-slice-6.md, part 2): the others still run and the one is in the alert.
- [ ] Pause then resume skips a week that began before the pause but was not yet debited.
- [x] operators.archived_at is not checked by the debit run (only suspended_at). Fixed 10 Dec 2026 (docs/plans/money-fixes-before-slice-6.md, part 4): an archived business gets no new debit; one already on its way is still followed.
- [ ] debitOfRead's metadata fallback needs the mandate on the PaymentIntent's latest charge: confirm in the sandbox.
- [x] A PaymentIntent recovery found but could not match to our debit (amount, customer or mandate differ) can leave the debit pending for ever. Fixed 10 Dec 2026 (docs/plans/money-fixes-before-slice-6.md, part 3): closed as failed "Needs checking in Stripe", AGS emailed.
- [x] Take it now was logged with actor system instead of the User: fixed in the review (now the User's).
- [x] A debit Stripe refused that later reports succeeded only writes a server log line (no AGS alert email), so the money stays off the ledger until someone notices; send the AGS alert email. Fixed 10 Dec 2026 (docs/plans/money-fixes-before-slice-6.md, part 3): AGS is emailed at once. Recording the money is still by hand (below).
- [x] Asking Stripe again (within 23 hours) checks pause, suspension and Stripe readiness, but not that the rental is still out or the direct debit still usable. Fixed 10 Dec 2026 (docs/plans/money-fixes-before-slice-6.md, part 2): it now checks both, and that the money is still owing.
- [x] A not-sent debit whose PaymentIntent sits at "processing" is not re-read by the 7-day sweep, so recording it relies on Stripe's succeeded message arriving. Fixed 13 Dec 2026 (slice 6 step 6a): a debit "not sent" is looked up at Stripe again until that is final, and one found on its way goes back to waiting and is followed like any other.
- [ ] Found in the sandbox (11 Nov 2026): removing a business's Stripe account from the platform ("Remove account" in Connect) sends no event to either destination (Accounts v2), and the app's own read of the account then fails, so Settings → Payments keeps showing the last state forever (Renters stay safely off Stripe's page). Treat a read refused for a removed account as disconnected. Separately, a disconnected business can't connect a different account yet ("Contact us"; review-fixes-batch-2 deferred it to its own plan): build that before launch.
- [ ] Found in the sandbox (11 Nov 2026): straight after a business submits Stripe's onboarding, Settings → Payments briefly shows "Stripe has limited this account" before "Stripe is checking your details". Find the capability status code Stripe gives in that moment and add it to STILL_CHECKING (apps/web/src/lib/payments/stripe-provider.ts) so it reads as checking.
- [ ] Found in the sandbox (12 Nov 2026): the admin site's "Stripe payments" / "Stripe not ready" reads the old operators.stripe_charges_enabled / stripe_payouts_enabled columns, which nothing updates since Stripe moved to the stripe_accounts table (slice 3), so every business shows "Stripe not ready" in admin even when Settings → Payments says Ready. Give admin the account state (e.g. a SECURITY DEFINER summary returning only the state, no ids) and drop the old operators.stripe_* columns. Schema change: plan first.
- [ ] Recovery's lookup uses Stripe's created time with a 10-minute margin; a larger clock gap could still give a wrong "not sent" (now recorded if Stripe later says succeeded).

## One-off charge notice leftovers (12 Nov 2026)

docs/plans/one-off-charge-notice.md, put off on purpose:

- [x] From the third review round (13 Nov): a database refusal of a one-off part (`unlessRefused`, debit-reserve.ts) is only logged, not counted in the run's problems, so AGS gets no alert; count it so the nightly alert email fires. Fixed 10 Dec 2026 with the money fixes (the `one_off_refused` problem in the nightly alert); ticked 13 Dec when the slice 6 stress test found it still listed.
- [ ] `unlessRefused` catches every check refusal during the insert, not only the notice rule's; narrow it to the trigger's own error code.
- [ ] Email invoice again (or a re-statement of a standing notice) on a covered charge still states "will be debited … on or after …" though nothing will be taken; drop the debit line when covered. Two charges can each pass the covered check against the same owing amount.
- [ ] The trigger lets every part of a split be debited from the notice date; the code starts part k a week later each. Align the trigger with `noticeWindow`.
- [ ] A charge planned "with the next weekly debit" on a rental where no rent week can be debited cycles notice → lapse → new notice (about one email a week, never a debit outside a stated window). Stop re-noticing once a lapse had no possible debit.
- [ ] Whether a charge is "covered" depends on the whole rental's balance; a covered charge is noticed later if arrears grow. Correct, but explain it on screen.
- [ ] `automatic_notice_count` changes write no activity log line (a working counter); write the reason in the plan, or log them.
- [ ] `restartAutomaticNotices` updates plans without locking the rental first (single statement; a rare deadlock is caught). Lock the rental first to keep the documented order.

- [ ] The lawyer confirms the 3-day minimum and the invoice email's wording against the BECS rules, Stripe's DDR service agreement and consumer law (docs/legal-notes.md); change `MINIMUM_ONE_OFF_NOTICE_DAYS` (packages/core/src/one-off-notice.ts) if told to.
- [ ] Confirm in the Stripe sandbox that reading a direct debit's last four digits (`paymentMethods.retrieve` on the connected account, `au_becs_debit.last4`) works with Accounts v2, on the dev site, with a real one-off charge planned "Debit on [date]".
- [ ] A browser test for "Invoice not sent" and Email invoice again (the browser tests' email always sends; covered by the app's own tests only).
- [ ] An email that bounces after it was sent keeps its notice date (we did send it); decide whether a bounce should stop the debit once bounces are recorded from Postmark.
- [ ] Notice is counted in calendar days: an invoice emailed at 23:59 gives about 2 days 5 hours of real notice before a 3-day debit; the lawyer to say whether that is enough (docs/legal-notes.md).
- [x] A one-off debit capped at what is owing records the full charge as its item, so the rest counts as collected; check it was really paid another way. Fixed 10 Dec 2026 with the money fixes (a part records what was taken, update 0065); ticked 13 Dec when the slice 6 stress test found it still listed.
- [x] A send across midnight was refused after the email went: fixed (13 Nov 2026), each notice counts from the day its email was sent (`emailed_at`).
- [ ] If recording a notice (or an email try) fails after the email went, the Renter was told but no notice stands, so the run emails them again with a new date.
- [ ] operators_with_debits_due and operators_with_charge_notices_due also name businesses with only reversed charges or notices whose date hasn't come; harmless (the app checks), but they wake the run for nothing.
- [ ] PayTo (later) needs its own read of the account's last digits; the email's wording is BECS's.
- [ ] Invoices issued by the 0063 code show "Invoice not sent" until the first notice run, and their Renters get a second email.
- [ ] Dev site only: a debit the 0063 code reserved but never sent could be sent by the new code's recovery without its one-off items' notice; check the dev site has none pending before the deploy.
- [ ] Two parts of a split can be debited a day apart when a weekly debit was late (its week debited on day 6, the next on time); both are inside their notices, but the Renter sees two debits close together.
- [ ] Two sends of a charge's invoice racing each other can each record a notice, the later replacing the earlier; both stated the same terms, but the Renter may hold two dates.
- [ ] The notice run looks up each awaiting charge's direct debit, Stripe customer and covered state one row at a time; fine for v1 sizes, move into one query if it slows.
- [ ] Later (not in this slice): an AGS check for a business with unusually many one-off debits or disputes, and a Renter "I dispute this charge" button that pauses the charge's debit.

## Money review A: Stripe and debits (10 Dec 2026)

From docs/reviews/2026-12-money-review-A-stripe-debits.md (a review only;
nothing was changed). The 44 leftovers above are triaged in its section A7.

Before slice 6 is built (the plan is docs/plans/money-fixes-before-slice-6.md,
approved by Abhi, built 10 Dec 2026 and merged into main the same day, so it
is on the dev site):

- [x] A-05 (High, fixed in part 1): a week that needed no debit stays open for 7 days, and a later charge (even "Invoice only, don't debit") is then debited as rent with no notice. Cap each part of a debit against what is owing on that charge, and record a week as dealt with.
- [x] A-01 (High, fixed in part 2 except the retry of "not sent", which is below): a debit Stripe did not answer is never asked for again on the nightly schedule (24 hours against a 23-hour limit); it ends "not sent", is never retried and nobody is told. Make ask-again reachable, retry "not sent" as a new attempt (with W3), and count both in the run's alert.
- [x] A-02 (Medium, fixed in parts 2 and 3 except rotating the business order, which is below): the run's time limit is only checked between businesses, the Stripe client is on its default 80-second, three-try limits, and nothing notices a run that was cut off or never started. Check between rentals, set the limits, record each run's start and finish, alert on a missing finish, rotate the business order.
- [x] W5 (High, already listed above; fixed in part 4): debits on their way on a disconnected Stripe account. Raised here because slice 6 would count them as "on their way" for ever.

Left over from the fixes (10 Dec 2026):

- [ ] Before the fixes go to production: merge the branch, and let the four database updates (0065 to 0068) run before the new app code is live. For the minutes between, the old code would not write the new "debit parts" reasons (noted in 0065).
- [ ] The follow-up that asks Stripe again runs six times a day, because the dev site's Vercel plan allows a scheduled job once a day at most. Once the site is on a plan that allows it, make it hourly (one entry in apps/web/vercel.json replaces six).
- [ ] A "not sent" debit is still not sent again automatically: slice 6 designs the "second attempt" rule once, for this and for bounced debits (leftover W3). Until then AGS is emailed and the business collects by hand.
- [ ] A business whose nightly run broke with an error is not tried again that day (only one the run did not reach or finish is, including one that both failed in part and ran out of time). It is in the alert email and the next night's run does it. Decide with slice 6 whether the follow-up should also retry these.
- [ ] The run does the businesses in the same order every night; rotate the order so the same ones are not always last when a run is cut short (from A-02).
- [x] A refused debit that Stripe later says was paid (W11) is an alert email only: the business records the payment by hand. Slice 6 should offer "record this payment" from the alert's debit. Done 13 Dec 2026 (slice 6 step 6b part 2): "Record this payment" on the failed debit's own row, while a charge of it is still owing, with "In Stripe" for money found there. It is not offered from the alert email itself, which goes to AGS.
- [ ] A week closed as "already paid" stays closed if that payment is later reversed (Abhi's choice, 10 Dec): the week is then collected by hand. Slice 6's arrears list must show it.
- [x] Settings → Payments "Payments to check" (debits and bond payments closed when Stripe was disconnected) has no way to tick an item off once the business has checked it, and shows the newest 50 only. Add a "Checked" tick (logged) with slice 6's failed-debit screens. Until then the rental's Bond card note and the line on the Renter's link page stay while bond is still to pay, and come back if the hand entry is reversed or the bond is raised: the tick must end both (review B-3 of docs/plans/bond-at-stripe-disconnect.md). Done 13 Dec 2026 (slice 6 step 6b part 2): "Checked" (who and when, logged) ends both, and the list is paged 25 at a time.
- [x] A bond payment closed when Stripe was disconnected that the business finds was paid is recorded as a plain hand entry (bank transfer or cash), not linked to the Stripe payment and not under its own method (card or bank debit). Slice 6's "record this payment" must cover bond payments as well as debits, link the entry to the closed payment, and take the item off "Payments to check". Done 13 Dec 2026 (slice 6 step 6b part 2): "Record this payment" on the bond payment's own row, with "In Stripe" keeping its method.
- [ ] The Operator help text and terms must say that after a Stripe disconnect the business checks each listed debit and bond payment in Stripe (docs/legal-notes.md).
- [ ] A bond never confirmed after a Stripe disconnect on a booking that is then cancelled or closed shows only on that rental and in Settings → Payments. Slice 6's dashboard and arrears lists should show it as something to check (and refund in Stripe if it was paid).
- [ ] When "connect a different Stripe account" is built: a rental with a bond never confirmed after the disconnect must not be offered Stripe's bond page again until the business has cleared it ("Checked", or recorded), or the Renter could pay the bond twice.
- [x] A bond the business found paid at Stripe and recorded by hand, then refunds in Stripe: after a disconnect Stripe tells us nothing, so the hand entry must be corrected by hand. Slice 6's "record this payment" link should say so on the entry. Done 13 Dec 2026 (slice 6 step 6b part 2): the payment's row says so once it is recorded as found in Stripe.
- [ ] The job runs table is never cleaned up (a few rows a day, no personal information). Add it to the retention job with a period agreed for the other system records.
- [ ] The file clean-up job sends no email of its own when one of its steps fails (the run is left "not finished", so the next morning's check tells AGS); it also has its own copy of the "run one step inside the time budget" code. Move it onto the shared run helper so it alerts at once like the others.
- [ ] A debit's parts ("taken", "not debited", why) are written with the debit's own activity log entry, not one entry each. Decide in the A-07 logging slice whether each part needs its own.
- [x] **Bond on its way when Stripe is disconnected (Medium; found in the review of part 4, there before it).** Fixed 11 Dec 2026 (docs/plans/bond-at-stripe-disconnect.md, approved by Abhi): bond payments and bond pages still unfinished at the disconnect are closed, the business is told to check each in Stripe, and the bond can be recorded by hand.
- [ ] Stripe's "paid" news for a debit landing in the same moment as the disconnect: the debit is closed as "to check" and AGS is emailed, but no payment line is written (alert only, as W11). "Record this payment" from the debit now covers it and ties the hand record to the debit (13 Dec 2026, slice 6 step 6b part 2). Still to do: save Stripe's ID on a debit closed in that moment, so it can be found in Stripe; and when a business can connect a different account, make sure news from the new account can never be matched to a debit of the old one that was recorded by hand.
- [ ] Slice 6 must never send again, chase or add a fee for a debit closed as "Stripe was disconnected" or "Needs checking in Stripe": the bank may have paid it. Only "not sent" is safe to send again.
- [ ] If the run records cannot be read, the follow-up looks at every business (safe) but only a log line says so, and the daily check itself has no one checking it. The outside heartbeat monitor (below) covers both.
- [ ] Closing a disconnected account's debits does not watch the run's clock, and runs inside the answer to Stripe's message. For a very large business, check it fits the time limit; debits closed before a cut-off would miss their alert email.
- [ ] When the real email service (Postmark) is switched on, give the alert email a short time limit, so a slow send cannot make a finished run look cut off.
- [ ] An unfinished run that started in the two hours before the daily check may be reported two days running (the look-back overlaps on purpose, so none is missed).
- [ ] The browser tests' Stripe stand-in treats a repeated request by our payment ID, not by Stripe's request key, and does not copy Stripe's "same key, different request" error. Covered only by the unit test of the real key; add the stand-in behaviour with the A9 tests.

Before the first real business:

- [ ] A-03: word a refusal by Stripe differently from a bounce by the bank; slice 6 must never email a Renter "payment failed" or add a late fee for a refusal on our or the business's side. Part done 13 Dec 2026 (slice 6 step 6a): how a failure arrived is recorded and logged, and a refusal by Stripe is worded as Stripe's. The emails and the late fee (steps 6b and 6f) must still follow the "whose failure" table.
- [x] A-04: date a payment learned from the look-up or the 7-day sweep by when it cleared at Stripe, not when we noticed. Fixed 13 Dec 2026 (slice 6 step 6a): dated by Stripe's own time of clearing; by the day the app recorded it only when Stripe cannot give the time, and the pages then say "recorded as cleared on".
- [ ] A-06: add the business to the dozen money queries that name only a row's ID (listed in the review's A3), and a test that fails on a new one.
- [ ] A-07: activity log entries for Stripe's ID and fee on a debit, the failure code on a bounce, Stripe page records and details re-sent to Stripe; one actor for a Renter's visit to Stripe's page; check the failure code's shape before saving. Part done 13 Dec 2026 (slice 6 step 6a): the failure code and how it arrived are logged, and the code's shape is checked by the app and by the database. Still open: Stripe's ID and fee on a debit, Stripe page records, details re-sent to Stripe, one actor for a Renter's visit.
- [ ] A-08: the Renter privacy notice's payments sentence says the business "never sees" bank details (packages/core/src/privacy-notice.ts:45); correct it as the Operator's page was on 4 Nov. Lawyer to confirm the wording (docs/legal-notes.md).
- [ ] A-09: read the currency on a debit, a refund and a dispute from Stripe and refuse anything but AUD.
- [ ] A-10: in production's Stripe dashboard, tick the exact list of messages both destinations send; prove in the sandbox with one debit that "succeeded" reaches the app.
- [ ] Tests named in the review's A9: Stripe's real error answers (409, 429, server errors) counted as no answer; same key with a changed request; the Stripe message route's 404, 400, 503 and 500 answers; a refund or dispute of a debit before its "succeeded".
- [ ] An outside heartbeat monitor for the nightly runs (the run pings it; it emails AGS when the ping stops), chosen with the other production monitoring; the in-app check in the fix plan cannot notice the whole host being down. Add the service to docs/legal-notes.md when chosen (it is sent no personal information).
- [ ] Sandbox checks not already listed above: the same request key sent twice at once and with a changed request; what Stripe sends when an account with debits on their way is disconnected or removed; how long a bank debit takes to settle.
- [ ] Facts marked "unverified" in the review (Stripe's and Vercel's pages were blocked in that session): how long Stripe keeps a request key, its pricing for a failed bank debit, and how Vercel times scheduled runs. Check each against the official page and note the address and date.

## Money review B: ledger, invoices and bonds (11 Dec 2026)

From docs/reviews/2026-12-money-review-B-ledger-invoices.md (a review only;
nothing was changed). B-01, B-02 and B-08 were then fixed
(docs/plans/credit-taken-back-and-document-catch-up.md, merged into main
11 Dec).

Before slice 6 is built:

- [x] B-01 (High): a credit taken back after its credit note jams that rental's invoices, credit notes and receipts for good. Fixed 11 Dec: database update 0070 lets an invoice carry a reversal of a credit (and a credit note only a credit or a reversal of a charge); the PDF's wording is tested; tested against the real database.
- [x] B-02 (High): the nightly document catch-up stops for a whole business at the first rental that fails. Fixed 11 Dec: each rental has its own try, longest wait first, the clock is checked between rentals, and the business is reported as failed at the end.
- [x] B-03 (Medium): Overdue ignores direct debits. Fixed 11 Dec (docs/plans/overdue-and-direct-debits.md): money on its way by debit, or booked for a debit the Renter was emailed about, is not overdue; a failed debit is overdue at once. The slice 6 plan is corrected.
- [x] B-05 (Medium): Overdue uses "oldest first" where the debit run uses "a debit pays its own charges first". Fixed 11 Dec: both read one shared reader (apps/web/src/lib/debits/debit-facts.ts), so days late is counted from the right week.
- [ ] From the Overdue fix (11 Dec), for slice 6: a late fee, and any "your debit failed" message to a Renter, must use only failures that came from the Renter's bank (not a debit we never sent or one closed at a Stripe disconnect; the Overdue list shown to the business counts both), and must not happen while a debit for the money is on its way or before a booked debit's day.
- [ ] From the Overdue fix, for slice 6: the arrears list's age bands must read the same per-charge list Overdue does (`lateCharges` in packages/core/src/overdue.ts), so "how long" matches.
- [ ] From the Overdue fix: a part left out of a debit because it was under Stripe's 50 cent minimum is aged as an ordinary unpaid charge (overdue after the grace days). Decide with slice 6 whether such small leftovers should show at all.
- [x] From the review of the Overdue fix (11 Dec), **for Abhi to decide before slice 6**: money paid by hand always pays the oldest charge first, even one being paid off by booked debits. A new invoice paid in cash while an older split is running pays down the split (its later debits take that much less), and the new invoice stays owing and shows as overdue. The totals are right, but a Renter who paid an invoice on time can look late. The choices: let a payment by hand name the charge it is for, or keep booked debits' money aside ahead of hand money (in the debit run and in Overdue together). **Decided and built 12 Dec 2026 (docs/plans/hand-payment-names-its-charge.md): "Record a payment" lists what is owing and the business ticks what the payment is for; unticked stays oldest first.**
- [ ] From the review of the Overdue fix, for slice 6: "a debit failed" is kept per charge (and per rent week with its corrections), not per dollar, and stays once set. So (a) a split whose first part failed and whose later parts are no longer booked (the direct debit was cancelled) is overdue at once for the whole charge, not only the failed part; (b) a correction added to a rent week whose debit once failed is overdue the day it is added, even if the week was paid by hand since. Both only show when the grace days are longer than the charge is old, and both err towards showing more as overdue. Slice 6 needs failure per part anyway (retry, late fee): `hasFailedDebit` must not be read as "this money failed".
- [ ] From the review of the Overdue fix, for slice 6: Overdue is read without a lock, in several reads. The one case that could mislead (a debit clearing between two reads) is handled, but anything that acts on Overdue (an email to a Renter, a late fee) must decide under the rental's lock, or on one snapshot of the database, never on the unlocked read the screens use.
- [ ] From the review of the Overdue fix, to decide with slice 6: after a lost dispute, Overdue and "Owing since" read the disputed charge as owing again from its own date, while the debit run still reads it as paid with a separate amount owing (so it never asks again for a week or part already dealt with). Decide whether later parts of a split should take the disputed money back. With it: a refund the business makes in Stripe is owed from the day of the refund (ordinary grace days); confirm that is wanted. Since 13 Dec 2026 a debit takes the lesser of the two readings for each charge, so the disputed charge is still not debited again and no other charge is debited for more than the business is shown.
- [ ] From the review of the Overdue fix, not fixed (older than this change): a debit recorded but not yet sent is dropped if money paid by hand has meanwhile brought its charge below the debit's amount (`isOnItsWayStillOwing`), using oldest-first, so cash meant for a newer invoice can stop the week's debit and leave the week short. Rare (it needs Stripe's answer to be lost first). Goes with the decision on hand payments above. Fixed for a ticked payment 12 Dec 2026 (docs/plans/hand-payment-names-its-charge.md); an unticked payment keeps this behaviour. Since 13 Dec 2026 the same drop also happens, after a debit was taken back by the bank, when the business's list has fallen below the debit's amount though the debit run's own reading has not (taking it would be more than the list shows). In both cases nothing is then debited for that charge, not even the part still owing, and the charge reads as overdue at once; slice 6's retry should book the part still owing. A debit the bank already has (only its answer was lost) is kept.
- [ ] From the review of the Overdue fix, tests still to add (the behaviour was traced by hand and found right): two disputes on one debit; a Renter with two rentals, one with a debit on its way and one late; a "with the next weekly debit" charge against the database; an export large enough to read the whole business.
- [ ] From the review of the Overdue fix: the Renter page reads its ledger and its Overdue in two separate reads, and the rental page reads its ledger twice; tidy when those pages are next worked on (no wrong figures, only extra reads).
- [x] Found while building the Overdue fix, not fixed: a one-off charge's own debit checks that its rental is still open when the night's list of rentals is made and again just before the debit is sent, but not at the moment the debit is put together under the rental's lock. A rental closed in between gets a debit recorded and then stopped before it is sent, so no money moves; tidy it with slice 6's debit work. Fixed 13 Dec 2026 (slice 6 step 6a): checked again under the rental's lock.
- [ ] Found while building the Overdue fix, not fixed: the browser tests' helper that makes up debits (`recordDebits` in apps/web/e2e/test-records.ts) records debits without the per-charge parts real debits have. The new Overdue browser test uses its own helper with parts; move the old one over when those tests are next touched. Still so after slice 6 step 6a (the helper now records how each failure arrived).
- [ ] Found while building the Overdue fix, not fixed: "the next part of a split" is worked out in two places (`nextPartCents` for the notice email and `oneOffPartsDue` for the debit). They now share the list of parts left (`plannedPartsLeft`), but not the rest; give them one rule.
- [ ] B-04 (Medium): limit a hand charge's date (Abhi to decide: not in the future, not before the rental began).
- [x] From the hand-payment build, **goes with the dispute decision above** (found by the third review round, 12 Dec): after a lost dispute, cash with nothing ticked is counted against different lines by the debit run and by the business's screens (already so before this build). So a charge the business then ticks and pays in full from its list can still be read as part owing by the debit run, which would debit it (the total owing stays right; the wrong charge is named). It needs a lost dispute, cash with nothing ticked, and something that makes that cash land differently in the two readings: the taken-back week re-priced afterwards (a credit and a correction), a charge dated before another and entered later, or a charge dated in the future (one more reason for B-04). Three cases are kept as tests (`named-by-hand.test.ts`, "money that named nothing, after the bank took a debit back"), the third being a week whose taken-back debit had collected for another charge too. **Fixed 13 Dec 2026 (approved by Abhi): a debit takes, for any one charge, the lesser of the two readings, so never more than the business's list shows** (`chargeRoomOf`; docs/plans/hand-payment-names-its-charge.md, "The debit run takes no more than the list shows"). The readings themselves can still differ; the three cases are kept as tests that nothing is taken.
- [ ] From the hand-payment build, before real businesses are live: database update 0071 briefly blocks writes to the ledger, rentals and businesses tables while it adds its links (fine on the dev database). Later updates of this kind should set a lock timeout, and should not be merged while the nightly jobs run.
- [ ] From the hand-payment build (12 Dec, docs/plans/hand-payment-names-its-charge.md), **before slice 6 tells a Renter anything**: the lawyer confirms the rule for which debt a payment pays (the payer may say; otherwise the business; otherwise the oldest) and the contract wording "unless you tell us what a payment is for, it is counted against your oldest unpaid charge first" (docs/legal-notes.md).
- [ ] From the hand-payment build, for slice 6: its "record this payment" from the arrears list should open with the late charge already ticked.
- [ ] From the hand-payment build, to decide: what a payment was for cannot be edited; the business reverses the payment and records it again (two receipts). Decide whether an edit is wanted.
- [ ] From the hand-payment build, to decide: a week not yet charged cannot be ticked, so rent paid ahead by hand is credit that pays the oldest charge first when the week is charged.
- [ ] From the hand-payment build: "Record a payment" lists everything owing without setting aside a debit that is on its way, so while one is at the bank and cash with nothing ticked has been paid, the list can show that cash against the week being debited where Overdue shows it against a newer charge. The totals agree. Decide with slice 6 whether the list should read as Overdue does.
- [ ] From the hand-payment build, goes with the dispute decision above: after a lost dispute the debit run and Overdue place hand money on different lines of the same debt (already so for unticked money). A ticked payment pays the ticked charges in both. One case where the two still differ for a ticked payment, kept as a test (`named-by-hand.test.ts`, "pays a week the debit had only part-paid"): the debit taken back had only part-paid a week, and cash with nothing ticked came in before the tick. The debit run then reads less owing on the next charge, and more on the taken-back money, than the business's screens (it would debit less for that charge, never more; the total is right).
- [x] From the hand-payment build: the money reader relies on a rent week being debited once (`reserveWeeklyDebit`). If a later change lets a second debit collect for a week whose first debit was taken back by the bank (for example debiting a late correction on its own), look again at the order a ticked line's leftover is passed on in (`sharesOfPart` in `apps/web/src/lib/debits/named-by-hand.ts`); the many-ledgers test (`named-by-hand-promise.test.ts`) builds its debits by the same rule and says so. Done 13 Dec 2026 (slice 6 step 6a): the order is fixed (`lineOrderOf`), and the many-ledgers test now makes second tries.
- [ ] From the hand-payment build, to decide with the lawyer's look at receipts: the app keeps how much of a payment went to each ticked charge, but the receipt, statements and the ledger row only name the charges ("For: …"). Decide whether they should print the amounts too.
- [ ] From the hand-payment build: a receipt for a payment ticked for money handed back prints Stripe's own line text ("Refunded in Stripe, ..."); a statement made after a ticked charge was reversed still says "(for ...)" beside the payment. Wording to settle with the lawyer's review of receipts and statements.
- [ ] From the hand-payment build: the line under the tick list ("Pays the ticked charges in full") is read out again by a screen reader at each keystroke in Amount; make it speak only when its meaning changes.
- [ ] From the hand-payment build, tidy: two near-identical helpers lock a rental for a money change (`lockOpenRental` in the ledger code, `lockPaymentRental` in the bond code); make them one. The rental page's download budget (400 KB) is repeated in five older browser tests; they should use the shared `RENTAL_PAGE_BUDGET_KB`. The "is this line from Stripe" sub-query in the ledger list has no business condition of its own and relies on the database's row rules; add it. The reader now makes five reads where it made four.
- [ ] From the third review round of the hand-payment build (12 Dec): "Download everything we hold" (`apps/web/src/lib/renters/everything-held-records.ts`) does not include what a hand payment was for or how much went to each charge (nor a debit's parts). Decide with the lawyer whether it should (docs/legal-notes.md).
- [x] From the third review round of the hand-payment build: the repo's many-ledgers test (`named-by-hand-promise.test.ts`) was widened on 13 Dec with reversals, charges dated earlier, week credits and disputes won. It still makes no refunds in Stripe, no failed or pending debits, and no debit for two charges after the ledger's start (the two checkers' own ledgers did, and found only what is written in the plan). Add them when the debit run is next changed (slice 6). Done 13 Dec 2026 (slice 6 step 6a): it now makes failed, pending and second-try debits, debits found after all, and refunds made in Stripe.
- [x] From the third review round of the hand-payment build: comments in `apps/web/src/lib/debits/debit-facts.ts` say a dispute does not change what the debit run debits next. True of what it debits; not of every figure it reads (after a ticked week is corrected, debited for the difference and that debit taken back, it reads part of it on the correction). Reworded 13 Dec with the debit-run change.
- [x] From the check of the hand-payment fixes (12 Dec), older than this build and not reachable today: the business's reading of a rental would follow the order the database returns a debit's parts in (`sharesByPaymentLine` in `apps/web/src/lib/debits/debit-facts.ts` keeps payment lines "in the order they first appear") if a rent week were ever debited twice and a dispute took back only part of a debit. Give it a fixed order when either becomes possible (slice 6's retry is the likely moment). Since the debit-room change of 13 Dec this reading also sizes debits, so by then the order would matter for what is debited, not only for what the screens show (the checker's made-up facts showed it only when one charge is debited across two debits and one is taken back in part, which the app cannot produce today). Done 13 Dec 2026 (slice 6 step 6a): payment lines and parts are read in a fixed order.
- [ ] From the debit-room change (13 Dec, docs/plans/hand-payment-names-its-charge.md), for slice 6: after a debit is taken back by the bank, money the debit run does not take because the business's list shows less owing on that charge stays owing on the line the list shows (usually the taken-back week) and is collected by hand; slice 6's arrears list must show it. A part left out for good because nothing showed as owing on its charge is not looked at again, even if a charge entered later with an earlier date draws money back and the charge shows as owing again (the same gap as the item from the fix for B-01). Older than this change and seen in its review: the later parts of a split whose first part's debit was taken back can end with the last part left out as "Already paid, so nothing was taken" (`nothing_owing` in packages/core/src/weekly-debits.ts) while the list shows the split still owing that much; the wording reads oddly beside a charge shown as owing, and slice 6 should say "taken back by the bank" there. Also older: a week already charged when an earlier week's debit is taken back can be debited for less than the full rent when cash with nothing ticked comes in before its debit (the debit run counts that cash against it, the list against the taken-back week; the list then shows the rest on it, and it is not debited again).
- [ ] From the debit-room change (13 Dec), tests: the Overdue browser test (`apps/web/e2e/overdue.e2e.ts`, "first on the dashboard and on the full list, filtered by kind, opened by keyboard") failed once on its accessibility check with "the page has no title", straight after the list was filtered by kind, and passed when its group was run again. No screen was changed by this work. The check likely ran in the moment the page's title is swapped after the filter changes the address; make the shared accessibility check wait for a title, and if it still happens look at whether the title really goes missing for a moment (a screen reader would notice).
- [ ] From the hand-payment build, tests: no test reads the text of a PDF back (the wording is tested on what is handed to the PDF maker). The Renters list browser test (`renter-pages.e2e.ts`, "filters by status") only passes because CI runs the web browser tests in three groups: run in one go, the other tests' Renters push its Renter onto a second page. It should search for its Renter.

Before the first real business:

- [ ] B-06: add the business to the money updates that name only a row's ID (listed in the review's B8), with A-06's structural test.
- [x] B-08: when a document was expected and could not be made, tell the business on screen. Fixed 11 Dec: the saved message says "Its invoice could not be made just now; it will be tried again tonight." (or "Its receipt", "Its paperwork"), or that other paperwork for the rental is waiting. The line's row is unchanged: it shows "On INV-…" once a document exists.
- [ ] From the fix for B-01 (11 Dec): an amount put back on a Renter's account by reversing a credit is owed again, but its week was already handled by the debit run, so nothing collects it automatically. Until slice 6's arrears list exists it is collected by hand; slice 6 must show it.
- [ ] From the fix for B-01: ask the accountant whether the document for a credit taken back should be titled "Tax invoice" (as built) or "Adjustment note"; amounts and GST are the same either way (unverified, docs/legal-notes.md). With it: the title of such an invoice when the business's GST status changed between the credit and its reversal (rare; goes with B-04).
- [ ] Found while reviewing the fix for B-02 (11 Dec), not fixed: the nightly run that sends missing one-off charge notices (charge-notice-run.ts) has the same shape B-02 had: one rental whose documents cannot be issued stops that business's remaining notices for that night (the business is reported as failed, and the next night tries again). Give each rental its own try there too.
- [ ] From the fix for B-02: a rental whose documents were issued but whose emailing step broke is reported once (the business shows as failed that night) and is not tried again; this is the same gap as A4-10 and G3-4 below (a rent invoice whose email failed is never emailed again).
- [ ] B-10: label a receipt's balance with its date ("Balance on [date]").
- [ ] B-11: refuse a numbering prefix the other series already uses.
- [ ] Still open from 4 Nov, re-checked 11 Dec: A4-9 (a reversed damage charge still shows as charged on the damage record), A4-10 and G3-4 (a rent invoice whose email failed is never emailed again), G3-6 (the rent run charges a suspended or archived business's rentals: decide).
- [ ] Ask the accountant: a rent week that starts before the GST registration day carries no GST for all seven days (the line's date decides); and each line's GST is rounded on its own, so a corrected week can differ by one cent from GST on the net amount (docs/legal-notes.md).

For slice 7 (closing a rental; from B-07 and B-09):

- [ ] Every new bond writer (hand refund, deduction) takes the rental's lock first, with a two-at-once test: the database's "never below nothing" guard does not stop two at the same moment by itself.
- [ ] Add a database guard against hand correction of a Stripe bond entry, as the ledger has.
- [ ] A deduction's two entries (bond and ledger) are written in one transaction.
- [ ] Decide whether a closed rental's ledger lines and bond entries can still be reversed (today they can).

## Slice 6 plan, stress-tested (13 Dec 2026)

From docs/reviews/2026-12-slice-6-stress-test.md and
docs/plans/phase-4-slice-6.md.

- [ ] **L-01, before any real business uses the app:** the lawyer's
      written answer on whether a rental made with the app can be a
      regulated consumer lease (National Credit Code s 171(1A), since 12
      June 2023), and what the contract, the failure notice and the app
      must then do. Facts to give: who rents, for what use, for how
      long, and a car's price against what a long rental adds up to.
- [x] S6-01: until slice 6 step 6a is built, a debit Stripe refuses over
      the business's own limit reads "The bank did not pay it" and the
      reminder in Settings → Payments does not show. Fixed 13 Dec 2026
      (slice 6 step 6a).
- [ ] The late fee (slice 6 step 6f) stays off, and is not offered to a
      live business, until the lawyer has checked the contract wording,
      the fee adding up week after week and AGS's own position under
      the unfair contract terms law, and the accountant has said how GST
      applies to it.
- [ ] The lawyer confirms that the rental contract and the Direct Debit
      Request allow a second try on a new day and "Debit what's owing
      now", and the notice each needs.
- [ ] The lawyer says whether a plain "your debit was not paid" notice
      counts toward the debt collection guideline's 3 a week and 10 a
      month, and checks the state collection laws (Victoria and South
      Australia have their own; not read).
- [ ] Ask Stripe support: whether each connected business has its own
      bank debit limits (default A$10,000 a debit and A$10,000 a week),
      how a platform gets a business's limit raised, and whether a
      second try we start costs the A$2.50 failed-payment fee again.
      Tell each business to ask for a higher limit before about 28
      rentals at $350 a week.
- [ ] Slice 6 in Stripe's sandbox before any live business: the seven
      points under "Needs Stripe's sandbox" in the plan.
- [ ] Read when reachable, or have the lawyer confirm: the payments
      network's bank debit procedures (second tries, debits on request,
      notice), the High Court's penalty cases, the tax office's rulings
      on late fees, and the regulators' own guidance pages. All were
      unreachable on 13 Dec 2026 and are "unverified" in the stress test.
- [ ] Real sending of slice 6's emails waits for Postmark (already
      above); until then they reach only the test inbox.

## Slice 6 step 6a (13 Dec 2026)

Left by the build and its review (docs/plans/phase-4-slice-6.md, "What
6a built").

- [ ] In Stripe's sandbox: that the list of events gives the time a debit
      cleared or failed on a business's own account (the app dates the
      payment by it), and whether Stripe's newer events list can be asked
      for one payment's events. Today every payment the business took
      since the debit is looked through (up to 1,000, for up to 20
      seconds); past that the payment is dated the day the app recorded
      it and the server log says "Gave up looking for Stripe's time of a
      debit's outcome". Watch for that line once a busy business is live.
- [x] A debit cancelled in the business's own Stripe account sends an
      event the app does not listen for (`payment_intent.canceled`), so
      the debit reads "on its way" until the 7-day re-read, holding back
      other charges, and then reads failed with no reason. Listen for it
      (in the code and in the Stripe destination's list of events) in
      step 6b. Older than 6a. Done in the code 13 Dec 2026 (step 6b);
      the Stripe destination's own list is the first item under "Slice 6
      step 6b" below.
- [x] Before step 6c's tests: give Stripe's stand-in a clock, so a repeated
      request is forgotten after 24 hours as at Stripe (it now replays the
      first answer, a refusal too, until a test tells it to forget), and
      have it refuse the same
      request with changed details as Stripe does. A test that asks again
      after 24 hours would otherwise pass falsely. Done 19 Dec 2026
      (step 6c part 1).
- [x] Step 6c's database update: the part rule checks which failure each
      kind of try follows, on "some earlier try", and locks the earlier
      tries' payments while it reads them (the plan's "Database changes").
      Until then nothing makes a second try, and every writer holds the
      rental's lock. Done 19 Dec 2026 in migration 0075 (step 6c part 1).
- [ ] A payment is now dated the day Stripe says it cleared, which can be
      before a statement already issued (it was already possible for a
      payment recorded by hand with an earlier date). Nothing stored is
      wrong (balances are added up each time, issued PDFs never change),
      but one statement's closing figure is then not the next one's
      opening figure, and the payment is listed on neither. Decide with
      the accountant before step 6f whether a later statement should list
      such payments under their own heading (docs/legal-notes.md).
- [ ] Before step 6b sends anything: find out in the sandbox whether a
      direct debit is still usable after `invalid_routing_number` (the
      table treats the direct debit as still good; if it is not, weekly
      debits would keep failing at A$2.50 each).
- [ ] The Stripe message handler asks Stripe for a debit's outcome time
      before it checks whether the message is a repeat, so a repeated
      late message costs one more search (at most 20 seconds). Move the
      search after the repeat check when the handler is next changed.
- [ ] Tests still to write: that an unexpected clash when saving a debit
      raises an error (`insertDebit` names the one rule it expects); two
      connections writing tries of one part at the same moment.
- [ ] A Stripe failure code spelled like one of our own three (`not_sent`,
      `unmatched`, `stripe_disconnected`) would read as ours. None exists
      on Stripe's pages; check again when Stripe's list is next read.
- [ ] Once, on the first night after the update: every debit marked "not
      sent" before it is looked up at Stripe again (oldest first) and then
      made final or follows Stripe. Dev data only today; check the
      night's run finished and AGS got no "found after all" alert it
      cannot explain.

## Slice 6 step 6b, part 1: telling people (13 Dec 2026)

Left by the build and its review (docs/plans/phase-4-slice-6.md, "What
6b built, part 1"; docs/legal-notes.md, "Slice 6 step 6b, part 1").

- [ ] By hand in Stripe, for the live destination at launch: add
      `payment_intent.canceled` to the destination's list of events.
      (Dev done by Abhi on 19 Dec 2026: "Fleet dev connected events" now
      has 15 events.) Until then a debit cancelled in Stripe is only seen at the
      7-day re-read (it then reads "Cancelled in Stripe").
- [ ] **Before any real Renter is emailed** (with Postmark going live):
      the lawyer has read the two emails (packages/email, "payment not
      paid" and "payment problems") and answered the points below.
- [ ] Lawyer: whether a plain failure notice is a "contact" under the
      debt collection guideline; whether the 3-in-7-days and 10-in-30
      limits are per rental (as built) or per person, and whether the
      business's own calls and texts count toward them; the hours
      (7:30am to 9pm, from 9am at weekends, on the business's clock, not
      the Renter's) and national public holidays, which the app does not
      know (no holiday calendar: a decision of the plan).
- [ ] Lawyer: Spam Act. That these are factual, not commercial, messages;
      that the business's name with its phone or email is enough (s 17);
      otherwise an unsubscribe is needed.
- [ ] Lawyer: that "We will not try this debit again automatically" and
      "The direct debit you set up has ended" sit with the Direct Debit
      Request and the rental contract; with L-01, whether a prescribed
      default notice is needed instead of, or as well as, this email.
- [ ] Operator terms and help text: the app emails Renters in the
      business's name by itself, with no off switch (pausing a rental's
      debits stops them for that rental); the "How to pay" text goes out
      as typed; the business's own email goes by ordinary email and may
      be a shared inbox; a business with no phone or email in Business
      details sends its Renters none of these emails.
- [ ] Privacy notice: the email provider now carries the fact that a
      named Renter's payment was not paid (and, to the business, why).
      Check its list of what the provider handles covers this.
- [ ] In Stripe's sandbox: what a debit cancelled in Stripe sends, and
      that nothing is taken; whether Stripe itself emails the Renter
      when a debit fails or a direct debit ends (the app assumes not);
      what happens to a direct debit after each "ended" reason and
      after `invalid_routing_number`; the order and gap between the
      failed debit's message and the direct debit's (the app waits 15
      minutes to send one email, not two).
- [ ] Bounces are not read: "An email was sent to the Renter" means the
      email provider took it. Read Postmark's bounce messages and show
      "could not be delivered" once Postmark is live.
- [ ] At least once: an email that went but could not be marked sent (a
      crash in between) goes again at the next run. Rare; say so in the
      Operator help text.
- [ ] One email per rental: a business Renter with several cars whose
      debits fail together gets one email per car. One email per Renter
      listing every car is put to Abhi for step 6c.
- [ ] Known limits, to fix when next in the area: (1) a split charge
      whose failed instalment was paid by hand, naming the charge, can
      still email the Renter about that debit (whether anything is
      "still owing" is read per charge, not per instalment); (2) the
      job's time budget is checked per business, not per email, so a
      business with hundreds of Renter emails in one run could run past
      it; (3) the over-limit line counts each failed try and dates from
      when the debit was made (only first tries exist until step 6c),
      and a late correction line of a week whose debit named another
      line shows no reason; (4) a direct debit that failed its set-up
      checks also reads "Direct debit ended" on Needs attention and
      "Cancelled by the bank" on the rental's page; (5) after a
      wrong-BSB failure the business is told to ask for a new direct
      debit but the Renter's email carries no link for one; (6) if the
      email carrying a new payments link does not go, the rental's
      earlier link has already stopped working until the next run.
- [ ] When a business can have more than one User: decide which User's
      email the business's failure email falls back to, and who a link
      the app makes itself is recorded as made by (today the first User
      made who is not archived).

## Slice 6 step 6b, part 2: recording and ticking off (13 Dec 2026)

Left by the build and its review (docs/plans/phase-4-slice-6.md, "What
6b built, part 2"; docs/legal-notes.md, "Slice 6 step 6b, part 2").

- [ ] The Operator terms and help text say that "Checked" and "In
      Stripe: it shows as paid" are the business's own statements, made
      after looking in its Stripe account, which the app cannot verify
      once Stripe is disconnected.
- [ ] To decide: "Checked" has no un-tick. A row ticked by mistake is
      put right on the rental (record the payment there); it does not
      come back to the list.
- [ ] A plain "Record a payment" or "Record bond received" that names no
      payment ticks nothing off "Payments to check": the business
      presses "Checked" as well. Said on the list; say it in the help
      text too.
- [ ] A failure that needs checking in Stripe but was not cut off by a
      disconnect (not matched to our record, or cancelled in Stripe) is
      shown on its rental and in Needs attention, not on Settings →
      Payments, and has no "Checked". Decide with step 6e whether the
      Owing list should carry them.
- [ ] A debit marked "Not sent to Stripe" has no "Record this payment"
      (Stripe may still report it paid, and that is recorded by
      itself). Money for its charge that came another way is entered
      with the plain "Record a payment".
- [ ] After "Checked" the keyboard's place falls to the top of the page
      (the row and its button have gone); the new count is read out.
      Same after "Record this payment": the place moves to what the
      form said. Look at a better landing place with the accessibility
      pass before launch.
- [ ] The same loss of a pop-up's closing message as its button goes
      was there before this part and is not fixed for: a bond entry's
      "Correct", "Record bond received" once the bond is full (which
      can lose a "held twice" warning), "Reverse" on a money line, and
      "Pause automatic debits". Give them the same keep-the-pop-up
      treatment (`isTriggerHidden` on the shared pop-up form).
- [ ] Settings → Payments' JavaScript download limit was raised from
      350 KB to 395 KB (358 KB measured) for the confirm box and pager.
- [ ] Database update 0074 takes brief locks on the payments, ledger,
      bond, rentals and Stripe pages tables while it adds its links
      (10-second limit, then it gives up and is run again). Not merged
      while the nightly jobs run.

## Slice 6 step 6c, part 1: the second try and the re-send (19 Dec 2026)

Left by the build and its review (docs/plans/phase-4-slice-6c.md, "What
part 1 built"; docs/legal-notes.md, "Slice 6 step 6c, part 1").

- [ ] **Before any live business:** the lawyer's answer on a second try
      on a new day (already listed under "Slice 6 plan, stress-tested"),
      and on the failure email serving as the notice of that day for a
      one-off charge. If the answer is no, set the default of "Try a
      failed debit again after this many working days" to 0.
- [ ] Ask Stripe whether a second try that fails costs the A$2.50
      failed-payment fee again (already listed), and prove the whole
      cycle in the sandbox: fail, email, second try, clear; fail twice.
- [ ] A one-off charge is left out of the second try when the Renter's
      email goes the day after the failure early in the week (a failure
      recorded after about 3:30pm on a Monday or Tuesday, Perth time),
      or when the rental's notice days are longer than its second-try
      days. The rental's page says so; nothing collects it by itself
      until the Owing list (step 6e) and "Debit what's owing now" (6d).
- [ ] Public holidays are not known to the app: a second try booked for
      one is sent by Stripe on the next banking day.
- [ ] A part that has to wait on the second try's night (other money on
      its way) while another part is taken is not tried again by the app.
- [ ] A second try that itself never reaches Stripe is not sent again:
      the business is told "Not sent to Stripe".
- [ ] Failures recorded before this update get no second try or re-send.
- [ ] A rental's second-try days cannot be changed once it is out:
      pausing its debits is the per-rental control. Decide whether a
      logged change of terms is wanted (rule 14).
- [ ] The Renter's own copy of their records ("Everything we hold")
      lists a second try as one more weekly debit; it does not list the
      booking itself, as it does not list the notices of step 6b.
      Decide both together before launch (APP 12).
- [ ] Database update 0075 takes brief locks on the operators, rentals
      and payments tables while it adds its links (10-second limit, then
      it gives up and is run again). Not merged while the nightly jobs
      run. The update must be applied before the new code runs (every
      recorded failure now reads the new table): the deploy already
      does it in that order.
- [ ] A second-try booking that the database refuses is only written to
      the log ("The database refused to book a try after a failed
      debit"), not alerted. It cannot happen by design. When log alerts
      are set up before launch, alert on that line and on "refused to
      record that a Renter was told".
- [ ] Setting "Try a failed debit again after this many working days"
      to 0 stops second tries for new rentals only: rentals already made
      keep their number, and tries already booked are still made.
      Decide whether a business needs a switch for all of its rentals.
- [ ] For the lawyer, with the email wording: "We will try again on or
      after [day], and will not start a new try after [last day]"; and a
      second try of rent made with no email from us at all, when the
      Renter's email ended without being sent (no address, held by the
      limits or a pause, given up). A second try otherwise waits for
      that email (Abhi, 29 Dec 2026).
- [ ] A second try that waits a night for the Renter's email is made a
      day later than the screens' "on or after [day]" names; the wording
      stays true but does not say why. Decide with one email per Renter
      (step 6c part 3) whether the rental's page should say "once the
      Renter has been emailed".
- [ ] The Renter's email adds "if you have set up a new direct debit by
      then" only when the same email says the direct debit has ended. A
      Renter with no direct debit who was told of its end in an earlier
      email gets the plain "We will try again", and the try is stopped
      on its night (so before step 6c too). Take the wording from
      "no direct debit in hand" with one email per Renter (part 3).
- [ ] The last email run of the day is about 3:30pm (Perth) and the
      debit run about 2am, so a Renter emailed then has about 10 hours
      before the second try is asked for (the bank takes it a banking
      day or two later). Decide whether that is notice enough for the
      shortest setting.
- [ ] Test files share one test database and run side by side. A test
      that runs a job over every business (the nightly debit run, the
      debit follow-up, the notice job) also works the businesses other
      test files are using, with its own stand-in for Stripe or email.
      That failed GitHub's check once on 29 Dec (a new second-try test,
      since kept to its own business) and once on 13 Dec (a ledger
      test). Three older tests still do it (weekly debits: the two-city
      run and the follow-up; notices: the all-businesses run). Give
      those their own businesses only, or their own database, so the
      check cannot fail by timing.
- [ ] Pausing a rental's debits ends the Renter's waiting email for good
      ("held: debits are paused"). If the business resumes inside the
      second try's 7 days, the try is then made though the Renter never
      had our email about the failure (Resume's question tells the
      business the try will be made). Decide with one email per Renter
      (step 6c part 3) whether a resume should send that email first
      and have the try wait for it.
- [ ] With the defaults (3 working days, 3 days' notice) a one-off
      charge is carried by the second try only when the Renter's email
      goes the day the failure is recorded. Decide with one email per
      Renter (step 6c part 3) whether the day should allow for the
      email going the next morning.
- [ ] The app's own tests give Stripe's stand-in the real time, so a
      test with a made-up future clock never sees the stand-in forget a
      request's key. The stand-in's own tests cover its clock.

## Documents

- [ ] The lawyer confirms 7 years: a Renter's personal details, signed PDFs
      and photos are removed 7 years after their last rental ended, money
      lines kept as amounts (decided by Abhi 5 Nov 2026, built in batch 5;
      the nightly job is live from then). Also the two known limits: payment
      references typed into money lines stay, and the Renter's record on the
      business's own Stripe account is the business's to delete. See
      docs/legal-notes.md, Review fixes batch 5.
- [x] Every European name prints in PDFs: Noto Sans embedded (SIL OFL,
      allowed for fonts by Abhi 5 Nov 2026, batch 4). Scripts beyond Latin,
      Greek and Cyrillic (e.g. Arabic, Chinese) would still need another font.

## Domain and releases

- [ ] pintofleet.com.au (and pintofleet.au) bought; app., admin. (and
      staging. / staging-admin. if used) pointed at Vercel; APP_URL, ADMIN_URL
      and EMAIL_FROM updated; Postmark sending records added; Google Places key
      and Stripe updated for the new addresses. The altus addresses redirected
      or retired. See docs/roadmap.md, Phase 9.
- [ ] Branches + pull requests: `main` protected (checks must pass, Abhi
      approves), previews password-protected on dev data, production updated
      only from an approved build.

## Legal

- [ ] **Business Renters' privacy wording** (docs/plans/business-renters.md,
      Legal): the Renter privacy notice says that a driver's name, signature
      and the car's use are shared with the business they drive for (wording
      added 8 Nov 2026, slice 2: emailed to each new driver and shown on
      their details link); the lawyer checks it, and the PPS lease question
      (long hires to a company), before the first business Renter is added
      on a live site.
- [ ] **The accountant on a business's tax invoices** (business Renters
      slice 5): legal name or trading name as the buyer, and whether naming
      the driver on each line matters (docs/legal-notes.md).
- [ ] **A driver with only a phone gets no details link** (business Renters
      slice 2): links and their codes go by email until the SMS provider is
      chosen. The Drivers tab tells the Operator to add the driver's email.
- [ ] **A driver with no email gets no copy of the papers they sign**
      (business Renters, driver copies, 8 Nov 2026): the copy goes by email
      only until the SMS provider is chosen; the rental page says "Not
      emailed to the driver: no email on file", and the Operator can
      download the report for them.
- [ ] **Signing for a business** (slice 3): the lawyer checks the
      authorised-signer wording ("I am authorised to sign for …", name and
      position) for companies (Corporations Act s 127, agents), and the
      Operator's Business rental contract terms (unfair contract terms for
      small businesses, other drivers, naming drivers on fines).

- [ ] Everything in docs/legal-notes.md reviewed by a lawyer: privacy
      policy, Operator terms (including AGS correcting car make and model
      names, and record keeping), the Renter privacy notice, and the data
      breach response plan.
- [x] "Download everything we hold" for a Renter includes their damage
      records and insurance claims, and everything else held, with the
      documents themselves (batch 5, 5 Nov 2026).
- [ ] PintoFleet name checked (ASIC, IP Australia, domain).
- [ ] The Renter privacy notice wording checked by the lawyer: one wording,
      on the details, signing and payments links, emailed to Renters added at
      the counter, and a short line on the business's phone (batch 5). Each
      business can now give its privacy policy link in Business details.
- [ ] The Operator privacy policy template
      (docs/legal/renter-privacy-policy-template.md) reviewed once by the lawyer,
      and the Operator terms saying it is a
      starting point the Operator is responsible for.
- [ ] Operator terms say the Operator sets, and is responsible for, the
      minimum Renter age and whether provisional licences may rent, and the
      lawyer confirms the age discrimination exemption covers it. See
      docs/legal-notes.md, Bookings.
- [ ] The Business rental contract starter (and the lawyer's check of it)
      says a driver change is asked for through the Operator, needs the car
      brought in, and that the business stays responsible for the car and
      its fines until the new driver signs for it (business Renters slice 4,
      docs/legal-notes.md).
