import { directDebitState, type MandateEndReason, type MandateStatus } from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import { paymentMandates, rentals, renters, vehicles } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import { isStripeReadyFor } from "../debits/debit-plans";
import { CAR_OF_RENTAL, RENTER_OF_RENTAL } from "../rentals/rental-queries";
import type { FewOfMany } from "./fleet-overview";

/**
 * A Renter with a car out whose direct debit the Renter or their bank
 * ended, or a failed debit ended, with no new one set up since
 * (docs/plans/phase-4-slice-6.md, step 6b): nothing is collected from them
 * until they set up another.
 */
export interface DirectDebitEnded {
  renterId: string;
  renterFullName: string;
  /** The Renter's rental that is out: the one out longest when a business has several. */
  rentalId: string;
  vehicleId: string;
  rego: string;
  endedAt: Date;
}

/** A rental that is out and whose debits are not paused, with its Renter and car, out longest first. */
function selectRentalsOut(tx: AnyTransaction, operatorId: string) {
  return tx
    .select({
      renterId: rentals.renterId,
      renterFullName: renters.fullName,
      rentalId: rentals.id,
      vehicleId: rentals.vehicleId,
      rego: vehicles.rego,
    })
    .from(rentals)
    .innerJoin(renters, RENTER_OF_RENTAL)
    .innerJoin(vehicles, CAR_OF_RENTAL)
    .where(
      and(
        eq(rentals.operatorId, operatorId),
        eq(rentals.status, "active"),
        isNull(rentals.debitsPausedAt),
      ),
    )
    .orderBy(asc(rentals.handedOverAt), asc(rentals.id));
}

interface MandateRow {
  renterId: string;
  status: MandateStatus;
  endReason: MandateEndReason | null;
  endedAt: Date | null;
}

/**
 * When each Renter's direct debit ended, for the Renters whose direct
 * debit now reads as ended by them or their bank (`directDebitState`): the
 * latest such end. A Renter with one working or being checked, or whose
 * earlier ones were only replaced by a newer one, is left out.
 */
export function endedDirectDebits(mandates: readonly MandateRow[]): Map<string, Date> {
  const byRenter = new Map<string, MandateRow[]>();
  for (const mandate of mandates) {
    byRenter.set(mandate.renterId, [...(byRenter.get(mandate.renterId) ?? []), mandate]);
  }
  const ended = new Map<string, Date>();
  for (const [renterId, own] of byRenter) {
    const endedAts = own.flatMap((mandate) =>
      mandate.endReason === "cancelled" && mandate.endedAt ? [mandate.endedAt.getTime()] : [],
    );
    if (directDebitState(own) === "cancelled" && endedAts.length > 0) {
      ended.set(renterId, new Date(Math.max(...endedAts)));
    }
  }
  return ended;
}

function selectMandatesOf(
  tx: AnyTransaction,
  operatorId: string,
  renterIds: readonly string[],
): Promise<MandateRow[]> {
  return tx
    .select({
      renterId: paymentMandates.renterId,
      status: paymentMandates.status,
      endReason: paymentMandates.endReason,
      endedAt: paymentMandates.endedAt,
    })
    .from(paymentMandates)
    .where(
      and(
        eq(paymentMandates.operatorId, operatorId),
        inArray(paymentMandates.renterId, [...renterIds]),
      ),
    );
}

/**
 * The Renters with a rental out and an ended direct debit, the longest
 * ended first: the first `limit`, and how many there are. One line per
 * Renter, as a business's one direct debit covers all its cars. Left out:
 * a Renter with a new one working or being checked, and a rental whose
 * debits the business has paused (it has said this rental is not collected
 * by debit for now).
 * Nothing while the business can't take payments by Stripe: there is no
 * new direct debit to ask for.
 */
export async function loadDirectDebitsEnded(
  database: AnyDatabase,
  operatorId: string,
  limit: number,
): Promise<FewOfMany<DirectDebitEnded>> {
  if (!(await isStripeReadyFor(database, operatorId))) {
    return { total: 0, items: [] };
  }
  return withTenant(database, operatorId, async (tx) => {
    const rentalsOut = await selectRentalsOut(tx, operatorId);
    const renterIds = [...new Set(rentalsOut.map((rental) => rental.renterId))];
    if (renterIds.length === 0) {
      return { total: 0, items: [] };
    }
    const ended = endedDirectDebits(await selectMandatesOf(tx, operatorId, renterIds));
    // The rentals come out longest first, so the first of a Renter's is the one to name.
    const firstOut = new Map<string, (typeof rentalsOut)[number]>();
    for (const rental of rentalsOut) {
      if (!firstOut.has(rental.renterId)) {
        firstOut.set(rental.renterId, rental);
      }
    }
    const all = [...ended]
      .flatMap(([renterId, endedAt]) => {
        const rental = firstOut.get(renterId);
        return rental ? [{ ...rental, endedAt }] : [];
      })
      .sort(
        (first, second) =>
          first.endedAt.getTime() - second.endedAt.getTime() ||
          first.renterId.localeCompare(second.renterId),
      );
    return { total: all.length, items: all.slice(0, limit) };
  });
}
