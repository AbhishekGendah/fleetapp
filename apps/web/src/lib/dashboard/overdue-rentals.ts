import { overdueOf, type Overdue } from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";
import { rentals, renters, vehicles } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, inArray } from "drizzle-orm";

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
 * failed debit is overdue at once (docs/plans/overdue-and-direct-debits.md).
 */
export async function loadOverdueRentals(
  database: AnyDatabase,
  operatorId: string,
  request: { today: string; graceDays: number; limit: number },
): Promise<FewOfMany<OverdueRental>> {
  return withTenant(database, operatorId, async (tx) => {
    const standings = await selectRentalStandings(tx, operatorId, "every_rental", request.today);
    const overdueRentals = [...standings]
      .flatMap(([rentalId, { lines, debits }]) => {
        const overdue = overdueOf(lines, request.today, request.graceDays, debits);
        return overdue ? [{ rentalId, overdue }] : [];
      })
      .sort(longestLateFirst);
    const shown = overdueRentals.slice(0, request.limit);
    if (shown.length === 0) {
      return { total: overdueRentals.length, items: [] };
    }
    const details = await tx
      .select({
        rentalId: rentals.id,
        renterId: rentals.renterId,
        renterFullName: renters.fullName,
        vehicleId: rentals.vehicleId,
        rego: vehicles.rego,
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
    const items = shown.flatMap(({ rentalId, overdue }) => {
      const rental = detailsById.get(rentalId);
      return rental ? [{ ...rental, overdue }] : [];
    });
    return { total: overdueRentals.length, items };
  });
}
