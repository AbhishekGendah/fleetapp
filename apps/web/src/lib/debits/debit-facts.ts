import {
  owingChargesWith,
  type ChargeShare,
  type DatedLedgerLine,
  type DirectedMoney,
  type OwingCharge,
  type PaymentStatus,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import {
  debitItems,
  handPaymentNamedLines,
  ledgerLines,
  paymentLedgerLines,
  payments,
} from "@fleetapp/db/schema";
import { and, asc, eq, gt, inArray, type SQL } from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";

import { lineOrderOf } from "./line-order";
import { handDirectedMoneyOf } from "./named-by-hand";
import { standingDisputesOf } from "./standing-disputes";

/**
 * What a rental's direct debits have done to its charges, read in one place
 * (docs/plans/overdue-and-direct-debits.md): the debit run sizes its debits
 * from it and Overdue ages what is unpaid from it, so the two agree on
 * which charge is the unpaid one. The one difference is deliberate: after a
 * lost dispute Overdue reads the disputed charge as owing again
 * (`standingDirectedMoneyOf`), and the debit run does not debit it again.
 * Where the two then differ on any other charge, a debit takes the lesser
 * (`chargeRoomOf`): never more for a charge than the business is shown.
 */

/** Which rentals to read: these, or every rental of the business. */
export type RentalScope = readonly string[] | "every_rental";

/**
 * Past this many rentals the whole business is read instead: each rental
 * named is one more value sent with every read, and an export of every
 * Renter names every rental.
 */
export const MOST_RENTALS_READ_BY_ID = 1000;

/** The scope that reads these rentals: by name, or the whole business when they are very many. */
export function rentalScopeOf(rentalIds: readonly string[]): RentalScope {
  return rentalIds.length > MOST_RENTALS_READ_BY_ID ? "every_rental" : rentalIds;
}

/** The scope as a condition on a table's own rental column. */
export function inRentalScope(rentalId: PgColumn, scope: RentalScope): SQL | undefined {
  return scope === "every_rental" ? undefined : inArray(rentalId, [...scope]);
}

/** One of a rental's ledger lines, as its debits read it. */
export interface DebitLedgerLine extends DatedLedgerLine {
  periodStartsAt: Date | null;
  isCorrection: boolean;
}

/**
 * One try at a part of a debit: the charge it is recorded against, which
 * part of the charge and which try at it, what was asked for it, and what
 * came of the debit. A part tried again has one row for each try
 * (docs/plans/phase-4-slice-6.md, step 6a).
 */
export interface DebitPartRow {
  /** The debit it is part of; none for a part left out of its debit. */
  paymentId: string | null;
  ledgerLineId: string;
  /** Which part of the charge: 1 for rent and a whole charge, 1 to N for a split. */
  instalment: number;
  /** Which try at the part: 1 for its first. */
  tryNumber: number;
  amountCents: number;
  /** The debit's state; none for a part left out of its debit (nothing was asked). */
  status: PaymentStatus | null;
}

/** One part of a debit that cleared: the payment line its money came in on, and the charge it was for. */
interface ClearedPart {
  paymentId: string;
  paymentLineId: string;
  chargeId: string;
  amountCents: number;
}

/**
 * A dispute over a debit: the line that took the money back, the payment
 * line the debit's money had come in on, and the line that gave the money
 * back if the business won.
 */
interface Dispute {
  lostLineId: string;
  paymentLineId: string | null;
  wonLineId: string | null;
}

/** A line a payment entered by hand said it was for, and how much of the payment was counted against it when it was saved. */
interface NamedByHand {
  paymentLineId: string;
  namedLineId: string;
  amountCents: number;
}

export interface RentalDebitFacts {
  /** The rental's lines, oldest first. */
  lines: DebitLedgerLine[];
  parts: DebitPartRow[];
  clearedParts: ClearedPart[];
  disputes: Dispute[];
  namedByHand: NamedByHand[];
}

/** A rental nothing was ever charged on. */
const NO_FACTS: RentalDebitFacts = {
  lines: [],
  parts: [],
  clearedParts: [],
  disputes: [],
  namedByHand: [],
};

/**
 * The lines, oldest first: by the day each counts from, then in the order
 * they were added, so charges of the same day are always paid off in the
 * same order.
 */
function selectLines(tx: AnyTransaction, operatorId: string, scope: RentalScope) {
  return tx
    .select({
      rentalId: ledgerLines.rentalId,
      id: ledgerLines.id,
      kind: ledgerLines.kind,
      amountCents: ledgerLines.amountCents,
      reversesId: ledgerLines.reversesId,
      effectiveOn: ledgerLines.effectiveOn,
      periodStartsAt: ledgerLines.periodStartsAt,
      isCorrection: ledgerLines.isCorrection,
    })
    .from(ledgerLines)
    .where(and(eq(ledgerLines.operatorId, operatorId), inRentalScope(ledgerLines.rentalId, scope)))
    .orderBy(asc(ledgerLines.effectiveOn), asc(ledgerLines.createdAt), asc(ledgerLines.id));
}

/** Every part of the rentals' debits, with its debit's state (none for a part left out). */
export async function selectDebitParts(
  tx: AnyTransaction,
  operatorId: string,
  scope: RentalScope,
): Promise<(DebitPartRow & { rentalId: string })[]> {
  return tx
    .select({
      rentalId: debitItems.rentalId,
      paymentId: debitItems.paymentId,
      ledgerLineId: debitItems.ledgerLineId,
      instalment: debitItems.instalment,
      tryNumber: debitItems.tryNumber,
      amountCents: debitItems.amountCents,
      status: payments.status,
    })
    .from(debitItems)
    .leftJoin(
      payments,
      and(eq(payments.id, debitItems.paymentId), eq(payments.operatorId, debitItems.operatorId)),
    )
    .where(and(eq(debitItems.operatorId, operatorId), inRentalScope(debitItems.rentalId, scope)));
}

/** The parts of the rentals' debits that cleared, each with the payment line the money came in on. */
function selectClearedParts(tx: AnyTransaction, operatorId: string, scope: RentalScope) {
  return tx
    .select({
      rentalId: paymentLedgerLines.rentalId,
      paymentId: paymentLedgerLines.paymentId,
      paymentLineId: paymentLedgerLines.ledgerLineId,
      chargeId: debitItems.ledgerLineId,
      amountCents: debitItems.amountCents,
    })
    .from(paymentLedgerLines)
    .innerJoin(
      debitItems,
      and(
        eq(debitItems.paymentId, paymentLedgerLines.paymentId),
        eq(debitItems.operatorId, paymentLedgerLines.operatorId),
      ),
    )
    .where(
      and(
        eq(paymentLedgerLines.operatorId, operatorId),
        inRentalScope(paymentLedgerLines.rentalId, scope),
        eq(paymentLedgerLines.reason, "settled"),
        gt(debitItems.amountCents, 0),
      ),
    );
}

/**
 * The rentals' disputes: each line that took a debit's money back, with the
 * payment line that money had come in on and, if the business then won, the
 * line that gave it back (the same debit and the same dispute at Stripe).
 */
function selectDisputes(tx: AnyTransaction, operatorId: string, scope: RentalScope) {
  const settled = alias(paymentLedgerLines, "settled");
  const won = alias(paymentLedgerLines, "won");
  return tx
    .select({
      rentalId: paymentLedgerLines.rentalId,
      lostLineId: paymentLedgerLines.ledgerLineId,
      paymentLineId: settled.ledgerLineId,
      wonLineId: won.ledgerLineId,
    })
    .from(paymentLedgerLines)
    .leftJoin(
      settled,
      and(
        eq(settled.operatorId, paymentLedgerLines.operatorId),
        eq(settled.paymentId, paymentLedgerLines.paymentId),
        eq(settled.reason, "settled"),
      ),
    )
    .leftJoin(
      won,
      and(
        eq(won.operatorId, paymentLedgerLines.operatorId),
        eq(won.paymentId, paymentLedgerLines.paymentId),
        eq(won.stripeObjectId, paymentLedgerLines.stripeObjectId),
        eq(won.reason, "dispute_won"),
      ),
    )
    .where(
      and(
        eq(paymentLedgerLines.operatorId, operatorId),
        inRentalScope(paymentLedgerLines.rentalId, scope),
        eq(paymentLedgerLines.reason, "dispute_lost"),
      ),
    );
}

/** What the rentals' hand payments said they were for: one row per line paid, with how much. */
function selectNamedByHand(tx: AnyTransaction, operatorId: string, scope: RentalScope) {
  return tx
    .select({
      rentalId: handPaymentNamedLines.rentalId,
      paymentLineId: handPaymentNamedLines.paymentLineId,
      namedLineId: handPaymentNamedLines.namedLineId,
      amountCents: handPaymentNamedLines.amountCents,
    })
    .from(handPaymentNamedLines)
    .where(
      and(
        eq(handPaymentNamedLines.operatorId, operatorId),
        inRentalScope(handPaymentNamedLines.rentalId, scope),
      ),
    );
}

/** Rows that each name their rental, as one list per rental (in the rows' own order). */
export function byRental<Row extends { rentalId: string }>(
  rows: readonly Row[],
): Map<string, Omit<Row, "rentalId">[]> {
  const grouped = new Map<string, Omit<Row, "rentalId">[]>();
  for (const { rentalId, ...row } of rows) {
    // Added to in place: copying the list for every row grows with the square of the rows.
    const ofRental = grouped.get(rentalId);
    if (ofRental) {
      ofRental.push(row);
    } else {
      grouped.set(rentalId, [row]);
    }
  }
  return grouped;
}

/**
 * What the debits of each rental in scope have done, in five reads however
 * many rentals there are, inside the caller's tenant context (rules 1 and
 * 2). A rental with no lines at all is left out.
 */
export async function selectDebitFacts(
  tx: AnyTransaction,
  operatorId: string,
  scope: RentalScope,
): Promise<Map<string, RentalDebitFacts>> {
  if (scope !== "every_rental" && scope.length === 0) {
    return new Map();
  }
  // These reads are separate statements, so a debit can settle between two of them. The lines
  // are read first on purpose: money that came in after them is then still "on its way" for
  // this one answer (`onItsWayShares`), never both paid and on its way, or neither. A hand
  // payment entered after them brings no money yet, so what it named directs nothing.
  const lines = byRental(await selectLines(tx, operatorId, scope));
  const parts = byRental(await selectDebitParts(tx, operatorId, scope));
  const clearedParts = byRental(await selectClearedParts(tx, operatorId, scope));
  const disputes = byRental(await selectDisputes(tx, operatorId, scope));
  const namedByHand = byRental(await selectNamedByHand(tx, operatorId, scope));
  return new Map(
    [...lines].map(([rentalId, rentalLines]): [string, RentalDebitFacts] => [
      rentalId,
      {
        lines: rentalLines,
        parts: parts.get(rentalId) ?? [],
        clearedParts: clearedParts.get(rentalId) ?? [],
        disputes: disputes.get(rentalId) ?? [],
        namedByHand: namedByHand.get(rentalId) ?? [],
      },
    ]),
  );
}

/** One rental's facts, read under the lock its caller holds. */
export async function selectRentalDebitFacts(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<RentalDebitFacts> {
  return (await selectDebitFacts(tx, operatorId, [rentalId])).get(rentalId) ?? NO_FACTS;
}

/**
 * The lines a part's charge stands for, for every charge of a rental: a
 * rent week's charge with every correction of that week, or the one-off
 * charge alone.
 */
export function chargeGroupsOf(lines: readonly DebitLedgerLine[]): (chargeId: string) => string[] {
  const weekOf = new Map<string, number>();
  const idsOfWeek = new Map<number, string[]>();
  for (const line of lines) {
    const weekStartsAt = line.periodStartsAt?.getTime();
    if (weekStartsAt !== undefined) {
      weekOf.set(line.id, weekStartsAt);
      idsOfWeek.set(weekStartsAt, [...(idsOfWeek.get(weekStartsAt) ?? []), line.id]);
    }
  }
  return (chargeId) => {
    const weekStartsAt = weekOf.get(chargeId);
    return weekStartsAt === undefined ? [chargeId] : (idsOfWeek.get(weekStartsAt) ?? [chargeId]);
  };
}

/**
 * The shares of each payment line: the payment lines in the lines' own
 * order (`lineOrderOf`), each one's charges oldest first.
 */
function sharesByPaymentLine(
  facts: RentalDebitFacts,
  chargeIdsOf: (chargeId: string) => string[],
): DirectedMoney[] {
  const inOrder = lineOrderOf(facts.lines);
  const partsByLine = new Map<string, ClearedPart[]>();
  for (const part of facts.clearedParts) {
    partsByLine.set(part.paymentLineId, [...(partsByLine.get(part.paymentLineId) ?? []), part]);
  }
  return [...partsByLine]
    .sort(([firstLineId], [secondLineId]) => inOrder(firstLineId, secondLineId))
    .map(([lineId, parts]) => ({
      lineId,
      shares: [...parts]
        .sort((first, second) => inOrder(first.chargeId, second.chargeId))
        .map((part) => ({ chargeIds: chargeIdsOf(part.chargeId), amountCents: part.amountCents })),
    }));
}

/**
 * The money that is for particular charges, not for the oldest one: what a
 * cleared debit collected (for the charges it named, oldest first), a rent
 * week's own corrections downward (for that week), and what a won dispute
 * gave back (for the line that had taken it away, so it never reads as
 * paying off an older charge), and a payment entered by hand that said
 * what it was for (for each line it named, the amount kept with it when it
 * was saved: `handDirectedMoneyOf`). Everything else, hand money that
 * named nothing and other credits, pays the oldest charges first.
 */
export function directedMoneyOf(facts: RentalDebitFacts): DirectedMoney[] {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  const amountOf = new Map(facts.lines.map((line) => [line.id, line.amountCents]));
  const inOrder = lineOrderOf(facts.lines);
  const givenBack = facts.disputes
    .flatMap(({ wonLineId, lostLineId }) =>
      wonLineId === null
        ? []
        : [
            {
              lineId: wonLineId,
              shares: [{ chargeIds: [lostLineId], amountCents: amountOf.get(wonLineId) ?? 0 }],
            },
          ],
    )
    .sort((first, second) => inOrder(first.lineId, second.lineId));
  const weekCredits = facts.lines
    .filter((line) => line.kind === "credit" && line.periodStartsAt !== null)
    .map((line) => ({
      lineId: line.id,
      shares: [{ chargeIds: chargeIdsOf(line.id), amountCents: line.amountCents }],
    }));
  return [
    ...weekCredits,
    ...sharesByPaymentLine(facts, chargeIdsOf),
    ...givenBack,
    ...handDirectedMoneyOf(facts, chargeIdsOf),
  ];
}

/**
 * What is owing on each charge, oldest first: money a debit collected
 * counts against the charges that debit named (so the rest of a split, or a
 * charge waiting for its debit, is never read as paid by another debit's
 * money); hand money pays the lines it named; hand money that named
 * nothing and other credits pay the oldest charges first, as on a statement.
 */
export function owingByCharge(facts: RentalDebitFacts): OwingCharge[] {
  return owingChargesWith(facts.lines, directedMoneyOf(facts));
}

/** What a debit may still take for a charge (with the lines it stands for), and what is on its way for it. */
export interface ChargeRoom {
  owingCents: number;
  pendingCents: number;
}

/** What a reading says is owing on a charge, with the lines it stands for. */
function owingOfChargeIn(
  owing: readonly OwingCharge[],
  chargeIdsOf: (chargeId: string) => string[],
): (ledgerLineId: string) => number {
  const owingById = new Map(owing.map((line) => [line.id, line.owingCents]));
  return (ledgerLineId) =>
    chargeIdsOf(ledgerLineId).reduce((total, lineId) => total + (owingById.get(lineId) ?? 0), 0);
}

/**
 * The room for a debit on each charge of a rental: a debit takes no more
 * for a charge than is owing on it beyond what is already on its way.
 * Overdue reads the same, so it never counts on a booked debit for more
 * than the run will take.
 *
 * What is owing on a charge is the lesser of two readings: the debit run's
 * own (`owingByCharge`) and the business's standing (the "Record a payment"
 * list, Overdue). With no debit taken back by the bank the two are the same
 * sums. After one they can differ: the run's reading keeps a taken-back
 * charge from being debited again, and the standing one keeps any other
 * charge from being debited for more than the business is shown as owing
 * on it (docs/plans/hand-payment-names-its-charge.md, "The debit run takes
 * no more than the list shows"; approved 13 Dec 2026). So the standing
 * reading can only make what may be taken for a charge smaller than the
 * run's own reading would, never larger. (A smaller part can still fit
 * under the whole-rental cap on a night the larger one would have waited.)
 */
export function chargeRoomOf(facts: RentalDebitFacts): (ledgerLineId: string) => ChargeRoom {
  const pendingByCharge = pendingCentsByCharge(facts.parts);
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  const runOwingOf = owingOfChargeIn(owingByCharge(facts), chargeIdsOf);
  const shownOwingOf =
    standingDisputesOf(facts).length === 0
      ? runOwingOf
      : owingOfChargeIn(owingChargesWith(facts.lines, standingDirectedMoneyOf(facts)), chargeIdsOf);
  // On its way for the charge with the lines it stands for, as what is owing is: a part
  // recorded against any of them is money coming for all of them.
  const pendingOf = (ledgerLineId: string): number =>
    chargeIdsOf(ledgerLineId).reduce(
      (total, lineId) => total + (pendingByCharge.get(lineId) ?? 0),
      0,
    );
  return (ledgerLineId) => ({
    owingCents: Math.min(runOwingOf(ledgerLineId), shownOwingOf(ledgerLineId)),
    pendingCents: pendingOf(ledgerLineId),
  });
}

/**
 * The directed money as the business stands, for Overdue and "Owing since":
 * as `directedMoneyOf`, but a debit the bank took back in a dispute (not
 * won since) no longer pays its charges. Its money counts against the line
 * that took it back first, so the charges it had paid are owing again from
 * their own dates, not from the day the bank took the money. The debit run
 * keeps `directedMoneyOf` for the charge itself, so it is not debited
 * again, and takes the lesser of the two for every charge (`chargeRoomOf`).
 */
export function standingDirectedMoneyOf(facts: RentalDebitFacts): DirectedMoney[] {
  const amountOf = new Map(facts.lines.map((line) => [line.id, line.amountCents]));
  const takenBackFrom = new Map<string, ChargeShare[]>();
  const inOrder = lineOrderOf(facts.lines);
  const standing = [...standingDisputesOf(facts)].sort((first, second) =>
    inOrder(first.lostLineId, second.lostLineId),
  );
  for (const { paymentLineId, lostLineId } of standing) {
    takenBackFrom.set(paymentLineId, [
      ...(takenBackFrom.get(paymentLineId) ?? []),
      { chargeIds: [lostLineId], amountCents: amountOf.get(lostLineId) ?? 0 },
    ]);
  }
  return directedMoneyOf(facts).map((money) => ({
    ...money,
    shares: [...(takenBackFrom.get(money.lineId) ?? []), ...money.shares],
  }));
}

/** The oldest day still owing on any of these rentals, each by its own lines; none when all are paid. */
export function oldestOwingOnOf(facts: Iterable<RentalDebitFacts>): string | null {
  const oldestOfEach = [...facts].flatMap((rental) =>
    owingChargesWith(rental.lines, standingDirectedMoneyOf(rental)).slice(0, 1),
  );
  return oldestOfEach.map((charge) => charge.effectiveOn).sort()[0] ?? null;
}

/** What these parts ask for each charge, by ledger line. */
function centsByCharge(parts: readonly DebitPartRow[]): Map<string, number> {
  const cents = new Map<string, number>();
  for (const part of parts) {
    cents.set(part.ledgerLineId, (cents.get(part.ledgerLineId) ?? 0) + part.amountCents);
  }
  return cents;
}

/** What the debits still on their way are taking for each charge, by ledger line. */
export function pendingCentsByCharge(parts: readonly DebitPartRow[]): Map<string, number> {
  return centsByCharge(parts.filter((part) => part.status === "pending"));
}

/**
 * How many parts of each charge are dealt with: in a debit, or left out of
 * one for good (nothing was left to take for it). Parts, not rows: a part
 * tried again is still one part.
 */
export function partsDealtWithOf(parts: readonly DebitPartRow[]): Map<string, number> {
  const instalmentsOf = new Map<string, Set<number>>();
  for (const part of parts) {
    const instalments = instalmentsOf.get(part.ledgerLineId) ?? new Set<number>();
    instalmentsOf.set(part.ledgerLineId, instalments.add(part.instalment));
  }
  return new Map([...instalmentsOf].map(([lineId, instalments]) => [lineId, instalments.size]));
}

/** Each part's latest try: the one that says how the part stands now. */
export function latestTries(parts: readonly DebitPartRow[]): DebitPartRow[] {
  const latest = new Map<string, DebitPartRow>();
  for (const part of parts) {
    const key = `${part.ledgerLineId}:${part.instalment}`;
    const known = latest.get(key);
    if (!known || part.tryNumber > known.tryNumber) {
      latest.set(key, part);
    }
  }
  return [...latest.values()];
}

/**
 * What is on its way for each charge, as money not due yet for the lines
 * the charge stands for: the parts of debits still at the bank, and of any
 * debit that cleared after these lines were read (its payment line is not
 * among them). The reads are separate statements with no lock, so without
 * the second a debit settling between them would be neither paid nor on
 * its way, and its charge would show as overdue for that one answer.
 */
export function onItsWayShares(facts: RentalDebitFacts): ChargeShare[] {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  const heldLineIds = new Set(facts.lines.map((line) => line.id));
  const clearedSince = new Set(
    facts.clearedParts
      .filter((part) => !heldLineIds.has(part.paymentLineId))
      .map((part) => part.paymentId),
  );
  const onItsWay = facts.parts.filter(
    (part) =>
      part.status === "pending" || (part.paymentId !== null && clearedSince.has(part.paymentId)),
  );
  return [...centsByCharge(onItsWay)].map(([lineId, amountCents]) => ({
    chargeIds: chargeIdsOf(lineId),
    amountCents,
  }));
}

/**
 * The charges a debit failed for: each with the lines it stands for. Read
 * from each part's latest try, so a part whose second try is on its way or
 * cleared no longer reads as failed.
 */
export function failedChargeIdsOf(facts: RentalDebitFacts): Set<string> {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  return new Set(
    latestTries(facts.parts)
      .filter((part) => part.status === "failed")
      .flatMap((part) => chargeIdsOf(part.ledgerLineId)),
  );
}

/**
 * Whether a failed debit still has something to ask its Renter for: a part
 * whose latest try is this debit, with money still owing on its charge. So
 * a debit tried again since, or whose charges were paid another way, has
 * not. A debit with no parts recorded says nothing either way, so it stands.
 */
export function hasFailedDebitStillOwing(facts: RentalDebitFacts, paymentId: string): boolean {
  if (!facts.parts.some((part) => part.paymentId === paymentId)) {
    return true;
  }
  const roomOf = chargeRoomOf(facts);
  return latestTries(facts.parts).some(
    (part) => part.paymentId === paymentId && roomOf(part.ledgerLineId).owingCents > 0,
  );
}
