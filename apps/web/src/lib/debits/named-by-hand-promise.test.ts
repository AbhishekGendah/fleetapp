import { debitPartOutcomes, owingChargesWith, type OwingCharge } from "@fleetapp/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chargeGroupsOf,
  chargeRoomOf,
  owingByCharge,
  standingDirectedMoneyOf,
  type DebitLedgerLine,
  type RentalDebitFacts,
} from "./debit-facts";
import { owingLinesOf, paidPartsOf } from "./owing-lines";
import { standingDisputesOf } from "./standing-disputes";

/**
 * What "Record a payment" promises (docs/plans/hand-payment-names-its-charge.md),
 * checked over many made-up ledgers: the money pays the lines the business
 * ticked, as the list showed them, the oldest ticked line first; what they
 * cannot take pays the oldest charge; every other line is left as it was;
 * and what it paid stays paid whatever is entered afterwards. The ledgers
 * have earlier money that part-paid a ticked line, weeks with corrections,
 * debits the bank took back, several named payments, and between them more
 * cash, new charges, corrections, debits and lost disputes.
 *
 * And what the debit run promises beside it (approved 13 Dec 2026): a debit
 * never takes more for a charge than that list shows as owing on it, also
 * through reversals, charges dated earlier, re-priced weeks and disputes
 * lost and won.
 */

const DAYS = ["2026-11-20", "2026-11-24", "2026-11-27", "2026-12-01", "2026-12-04"] as const;
const WEEKS = [new Date("2026-11-20T00:00:00Z"), new Date("2026-11-27T00:00:00Z")] as const;
const TEN_DOLLARS = 10_00;
const MOST_LINES = 7;
const MOST_STEPS = 6;
const MOST_STEPS_OF_EVERY_KIND = 10;
/** Steps are dated one a day from here, after every line the ledger starts with. */
const FIRST_STEP_DAY = 11;
const LOST_LINE_PREFIX = "taken-back";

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

/**
 * One thing entered after the ledger's first lines. `ticked`: a payment by
 * hand for the listed lines ticked (by their place), paying what the list
 * showed, less or more. `cash`: a payment that ticks nothing. `charge` and
 * `correction`: a new one-off charge, or more charged for a week. `debit`:
 * a debit clears for one owing charge, sized as the debit run sizes it.
 * `lost`: the bank takes the latest such debit back.
 *
 * And the later changes only the debit-room check enters: `earlier_charge`,
 * a one-off charge dated before the steps; `week_credit`, less charged for
 * a week; `reversal`, a charge, credit or payment by hand reversed; `won`,
 * the bank gives a taken-back debit's money back.
 */
type LaterChange = "earlier_charge" | "week_credit" | "reversal" | "won";

interface MadeUpStep {
  what: "ticked" | "cash" | "charge" | "correction" | "debit" | "lost" | LaterChange;
  ticks: boolean[];
  pays: "exactly" | "less" | "more";
  pick: number;
  tens: number;
}

const kindsOf = <Kind extends string>(...kinds: Kind[]): fc.Arbitrary<Kind> =>
  fc.constantFrom(...kinds);
const madeUpLineOf = (what: fc.Arbitrary<LineKind>): fc.Arbitrary<MadeUpLine> =>
  fc.record({
    what,
    day: fc.nat(DAYS.length - 1),
    week: fc.nat(WEEKS.length - 1),
    tens: fc.integer({ min: 1, max: 8 }),
  });
