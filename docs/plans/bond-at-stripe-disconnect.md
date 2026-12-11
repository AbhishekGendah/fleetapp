# Plan: a bond payment under way when Stripe is disconnected

**Status: approved by Abhi, 11 Dec 2026 ("Yes"), including database
update 0069. Built and reviewed 11 Dec 2026; see "As built" at the end.**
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
