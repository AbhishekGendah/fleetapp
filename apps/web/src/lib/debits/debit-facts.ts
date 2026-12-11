import {
  owingChargesWith,
  type ChargeShare,
  type DatedLedgerLine,
  type DirectedMoney,
  type OwingCharge,
  type PaymentStatus,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { debitItems, ledgerLines, paymentLedgerLines, payments } from "@fleetapp/db/schema";
import { and, asc, eq, gt, inArray, type SQL } from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";

/**
 * What a rental's direct debits have done to its charges, read in one place
 * (docs/plans/overdue-and-direct-debits.md): the debit run sizes its debits
 * from it and Overdue ages what is unpaid from it, so the two always agree
 * on which charge is the unpaid one.
 */

/** Which rentals to read: these, or every rental of the business. */
export type RentalScope = readonly string[] | "every_rental";

/** The scope as a condition on a table's own rental column. */
export function inRentalScope(rentalId: PgColumn, scope: RentalScope): SQL | undefined {
  return scope === "every_rental" ? undefined : inArray(rentalId, [...scope]);
}

/** One of a rental's ledger lines, as its debits read it. */
export interface DebitLedgerLine extends DatedLedgerLine {
  periodStartsAt: Date | null;
  isCorrection: boolean;
}

/** One part of a debit: the charge it is recorded against, what was asked for it, and what came of the debit. */
export interface DebitPartRow {
  ledgerLineId: string;
  amountCents: number;
  /** The debit's state; none for a part left out of its debit (nothing was asked). */
  status: PaymentStatus | null;
}

/** One part of a debit that cleared: the payment line its money came in on, and the charge it was for. */
interface ClearedPart {
  paymentLineId: string;
  chargeId: string;
  amountCents: number;
}

/** A dispute the business won: the line that gave the money back, and the line that had taken it. */
interface WonDispute {
  wonLineId: string;
  lostLineId: string;
}

export interface RentalDebitFacts {
  /** The rental's lines, oldest first. */
  lines: DebitLedgerLine[];
  parts: DebitPartRow[];
  clearedParts: ClearedPart[];
  wonDisputes: WonDispute[];
}

/** A rental nothing was ever charged on. */
const NO_FACTS: RentalDebitFacts = { lines: [], parts: [], clearedParts: [], wonDisputes: [] };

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
      ledgerLineId: debitItems.ledgerLineId,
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
 * The rentals' disputes that were lost and then won, each line that gave
 * the money back with the line that had taken it away (the same debit and
 * the same dispute at Stripe).
 */
function selectWonDisputes(tx: AnyTransaction, operatorId: string, scope: RentalScope) {
  const lost = alias(paymentLedgerLines, "lost");
  return tx
    .select({
      rentalId: paymentLedgerLines.rentalId,
      wonLineId: paymentLedgerLines.ledgerLineId,
      lostLineId: lost.ledgerLineId,
    })
    .from(paymentLedgerLines)
    .innerJoin(
      lost,
      and(
        eq(lost.operatorId, paymentLedgerLines.operatorId),
        eq(lost.paymentId, paymentLedgerLines.paymentId),
        eq(lost.stripeObjectId, paymentLedgerLines.stripeObjectId),
        eq(lost.reason, "dispute_lost"),
      ),
    )
    .where(
      and(
        eq(paymentLedgerLines.operatorId, operatorId),
        inRentalScope(paymentLedgerLines.rentalId, scope),
        eq(paymentLedgerLines.reason, "dispute_won"),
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
 * What the debits of each rental in scope have done, in four reads however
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
  const lines = byRental(await selectLines(tx, operatorId, scope));
  const parts = byRental(await selectDebitParts(tx, operatorId, scope));
  const clearedParts = byRental(await selectClearedParts(tx, operatorId, scope));
  const wonDisputes = byRental(await selectWonDisputes(tx, operatorId, scope));
  return new Map(
    [...lines].map(([rentalId, rentalLines]): [string, RentalDebitFacts] => [
      rentalId,
      {
        lines: rentalLines,
        parts: parts.get(rentalId) ?? [],
        clearedParts: clearedParts.get(rentalId) ?? [],
        wonDisputes: wonDisputes.get(rentalId) ?? [],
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

/** The shares of each payment line, in the order the payment lines first appear. */
function sharesByPaymentLine(
  facts: RentalDebitFacts,
  chargeIdsOf: (chargeId: string) => string[],
): DirectedMoney[] {
  const position = new Map(facts.lines.map((line, index) => [line.id, index]));
  const partsByLine = new Map<string, ClearedPart[]>();
  for (const part of facts.clearedParts) {
    partsByLine.set(part.paymentLineId, [...(partsByLine.get(part.paymentLineId) ?? []), part]);
  }
  return [...partsByLine].map(([lineId, parts]) => ({
    lineId,
    shares: [...parts]
      .sort(
        (first, second) =>
          (position.get(first.chargeId) ?? 0) - (position.get(second.chargeId) ?? 0),
      )
      .map((part) => ({ chargeIds: chargeIdsOf(part.chargeId), amountCents: part.amountCents })),
  }));
}

/**
 * The money that is for particular charges, not for the oldest one: what a
 * cleared debit collected (for the charges it named, oldest first), a rent
 * week's own corrections downward (for that week), and what a won dispute
 * gave back (for the line that had taken it away, so it never reads as
 * paying off an older charge). Everything else, money paid by hand and
 * other credits, pays the oldest charges first.
 */
export function directedMoneyOf(facts: RentalDebitFacts): DirectedMoney[] {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  const amountOf = new Map(facts.lines.map((line) => [line.id, line.amountCents]));
  const givenBack = facts.wonDisputes.map((dispute) => ({
    lineId: dispute.wonLineId,
    shares: [
      { chargeIds: [dispute.lostLineId], amountCents: amountOf.get(dispute.wonLineId) ?? 0 },
    ],
  }));
  const weekCredits = facts.lines
    .filter((line) => line.kind === "credit" && line.periodStartsAt !== null)
    .map((line) => ({
      lineId: line.id,
      shares: [{ chargeIds: chargeIdsOf(line.id), amountCents: line.amountCents }],
    }));
  return [...weekCredits, ...sharesByPaymentLine(facts, chargeIdsOf), ...givenBack];
}

/**
 * What is owing on each charge, oldest first: money a debit collected
 * counts against the charges that debit named (so the rest of a split, or a
 * charge waiting for its debit, is never read as paid by another debit's
 * money); money paid by hand and other credits pay the oldest charges
 * first, as on a statement.
 */
export function owingByCharge(facts: RentalDebitFacts): OwingCharge[] {
  return owingChargesWith(facts.lines, directedMoneyOf(facts));
}

/** The oldest day still owing on any of these rentals, each by its own lines; none when all are paid. */
export function oldestOwingOnOf(facts: Iterable<RentalDebitFacts>): string | null {
  const oldestOfEach = [...facts].flatMap((rental) => owingByCharge(rental).slice(0, 1));
  return oldestOfEach.map((charge) => charge.effectiveOn).sort()[0] ?? null;
}

/** What the debits still on their way are taking for each charge, by ledger line. */
export function pendingCentsByCharge(parts: readonly DebitPartRow[]): Map<string, number> {
  const pending = new Map<string, number>();
  for (const part of parts) {
    if (part.status === "pending") {
      pending.set(part.ledgerLineId, (pending.get(part.ledgerLineId) ?? 0) + part.amountCents);
    }
  }
  return pending;
}

/**
 * How many parts of each charge are dealt with: in a debit, or left out of
 * one for good (nothing was left to take for it).
 */
export function partsDealtWithOf(parts: readonly DebitPartRow[]): Map<string, number> {
  const dealtWith = new Map<string, number>();
  for (const part of parts) {
    dealtWith.set(part.ledgerLineId, (dealtWith.get(part.ledgerLineId) ?? 0) + 1);
  }
  return dealtWith;
}

/** What is on its way for each charge, as money not due yet for the lines the charge stands for. */
export function onItsWayShares(facts: RentalDebitFacts): ChargeShare[] {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  return [...pendingCentsByCharge(facts.parts)].map(([lineId, amountCents]) => ({
    chargeIds: chargeIdsOf(lineId),
    amountCents,
  }));
}

/** The charges a debit failed for: each with the lines it stands for. */
export function failedChargeIdsOf(facts: RentalDebitFacts): Set<string> {
  const chargeIdsOf = chargeGroupsOf(facts.lines);
  return new Set(
    facts.parts
      .filter((part) => part.status === "failed")
      .flatMap((part) => chargeIdsOf(part.ledgerLineId)),
  );
}