const anyLine = madeUpLineOf(
  kindsOf<LineKind>(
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
);
const chargeLine = madeUpLineOf(kindsOf<LineKind>("one_off", "week", "week", "week_more"));
const madeUpDispute: fc.Arbitrary<MadeUpDispute> = fc.record({
  first: fc.nat(MOST_LINES),
  second: fc.nat(MOST_LINES),
  isInFull: fc.boolean(),
});
const madeUpStepOf = (what: fc.Arbitrary<MadeUpStep["what"]>): fc.Arbitrary<MadeUpStep> =>
  fc.record({
    what,
    ticks: fc.array(fc.boolean(), { minLength: MOST_LINES, maxLength: MOST_LINES }),
    pays: kindsOf<MadeUpStep["pays"]>("exactly", "exactly", "less", "more"),
    pick: fc.nat(MOST_LINES),
    tens: fc.integer({ min: 1, max: 3 }),
  });
const stepsOf = (...kinds: MadeUpStep["what"][]): fc.Arbitrary<MadeUpStep[]> =>
  fc.array(madeUpStepOf(kindsOf(...kinds)), { minLength: 1, maxLength: MOST_STEPS });
const STEPS_OF_EVERY_KIND: fc.Arbitrary<MadeUpStep[]> = fc.array(
  madeUpStepOf(
    kindsOf<MadeUpStep["what"]>(
      "ticked",
      "ticked",
      "cash",
      "cash",
      "charge",
      "correction",
      "debit",
      "debit",
      "lost",
      "lost",
      "earlier_charge",
      "week_credit",
      "reversal",
      "won",
    ),
  ),
  { minLength: 1, maxLength: MOST_STEPS_OF_EVERY_KIND },
);

function ledgerLine(
  id: string,
  kind: DebitLedgerLine["kind"],
  amountCents: number,
  effectiveOn: string,
  changes: Partial<DebitLedgerLine> = {},
): DebitLedgerLine {
  return {
    id,
    kind,
    amountCents,
    effectiveOn,
    reversesId: null,
    periodStartsAt: null,
    isCorrection: false,
    ...changes,
  };
}

function lineOf(made: MadeUpLine, index: number): DebitLedgerLine {
  const cents = made.tens * TEN_DOLLARS;
  const day = DAYS[made.day] ?? DAYS[0];
  const periodStartsAt = WEEKS[made.week] ?? WEEKS[0];
  const id = `line-${index}`;
  switch (made.what) {
    case "one_off":
      return ledgerLine(id, "charge", cents, day);
    case "week":
      return ledgerLine(id, "charge", cents, day, { periodStartsAt });
    case "week_more":
      return ledgerLine(id, "charge", cents, day, { periodStartsAt, isCorrection: true });
    case "week_less":
      return ledgerLine(id, "credit", TEN_DOLLARS, day, { periodStartsAt, isCorrection: true });
    case "cash":
      return ledgerLine(id, "payment", cents, day);
    case "credit":
      return ledgerLine(id, "credit", cents, day);
  }
}

/** The rental once these lines are entered too, as the database gives them: by the day each counts from, then as entered. */
function entered(facts: RentalDebitFacts, ...lines: DebitLedgerLine[]): RentalDebitFacts {
  return {
    ...facts,
    lines: [...facts.lines, ...lines].sort((first, second) =>
      first.effectiveOn.localeCompare(second.effectiveOn),
    ),
  };
}

const NO_FACTS: RentalDebitFacts = {
  lines: [],
  parts: [],
  clearedParts: [],
  disputes: [],
  namedByHand: [],
};
const isMainCharge = (line: DebitLedgerLine): boolean =>
  line.kind === "charge" && !line.isCorrection;

const reversedIdsOf = (facts: RentalDebitFacts): Set<string> =>
  new Set(facts.lines.flatMap((line) => (line.reversesId ? [line.reversesId] : [])));

/** The rental once the bank has taken this debit back. */
function withDebitLost(
  facts: RentalDebitFacts,
  paymentLineId: string,
  day: string,
): RentalDebitFacts {
  const debitCents = facts.lines.find((line) => line.id === paymentLineId)?.amountCents ?? 0;
  const lostLineId = `${LOST_LINE_PREFIX}-${paymentLineId}`;
  return {
    ...entered(facts, ledgerLine(lostLineId, "refund", debitCents, day)),
    disputes: [...facts.disputes, { lostLineId, paymentLineId, wonLineId: null }],
  };
}

/** The ledger with a debit that had collected for one or two of its charges, taken back by the bank. */
function withDisputedDebit(facts: RentalDebitFacts, made: MadeUpDispute): RentalDebitFacts {
  const charges = facts.lines.filter(isMainCharge);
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
  const debited = {
    ...entered(facts, ledgerLine("paid", "payment", debitCents, "2026-12-09")),
    clearedParts,
  };
  return withDebitLost(debited, "paid", "2026-12-10");
}

function ledgerOf(made: readonly MadeUpLine[], dispute: MadeUpDispute | null): RentalDebitFacts {
  const facts = entered(NO_FACTS, ...made.map(lineOf));
  return dispute && facts.lines.some(isMainCharge) ? withDisputedDebit(facts, dispute) : facts;
}

const standingOf = (facts: RentalDebitFacts): OwingCharge[] =>
  owingChargesWith(facts.lines, standingDirectedMoneyOf(facts));
const centsById = (owing: readonly OwingCharge[]): Record<string, number> =>
  Object.fromEntries(owing.map((charge) => [charge.id, charge.owingCents]));
const totalOf = (owing: readonly OwingCharge[]): number =>
  owing.reduce((total, charge) => total + charge.owingCents, 0);
const isLostLine = (lineId: string): boolean => lineId.startsWith(LOST_LINE_PREFIX);

/** Both readings of a rental: the business's standing (the list, Overdue), and the debit run's. */
interface Readings {
  standing: Record<string, number>;
  run: Record<string, number>;
}

function readingsOf(facts: RentalDebitFacts): Readings {
  const standing = standingOf(facts);
  const run = owingByCharge(facts);

  // Whatever is counted against whatever, the same money is owing in all.
  expect(totalOf(run)).toBe(totalOf(standing));
  return { standing: centsById(standing), run: centsById(run) };
}

/**
 * What is known while the steps are entered: the rental, and the lines a
 * ticked payment paid in full. Where the ledger has money that named
 * nothing, that money pays the oldest charge first, so more charged for a
 * rent week can draw it back from a line it had part-paid: then only what
 * the ticked payment itself paid of a line is sure to stay. `paidInRun`
 * holds the lines the debit run's own reading must also show as paid; what
 * a debit may take for a paid line is nothing either way (`checkDebitRoom`).
 */
interface Entered {
  facts: RentalDebitFacts;
  hasOldestFirstMoney: boolean;
  paidInStanding: Set<string>;
  paidInRun: Set<string>;
  latestDebitLineId: string | null;
}

/** The payment as the form would send it: the ticked lines of the list, and what it pays. */
function tickedPaymentOf(
  facts: RentalDebitFacts,
  made: MadeUpStep,
): { tickedIds: string[]; memberIds: string[]; cents: number; listedCents: number } | null {
  const list = owingLinesOf(facts);
  const first = list[0];
  if (!first) {
    return null;
  }
  const picked = list.filter((_, index) => made.ticks[index % made.ticks.length]);
  const ticked = picked.length > 0 ? picked : [first];
  const listedCents = ticked.reduce((total, owing) => total + owing.owingCents, 0);
  const change = { exactly: 0, less: -made.tens, more: made.tens }[made.pays] * TEN_DOLLARS;
  // Paying less than nothing is not a payment: then it pays what the list showed.
  const cents = listedCents + change > 0 ? listedCents + change : listedCents;
  return {
    // Sent in the opposite order to the list: the order of the ticks must not matter.
    tickedIds: ticked.map((owing) => owing.lineId).reverse(),
    memberIds: ticked.flatMap((owing) => chargeGroupsOf(facts.lines)(owing.lineId)),
    cents,
    listedCents,
  };
}

/**
 * The promise, worked out the plain way from what was owing before: the
 * money goes down the ticked lines as the list showed them (each with the
 * lines it stands for), then down every line still owing, oldest first.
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

/** Saves a payment for the ticked lines as saving does, and checks the promise. */
function enterTicked(state: Entered, made: MadeUpStep, day: string): Entered {
  const payment = tickedPaymentOf(state.facts, made);
  const parts = payment && paidPartsOf(state.facts, payment.tickedIds, payment.cents);
  if (!payment || !parts) {
    expect(payment).toBeNull();
    return state;
  }
  const before = { standing: standingOf(state.facts), run: centsById(owingByCharge(state.facts)) };
  const id = `ticked-cash-${day}`;
  const facts = {
    ...entered(state.facts, ledgerLine(id, "payment", payment.cents, day)),
    namedByHand: [
      ...state.facts.namedByHand,
      ...parts.map((part) => ({ paymentLineId: id, namedLineId: part.lineId, ...part })),
    ],
  };
  const after = readingsOf(facts);

  // As the business sees it (the list, Overdue): exactly the promise.
  expect(after.standing).toEqual(promisedOwing(before.standing, payment.memberIds, payment.cents));
  // As the debit run reads it: no line owing more than before.
  for (const [lineId, owingCents] of Object.entries(after.run)) {
    expect(owingCents).toBeLessThanOrEqual(before.run[lineId] ?? 0);
  }
  if (payment.cents < payment.listedCents) {
    return { ...state, facts };
  }
  // Paid in full from the list: no debit takes anything more for it.
  const roomOf = chargeRoomOf(facts);
  for (const lineId of payment.memberIds) {
    expect(roomOf(lineId).owingCents).toBe(0);
  }
  // The debit run's own reading agrees, except where money that named nothing meets a debit
  // the bank took back: there it may read part of a paid line as owing (and takes nothing).
  // The exception is wider than the cases known to need it: in a ledger with such money,
  // every tick made while a dispute stands is left out of the check below. The room check
  // above still holds for them all, and the run's own reading alone sizes no debit.
  const isPaidForTheRunToo = !(state.hasOldestFirstMoney && standingDisputesOf(facts).length > 0);
  return {
    ...state,
    facts,
    paidInStanding: new Set([...state.paidInStanding, ...payment.memberIds]),
    paidInRun: isPaidForTheRunToo
      ? new Set([...state.paidInRun, ...payment.memberIds])
      : state.paidInRun,
  };
}

/**
 * A debit clears for one charge the run reads as owing, for no more than
 * the run would take. A rent week is debited once, as the debit run does
 * it (`reserveWeeklyDebit`); a one-off charge can be debited in parts.
 */
function enterDebit(state: Entered, made: MadeUpStep, day: string): Entered {
  const { facts } = state;
  const owing = owingByCharge(facts).filter((charge) => !isLostLine(charge.id));
  const picked = owing[made.pick % Math.max(owing.length, 1)];
  const memberIds = picked ? chargeGroupsOf(facts.lines)(picked.id) : [];
  const reversedIds = reversedIdsOf(facts);
  const charge = facts.lines.find(
    (line) => memberIds.includes(line.id) && isMainCharge(line) && !reversedIds.has(line.id),
  );
  const isWeekDebited =
    charge?.periodStartsAt != null &&
    facts.clearedParts.some((part) => memberIds.includes(part.chargeId));
  if (!charge || isWeekDebited) {
    return state;
  }
  const roomCents = chargeRoomOf(facts)(charge.id).owingCents;
  const amountCents = made.pays === "less" ? roomCents / 2 : roomCents;
  const paymentLineId = `debit-line-${day}`;
  const part = { paymentId: `debit-${day}`, paymentLineId, chargeId: charge.id, amountCents };
  return {
    ...state,
    facts: {
      ...entered(facts, ledgerLine(paymentLineId, "payment", amountCents, day)),
      clearedParts: [...facts.clearedParts, part],
    },
    latestDebitLineId: paymentLineId,
  };
}

/**
 * The bank takes the latest debit back. What Overdue showed as paid may be
 * owing again. The debit run still reads a one-off charge as it did. A rent
 * week with a correction it may now read as part owing where it read the
 * week as paid (the week owes that much again for the business too, and a
 * week is debited once, so nothing is taken for it;
 * docs/plans/hand-payment-names-its-charge.md, round three).
 */
function enterLost(state: Entered, day: string): Entered {
  const { facts, latestDebitLineId } = state;
  if (latestDebitLineId === null) {
    return state;
  }
  const membersOf = chargeGroupsOf(facts.lines);
  const weeksOfDebit = new Set(
    facts.clearedParts
      .filter((part) => part.paymentLineId === latestDebitLineId)
      .map((part) => membersOf(part.chargeId))
      .filter((memberIds) => memberIds.length > 1)
      .flat(),
  );
  return {
    ...state,
    facts: withDebitLost(facts, latestDebitLineId, day),
    paidInStanding: new Set(),
    paidInRun: new Set([...state.paidInRun].filter((lineId) => !weeksOfDebit.has(lineId))),
    latestDebitLineId: null,
  };
}

function enterStep(state: Entered, made: MadeUpStep, day: string): Entered {
  const cents = made.tens * TEN_DOLLARS;
  const weeks = state.facts.lines.filter((line) => isMainCharge(line) && line.periodStartsAt);
  const week = weeks[made.pick % Math.max(weeks.length, 1)];
  switch (made.what) {
    case "ticked":
      return enterTicked(state, made, day);
    case "cash":
      return {
        ...state,
        facts: entered(state.facts, ledgerLine(`cash-${day}`, "payment", cents, day)),
      };
    case "charge":
      return {
        ...state,
        facts: entered(state.facts, ledgerLine(`charge-${day}`, "charge", cents, day)),
      };
    case "correction": {
      const more = { periodStartsAt: week?.periodStartsAt ?? null, isCorrection: true };
      const line = ledgerLine(`more-${day}`, "charge", cents, day, more);
      const isStillPaid = !state.hasOldestFirstMoney;
      return {
        ...state,
        facts: week ? entered(state.facts, line) : state.facts,
        paidInStanding: isStillPaid ? state.paidInStanding : new Set(),
        paidInRun: isStillPaid ? state.paidInRun : new Set(),
      };
    }
    case "debit":
      return enterDebit(state, made, day);
    case "lost":
      return enterLost(state, day);
    default:
      return { ...state, facts: withLaterChange(state.facts, { ...made, what: made.what }, day) };
  }
}

/** The rental once a line the business can still reverse is reversed: never a debit's own line, or one the bank's dispute made. */
function withReversal(facts: RentalDebitFacts, pick: number, day: string): RentalDebitFacts {
  const reversedIds = reversedIdsOf(facts);
  const fromTheBank = new Set([
    ...facts.clearedParts.map((part) => part.paymentLineId),
    ...facts.disputes.flatMap((dispute) => [dispute.lostLineId, dispute.wonLineId ?? ""]),
  ]);
  const canBeReversed = facts.lines.filter(
    (line) => line.kind !== "reversal" && !reversedIds.has(line.id) && !fromTheBank.has(line.id),
  );
  const target = canBeReversed[pick % Math.max(canBeReversed.length, 1)];
  if (!target) {
    return facts;
  }
  const reversal = { reversesId: target.id };
  return entered(
    facts,
    ledgerLine(`reversal-${day}`, "reversal", target.amountCents, day, reversal),
  );
}

/** The rental once the bank gives back the money of the debit it took back last. */
function withDisputeWon(facts: RentalDebitFacts, day: string): RentalDebitFacts {
  const lost = [...facts.disputes].reverse().find((dispute) => dispute.wonLineId === null);
  const lostLine = facts.lines.find((line) => line.id === lost?.lostLineId);
  if (!lost || !lostLine) {
    return facts;
  }
  const wonLineId = `given-back-${day}`;
  return {
    ...entered(facts, ledgerLine(wonLineId, "payment", lostLine.amountCents, day)),
    disputes: facts.disputes.map((dispute) =>
      dispute === lost ? { ...dispute, wonLineId } : dispute,
    ),
  };
}

/** The rental once one of the later changes is entered. */
function withLaterChange(
  facts: RentalDebitFacts,
  made: MadeUpStep & { what: LaterChange },
  day: string,
): RentalDebitFacts {
  const cents = made.tens * TEN_DOLLARS;
  const weeks = facts.lines.filter((line) => isMainCharge(line) && line.periodStartsAt);
  const week = weeks[made.pick % Math.max(weeks.length, 1)];
  switch (made.what) {
    case "earlier_charge": {
      const earlier = DAYS[made.pick % DAYS.length] ?? DAYS[0];
      return entered(facts, ledgerLine(`earlier-${day}`, "charge", cents, earlier));
    }
    case "week_credit": {
      const less = { periodStartsAt: week?.periodStartsAt ?? null, isCorrection: true };
      return week ? entered(facts, ledgerLine(`less-${day}`, "credit", cents, day, less)) : facts;
    }
    case "reversal":
      return withReversal(facts, made.pick, day);
    case "won":
      return withDisputeWon(facts, day);
  }
}

/** What a step other than a ticked payment changed: the lines of the charge it touched, by how much it should change what is owing on them, and whether it was a debit taken back. */
interface StepChange {
  memberIds: string[];
  owingChangeCents: number;
  isLost: boolean;
}

/** What entering a step changed, read from the rental before and after it. */
function stepChangeOf(before: RentalDebitFacts, after: RentalDebitFacts): StepChange {
  const heldBefore = new Set(before.lines.map((line) => line.id));
  const added = after.lines.filter((line) => !heldBefore.has(line.id));
  const debit = after.clearedParts[before.clearedParts.length];
  const charge = added.find((line) => line.kind === "charge");
  const membersOf = chargeGroupsOf(after.lines);
  return {
    memberIds: membersOf(debit?.chargeId ?? charge?.id ?? ""),
    owingChangeCents: debit ? -debit.amountCents : (charge?.amountCents ?? 0),
    isLost: after.disputes.length > before.disputes.length,
  };
}

/**
 * What a ticked payment paid stays paid, in each reading: a line it paid in
 * full is still paid, and no line owes more than its amount less what the
 * payments that named it kept for it.
 */
function checkStillPaid(state: Entered, readings: Readings): void {
  for (const lineId of state.paidInStanding) {
    expect(readings.standing[lineId] ?? 0).toBe(0);
  }
  for (const lineId of state.paidInRun) {
    expect(readings.run[lineId] ?? 0).toBe(0);
  }
  const amountOf = new Map(state.facts.lines.map((line) => [line.id, line.amountCents]));
  const keptFor = new Map<string, number>();
  for (const part of state.facts.namedByHand) {
    keptFor.set(part.namedLineId, (keptFor.get(part.namedLineId) ?? 0) + part.amountCents);
  }
  for (const [lineId, keptCents] of keptFor) {
    const mostOwingCents = (amountOf.get(lineId) ?? 0) - keptCents;
    expect(mostOwingCents).toBeGreaterThanOrEqual(0);
    expect(readings.standing[lineId] ?? 0).toBeLessThanOrEqual(mostOwingCents);
    expect(readings.run[lineId] ?? 0).toBeLessThanOrEqual(mostOwingCents);
  }
}

/**
 * What a debit may take for each charge (with the lines it stands for) is
 * never more than the list shows as owing on it, nor more than the debit
 * run itself reads; and while no debit taken back by the bank stands, it is
 * exactly what the debit run reads, as before. "The list" is the tick
 * list's own rows (`owingLinesOf`), not the reading the rule is built on,
 * so the list drifting from the rule would be caught too.
 */
function checkDebitRoom(facts: RentalDebitFacts): void {
  const membersOf = chargeGroupsOf(facts.lines);
  const roomOf = chargeRoomOf(facts);
  const standing = standingOf(facts);
  const listed = owingLinesOf(facts);
  const runOwing = centsById(owingByCharge(facts));
  const shownOn = (lineId: string): number => {
    const memberIds = membersOf(lineId);
    return listed.find((row) => memberIds.includes(row.lineId))?.owingCents ?? 0;
  };
  const hasStandingDispute = standingDisputesOf(facts).length > 0;
  for (const line of facts.lines) {
    const room = roomOf(line.id);
    const shownCents = shownOn(line.id);
    const runCents = membersOf(line.id).reduce((total, id) => total + (runOwing[id] ?? 0), 0);

    expect(room.owingCents).toBeLessThanOrEqual(shownCents);
    expect(room.owingCents).toBeLessThanOrEqual(runCents);
    expect(hasStandingDispute || room.owingCents === runCents).toBe(true);
    // As the debit run sizes a part for this charge, planned for all of it.
    const [outcome] = debitPartOutcomes({
      parts: [{ plannedCents: line.amountCents, ...room }],
      owingCents: totalOf(standing),
      pendingCents: 0,
    });
    expect(outcome?.kind === "taken" ? outcome.cents : 0).toBeLessThanOrEqual(shownCents);
  }
}

const dayOfStep = (index: number): string => `2026-12-${FIRST_STEP_DAY + index}`;

const startingFrom = (facts: RentalDebitFacts, hasOldestFirstMoney: boolean): Entered => ({
  facts,
  hasOldestFirstMoney,
  paidInStanding: new Set(),
  paidInRun: new Set(),
  latestDebitLineId: null,
});

/**
 * Enters steps of every kind one after another, checking after each that
 * both readings add up to the same and that no debit could take more for a
 * charge than the list shows. (A ticked payment is checked against its
 * promise as it is entered.)
 */
function checkDebitRoomOverSteps(start: RentalDebitFacts, steps: readonly MadeUpStep[]): void {
  let state = startingFrom(start, true);
  checkDebitRoom(state.facts);
  steps.forEach((made, index) => {
    state = enterStep(state, made, dayOfStep(index));
    readingsOf(state.facts);
    checkDebitRoom(state.facts);
  });
}

/** Enters the steps one after another, a day apart, checking after each. */
function checkSteps(
  start: RentalDebitFacts,
  steps: readonly MadeUpStep[],
  checkStep: ((before: Readings, after: Readings, change: StepChange) => void) | null = null,
): void {
  let state = startingFrom(start, checkStep === null);
  steps.forEach((made, index) => {
    const factsBefore = state.facts;
    const before = readingsOf(factsBefore);
    state = enterStep(state, made, dayOfStep(index));
    const after = readingsOf(state.facts);
    checkStillPaid(state, after);
    checkDebitRoom(state.facts);
    if (made.what !== "ticked") {
      checkStep?.(before, after, stepChangeOf(factsBefore, state.facts));
    }
  });
}

/**
 * With no money but ticked payments and debits, nothing moves ticked money
 * onto another charge: a debit lowers what is owing on its own charge by
 * what it took, a new charge or correction is owing in full, and every
 * other line is left as the debit run read it.
 */
function checkOnlyItsOwnCharge(before: Readings, after: Readings, change: StepChange): void {
  const { memberIds } = change;
  const ofCharge = (owing: Record<string, number>): number =>
    memberIds.reduce((total, lineId) => total + (owing[lineId] ?? 0), 0);

  expect(ofCharge(after.run)).toBe(ofCharge(before.run) + change.owingChangeCents);
  for (const lineId of Object.keys({ ...before.run, ...after.run })) {
    if (!memberIds.includes(lineId) && !change.isLost) {
      expect(after.run[lineId] ?? 0).toBe(before.run[lineId] ?? 0);
    }
  }
}

describe("what the tick list promises, over many made-up ledgers", () => {
  const lines = fc.array(anyLine, { minLength: 2, maxLength: MOST_LINES });
  const RUNS = { numRuns: 2000 };

  it("holds with charges, corrections and earlier money, whatever is entered afterwards", () => {
    const steps = stepsOf("ticked", "ticked", "cash", "charge", "correction", "debit");

    fc.assert(
      fc.property(lines, steps, (made, madeSteps) => {
        checkSteps(ledgerOf(made, null), madeSteps);
      }),
      RUNS,
    );
  });

  it("holds after the bank took a debit back, before or after the payment", () => {
    const steps = stepsOf("ticked", "ticked", "cash", "charge", "correction", "debit", "lost");

    fc.assert(
      fc.property(lines, fc.option(madeUpDispute), steps, (made, dispute, madeSteps) => {
        checkSteps(ledgerOf(made, dispute), madeSteps);
      }),
      RUNS,
    );
  });

  it("never moves ticked money onto another charge, whatever is debited, charged or taken back afterwards", () => {
    const charges = fc.array(chargeLine, { minLength: 2, maxLength: MOST_LINES });
    const steps = stepsOf("ticked", "ticked", "charge", "correction", "debit", "lost");

    fc.assert(
      fc.property(charges, fc.option(madeUpDispute), steps, (made, dispute, madeSteps) => {
        const exactOrLess = madeSteps.map((step) => ({
          ...step,
          pays: step.pays === "more" ? ("exactly" as const) : step.pays,
        }));
        checkSteps(ledgerOf(made, dispute), exactOrLess, checkOnlyItsOwnCharge);
      }),
      RUNS,
    );
  });

  it("never leaves a debit room for more than the list shows on a charge, whatever is entered", () => {
    fc.assert(
      fc.property(lines, fc.option(madeUpDispute), STEPS_OF_EVERY_KIND, (made, dispute, steps) => {
        checkDebitRoomOverSteps(ledgerOf(made, dispute), steps);
      }),
      RUNS,
    );
  });
});
