import { describe, expect, it } from "vitest";

import { DEBIT_PROBLEM_IDS_SHOWN, debitProblemNotes, type DebitProblem } from "./debit-problems";

const problem = (kind: DebitProblem["kind"], id: string): DebitProblem => ({
  kind,
  operatorId: "operator-1",
  id,
});

describe("the alert's lines for debit problems", () => {
  it("says nothing when nothing went wrong", () => {
    expect(debitProblemNotes([])).toEqual([]);
  });

  it("gives each kind met one line: how many, what happened, and our IDs", () => {
    const notes = debitProblemNotes([
      problem("not_sent", "pay-3"),
      problem("no_answer", "pay-1"),
      problem("no_answer", "pay-2"),
      problem("one_off_refused", "rental-9"),
    ]);
    expect(notes).toEqual([
      expect.stringMatching(/^2 debits had no answer from Stripe; .* Our IDs: pay-1, pay-2\.$/),
      expect.stringMatching(/^1 debits were never made at Stripe .* Our IDs: pay-3\.$/),
      expect.stringMatching(/^1 rentals had a one-off charge refused .* Our IDs: rental-9\.$/),
    ]);
  });

  it("counts a debit once however often it was met, and stops listing IDs after ten", () => {
    const many = Array.from({ length: DEBIT_PROBLEM_IDS_SHOWN + 3 }, (_, index) =>
      problem("unreadable", `pay-${index}`),
    );
    const [note] = debitProblemNotes([...many, ...many]);
    expect(note).toMatch(/^13 debits could not be read from Stripe/);
    expect(note).toMatch(/pay-9 and 3 more\.$/);
  });

  it("counts bond payments closed at a disconnect as bond payments, on their own line", () => {
    expect(
      debitProblemNotes([
        problem("bond_closed_on_disconnect", "pay-7"),
        problem("closed_on_disconnect", "pay-8"),
      ]),
    ).toEqual([
      expect.stringMatching(/^1 debits were still waiting .* Our IDs: pay-8\.$/),
      expect.stringMatching(
        /^1 bond payments were under way on Stripe's page .* nothing was put on a bond.* Our IDs: pay-7\.$/,
      ),
    ]);
  });

  it("names every kind there is", () => {
    const kinds: DebitProblem["kind"][] = [
      "no_answer",
      "not_sent",
      "unreadable",
      "unmatched",
      "paid_after_failed",
      "one_off_refused",
      "closed_on_disconnect",
      "bond_closed_on_disconnect",
    ];
    expect(debitProblemNotes(kinds.map((kind) => problem(kind, "x")))).toHaveLength(kinds.length);
  });
});
