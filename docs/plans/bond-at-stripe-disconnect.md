# Plan: a bond payment under way when Stripe is disconnected

**Status: approved by Abhi, 11 Dec 2026 ("Yes"), including database
update 0069. Built and reviewed 11 Dec 2026; see "As built" and "Review"
at the end. Merged into main 11 Dec 2026 (Abhi: "Yes"); update 0069 has
run on the dev database.**
Written 10 Dec 2026. Found in the review of part 4 of
docs/plans/money-fixes-before-slice-6.md; the problem was there before
those fixes.

## In one minute

When a business's Stripe account is disconnected, Stripe stops telling us
anything about it. Part 4 dealt with weekly debits caught in that moment.
Bond payments were left out, and they get stuck:

- The bond keeps showing as "on its way" for ever.
- "Bond still to pay" stays too low.
- When the business tries to record the bond by hand, the app refuses,
  because it still thinks the money is coming.

The fix does for bonds what part 4 did for debits: stop waiting, tell the
business to check in Stripe, and let them record the bond by hand. One
database update. Three screens gain a line of wording. No new service or
setting.

## What goes wrong today

A Renter pays the bond on Stripe's page. Three things can be unfinished
at the moment the account is disconnected:

1. **A bank debit still clearing.** We have the payment, marked
   "waiting". Bank debits take a few days; the answer never arrives.
2. **A page the Renter finished, with no payment recorded by us yet.** We
   count its amount as on its way.
3. **A page still open.** The Renter may be part-way through paying.

For 1 and 2 the amount counts as "on its way" for ever. The app refuses a
hand entry for more than the bond less what is on its way, so the
business cannot record the bond at all. For 3 nothing is miscounted, but
our records say "open" for ever and we cannot tell the business a payment
may have been made.

**Example.** Bond $500. Renter pays by bank debit on Monday. The business
disconnects Stripe on Tuesday. The rental shows "On its way by bank
debit: $500" for good. The Renter hands over $500 cash instead; the
business types it in and is told the bond is already on its way.

## The fix

When an account is disconnected, each unfinished bond payment of that
business is closed, one at a time:

- **A bank debit still clearing** becomes "failed", with our own reason
  "Stripe was disconnected" (the same reason part 4 uses for debits).
  It is ours, not the Renter's: nothing says the Renter's bank refused.
- **A finished page with no payment recorded, and a page still open,**
  get a new status, "Stripe was disconnected". Today a page can only be
  open, finished or expired; none of those is true here.

After that, nothing of that business counts as on its way, and the
business can record the bond by hand in the usual way.

Rules that keep the money right:

- **Nothing is written to the bond itself.** No bond is added or taken
  off by this. Only the business recording it by hand, after checking
  Stripe, puts it on the bond.
- **The bond cannot be held twice.** Once an account is disconnected the
  app already ignores any later news from Stripe about it. If Stripe's
  "paid" news lands in the same moment, whichever is saved first stands:
  either the bond is recorded as paid and there is nothing to close, or
  it is closed and the late news is ignored. Both run one after the other
  on the same rental, never at once. Today late news about a page (cases
  2 and 3) would still be recorded, so the build adds a check: news about
  a page closed this way is never recorded.
- **Each one is closed once.** Running it again changes nothing.
- **One business at a time**, inside that business's own records, as the
  system. Each closing is written to the activity log (amount and what
  it was, never bank details).
- **AGS is emailed** when any are closed, in the same email as closed
  debits.

**When it runs.** The same two moments as part 4: straight away when the
disconnect news arrives, and again in the debit follow-up (six times a
day) as a safety net in case the first try failed. Anything already stuck
on the dev site is picked up by the first follow-up after this goes live.

## What the business and the Renter see

- **Rental page, Bond card.** While bond is still to pay: "A bond payment
  of $500 through Stripe was under way when Stripe was disconnected, so
  we never heard how it ended. Check it in your Stripe dashboard. If it
  was paid, record it here." The payment's row in "Payments by Stripe"
  reads "Stripe was disconnected: check in Stripe" instead of "waiting".
  On a cancelled or finished rental, where bond cannot be recorded, the
  last sentence reads "If it was paid, refund it from your Stripe
  dashboard."
- **Settings → Payments.** The "Debits to check" list becomes "Payments
  to check" and includes these, each marked "Bond".
