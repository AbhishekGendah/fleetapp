/**
 * Single things that go wrong with a debit and need a person at AGS to
 * know (docs/plans/money-fixes-before-slice-6.md, parts 3 and 4): each is
 * collected by the run or message that met it and goes in the alert email,
 * by our own IDs only, never a person's details (rule 7).
 */
export const DEBIT_PROBLEM_KINDS = [
  "no_answer",
  "not_sent",
  "unreadable",
  "unmatched",
  "paid_after_failed",
  "moving_after_failed",
  "found_after_final",
  "sent_again_then_found",
  "one_off_refused",
  "closed_on_disconnect",
  "bond_closed_on_disconnect",
  "bond_page_closed_on_disconnect",
] as const;
export type DebitProblemKind = (typeof DEBIT_PROBLEM_KINDS)[number];

export interface DebitProblem {
  kind: DebitProblemKind;
  operatorId: string;
  /** Our own ID for it: the payment's, the rental's for a part never reserved, or the Stripe page's row. */
  id: string;
}

/** What each kind says after its count: "2 debits had no answer…". */
const DEBIT_PROBLEM_TEXTS: Readonly<Record<DebitProblemKind, string>> = {
  no_answer: "had no answer from Stripe; the follow-up asks again with the same request",
  not_sent: "were never made at Stripe and are now marked not sent; each is still owing",
  unreadable: "could not be read from Stripe; the next run tries again",
  unmatched:
    "were found at Stripe but do not match our record (amount, customer or direct debit); check each in the business's Stripe account by hand",
  paid_after_failed:
    "are failed in our records but Stripe now says they succeeded; check each in the business's Stripe account and have the payment recorded by hand. If one was tried again since, both may have been taken: have one refunded",
  moving_after_failed:
    "are failed in our records but Stripe now says they are on their way again (someone asked Stripe for them a second time); any second try still booked after them was stopped; check each in the business's Stripe account and have any payment recorded by hand. If one was tried again since, both may be taken: have one refunded",
  found_after_final:
    "were marked not sent for good but are at Stripe after all, and now follow what Stripe says; check that nothing was debited twice for each",
  sent_again_then_found:
    "were sent again as new debits after the first was marked not sent for good, and the first is at Stripe after all, so both may be taken from the Renter's bank; check each in the business's Stripe account and have one refunded. These IDs are of the debits sent again",
  one_off_refused:
    "had a one-off charge refused by the notice rule; the week's rent was still debited",
  closed_on_disconnect:
    "were still waiting when the business's Stripe account was disconnected and are closed as failed; the business is asked to check each in Stripe",
  bond_closed_on_disconnect:
    "were still clearing when the business's Stripe account was disconnected and are closed as failed; nothing was put on a bond, and the business is asked to check each in Stripe",
  bond_page_closed_on_disconnect:
    "were open or just finished when the business's Stripe account was disconnected and are closed; it is not known whether any was paid, nothing was put on a bond, and the business is asked to check each in Stripe. These IDs are of our records of the pages, not of payments",
};

/** What is counted for a kind when it is not debits: rentals for a part never reserved, bond payments, Stripe pages. */
const COUNTED_THINGS: Readonly<Partial<Record<DebitProblemKind, string>>> = {
  one_off_refused: "rentals",
  bond_closed_on_disconnect: "bond payments",
  bond_page_closed_on_disconnect: "Stripe pages for a bond",
};
const DEBITS = "debits";
/** An alert lists this many IDs for a kind and counts the rest: the server logs have them all. */
export const DEBIT_PROBLEM_IDS_SHOWN = 10;

/**
 * The alert email's lines for these problems, one for each kind met, in
 * the kinds' own order: how many, what happened, and our IDs for them.
 */
export function debitProblemNotes(problems: readonly DebitProblem[]): string[] {
  return DEBIT_PROBLEM_KINDS.flatMap((kind) => {
    const ids = [...new Set(problems.filter((each) => each.kind === kind).map((each) => each.id))];
    if (ids.length === 0) {
      return [];
    }
    const thing = COUNTED_THINGS[kind] ?? DEBITS;
    const shown = ids.slice(0, DEBIT_PROBLEM_IDS_SHOWN).join(", ");
    const more = ids.length - DEBIT_PROBLEM_IDS_SHOWN;
    const rest = more > 0 ? ` and ${more} more` : "";
    return [`${ids.length} ${thing} ${DEBIT_PROBLEM_TEXTS[kind]}. Our IDs: ${shown}${rest}.`];
  });
}
