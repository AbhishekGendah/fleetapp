import { debitPartOutcomes, ledgerBalanceCents, type DebitPartOutcome } from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";

import { chargeRoomOf, selectRentalDebitFacts, type DebitLedgerLine } from "./debit-facts";
import { pendingDebitCents } from "./debit-queries";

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
 * The rental's room for debits now: what is owing on each charge, what is
 * already on its way for each, and both for the rental as a whole. A part
 * takes no more than is left for its own charge.
 *
 * What is owing on a charge: money a debit collected counts against the
 * charges that debit named (so the rest of a split, or a charge waiting for
 * its debit, is never read as paid by another debit's money); money paid by
 * hand pays the lines it named; hand money that named nothing and other
 * credits pay the oldest charges first, as on a statement. After a debit
 * was taken back by the bank, never more than the business is shown as
 * owing on that charge (`chargeRoomOf`).
 */
export async function debitRoomOf(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<DebitRoom> {
  const facts = await selectRentalDebitFacts(tx, operatorId, rentalId);
  const pendingCents = await pendingDebitCents(tx, operatorId, rentalId);
  const { lines } = facts;
  const roomOf = chargeRoomOf(facts);
  const owingCents = ledgerBalanceCents(lines);
  return {
    lines,
    outcomes: (parts) =>
      debitPartOutcomes({
        parts: parts.map((part) => ({
          plannedCents: part.plannedCents,
          ...roomOf(part.ledgerLineId),
        })),
        owingCents,
        pendingCents,
      }),
    isOnItsWayStillOwing: (ledgerLineIds) =>
      owingCents >= pendingCents &&
      ledgerLineIds.every((lineId) => {
        const room = roomOf(lineId);
        return room.owingCents >= room.pendingCents;
      }),
  };
}
