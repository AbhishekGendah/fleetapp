import { daysBetween } from "./calendar-dates";
import {
  owingChargesWith,
  type ChargeShare,
  type DatedLedgerLine,
  type DirectedMoney,
} from "./ledger";

/**
 * Overdue (docs/plans/look-slice-2-overdue.md): money a Renter still owes
 * some days after it was due. "Grace days" is one setting for the whole
 * business: Needs attention reads it now, and the late fee (Phase 4 slice 6)
 * will copy it onto each rental, because that one charges money (rule 14).
 */
export const DEFAULT_PAYMENT_GRACE_DAYS = 2;
export const MAXIMUM_PAYMENT_GRACE_DAYS = 30;

export interface Overdue {
  /** What is late on the charges that are overdue, in cents. */
  overdueCents: number;
  /** Whole days since the oldest overdue charge was due. */
  daysLate: number;
  /** The day the oldest overdue charge was due, "2026-10-29". */
  oldestDueOn: string;
}

/**
 * What a rental's direct debits say about its charges
 * (docs/plans/overdue-and-direct-debits.md). Overdue and the debit run both
 * read it, so they agree on which charge is the unpaid one.
 */
export interface DebitStanding {
  /** Money that is for particular charges (what a debit collected), before the oldest-first rule. */
  directed: readonly DirectedMoney[];
  /**
   * Money that is not due yet, each for its own charges: a debit on its way
   * at the bank, or one the Renter was told of whose day has not passed.
   */
  notDue: readonly ChargeShare[];
  /** The charges a debit failed for: what is late on them is overdue at once. */
  failedChargeIds: ReadonlySet<string>;
}

/** A rental's lines, oldest first, with what its debits say about them: all that Overdue reads. */
export interface RentalStanding {
  lines: readonly DatedLedgerLine[];
  debits: DebitStanding;
}

/** A rental with no direct debits at all: every charge follows the grace days alone. */
export const NO_DEBITS: DebitStanding = { directed: [], notDue: [], failedChargeIds: new Set() };

/** A charge with money late on it: owing, and not covered by a debit on its way or still to come. */
export interface LateCharge {
  id: string;
  effectiveOn: string;
  lateCents: number;
  /** A debit for it failed: the money was asked for and did not come. */
  hasFailedDebit: boolean;
}

/**
 * The charges with money late on them, oldest first: what is owing on each
 * (a debit's money counts against its own charges, everything else against
 * the oldest: `owingChargesWith`), less what is not due yet for it.
 */
export function lateCharges(
  lines: readonly DatedLedgerLine[],
  debits: DebitStanding,
): LateCharge[] {
  const owing = owingChargesWith(lines, debits.directed);
  const left = new Map(owing.map((charge) => [charge.id, charge.owingCents]));
  for (const share of debits.notDue) {
    let cents = share.amountCents;
    for (const chargeId of share.chargeIds) {
      const covered = Math.min(left.get(chargeId) ?? 0, cents);
      if (covered > 0) {
        left.set(chargeId, (left.get(chargeId) ?? 0) - covered);
        cents -= covered;
      }
    }
  }
  return owing.flatMap((charge) => {
    const lateCents = left.get(charge.id) ?? 0;
    return lateCents > 0
      ? [
          {
            id: charge.id,
            effectiveOn: charge.effectiveOn,
            lateCents,
            hasFailedDebit: debits.failedChargeIds.has(charge.id),
          },
        ]
      : [];
  });
}

/**
 * Whether these lines are overdue on `today` (the Operator's own calendar
 * day, rule 10), and by how much. A charge with money late on it
 * (`lateCharges`) is overdue at once when a debit for it failed, and
 * otherwise once more than `graceDays` have passed since its due day. Money
 * on its way by debit, or booked for a debit whose day has not passed, is
 * never overdue. Null when nothing is. Always worked out from the lines
 * (rule 11) and the debits' own records.
 */
export function overdueOf(
  lines: readonly DatedLedgerLine[],
  today: string,
  graceDays: number,
  debits: DebitStanding,
): Overdue | null {
  const overdue = lateCharges(lines, debits).filter(
    (charge) => charge.hasFailedDebit || daysBetween(charge.effectiveOn, today) > graceDays,
  );
  const oldest = overdue[0];
  if (!oldest) {
    return null;
  }
  return {
    overdueCents: overdue.reduce((total, charge) => total + charge.lateCents, 0),
    // A charge dated after today (a failed debit for one) is not late by less than nothing.
    daysLate: Math.max(daysBetween(oldest.effectiveOn, today), 0),
    oldestDueOn: oldest.effectiveOn,
  };
}

/** Overdue with no days to count: a debit that failed the day its charge was due. */
const DUE_TODAY_TEXT = "due today";

/** How long overdue, for beside the word Overdue: "due today", "1 day", "9 days". */
export function overdueDaysText(daysLate: number): string {
  if (daysLate <= 0) {
    return DUE_TODAY_TEXT;
  }
  return daysLate === 1 ? "1 day" : `${daysLate} days`;
}

/** How late, standing alone: "due today", "1 day late", "9 days late". */
export function daysLateText(daysLate: number): string {
  return daysLate <= 0 ? DUE_TODAY_TEXT : `${overdueDaysText(daysLate)} late`;
}
