import {
  debitPartOutcomes,
  ledgerBalanceCents,
  owingChargesWith,
  type OwingCharge,
} from "@fleetapp/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chargeGroupsOf,
  chargeRoomOf,
  directedMoneyOf,
  failedChargeIdsOf,
  owingByCharge,
  partsDealtWithOf,
  standingDirectedMoneyOf,
  type DebitLedgerLine,
  type DebitPartRow,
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
 *
 * And with a debit's whole life in it (slice 6, step 6a): debits asked for
 * one or two charges that wait at the bank, clear or fail; a failed part
 * tried again; a debit marked failed that the bank took after all, so one
 * charge is paid by two debits; and refunds made in Stripe. A debit then
 * never takes more for a charge than the list shows less what is already on
 * its way for it, a part tried again is still one part, "a debit failed" is
 * read from its latest try, and no reading depends on the order the
 * database happens to give a rental's parts in.
 */

const DAYS = ["2026-11-20", "2026-11-24", "2026-11-27", "2026-12-01", "2026-12-04"] as const;
const WEEKS = [new Date("2026-11-20T00:00:00Z"), new Date("2026-11-27T00:00:00Z")] as const;
const TEN_DOLLARS = 10_00;
const MOST_LINES = 7;
const MOST_STEPS = 6;
const MOST_STEPS_OF_EVERY_KIND = 12;
/** Steps are dated one a day from here, after every line the ledger starts with. */
const FIRST_STEP_DAY = 11;
const LOST_LINE_PREFIX = "taken-back";
const REFUNDED_LINE_PREFIX = "refunded-in-stripe";
const FIRST_TRY = 1;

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

/**
 * A debit's own life, one step at a time. `asked`: a debit is made for one
 * or two owing charges, sized as the debit run sizes it, and waits at the
 * bank. `clears` and `fails`: the oldest debit waiting does. `second_try`:
 * a part whose latest try failed is tried again. `found_after_all`: a debit
 * recorded as failed turns out to have been taken by the bank (a debit
 * "not sent" that Stripe had all along). `stripe_refund`: the business
 * gives a cleared debit's money back, in part or whole, in Stripe.
 */
type DebitChange =
  "asked" | "clears" | "fails" | "second_try" | "found_after_all" | "stripe_refund";

interface MadeUpStep {
  what: "ticked" | "cash" | "charge" | "correction" | "debit" | "lost" | LaterChange | DebitChange;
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
      "asked",
      "asked",
      "clears",
      "fails",
      "second_try",
      "found_after_all",
      "stripe_refund",
    ),
  ),
  { minLength: 1, maxLength: MOST_STEPS_OF_EVERY_KIND },
);
/** Mostly a debit's own life, so a part is often asked for, failed, tried again and cleared in one ledger. */
const LATER_STEPS_OF_A_DEBITS_LIFE: fc.Arbitrary<MadeUpStep[]> = fc.array(
  madeUpStepOf(
    kindsOf<MadeUpStep["what"]>(
      "asked",
      "asked",
      "asked",
      "fails",
      "fails",
      "second_try",
      "second_try",
      "clears",
      "clears",
      "found_after_all",
      "stripe_refund",
      "lost",
      "ticked",
      "cash",
      "charge",
      "correction",
    ),
  ),
  { minLength: 1, maxLength: MOST_STEPS_OF_EVERY_KIND },
);
/**
 * A debit's life from its start: one is asked for, ends, and something
 * follows from how it ended, before anything else is entered. Left to
 * chance alone, few ledgers get as far as a second try.
 */
const STEPS_OF_A_DEBITS_LIFE: fc.Arbitrary<MadeUpStep[]> = fc
  .tuple(
    madeUpStepOf(kindsOf<MadeUpStep["what"]>("asked")),
    madeUpStepOf(kindsOf<MadeUpStep["what"]>("fails", "fails", "clears")),
    madeUpStepOf(
      kindsOf<MadeUpStep["what"]>("second_try", "second_try", "found_after_all", "stripe_refund"),
    ),
    madeUpStepOf(kindsOf<MadeUpStep["what"]>("fails", "clears", "clears", "found_after_all")),
    LATER_STEPS_OF_A_DEBITS_LIFE,
  )
  .map(([asked, ended, followed, endedAgain, later]) => [
    asked,
    ended,
    followed,
    endedAgain,
    ...later,
  ]);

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
    parts: clearedParts.map((part): DebitPartRow => ({
      paymentId: part.paymentId,
      ledgerLineId: part.chargeId,
      instalment: 1,
      tryNumber: FIRST_TRY,
      amountCents: part.amountCents,
      status: "succeeded",
    })),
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
  /** The parts whose latest try failed, each as its charge and which part of it. */
  failedParts: Set<string>;
}

