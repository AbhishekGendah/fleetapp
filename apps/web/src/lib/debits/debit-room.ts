import {
  debitPartOutcomes,
  ledgerBalanceCents,
  owingChargesWith,
  type DatedLedgerLine,
  type DebitPartOutcome,
  type DirectedMoney,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { debitItems, ledgerLines, paymentLedgerLines, payments } from "@fleetapp/db/schema";
import { and, asc, eq, gt, sum } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { pendingDebitCents } from "./debit-queries";

/** One of a rental's ledger lines, as its debits read it. */
export interface DebitLedgerLine extends DatedLedgerLine {
  periodStartsAt: Date | null;
  isCorrection: boolean;
}

/** One part a debit might take: the charge it is recorded against and what was planned for it. */
export interface DebitPart {
  ledgerLineId: string;
  /** 1 for rent and a whole charge; 1 to N for a split's instalments. */
  instalment: number;
  /** The week's rent, the charge, or a split's share. */
  plannedCents: number;
}

/**
 * What a rental's debits can still take, charge by charge, read once under
 * the rental's lock (docs/plans/money-fixes-before-slice-6.md, part 1).
 */
export interface DebitRoom {
  /** The rental's lines, oldest first. */
  lines: readonly DebitLedgerLine[];
  /** What would come of each of these parts in one debit made now, in their order. */
  outcomes(parts: readonly Omit<DebitPart, "instalment">[]): DebitPartOutcome[];
  /**
   * Whether everything on its way is still owing: for each of these
   * charges, and for the rental as a whole. False once a charge a debit on
   * its way names was reversed or paid another way.
   */
  isOnItsWayStillOwing(ledgerLineIds: readonly string[]): boolean;
}

/**
 * The rental's lines, oldest first: by the day each counts from, then in
 * the order they were added, so charges of the same day are always paid off
 * in the same order.
 */
async function ledgerLinesOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<DebitLedgerLine[]> {
  return tx
    .select({
      id: ledgerLines.id,
      kind: ledgerLines.kind,
      amountCents: ledgerLines.amountCents,
      reversesId: ledgerLines.reversesId,
      effectiveOn: ledgerLines.effectiveOn,
      periodStartsAt: ledgerLines.periodStartsAt,
      isCorrection: ledgerLines.isCorrection,
    })
    .from(ledgerLines)
    .where(and(eq(ledgerLines.operatorId, operatorId), eq(ledgerLines.rentalId, rentalId)))
    .orderBy(asc(ledgerLines.effectiveOn), asc(ledgerLines.createdAt), asc(ledgerLines.id));
}

/** What the rental's debits still on their way are taking for each charge, by ledger line. */
async function pendingCentsByCharge(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<ReadonlyMap<string, number>> {
  const rows = await tx
    .select({
      lineId: debitItems.ledgerLineId,
      cents: sum(debitItems.amountCents).mapWith(Number),
    })
    .from(debitItems)
    .innerJoin(
      payments,
      and(eq(payments.id, debitItems.paymentId), eq(payments.operatorId, debitItems.operatorId)),
    )
    .where(
      and(
        eq(debitItems.operatorId, operatorId),
        eq(debitItems.rentalId, rentalId),
        eq(payments.status, "pending"),
      ),
    )
    .groupBy(debitItems.ledgerLineId);
  return new Map(rows.map((row) => [row.lineId, row.cents ?? 0]));
}

/** One part of a debit that cleared: the payment line its money came in on, and the charge it was for. */
interface ClearedPart {
  paymentLineId: string;
  chargeId: string;
  amountCents: number;
}

/** The parts of the rental's debits that cleared, each with the payment line the money came in on. */
async function clearedPartsOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<ClearedPart[]> {
  return tx
    .select({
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
        eq(paymentLedgerLines.rentalId, rentalId),
        eq(paymentLedgerLines.reason, "settled"),
        gt(debitItems.amountCents, 0),
      ),
    );
}

/** A dispute the business won: the line that gave the money back, and the line that had taken it. */
interface WonDispute {
  wonLineId: string;
  lostLineId: string;
}

/**
 * The rental's disputes that were lost and then won, each line that gave
 * the money back with the line that had taken it away (the same debit and
 * the same dispute at Stripe).
 */
async function wonDisputesOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<WonDispute[]> {
  const lost = alias(paymentLedgerLines, "lost");
  return tx
    .select({ wonLineId: paymentLedgerLines.ledgerLineId, lostLineId: lost.ledgerLineId })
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
        eq(paymentLedgerLines.rentalId, rentalId),
        eq(paymentLedgerLines.reason, "dispute_won"),
      ),
    );
}