- **Renter's link page.** Instead of "$500 is on its way from your bank":
  "We could not confirm your bond payment of $500. Please contact
  [Business name]." It never says the payment failed, because we do not
  know that, and it promises nothing on the business's behalf.

## Choices I have made

| Choice | Why | The tradeoff |
| --- | --- | --- |
| Close and tell, never guess "paid" or "not paid" | We truly do not know. Stripe's dashboard does. | The business has one thing to check by hand. |
| The business records a bond it finds paid as a normal hand entry (bank transfer or cash, with Stripe's reference) | Keeps one way to put bond on by hand. | A bond paid by card shows as "bank transfer". Slice 6 is already due to add a proper "record this payment" button for closed debits; bonds join it then. |
| A new page status rather than calling these pages "expired" | "Expired" would say nobody paid, which may be untrue. | One more status to carry in the code and tests. |
| A page still open is closed and listed too, not only the two that miscount | The Renter may have paid in that hour and we would never know. | An abandoned page can put a "check in Stripe" line on the list for nothing. Rare: a page lasts at most an hour. |
| One list for debits and bonds on Settings → Payments | One place to look after a disconnect. | The card's title changes. |

## Database update (needs your approval)

One update, number 0069. No new table or column.

- The list of page statuses gains "Stripe was disconnected".
- The rule that guards a page's status allows one more move: from
  finished to "Stripe was disconnected". (From open it is already
  allowed.) Every other move stays refused.
- The look-up that finds businesses with something to close after a
  disconnect now also finds unfinished bond payments and pages. It still
  returns business IDs only, nothing about any Renter.

Nothing already saved is changed by the update itself.

## Tests

- The bug itself: bond $500 on its way, account disconnected, a hand
  entry of $500 is accepted (refused today).
- Each of the three cases is closed, logged once, and no longer counts
  as on its way. Run twice: nothing changes the second time.
- Stripe's "paid" news arriving after the close writes nothing; arriving
  before it, the bond is recorded and nothing is closed.
- Nothing is added to or taken off the bond by the close.
- Business A's disconnect closes nothing of business B's, and B cannot
  read A's.
- The follow-up finds a business that has only a bond payment to close.
- The database refuses any other change of a page's status.
- Browser tests at phone width, with keyboard and accessibility checks:
  the Bond card note, the Settings list, the Renter's page line.

## Review, and what else gets updated

- Money, so a deep review: every finding checked by two independent
  checkers, and every bug fixed gets a test.
- Test checklist: O-580 updated and set back to "Not tested"; new rows
  for the Bond card note and the Renter's page line.
- docs/legal-notes.md: the Renter is never told a payment failed when we
  do not know (consumer law: no misleading statement about what they
  owe). No new personal information, nothing sent overseas.
- docs/launch-checklist.md: this item ticked; bonds added to slice 6's
  "record this payment" and "Checked" items.

## Not in this plan

- A "record this payment" button that keeps the Stripe payment's own
  method, and a "Checked" tick on the list. Both are slice 6, for debits
  and bonds together (already on the launch checklist).
- Connecting a different Stripe account after a disconnect. Not built
  yet; today the screen says to contact us.
- **Noticed while reading, for money review package B:** a finished
  Stripe page whose payment we never manage to record, on an account
  that is still connected, would also count as on its way with nothing
  to end it. I have not confirmed it can happen in practice.

## As built (11 Dec 2026)

Built as planned, with these differences. Each was the obvious choice, so
it was made and is listed here for Abhi rather than asked.

- **Database update 0069 has one more line than the plan said.** The
  look-up that finds businesses with something to close runs outside any
  one business's records. It could not see the Stripe pages table until
  it was given read access of its own, the same way update 0063 did for
  payments. It still returns business IDs only.
- **The database itself refuses the new status** unless the business's
  Stripe account really is disconnected, the page is a bond page, and no
  payment is recorded for it. The plan only asked for the move to be
  allowed; this makes a wrong move impossible, not just unlikely.
- **A page is not called "a payment under way".** The approved sentence
  is kept for a bank debit that was clearing, where we know a payment was
  made. For a page that was only open (or finished with nothing recorded)
  we do not know anyone paid, so the wording says so:
  - Business: "Stripe's page for a bond payment of $500.00 was open or
    just finished when Stripe was disconnected, so we never heard whether
    it was paid. Check it in your Stripe dashboard; a bank debit can take
    up to 3 business days to clear there. If it was paid, record it
    here." (The words about a bank debit clearing are added to the
    approved sentence for a payment too.)
  - Renter: "If you paid your bond of $500.00 on Stripe's page, we could
    not confirm it. Please contact [Business name]."
  - Settings → Payments marks such a row "Stripe's page, may not have
    been paid".
