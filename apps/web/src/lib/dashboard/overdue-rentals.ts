import {
  isStripeLimitFailure,
  lateCharges,
  overdueOf,
  type DebitFailureSource,
  type Overdue,
  type PaymentPurpose,
  type RetryOutlook,
  type RetryStanding,
} from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import { debitItems, payments, rentals, renters, vehicles } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  nextStepFactsOf,
  retryFactsOf,
  retryHoldOf,
  retryOutlookOf,
  type RetryRentalStanding,
  selectRetries,
} from "../debits/debit-retry-records";
import { selectRentalStandings } from "../debits/debit-standing";
import { CAR_OF_RENTAL, RENTER_OF_RENTAL } from "../rentals/rental-queries";
import type { FewOfMany } from "./fleet-overview";

/** A rental whose Renter still owes money past its grace days. */
export interface OverdueRental {
  rentalId: string;
  renterId: string;
  renterFullName: string;
  vehicleId: string;
  rego: string;
  overdue: Overdue;
  /** Why the debit behind the overdue money failed (the latest, where several did); none when no debit failed. */
  failedDebit: FailedDebitReason | null;
}

/**
 * A failed debit's reason as recorded (Stripe's code and how the failure
 * arrived), and what the app does next about it: the try booked after it,
 * if any, and whether it was itself a second try.
 */
export interface FailedDebitReason {
  failureCode: string | null;
  failureSource: DebitFailureSource | null;
  retry: RetryStanding | null;
  wasSecondTry: boolean;
  /** What is known here of whether a booked try will be made, and with what. */
  outlook: RetryOutlook;
}

/**
 * Debits Stripe refused over the business's own direct-debit limit whose
 * charges are still late: how many, and since when the oldest has waited.
 */
export interface OverLimitRefusals {
  count: number;
  since: Date;
}

/** The overdue rentals shown, how many there are, and the limit refusals among every one of them. */
export type OverdueRentals = FewOfMany<OverdueRental> & { overLimit: OverLimitRefusals | null };

/** A failed debit of a late charge, newest first when read. */
interface FailedDebitOfCharge extends Pick<FailedDebitReason, "failureCode" | "failureSource"> {
  rentalId: string;
  paymentId: string;
  purpose: PaymentPurpose;
  failedAt: Date;
}

/**
 * The failed debits of these charges, newest first. A charge is named only
 * when its latest try failed and money is still late on it, so a debit
 * since tried again and paid is never read as the reason.
 */
async function selectFailedDebitsOf(
  tx: AnyTransaction,
  operatorId: string,
  chargeIds: readonly string[],
): Promise<FailedDebitOfCharge[]> {
  if (chargeIds.length === 0) {
    return [];
  }
  const rows = await tx
    .select({
      rentalId: debitItems.rentalId,
      paymentId: payments.id,
      purpose: payments.purpose,
      failureCode: payments.failureCode,
      failureSource: payments.failureSource,
      failedAt: payments.createdAt,
    })
    .from(debitItems)
    .innerJoin(
      payments,
      and(eq(payments.id, debitItems.paymentId), eq(payments.operatorId, debitItems.operatorId)),
    )
    .where(
      and(
        eq(debitItems.operatorId, operatorId),
        inArray(debitItems.ledgerLineId, [...chargeIds]),
        eq(payments.status, "failed"),
      ),
    )
    .orderBy(desc(payments.createdAt), desc(payments.id));
  return rows;
}

/**
 * Why the overdue money's debit failed and what happens next, with no
 * more promised of a booked try than this list can see: what holds it,
 * what it will carry, and, once it was made while this money is still
 * late for that failed debit, that the try left it out.
 */
function failedDebitReasonOf(
  latest: FailedDebitOfCharge,
  facts: ReturnType<typeof nextStepFactsOf>,
  known: { today: string; standing: RetryRentalStanding },
): FailedDebitReason {
  return {
    failureCode: latest.failureCode,
    failureSource: latest.failureSource,
    ...facts,
    outlook: retryOutlookOf(facts.retry, {
      today: known.today,
      hold: retryHoldOf(facts.retry, latest, known.standing),
      // Whether the Renter's email has gone is not read for this list: by the days alone.
      canRenterStillBeTold: true,
      isLeftOut: facts.retry?.state === "made",
    }),
  };
}