/**
 * The lines a part's charge stands for: a rent week's charge with every
 * correction of that week, or the one-off charge alone.
 */
function chargeIdsOf(lines: readonly DebitLedgerLine[], chargeId: string): string[] {
  const weekStartsAt = lines.find((line) => line.id === chargeId)?.periodStartsAt?.getTime();
  if (weekStartsAt === undefined) {
    return [chargeId];
  }
  return lines
    .filter((line) => line.periodStartsAt?.getTime() === weekStartsAt)
    .map((line) => line.id);
}

/**
 * The money that is for particular charges, not for the oldest one: what a
 * cleared debit collected (for the charges it named, oldest first), a rent
 * week's own corrections downward (for that week), and what a won dispute
 * gave back (for the line that had taken it away, so it never reads as
 * paying off an older charge). Everything else, money paid by hand and
 * other credits, pays the oldest charges first.
 */
function directedMoneyOf(
  lines: readonly DebitLedgerLine[],
  clearedParts: readonly ClearedPart[],
  wonDisputes: readonly WonDispute[],
): DirectedMoney[] {
  const amountOf = new Map(lines.map((line) => [line.id, line.amountCents]));
  const givenBack = wonDisputes.map((dispute) => ({
    lineId: dispute.wonLineId,
    shares: [
      { chargeIds: [dispute.lostLineId], amountCents: amountOf.get(dispute.wonLineId) ?? 0 },
    ],
  }));
  const position = new Map(lines.map((line, index) => [line.id, index]));
  const weekCredits = lines
    .filter((line) => line.kind === "credit" && line.periodStartsAt !== null)
    .map((line) => ({
      lineId: line.id,
      shares: [{ chargeIds: chargeIdsOf(lines, line.id), amountCents: line.amountCents }],
    }));
  const paymentLineIds = [...new Set(clearedParts.map((part) => part.paymentLineId))];
  const cleared = paymentLineIds.map((lineId) => ({
    lineId,
    shares: clearedParts
      .filter((part) => part.paymentLineId === lineId)
      .sort(
        (first, second) =>
          (position.get(first.chargeId) ?? 0) - (position.get(second.chargeId) ?? 0),
      )
      .map((part) => ({
        chargeIds: chargeIdsOf(lines, part.chargeId),
        amountCents: part.amountCents,
      })),
  }));
  return [...weekCredits, ...cleared, ...givenBack];
}

/**
 * The rental's room for debits now: what is owing on each charge, what is
 * already on its way for each, and both for the rental as a whole. A part
 * takes no more than is left for its own charge.
 *
 * What is owing on a charge: money a debit collected counts against the
 * charges that debit named (so the rest of a split, or a charge waiting for
 * its debit, is never read as paid by another debit's money); money paid by
 * hand and other credits pay the oldest charges first, as on a statement.
 */
export async function debitRoomOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<DebitRoom> {
  const lines = await ledgerLinesOf(tx, operatorId, rentalId);
  const pendingByCharge = await pendingCentsByCharge(tx, operatorId, rentalId);
  const pendingCents = await pendingDebitCents(tx, operatorId, rentalId);
  const clearedParts = await clearedPartsOf(tx, operatorId, rentalId);
  const wonDisputes = await wonDisputesOf(tx, operatorId, rentalId);
  const owingByCharge = new Map(
    owingChargesWith(lines, directedMoneyOf(lines, clearedParts, wonDisputes)).map((line) => [
      line.id,
      line.owingCents,
    ]),
  );
  const owingCents = ledgerBalanceCents(lines);
  const owingOn = (ledgerLineId: string): number =>
    chargeIdsOf(lines, ledgerLineId).reduce(
      (total, lineId) => total + (owingByCharge.get(lineId) ?? 0),
      0,
    );
  return {
    lines,
    outcomes: (parts) =>
      debitPartOutcomes({
        parts: parts.map((part) => ({
          plannedCents: part.plannedCents,
          owingCents: owingOn(part.ledgerLineId),
          pendingCents: pendingByCharge.get(part.ledgerLineId) ?? 0,
        })),
        owingCents,
        pendingCents,
      }),
    isOnItsWayStillOwing: (ledgerLineIds) =>
      owingCents >= pendingCents &&
      ledgerLineIds.every((lineId) => owingOn(lineId) >= (pendingByCharge.get(lineId) ?? 0)),
  };
}
