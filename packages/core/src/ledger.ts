import { gstIncludedIn } from "./money";

/**
 * The ledger (docs/design/06): one per Renter, every line tied to a
 * rental, only ever added to (rule 11). Amounts are positive cents; the
 * kind says which way a line moves the balance. A reversal undoes one
 * earlier line exactly.
 */
export const LEDGER_LINE_KINDS = ["charge", "payment", "credit", "refund", "reversal"] as const;
export type LedgerLineKind = (typeof LEDGER_LINE_KINDS)[number];

export const LEDGER_LINE_KIND_LABELS: Readonly<Record<LedgerLineKind, string>> = {
  charge: "Charge",
  payment: "Payment",
  credit: "Credit",
  refund: "Refund",
  reversal: "Reversal",
};

/** Raises what the Renter owes (+1) or lowers it (-1). A reversal takes the opposite of its line. */
const BALANCE_DIRECTION: Readonly<Record<Exclude<LedgerLineKind, "reversal">, 1 | -1>> = {
  charge: 1,
  refund: 1,
  payment: -1,
  credit: -1,
};

/** How a charge type is treated for GST: set per type by the Operator (rule 9). */
export const GST_TREATMENTS = ["taxable", "gst_free", "no_gst"] as const;
export type GstTreatment = (typeof GST_TREATMENTS)[number];

export const GST_TREATMENT_LABELS: Readonly<Record<GstTreatment, string>> = {
  taxable: "Includes GST (one-eleventh of the amount)",
  gst_free: "GST-free",
  no_gst: "Not subject to GST (e.g. passed on at cost)",
};

/** The charge types every Operator has; Operators add their own beside them. */
export const BUILT_IN_CHARGE_TYPES = [
  "weekly_rent",
  "daily_rent",
  "part_week_rent",
  "late_fee",
  "damage",
  "excess",
  "cleaning",
  "toll",
] as const;
export type BuiltInChargeType = (typeof BUILT_IN_CHARGE_TYPES)[number];

export const BUILT_IN_CHARGE_TYPE_LABELS: Readonly<Record<BuiltInChargeType, string>> = {
  weekly_rent: "Weekly rent",
  daily_rent: "Daily rent",
  part_week_rent: "Part-week rent",
  late_fee: "Late fee",
  damage: "Damage",
  excess: "Insurance excess",
  cleaning: "Cleaning",
  toll: "Toll",
};

/**
 * Each built-in type starts as taxable; the Operator changes any of them in
 * Settings, and the change applies to new lines only. To confirm with the
 * accountant (docs/legal-notes.md): damage, excess and tolls passed on.
 */
export const DEFAULT_GST_TREATMENT: GstTreatment = "taxable";

/** The built-in types the rent run charges. */
export const RENT_CHARGE_TYPES: ReadonlySet<BuiltInChargeType> = new Set([
  "weekly_rent",
  "daily_rent",
  "part_week_rent",
]);

/**
 * The GST in a line: one-eleventh of a taxable amount, to the nearest
 * cent, and only when the Operator is registered on the line's date.
 * Stored on the line once and never worked out again (rule 9).
 */
export function gstForLine(
  amountCents: number,
  treatment: GstTreatment,
  isRegisteredOnLineDate: boolean,
): number {
  return treatment === "taxable" && isRegisteredOnLineDate ? gstIncludedIn(amountCents) : 0;
}

/** Whether the Operator was GST-registered on a date (no date: never registered). */
export function isGstRegisteredOn(registeredFrom: string | null, isoDate: string): boolean {
  return registeredFrom !== null && registeredFrom <= isoDate;
}

export interface LedgerLineAmount {
  id: string;
  kind: LedgerLineKind;
  amountCents: number;
  /** The line a reversal undoes. */
  reversesId: string | null;
}

/** How one line moves the balance, in signed cents. */
function balanceEffect(
  line: LedgerLineAmount,
  linesById: ReadonlyMap<string, LedgerLineAmount>,
): number {
  if (line.kind !== "reversal") {
    return BALANCE_DIRECTION[line.kind] * line.amountCents;
  }
  const reversed = line.reversesId ? linesById.get(line.reversesId) : undefined;
  return reversed ? -balanceEffect(reversed, linesById) : 0;
}