- **"Check after [time]".** A page we cut off can still be paid at Stripe
  until its hour is up. While that is so, the Bond card adds "The Renter
  may still be able to pay on it until [time], so check after then."
- **The alert email to AGS** is headed "A payment needs checking" (was
  "A debit needs checking") and has a line of its own for pages, because
  the IDs on it are of pages, not payments.
- **The activity log** entry for a closed payment now also says what it
  was (bond or debit) and the amount; for a page it keeps whether the
  page was open or finished. No personal or bank details.
- **The Renter's own copy of their records** (the "everything held"
  download) listed every Stripe payment as "Bond payment", with "Failed"
  and our internal code. It now says what each was, and for a payment
  closed for a reason of ours "Not confirmed" or "Not sent" with a plain
  sentence. This was wrong for closed debits since part 4; found here.
- The code that closes payments moved from the debits folder to the
  payments folder, since it now covers bonds too.

## Review (11 Dec 2026)

Reviewed as money: read by a separate reviewer, then every finding
checked by two independent checkers.

**No way was found for a bond to be held twice or lost in the books.**
Update 0069 (the status rule, the look-up and its read access) and the
one-business-at-a-time handling were checked and found correct.

Findings, all fixed except where said, each with a test:

| # | What | Fixed? |
| --- | --- | --- |
| B-1 | The Renter's copy of their records showed a closed payment as "Bond payment / Failed / stripe_disconnected". | Yes |
| B-2 | A page that was only opened was described to the business and the Renter as a payment under way. | Yes (wording above; "check after") |
| B-3 | The Bond card note comes back if the hand entry is later reversed or the bond is raised. | No: correct as it stands; the "Checked" tick in slice 6 ends it (launch checklist) |
| B-4 | The log entry for a closed payment had no amount or kind. | Yes |
| B-5 | Five gaps in the tests (late "paid" news for a payment; a finished page naming the business for closing; a test leaning on the one before; one failure not stopping the rest; the page case in the browser). | Yes |
| B-6 | The alert's heading said "debit"; pages and payments shared a line. | Yes |
| B-7 | Two test files could trip each other when run together (tests only, no effect on the app). | Yes |

**Left as it is, known:** after a disconnect the app cannot see what
happened at Stripe, so two things stay with the business:

- A Renter may have paid at Stripe and then be asked to pay again (say in
  cash) because the app could not confirm it. Our books show the bond
  once; the first payment sits in the business's Stripe account. This is
  why the wording says to check Stripe first; refunding the extra one in
  Stripe is the business's job.
- A bond the business found paid at Stripe and recorded by hand, then
  refunds in Stripe: we are not told of the refund, so the hand entry
  must be corrected by hand.

Slice 6's "record this payment" and "Checked" tick make both easier to
get right (launch checklist).

### Second look, at the fixes themselves (11 Dec 2026)

The fixes above were read again by a separate reviewer. Again no way was
found for a bond to be held twice. What it found, all fixed:

- **A shortcut I had added was taken out.** One checker had suggested
  that a page still marked open more than 3 days past its time at the
  disconnect be quietly marked expired and not listed. The second
  reviewer showed a case where that hides a paid bond: if Stripe's
  messages had been failing to reach us, the "paid" message could be
  lost as well as the "expired" one. So every open page is closed and
  listed, exactly as the approved plan says. The cost is the one Abhi
  already accepted: now and then a row to check for nothing.
- The rental's Log showed the page's closing as "Status: open →
  disconnected" and "purpose: blank → bond", as if the rental itself had
  changed. It now shows the one plain line only.
- The Renter's copy of their records said "Not taken" for a debit never
  sent. That is more than we know, so it says "Not sent: we have no
  record of it reaching the bank".
- The Bond card now says a bank debit can take up to 3 business days to
  clear in Stripe, so "paid" is not read off a debit still processing.
- A test was added for a page finished long ago with nothing recorded.

Noticed there and left, for money review package B (there before this
work): three database look-ups in the payments code pick a record by its
ID alone and rely on the database's own business-by-business wall rather
than also naming the business, which rule 1 asks for. The wall still
keeps businesses apart; the look-ups should be tidied to match the rule.