/** The refusals over the business's Stripe limit among these failed debits, each debit counted once. */
function overLimitOf(failed: readonly FailedDebitOfCharge[]): OverLimitRefusals | null {
  const refused = new Map(
    failed
      .filter((debit) => isStripeLimitFailure(debit.failureCode))
      .map((debit) => [debit.paymentId, debit.failedAt]),
  );
  const oldest = [...refused.values()].sort(
    (first, second) => first.getTime() - second.getTime(),
  )[0];
  return oldest ? { count: refused.size, since: oldest } : null;
}

/** The longest late first, then a steady order. */
function longestLateFirst(
  first: { rentalId: string; overdue: Overdue },
  second: { rentalId: string; overdue: Overdue },
): number {
  return (
    first.overdue.oldestDueOn.localeCompare(second.overdue.oldestDueOn) ||
    first.rentalId.localeCompare(second.rentalId)
  );
}

/**
 * The Operator's rentals with money overdue on `today` (a cancelled booking
 * too, so an unpaid cancellation fee is not forgotten: Abhi, 7 Nov 2026)
 * (their own calendar day) after `graceDays`, longest late first: the first
 * `limit` of them, and how many there are. Every rental's lines and what
 * its direct debits say about them are read in a fixed number of queries
 * and each is worked out by `overdueOf` from its own (rule 11), inside the
 * Operator's tenant context (rules 1 and 2). Read only. Money on its way by
 * debit, or booked for a debit whose day has not passed, is not overdue; a
 * failed debit is overdue at once (docs/plans/overdue-and-direct-debits.md),
 * and its rental carries why it failed (docs/plans/phase-4-slice-6.md, 6b).
 */
export async function loadOverdueRentals(
  database: AnyDatabase,
  operatorId: string,
  request: { today: string; graceDays: number; limit: number },
): Promise<OverdueRentals> {
  return withTenant(database, operatorId, async (tx) => {
    const standings = await selectRentalStandings(tx, operatorId, "every_rental", request.today);
    const overdueRentals = [...standings]
      .flatMap(([rentalId, { lines, debits }]) => {
        const overdue = overdueOf(lines, request.today, request.graceDays, debits);
        const failedChargeIds = lateCharges(lines, debits)
          .filter((charge) => charge.hasFailedDebit)
          .map((charge) => charge.id);
        return overdue ? [{ rentalId, overdue, failedChargeIds }] : [];
      })
      .sort(longestLateFirst);
    const failed = await selectFailedDebitsOf(
      tx,
      operatorId,
      overdueRentals.flatMap((rental) => rental.failedChargeIds),
    );
    const overLimit = overLimitOf(failed);
    const shown = overdueRentals.slice(0, request.limit);
    if (shown.length === 0) {
      return { total: overdueRentals.length, items: [], overLimit };
    }
    const details = await tx
      .select({
        rentalId: rentals.id,
        renterId: rentals.renterId,
        renterFullName: renters.fullName,
        vehicleId: rentals.vehicleId,
        rego: vehicles.rego,
        status: rentals.status,
        rentModel: rentals.rentModel,
        isLongTerm: rentals.isLongTerm,
        isPaused: sql<boolean>`${rentals.debitsPausedAt} is not null`,
      })
      .from(rentals)
      .innerJoin(renters, RENTER_OF_RENTAL)
      .innerJoin(vehicles, CAR_OF_RENTAL)
      .where(
        and(
          eq(rentals.operatorId, operatorId),
          inArray(
            rentals.id,
            shown.map((rental) => rental.rentalId),
          ),
        ),
      );
    const detailsById = new Map(details.map((row) => [row.rentalId, row]));
    // Newest first, so the first of a rental's is its latest failure.
    const latestOf = (rentalId: string) => failed.find((debit) => debit.rentalId === rentalId);
    const retries = retryFactsOf(
      await selectRetries(tx, operatorId, {
        paymentIds: shown.flatMap(({ rentalId }) => latestOf(rentalId)?.paymentId ?? []),
      }),
    );
    const items = shown.flatMap(({ rentalId, overdue }) => {
      const found = detailsById.get(rentalId);
      if (!found) {
        return [];
      }
      const { status, rentModel, isLongTerm, isPaused, ...rental } = found;
      const latest = latestOf(rentalId);
      // Whether the Renter has a working direct debit is not read for this list: taken as so.
      const standing = { status, rentModel, isLongTerm, isPaused, hasDirectDebit: true };
      const failedDebit = latest
        ? failedDebitReasonOf(latest, nextStepFactsOf(retries, latest.paymentId), {
            today: request.today,
            standing,
          })
        : null;
      return [{ ...rental, overdue, failedDebit }];
    });
    return { total: overdueRentals.length, items, overLimit };
  });
}