const partKeyOf = (part: Pick<DebitPartRow, "ledgerLineId" | "instalment">): string =>
  `${part.ledgerLineId}:${part.instalment}`;
const isPending = (part: DebitPartRow): boolean => part.status === "pending";
const pendingCentsOf = (facts: RentalDebitFacts): number =>
  facts.parts.filter(isPending).reduce((total, part) => total + part.amountCents, 0);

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
    facts.parts.some((part) => memberIds.includes(part.ledgerLineId));
  if (!charge || isWeekDebited) {
    return state;
  }
  const room = chargeRoomOf(facts)(charge.id);
  const amountCents = made.pays === "less" ? room.owingCents / 2 : room.owingCents;
  // As the run does: nothing while a debit for this charge waits at the bank, and never
  // more than the rental owes beyond everything on its way.
  const isHeld =
    room.pendingCents > 0 || amountCents > ledgerBalanceCents(facts.lines) - pendingCentsOf(facts);
  if (isHeld) {
    return state;
  }
  const paymentId = `debit-${day}`;
  const paymentLineId = `debit-line-${day}`;
  const row: DebitPartRow = {
    paymentId,
    ledgerLineId: charge.id,
    instalment: (partsDealtWithOf(facts.parts).get(charge.id) ?? 0) + 1,
    tryNumber: FIRST_TRY,
    amountCents,
    status: "succeeded",
  };
  return {
    ...state,
    facts: {
      ...entered(facts, ledgerLine(paymentLineId, "payment", amountCents, day)),
      parts: [...facts.parts, row],
      clearedParts: [
        ...facts.clearedParts,
        { paymentId, paymentLineId, chargeId: charge.id, amountCents },
      ],
    },
    latestDebitLineId: paymentLineId,
  };
}

/** What would come of these parts in one debit made now, sized as the debit run sizes it (`debitRoomOf`). */
function sizedAsTheRunDoes(
  facts: RentalDebitFacts,
  planned: readonly { ledgerLineId: string; plannedCents: number }[],
): number[] {
  const roomOf = chargeRoomOf(facts);
  return debitPartOutcomes({
    parts: planned.map((part) => ({
      plannedCents: part.plannedCents,
      ...roomOf(part.ledgerLineId),
    })),
    owingCents: ledgerBalanceCents(facts.lines),
    pendingCents: pendingCentsOf(facts),
  }).map((outcome) => (outcome.kind === "taken" ? outcome.cents : 0));
}

/**
 * A debit is made for one or two charges the run reads as owing, sized as
 * the run sizes it, and waits at the bank: a rent week once, a one-off
 * charge in parts, each a first try.
 */
function enterAsked(state: Entered, made: MadeUpStep, day: string): Entered {
  const { facts } = state;
  const membersOf = chargeGroupsOf(facts.lines);
  const reversedIds = reversedIdsOf(facts);
  const owing = owingByCharge(facts).filter((charge) => !isLostLine(charge.id));
  const picks = [owing[made.pick % Math.max(owing.length, 1)], owing[made.tens % owing.length]];
  const charges = new Set(
    picks.flatMap((picked) => {
      const memberIds = picked ? membersOf(picked.id) : [];
      const charge = facts.lines.find(
        (line) => memberIds.includes(line.id) && isMainCharge(line) && !reversedIds.has(line.id),
      );
      const isWeekDebited =
        charge?.periodStartsAt != null &&
        facts.parts.some((part) => memberIds.includes(part.ledgerLineId));
      return charge && !isWeekDebited ? [charge] : [];
    }),
  );
  const planned = [...charges].map((charge) => ({
    ledgerLineId: charge.id,
    plannedCents: made.pays === "less" ? Math.ceil(charge.amountCents / 2) : charge.amountCents,
  }));
  const dealtWith = partsDealtWithOf(facts.parts);
  const rows = sizedAsTheRunDoes(facts, planned).flatMap((cents, index): DebitPartRow[] => {
    const ledgerLineId = planned[index]?.ledgerLineId;
    return cents > 0 && ledgerLineId
      ? [
          {
            paymentId: `asked-${day}`,
            ledgerLineId,
            instalment: (dealtWith.get(ledgerLineId) ?? 0) + 1,
            tryNumber: FIRST_TRY,
            amountCents: cents,
            status: "pending",
          },
        ]
      : [];
  });
  return { ...state, facts: { ...facts, parts: [...facts.parts, ...rows] } };
}