/** What the Renter owes: the sum of every line (rule 11). Negative when in credit. */
export function ledgerBalanceCents(lines: readonly LedgerLineAmount[]): number {
  const linesById = new Map(lines.map((line) => [line.id, line]));
  return lines.reduce((total, line) => total + balanceEffect(line, linesById), 0);
}

/** Which total a kind of line counts in: charged (charges less credits) or paid (payments less refunds). */
const TOTAL_OF_KIND: Readonly<Record<Exclude<LedgerLineKind, "reversal">, "charged" | "paid">> = {
  charge: "charged",
  credit: "charged",
  payment: "paid",
  refund: "paid",
};

export interface LedgerTotals {
  /** Charges less credits (rent corrections included). */
  chargedCents: number;
  /** Payments less refunds. */
  paidCents: number;
  /** Charged less paid: what the Renter owes, negative when in credit. */
  balanceCents: number;
}

/**
 * Charged, paid and owing, added up from the lines (rule 11). A reversal
 * nets against the line it undoes, so a reversed charge is neither charged
 * nor owed. The balance is always the same as `ledgerBalanceCents`.
 */
export function ledgerTotals(lines: readonly LedgerLineAmount[]): LedgerTotals {
  const linesById = new Map(lines.map((line) => [line.id, line]));
  const totals = { chargedCents: 0, paidCents: 0 };
  for (const line of lines) {
    const counted = lineTotalsOf(line, linesById);
    totals.chargedCents += counted.chargedCents;
    totals.paidCents += counted.paidCents;
  }
  return { ...totals, balanceCents: totals.chargedCents - totals.paidCents };
}

/**
 * What one line adds to charged and to paid, by the kind of line it is (or,
 * for a reversal, undoes): a credit is less charged, a refund less paid.
 * `linesById` holds the rental's lines, so a reversal finds what it undoes.
 * Charged less paid is always how the line moves the balance.
 */
export function lineTotalsOf(
  line: LedgerLineAmount,
  linesById: ReadonlyMap<string, LedgerLineAmount>,
): Pick<LedgerTotals, "chargedCents" | "paidCents"> {
  const counted = line.kind === "reversal" ? linesById.get(line.reversesId ?? "") : line;
  if (!counted || counted.kind === "reversal") {
    return { chargedCents: 0, paidCents: 0 };
  }
  const effect = balanceEffect(line, linesById);
  return TOTAL_OF_KIND[counted.kind] === "charged"
    ? { chargedCents: effect, paidCents: 0 }
    : { chargedCents: 0, paidCents: -effect };
}

export interface StatementFigures<Line extends DatedLedgerLine> {
  /** The balance at the start of the first day. */
  openingCents: number;
  /** The lines in the range, oldest first, each with the balance after it. */
  lines: { line: Line; balanceAfterCents: number }[];
  closingCents: number;
}

/**
 * A statement for the days from `fromDate` to `toDate` (both included): the
 * balance before them, each line in them with the balance after it, and the
 * balance at the end. Every figure is added up from the lines (rule 11).
 */
export function statementFigures<Line extends DatedLedgerLine>(
  lines: readonly Line[],
  fromDate: string,
  toDate: string,
): StatementFigures<Line> {
  const linesById = new Map<string, LedgerLineAmount>(lines.map((line) => [line.id, line]));
  const oldestFirst = [...lines].sort((first, second) =>
    first.effectiveOn.localeCompare(second.effectiveOn),
  );
  const openingCents = oldestFirst
    .filter((line) => line.effectiveOn < fromDate)
    .reduce((total, line) => total + balanceEffect(line, linesById), 0);
  let running = openingCents;
  const inRange = oldestFirst
    .filter((line) => line.effectiveOn >= fromDate && line.effectiveOn <= toDate)
    .map((line) => {
      running += balanceEffect(line, linesById);
      return { line, balanceAfterCents: running };
    });
  return { openingCents, lines: inRange, closingCents: running };
}

