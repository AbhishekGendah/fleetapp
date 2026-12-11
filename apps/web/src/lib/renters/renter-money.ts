import { ledgerBalanceCents, type Overdue, type RentalStanding } from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";

import { loadRenterStandings } from "../debits/debit-standing";
import { renterOverdueOf } from "./renter-list-status";

export interface RenterMoney {
  /** What they owe across all their rentals; negative when in credit. */
  balanceCents: number;
  /** Their longest-late rental's overdue money, if any is past its grace days. */
  overdue: Overdue | null;
  /** How many of their rentals the balance adds up: those with a line on them. */
  rentalCount: number;
}

/**
 * What each of these Renters owes, added up from their rentals' ledger lines
 * by the one ledger rule (rule 11, the same as their Money tab), and whether
 * any of those rentals is overdue (each worked out from its own lines and
 * debits, as Needs attention does). A fixed number of queries for a whole
 * page of Renters, inside the Operator's tenant context (rules 1 and 2). A
 * Renter with no lines at all is left out, so a list can tell "nothing
 * charged yet" from "all paid up".
 */
export async function loadRenterMoney(
  database: AnyDatabase,
  operatorId: string,
  renterIds: readonly string[],
  overdueRule: { today: string; graceDays: number },
): Promise<Map<string, RenterMoney>> {
  const standings = await loadRenterStandings(database, operatorId, renterIds, overdueRule.today);
  const byRenter = new Map<string, Map<string, RentalStanding>>();
  for (const [rentalId, standing] of standings) {
    const ofRenter = byRenter.get(standing.renterId) ?? new Map<string, RentalStanding>();
    byRenter.set(standing.renterId, ofRenter.set(rentalId, standing));
  }
  return new Map(
    [...byRenter].map(([renterId, rentals]): [string, RenterMoney] => [
      renterId,
      {
        balanceCents: [...rentals.values()].reduce(
          (total, rental) => total + ledgerBalanceCents(rental.lines),
          0,
        ),
        overdue: renterOverdueOf(rentals, overdueRule.today, overdueRule.graceDays),
        rentalCount: rentals.size,
      },
    ]),
  );
}