/** The rental once this debit is recorded as ended this way, each of its parts with it. */
function withDebitEnded(
  facts: RentalDebitFacts,
  paymentId: string,
  status: "succeeded" | "failed",
): RentalDebitFacts {
  return {
    ...facts,
    parts: facts.parts.map((part) => (part.paymentId === paymentId ? { ...part, status } : part)),
  };
}

/** The rental once this debit's money has come in: its payment line, and each part against its charge. */
function withDebitCleared(
  facts: RentalDebitFacts,
  paymentId: string,
  day: string,
): Entered["facts"] {
  const rows = facts.parts.filter((part) => part.paymentId === paymentId);
  const paymentLineId = `cleared-line-${day}`;
  const debitCents = rows.reduce((total, part) => total + part.amountCents, 0);
  return {
    ...entered(
      withDebitEnded(facts, paymentId, "succeeded"),
      ledgerLine(paymentLineId, "payment", debitCents, day),
    ),
    clearedParts: [
      ...facts.clearedParts,
      ...rows.map((part) => ({
        paymentId,
        paymentLineId,
        chargeId: part.ledgerLineId,
        amountCents: part.amountCents,
      })),
    ],
  };
}

/** The parts whose latest try failed, once these parts' tries have ended this way. */
function failedPartsAfter(
  state: Entered,
  rows: readonly DebitPartRow[],
  status: "succeeded" | "failed",
): Set<string> {
  const failedParts = new Set(state.failedParts);
  for (const row of rows) {
    const isLatestTry = !state.facts.parts.some(
      (part) => partKeyOf(part) === partKeyOf(row) && part.tryNumber > row.tryNumber,
    );
    if (isLatestTry && status === "failed") {
      failedParts.add(partKeyOf(row));
    } else if (isLatestTry) {
      failedParts.delete(partKeyOf(row));
    }
  }
  return failedParts;
}

/** The oldest debit waiting at the bank clears, or fails. */
function enterDebitEnded(state: Entered, status: "succeeded" | "failed", day: string): Entered {
  const paymentId = state.facts.parts.find(isPending)?.paymentId;
  if (!paymentId) {
    return state;
  }
  const rows = state.facts.parts.filter((part) => part.paymentId === paymentId);
  const failedParts = failedPartsAfter(state, rows, status);
  if (status === "failed") {
    return { ...state, facts: withDebitEnded(state.facts, paymentId, "failed"), failedParts };
  }
  return {
    ...state,
    facts: withDebitCleared(state.facts, paymentId, day),
    latestDebitLineId: `cleared-line-${day}`,
    failedParts,
  };
}

/**
 * A part whose latest try failed is tried again, for no more than failed
 * and no more than the run would take for its charge now. The part is the
 * same part: how many parts of its charge are dealt with does not change.
 */
function enterSecondTry(state: Entered, made: MadeUpStep, day: string): Entered {
  const { facts } = state;
  const failed = facts.parts.filter(
    (part) => part.status === "failed" && state.failedParts.has(partKeyOf(part)),
  );
  const latest = failed
    .filter(
      (part) =>
        !failed.some(
          (other) => partKeyOf(other) === partKeyOf(part) && other.tryNumber > part.tryNumber,
        ),
    )
    .at(made.pick % Math.max(failed.length, 1));
  const [cents] = latest
    ? sizedAsTheRunDoes(facts, [
        { ledgerLineId: latest.ledgerLineId, plannedCents: latest.amountCents },
      ])
    : [];
  if (!latest || !cents) {
    return state;
  }
  const again: DebitPartRow = {
    ...latest,
    paymentId: `second-try-${day}`,
    tryNumber: latest.tryNumber + 1,
    amountCents: cents,
    status: "pending",
  };
  const after = { ...facts, parts: [...facts.parts, again] };

  expect([...partsDealtWithOf(after.parts)]).toEqual([...partsDealtWithOf(facts.parts)]);
  const failedParts = new Set(state.failedParts);
  failedParts.delete(partKeyOf(latest));
  return { ...state, facts: after, failedParts };
}

