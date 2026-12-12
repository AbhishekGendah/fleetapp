import { owingChargesWith, type OwingCharge } from "@fleetapp/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chargeGroupsOf,
  owingByCharge,
  standingDirectedMoneyOf,
  type DebitLedgerLine,
  type RentalDebitFacts,
} from "./debit-facts";
import { owingLinesOf } from "./owing-lines";

/**
 * What "Record a payment" promises (docs/plans/hand-payment-names-its-charge.md),
 * checked over many made-up ledgers: the money pays the lines the business
 * ticked, as the list showed them, the oldest ticked line first; what they
 * cannot take pays the oldest charge; every other line is left as it was.
 * The ledgers have earlier money that part-paid a ticked line, weeks with
 * corrections, a debit the bank took back, and several named payments.
 */

const DAYS = ["2026-11-20", "2026-11-24", "2026-11-27", "2026-12-01", "2026-12-04"] as const;
const WEEKS = [new Date("2026-11-20T00:00:00Z"), new Date("2026-11-27T00:00:00Z")] as const;
const TEN_DOLLARS = 10_00;
const MOST_LINES = 7;
const MOST_PAYMENTS = 3;
/** One made-up line: what it is, the day it counts from, and its size in tens of dollars. */
type LineKind = "one_off" | "week" | "week_more" | "week_less" | "cash" | "credit";

interface MadeUpLine {
  what: LineKind;
  day: number;
  week: number;
  tens: number;
}

/** A debit the bank took back: which charges it had collected for (by their place), and whether in full. */
interface MadeUpDispute {
  first: number;
  second: number;
  isInFull: boolean;
}

/** One payment by hand: which listed lines are ticked (by their place), and how much it pays against what the list showed. */
interface MadeUpPayment {
  ticks: boolean[];
  pays: "exactly" | "less" | "more";
  tens: number;
}

const madeUpLine: fc.Arbitrary<MadeUpLine> = fc.record({
  what: fc.constantFrom<LineKind>(
    "one_off",
    "one_off",
    "one_off",
    "week",
    "week",
    "week_more",
    "week_less",
    "cash",
    "cash",
    "credit",
  ),
  day: fc.nat(DAYS.length - 1),
  week: fc.nat(WEEKS.length - 1),
  tens: fc.integer({ min: 1, max: 8 }),
});
const madeUpDispute: fc.Arbitrary<MadeUpDispute> = fc.record({
  first: fc.nat(MOST_LINES),
  second: fc.nat(MOST_LINES),
  isInFull: fc.boolean(),
});
const madeUpPayment: fc.Arbitrary<MadeUpPayment> = fc.record({
  ticks: fc.array(fc.boolean(), { minLength: MOST_LINES, maxLength: MOST_LINES }),
  pays: fc.constantFrom<MadeUpPayment["pays"]>("exactly", "exactly", "less", "more"),
  tens: fc.integer({ min: 1, max: 3 }),
});

function ledgerLine(
  id: string,
  kind: DebitLedgerLine["kind"],
  amountCents: number,
  effectiveOn: string,
  enteredAt: number,
  week: Date | null = null,
): DebitLedgerLine {
  return {
    id,
    kind,
    amountCents,
    effectiveOn,
    reversesId: null,
    periodStartsAt: week,
    isCorrection: false,
    createdAt: new Date(enteredAt),
  };
}

function lineOf(made: MadeUpLine, index: number): DebitLedgerLine {
  const cents = made.tens * TEN_DOLLARS;
  const day = DAYS[made.day] ?? DAYS[0];
  const week = WEEKS[made.week] ?? WEEKS[0];
  const id = `line-${index}`;
  switch (made.what) {
    case "one_off":
      return ledgerLine(id, "charge", cents, day, index);
    case "week":
      return ledgerLine(id, "charge", cents, day, index, week);
    case "week_more":
      return { ...ledgerLine(id, "charge", cents, day, index, week), isCorrection: true };
    case "week_less":
      return { ...ledgerLine(id, "credit", TEN_DOLLARS, day, index, week), isCorrection: true };
    case "cash":
      return ledgerLine(id, "payment", cents, day, index);
    case "credit":
      return ledgerLine(id, "credit", cents, day, index);
  }
}