/** The lines that can still be reversed: not a reversal, and not reversed already. */
export function reversibleLineIds(lines: readonly LedgerLineAmount[]): Set<string> {
  const reversed = new Set(lines.flatMap((line) => (line.reversesId ? [line.reversesId] : [])));
  return new Set(
    lines
      .filter((line) => line.kind !== "reversal" && !reversed.has(line.id))
      .map((line) => line.id),
  );
}

export interface DatedLedgerLine extends LedgerLineAmount {
  /** The day it counts from, "2026-11-03". */
  effectiveOn: string;
}

export interface OwingCharge {
  id: string;
  effectiveOn: string;
  owingCents: number;
}

/** An amount that is for particular charges, the first of them first. */
export interface ChargeShare {
  chargeIds: readonly string[];
  amountCents: number;
}

/**
 * Money that belongs to particular charges before anything else is counted:
 * a lowering line (a payment or a credit) and the charges it is for, share
 * by share, in order. What a share's charges can't take (they are already
 * paid) is counted like any other money.
 */
export interface DirectedMoney {
  /** The payment or credit line that carries the money. */
  lineId: string;
  shares: readonly ChargeShare[];
  /**
   * Money a person said was for these charges when they entered it. They
   * chose from what was owing once everything else paid in had been
   * counted, so it is counted after that money, in the order given: counted
   * first, it would take the room other money had already filled and push
   * that money onto a charge nobody chose.
   */
  isCountedLast?: boolean;
}

/**
 * Which charges are still owing, oldest first: everything paid or credited
 * pays off the oldest charges first, so each charge is paid or owing, and
 * owing has an age.
 */
export function owingCharges(lines: readonly DatedLedgerLine[]): OwingCharge[] {
  return owingChargesWith(lines, []);
}

/**
 * Money that is still to come for particular charges, so not late: what a
 * debit at the bank is taking for them (`onItsWay`), and what is booked for
 * a debit whose day has not passed (`booked`).
 */
export interface MoneyToCome {
  onItsWay: readonly ChargeShare[];
  booked: readonly ChargeShare[];
}

const NOTHING_TO_COME: MoneyToCome = { onItsWay: [], booked: [] };

/**
 * Takes up to `cents` off what is left on these charges, the first of them
 * first, and says how much was taken. `left` is the caller's own working
 * tally and is updated in place.
 */
function takeFromCharges(
  left: Map<string, number>,
  chargeIds: readonly string[],
  cents: number,
): number {
  let taken = 0;
  for (const chargeId of chargeIds) {
    const part = Math.min(left.get(chargeId) ?? 0, cents - taken);
    if (part > 0) {
      left.set(chargeId, (left.get(chargeId) ?? 0) - part);
      taken += part;
    }
  }
  return taken;
}

/**
 * The lines that count (a reversed line and its reversal cancel out), as
 * what raises the balance, oldest first, and what each lowering line brings.
 */
function raisingAndLowering(lines: readonly DatedLedgerLine[]): {
  raising: DatedLedgerLine[];
  lowering: Map<string, number>;
  left: Map<string, number>;
} {
  const reversed = new Set(lines.flatMap((line) => (line.reversesId ? [line.reversesId] : [])));
  const linesById = new Map(lines.map((line) => [line.id, line]));
  const standing = lines.filter((line) => line.kind !== "reversal" && !reversed.has(line.id));
  const raising = standing
    .filter((line) => balanceEffect(line, linesById) > 0)
    .sort((first, second) => first.effectiveOn.localeCompare(second.effectiveOn));
  const lowering = new Map(
    standing.flatMap((line): [string, number][] => {
      const effect = balanceEffect(line, linesById);
      return effect < 0 ? [[line.id, -effect]] : [];
    }),
  );
  const left = new Map(raising.map((line) => [line.id, balanceEffect(line, linesById)]));
  return { raising, lowering, left };
}