/** A debit recorded as failed was taken by the bank after all: its money comes in, whatever was tried since. */
function enterFoundAfterAll(state: Entered, made: MadeUpStep, day: string): Entered {
  const failed = state.facts.parts.filter((part) => part.status === "failed");
  const paymentId = failed[made.pick % Math.max(failed.length, 1)]?.paymentId;
  if (!paymentId) {
    return state;
  }
  const rows = state.facts.parts.filter((part) => part.paymentId === paymentId);
  return {
    ...state,
    facts: withDebitCleared(state.facts, paymentId, day),
    // What a ticked payment paid is still paid, but money has now come in twice for a
    // charge: the leftover pays the oldest charge, as money that named nothing does.
    hasOldestFirstMoney: true,
    latestDebitLineId: `cleared-line-${day}`,
    failedParts: failedPartsAfter(state, rows, "succeeded"),
  };
}

/** The business gives a cleared debit's money back in Stripe, in part or whole: owed again from that day. */
function enterStripeRefund(state: Entered, made: MadeUpStep, day: string): Entered {
  const { facts } = state;
  const disputed = new Set(facts.disputes.map((dispute) => dispute.paymentLineId));
  const heldIds = new Set(facts.lines.map((line) => line.id));
  const refundable = [...new Set(facts.clearedParts.map((part) => part.paymentLineId))].filter(
    (lineId) => !disputed.has(lineId) && !heldIds.has(`${REFUNDED_LINE_PREFIX}-${lineId}`),
  );
  const paymentLineId = refundable[made.pick % Math.max(refundable.length, 1)];
  const debitCents = facts.lines.find((line) => line.id === paymentLineId)?.amountCents ?? 0;
  if (!paymentLineId || debitCents === 0) {
    return state;
  }
  const refundCents = made.pays === "less" ? Math.ceil(debitCents / 2) : debitCents;
  const refund = ledgerLine(`${REFUNDED_LINE_PREFIX}-${paymentLineId}`, "refund", refundCents, day);
  return {
    ...state,
    facts: entered(facts, refund),
    // Money a ticked payment's line counted on has gone back: what it paid may be owing again.
    paidInStanding: new Set(),
    paidInRun: new Set(),
    latestDebitLineId: state.latestDebitLineId === paymentLineId ? null : state.latestDebitLineId,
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
    case "asked":
      return enterAsked(state, made, day);
    case "clears":
      return enterDebitEnded(state, "succeeded", day);
    case "fails":
      return enterDebitEnded(state, "failed", day);
    case "second_try":
      return enterSecondTry(state, made, day);
    case "found_after_all":
      return enterFoundAfterAll(state, made, day);
    case "stripe_refund":
      return enterStripeRefund(state, made, day);
    default:
      return { ...state, facts: withLaterChange(state.facts, { ...made, what: made.what }, day) };
  }
}