/** The lines as the database gives them: by the day each counts from, then in the order entered. */
function inLedgerOrder(lines: readonly DebitLedgerLine[]): DebitLedgerLine[] {
  return [...lines].sort(
    (first, second) =>
      first.effectiveOn.localeCompare(second.effectiveOn) ||
      first.createdAt.getTime() - second.createdAt.getTime(),
  );
}

const NO_DEBITS = { parts: [], clearedParts: [], disputes: [], namedByHand: [] };

/** The ledger with a debit that had collected for one or two of its charges, taken back by the bank. */
function withDisputedDebit(lines: DebitLedgerLine[], made: MadeUpDispute): RentalDebitFacts {
  const charges = lines.filter((line) => line.kind === "charge" && !line.isCorrection);
  const picked = [
    ...new Set([charges[made.first % charges.length], charges[made.second % charges.length]]),
  ].flatMap((charge) => (charge ? [charge] : []));
  const clearedParts = picked.map((charge) => ({
    paymentId: "debit",
    paymentLineId: "paid",
    chargeId: charge.id,
    amountCents: made.isInFull ? charge.amountCents : charge.amountCents / 2,
  }));
  const debitCents = clearedParts.reduce((total, part) => total + part.amountCents, 0);
  return {
    ...NO_DEBITS,
    lines: [
      ...lines,
      ledgerLine("paid", "payment", debitCents, "2026-12-09", MOST_LINES + 1),
      ledgerLine("taken-back", "refund", debitCents, "2026-12-10", MOST_LINES + 2),
    ],
    clearedParts,
    disputes: [{ lostLineId: "taken-back", paymentLineId: "paid", wonLineId: null }],
  };
}

function ledgerOf(made: readonly MadeUpLine[], dispute: MadeUpDispute | null): RentalDebitFacts {
  const lines = inLedgerOrder(made.map(lineOf));
  const hasCharge = lines.some((line) => line.kind === "charge" && !line.isCorrection);
  return dispute && hasCharge ? withDisputedDebit(lines, dispute) : { ...NO_DEBITS, lines };
}

const standingOf = (facts: RentalDebitFacts): OwingCharge[] =>
  owingChargesWith(facts.lines, standingDirectedMoneyOf(facts));
const centsById = (owing: readonly OwingCharge[]): Record<string, number> =>
  Object.fromEntries(owing.map((charge) => [charge.id, charge.owingCents]));
const totalOf = (owing: readonly OwingCharge[]): number =>
  owing.reduce((total, charge) => total + charge.owingCents, 0);

/** The payment as the form would send it: the ticked lines of the list, and what it pays. */
function paymentFor(
  facts: RentalDebitFacts,
  made: MadeUpPayment,
): { tickedIds: string[]; cents: number; listedCents: number } | null {
  const list = owingLinesOf(facts);
  const first = list[0];
  if (!first) {
    return null;
  }
  const picked = list.filter((_, index) => made.ticks[index % made.ticks.length]);
  const ticked = picked.length > 0 ? picked : [first];
  const listedCents = ticked.reduce((total, owing) => total + owing.owingCents, 0);
  const change = { exactly: 0, less: -made.tens, more: made.tens }[made.pays] * TEN_DOLLARS;
  return {
    tickedIds: ticked.map((owing) => owing.lineId),
    cents: Math.max(TEN_DOLLARS, listedCents + change),
    listedCents,
  };
}

/**
 * The promise, worked out the plain way from what was owing before: the
 * money goes down the ticked lines (each with the lines it stands for) in
 * the ledger's order, then down every line still owing, oldest first.
 */
function promisedOwing(
  before: readonly OwingCharge[],
  tickedMemberIds: readonly string[],
  cents: number,
): Record<string, number> {
  const left = new Map(before.map((charge) => [charge.id, charge.owingCents]));
  let money = cents;
  for (const lineId of [...tickedMemberIds, ...before.map((charge) => charge.id)]) {
    const taken = Math.min(left.get(lineId) ?? 0, money);
    left.set(lineId, (left.get(lineId) ?? 0) - taken);
    money -= taken;
  }
  return Object.fromEntries([...left].filter(([, owing]) => owing > 0));
}