/**
 * Which charges are still owing, oldest first, when some money is known to
 * be for particular charges (`directed`: what a direct debit collected for
 * the charges it named): that money pays its own charges first, and
 * everything else paid or credited pays off the oldest charges first.
 */
export function owingChargesWith(
  lines: readonly DatedLedgerLine[],
  directed: readonly DirectedMoney[],
): OwingCharge[] {
  return owingChargesBeyond(lines, directed, NOTHING_TO_COME);
}

/**
 * Counts one line's money against the charges it is for, share by share,
 * and says how much of it they could not take.
 */
function leftAfterShares(
  left: Map<string, number>,
  shares: readonly ChargeShare[],
  cents: number,
): number {
  let budget = cents;
  for (const share of shares) {
    budget -= takeFromCharges(left, share.chargeIds, Math.min(share.amountCents, budget));
  }
  return budget;
}

/** Pays the charges off with this money, the oldest first. */
function payOldestFirst(
  left: Map<string, number>,
  raising: readonly DatedLedgerLine[],
  cents: number,
): void {
  let pool = cents;
  for (const line of raising) {
    pool -= takeFromCharges(left, [line.id], pool);
  }
}

/**
 * Which charges have money owing that nothing still to come covers, oldest
 * first. `owingChargesWith`, less the money to come: what is on its way is
 * set aside for its own charges before the oldest-first money is counted,
 * because that is the order it will stand in once the debit clears (so
 * money paid by hand meanwhile reaches the charges it would reach then);
 * what is booked is taken off last, because the debit run sizes a later
 * debit by what is owing on its charge after everything paid by hand.
 * Money to come never covers more than is owing on its own charges.
 *
 * Money counted last (`isCountedLast`) comes after the oldest-first money,
 * one line at a time: its own charges first, then what they could not take
 * pays the oldest charge, before the next such line is counted.
 */
export function owingChargesBeyond(
  lines: readonly DatedLedgerLine[],
  directed: readonly DirectedMoney[],
  toCome: MoneyToCome,
): OwingCharge[] {
  const { raising, lowering, left } = raisingAndLowering(lines);
  const countedLast = directed.filter((money) => money.isCountedLast === true);
  const heldBack = new Map(
    countedLast.map((money) => [money.lineId, lowering.get(money.lineId) ?? 0]),
  );
  for (const lineId of heldBack.keys()) {
    lowering.delete(lineId);
  }
  for (const money of directed.filter((each) => each.isCountedLast !== true)) {
    // What its own charges could not take pays the oldest charges, below.
    const budget = lowering.get(money.lineId) ?? 0;
    lowering.set(money.lineId, leftAfterShares(left, money.shares, budget));
  }
  for (const share of toCome.onItsWay) {
    takeFromCharges(left, share.chargeIds, share.amountCents);
  }
  const pool = [...lowering.values()].reduce((total, cents) => total + cents, 0);
  payOldestFirst(left, raising, pool);
  for (const money of countedLast) {
    const budget = heldBack.get(money.lineId) ?? 0;
    // Nothing is left of the line for a second entry that names it.
    heldBack.set(money.lineId, 0);
    payOldestFirst(left, raising, leftAfterShares(left, money.shares, budget));
  }
  for (const share of toCome.booked) {
    takeFromCharges(left, share.chargeIds, share.amountCents);
  }
  return raising.flatMap((line) => {
    const owingCents = left.get(line.id) ?? 0;
    return owingCents > 0 ? [{ id: line.id, effectiveOn: line.effectiveOn, owingCents }] : [];
  });
}

export const DAYS_PER_WEEK = 7;

/**
 * A weekly rate as seven daily shares that add back to it exactly: the
 * odd cents go to the first days. $350.00 is seven $50.00 days; $350.05
 * gives the first five days a cent more.
 */
export function dailyShares(weeklyRateCents: number): number[] {
  const base = Math.floor(weeklyRateCents / DAYS_PER_WEEK);
  const left = weeklyRateCents - base * DAYS_PER_WEEK;
  return Array.from({ length: DAYS_PER_WEEK }, (_, day) => base + (day < left ? 1 : 0));
}