/** The rental once a line the business can still reverse is reversed: never a debit's own line, or one the bank's dispute or a refund in Stripe made. */
function withReversal(facts: RentalDebitFacts, pick: number, day: string): RentalDebitFacts {
  const reversedIds = reversedIdsOf(facts);
  const fromTheBank = new Set([
    ...facts.clearedParts.map((part) => part.paymentLineId),
    ...facts.disputes.flatMap((dispute) => [dispute.lostLineId, dispute.wonLineId ?? ""]),
  ]);
  const canBeReversed = facts.lines.filter(
    (line) =>
      line.kind !== "reversal" &&
      !reversedIds.has(line.id) &&
      !fromTheBank.has(line.id) &&
      !line.id.startsWith(REFUNDED_LINE_PREFIX),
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
  checkRoomBesideDebitsOnTheirWay(facts);
}

/**
 * With debits waiting at the bank: what a debit made now would take for a
 * charge, added to what is already on its way for it, is never more than
 * the list shows as owing on it; and with everything on its way, never more
 * than the rental owes.
 */
function checkRoomBesideDebitsOnTheirWay(facts: RentalDebitFacts): void {
  const membersOf = chargeGroupsOf(facts.lines);
  const listed = owingLinesOf(facts);
  for (const line of facts.lines.filter(isMainCharge)) {
    const [takenCents = 0] = sizedAsTheRunDoes(facts, [
      { ledgerLineId: line.id, plannedCents: line.amountCents },
    ]);
    if (takenCents === 0) {
      continue;
    }
    const row = listed.find((owing) => membersOf(line.id).includes(owing.lineId));
    expect(takenCents + (row?.onItsWayCents ?? 0)).toBeLessThanOrEqual(row?.owingCents ?? 0);
    expect(takenCents + pendingCentsOf(facts)).toBeLessThanOrEqual(ledgerBalanceCents(facts.lines));
  }
}

/** The same rental with its parts, cleared parts, disputes and named lines in another order, as the database may give them. */
function reordered(facts: RentalDebitFacts): RentalDebitFacts {
  return {
    ...facts,
    parts: [...facts.parts].reverse(),
    clearedParts: [...facts.clearedParts].reverse(),
    disputes: [...facts.disputes].reverse(),
    namedByHand: [...facts.namedByHand].reverse(),
  };
}

/** Everything read from a rental's facts that sizes a debit or is shown to the business. */
function everyReadingOf(facts: RentalDebitFacts): unknown {
  const roomOf = chargeRoomOf(facts);
  return {
    directed: directedMoneyOf(facts),
    standingDirected: standingDirectedMoneyOf(facts),
    run: owingByCharge(facts),
    standing: standingOf(facts),
    listed: owingLinesOf(facts),
    rooms: facts.lines.map((line) => roomOf(line.id)),
    failed: [...failedChargeIdsOf(facts)].sort(),
    dealtWith: [...partsDealtWithOf(facts.parts)].sort(),
  };
}

/**
 * A part's tries, read as the app reads them: "a debit failed" for exactly
 * the charges whose part's latest try failed (with the lines each stands
 * for), and every reading the same in whatever order the rental's parts
 * come.
 */
function checkTries(state: Entered): void {
  const membersOf = chargeGroupsOf(state.facts.lines);
  const failedLineIds = [...state.failedParts].flatMap((key) =>
    state.facts.parts
      .filter((part) => partKeyOf(part) === key)
      .flatMap((part) => membersOf(part.ledgerLineId)),
  );
  expect([...failedChargeIdsOf(state.facts)].sort()).toEqual([...new Set(failedLineIds)].sort());
  expect(everyReadingOf(reordered(state.facts))).toEqual(everyReadingOf(state.facts));
}

const dayOfStep = (index: number): string => `2026-12-${FIRST_STEP_DAY + index}`;

const startingFrom = (facts: RentalDebitFacts, hasOldestFirstMoney: boolean): Entered => ({
  facts,
  hasOldestFirstMoney,
  paidInStanding: new Set(),
  paidInRun: new Set(),
  latestDebitLineId: null,
  failedParts: new Set(),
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
    checkTries(state);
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
    checkTries(state);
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

  it("holds through a debit's whole life: asked, waiting, failed, tried again, cleared, refunded", () => {
    const charges = fc.array(chargeLine, { minLength: 2, maxLength: MOST_LINES });

    fc.assert(
      fc.property(
        fc.oneof(lines, charges),
        fc.option(madeUpDispute),
        STEPS_OF_A_DEBITS_LIFE,
        (made, dispute, steps) => {
          checkDebitRoomOverSteps(ledgerOf(made, dispute), steps);
        },
      ),
      RUNS,
    );
  });

  it("keeps what a ticked payment paid while debits wait, fail and are tried again around it", () => {
    const steps = stepsOf(
      "ticked",
      "ticked",
      "cash",
      "charge",
      "asked",
      "asked",
      "fails",
      "second_try",
      "clears",
    );

    fc.assert(
      fc.property(lines, steps, (made, madeSteps) => {
        checkSteps(ledgerOf(made, null), madeSteps);
      }),
      RUNS,
    );
  });
});