/** The facts once the payment is entered, after everything else, naming what was ticked. */
function withPayment(
  facts: RentalDebitFacts,
  round: number,
  tickedIds: readonly string[],
  cents: number,
): RentalDebitFacts {
  const id = `ticked-cash-${round}`;
  const enteredAt = facts.lines.length + MOST_LINES;
  return {
    ...facts,
    lines: [...facts.lines, ledgerLine(id, "payment", cents, `2026-12-2${round}`, enteredAt)],
    namedByHand: [
      ...facts.namedByHand,
      ...tickedIds.map((namedLineId) => ({ paymentLineId: id, namedLineId })),
    ],
  };
}

/** Once more money that names nothing comes in, a line ticked and paid in full is still paid, in both readings. */
function checkStillPaid(facts: RentalDebitFacts, paidInFullIds: ReadonlySet<string>): void {
  const enteredAt = facts.lines.length + MOST_LINES;
  const later = {
    ...facts,
    lines: [
      ...facts.lines,
      ledgerLine("later-cash", "payment", 3 * TEN_DOLLARS, "2026-12-30", enteredAt),
    ],
  };
  const standing = centsById(standingOf(later));
  const run = centsById(owingByCharge(later));

  expect(totalOf(owingByCharge(later))).toBe(totalOf(standingOf(later)));
  for (const lineId of paidInFullIds) {
    expect(standing[lineId] ?? 0).toBe(0);
    expect(run[lineId] ?? 0).toBe(0);
  }
}

/** Enters the payments one after another, checking the promise after each. */
function checkPayments(start: RentalDebitFacts, payments: readonly MadeUpPayment[]): void {
  let facts = start;
  const paidInFullIds = new Set<string>();
  payments.forEach((made, round) => {
    const payment = paymentFor(facts, made);
    if (!payment) {
      return;
    }
    const before = { standing: standingOf(facts), run: owingByCharge(facts) };
    const position = new Map(facts.lines.map((line, index) => [line.id, index]));
    const tickedMemberIds = [...payment.tickedIds]
      .sort((first, second) => (position.get(first) ?? 0) - (position.get(second) ?? 0))
      .flatMap(chargeGroupsOf(facts.lines));
    facts = withPayment(facts, round, payment.tickedIds, payment.cents);
    const after = { standing: standingOf(facts), run: owingByCharge(facts) };

    // As the business sees it (the list, Overdue): exactly the promise.
    expect(centsById(after.standing)).toEqual(
      promisedOwing(before.standing, tickedMemberIds, payment.cents),
    );
    // As the debit run reads it: the same total, and no line owing more than before.
    expect(totalOf(after.run)).toBe(totalOf(after.standing));
    const runBefore = centsById(before.run);
    for (const charge of after.run) {
      expect(charge.owingCents).toBeLessThanOrEqual(runBefore[charge.id] ?? 0);
    }
    if (start.disputes.length === 0) {
      expect(centsById(after.run)).toEqual(centsById(after.standing));
    }
    // Paid what the list showed, the run has nothing left to debit for a ticked line.
    if (payment.cents >= payment.listedCents) {
      const runAfter = centsById(after.run);
      for (const lineId of tickedMemberIds.filter((id) => id !== "taken-back")) {
        expect(runAfter[lineId] ?? 0).toBe(0);
        paidInFullIds.add(lineId);
      }
    }
  });
  checkStillPaid(facts, paidInFullIds);
}

describe("what the tick list promises, over many made-up ledgers", () => {
  const lines = fc.array(madeUpLine, { minLength: 2, maxLength: MOST_LINES });
  const payments = fc.array(madeUpPayment, { minLength: 1, maxLength: MOST_PAYMENTS });

  it("holds with nothing but charges, corrections and earlier money", () => {
    fc.assert(
      fc.property(lines, payments, (made, madePayments) => {
        checkPayments(ledgerOf(made, null), madePayments);
      }),
      { numRuns: 2000 },
    );
  });

  it("holds after the bank took a debit back", () => {
    fc.assert(
      fc.property(lines, madeUpDispute, payments, (made, dispute, madePayments) => {
        checkPayments(ledgerOf(made, dispute), madePayments);
      }),
      { numRuns: 2000 },
    );
  });
});
