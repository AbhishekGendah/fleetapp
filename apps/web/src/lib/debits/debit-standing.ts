import {
  canPlanBeDebited,
  plannedPartsLeft,
  type ChargeShare,
  type DebitCollectionPlan,
  type RentalStanding,
} from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import { paymentMandates, rentals, renterStripeCustomers } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq, inArray } from "drizzle-orm";

import {
  byRental,
  chargeGroupsOf,
  chargeRoomOf,
  failedChargeIdsOf,
  onItsWayShares,
  partsDealtWithOf,
  rentalScopeOf,
  selectDebitFacts,
  standingDirectedMoneyOf,
  type RentalDebitFacts,
  type RentalScope,
} from "./debit-facts";
import { canBusinessDebitNow, IS_USABLE_MANDATE } from "./debit-queries";
import { owingLinesOf, type OwingLine } from "./owing-lines";
import { currentNoticeOf, selectPlansWithNotices, type PlanWithNotice } from "./plan-notices";

/**
 * Each rental's standing (docs/plans/overdue-and-direct-debits.md): its
 * lines with what its direct debits say about its charges, read through the
 * same facts the debit run sizes its debits from, so Overdue and the debit
 * run agree on which charge is unpaid and what is still to come.
 */

/** A one-off charge with parts still to be debited under the notice its Renter was emailed. */
interface BookedCharge {
  rentalId: string;
  lineId: string;
  plan: DebitCollectionPlan;
  cents: number;
}

/**
 * The rental's one-off charges still booked for a debit on `today` (the
 * business's day): planned for one, with parts not yet dealt with, and the
 * notice the Renter was emailed still covering the next of them (no email,
 * or its window passed with nothing debited: not booked).
 */
function bookedChargesOf(
  rentalId: string,
  plans: readonly Omit<PlanWithNotice, "rentalId">[],
  facts: RentalDebitFacts,
  today: string,
): BookedCharge[] {
  const dealtWith = partsDealtWithOf(facts.parts);
  const amountOf = new Map(facts.lines.map((line) => [line.id, line.amountCents]));
  const roomOf = chargeRoomOf(facts);
  return plans.flatMap((plan) => {
    const done = dealtWith.get(plan.lineId) ?? 0;
    if (!currentNoticeOf(plan, done, today)) {
      return [];
    }
    const plannedCents = plannedPartsLeft(plan, amountOf.get(plan.lineId) ?? 0, done).reduce(
      (total, part) => total + part,
      0,
    );
    // No more than the debit run will take: it sizes each part by the same room.
    const { owingCents, pendingCents } = roomOf(plan.lineId);
    const cents = Math.min(plannedCents, owingCents - pendingCents);
    return cents > 0 ? [{ rentalId, lineId: plan.lineId, plan: plan.plan, cents }] : [];
  });
}

/**
 * What decides whether each of these rentals' planned debits would really
 * be made, as the debit run checks it: the rental itself (`canPlanBeDebited`)
 * and whether its Renter has a working direct debit and is a customer on
 * the business's Stripe account.
 */
async function selectDebitedRentals(
  tx: AnyTransaction,
  operatorId: string,
  rentalIds: readonly string[],
) {
  const rows = await tx
    .select({
      id: rentals.id,
      status: rentals.status,
      rentModel: rentals.rentModel,
      isLongTerm: rentals.isLongTerm,
      debitsPausedAt: rentals.debitsPausedAt,
      mandateId: paymentMandates.id,
      customerOfRenterId: renterStripeCustomers.renterId,
    })
    .from(rentals)
    .leftJoin(
      paymentMandates,
      and(
        eq(paymentMandates.renterId, rentals.renterId),
        eq(paymentMandates.operatorId, rentals.operatorId),
        IS_USABLE_MANDATE,
      ),
    )
    .leftJoin(
      renterStripeCustomers,
      and(
        eq(renterStripeCustomers.renterId, rentals.renterId),
        eq(renterStripeCustomers.operatorId, rentals.operatorId),
      ),
    )
    .where(and(eq(rentals.operatorId, operatorId), inArray(rentals.id, [...rentalIds])));
  return new Map(
    rows.map((row) => [
      row.id,
      {
        status: row.status,
        rentModel: row.rentModel,
        isLongTerm: row.isLongTerm,
        isPaused: row.debitsPausedAt !== null,
        canRenterBeDebited: row.mandateId !== null && row.customerOfRenterId !== null,
      },
    ]),
  );
}

/**
 * For each rental, the money booked for a debit that is not due yet: its
 * one-off charges with a current notice (`bookedChargesOf`), kept only
 * where the debit run would really take them (the business can debit, the
 * rental is open for that plan and not paused, the Renter's direct debit
 * works). The checks are the debit run's own, so "booked" never promises a
 * debit that would not go.
 */
async function selectBookedShares(
  tx: AnyTransaction,
  operatorId: string,
  scope: RentalScope,
  today: string,
  facts: ReadonlyMap<string, RentalDebitFacts>,
): Promise<Map<string, ChargeShare[]>> {
  const plansByRental = byRental(await selectPlansWithNotices(tx, operatorId, scope));
  const booked = [...plansByRental].flatMap(([rentalId, plans]) => {
    const rentalFacts = facts.get(rentalId);
    return rentalFacts ? bookedChargesOf(rentalId, plans, rentalFacts, today) : [];
  });
  if (booked.length === 0 || !(await canBusinessDebitNow(tx, operatorId))) {
    return new Map();
  }
  const debited = await selectDebitedRentals(tx, operatorId, [
    ...new Set(booked.map((charge) => charge.rentalId)),
  ]);
  const shares = new Map<string, ChargeShare[]>();
  for (const charge of booked) {
    const rental = debited.get(charge.rentalId);
    if (rental?.canRenterBeDebited && canPlanBeDebited(charge.plan, rental)) {
      shares.set(charge.rentalId, [
        ...(shares.get(charge.rentalId) ?? []),
        { chargeIds: [charge.lineId], amountCents: charge.cents },
      ]);
    }
  }
  return shares;
}

/**
 * Each rental in scope with its lines and what its debits say about them
 * on `today` (the business's day), in a fixed number of reads however many
 * rentals there are, inside the caller's tenant context (rules 1 and 2). A
 * rental with no lines at all is left out.
 */
export async function selectRentalStandings(
  tx: AnyTransaction,
  operatorId: string,
  scope: RentalScope,
  today: string,
): Promise<Map<string, RentalStanding>> {
  const facts = await selectDebitFacts(tx, operatorId, scope);
  if (facts.size === 0) {
    return new Map();
  }
  const booked = await selectBookedShares(tx, operatorId, scope, today, facts);
  return new Map(
    [...facts].map(([rentalId, rentalFacts]): [string, RentalStanding] => [
      rentalId,
      {
        lines: rentalFacts.lines,
        debits: {
          directed: standingDirectedMoneyOf(rentalFacts),
          toCome: {
            onItsWay: onItsWayShares(rentalFacts),
            booked: booked.get(rentalId) ?? [],
          },
          failedChargeIds: failedChargeIdsOf(rentalFacts),
        },
      },
    ]),
  );
}

/** What is owing on a rental, with the lines each charge stands with (a rent week and its corrections). */
export interface RentalOwing {
  lines: OwingLine[];
  /** Every line of the charge a line belongs to: `chargeGroupsOf`. */
  chargeIdsOf: (lineId: string) => string[];
}

/**
 * What is owing on one rental, line by line, with what is on its way or
 * booked for each on `today`, and how its lines group into charges.
 */
export async function selectRentalOwing(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  today: string,
): Promise<RentalOwing> {
  const facts = await selectDebitFacts(tx, operatorId, [rentalId]);
  const rentalFacts = facts.get(rentalId);
  if (!rentalFacts) {
    return { lines: [], chargeIdsOf: (lineId) => [lineId] };
  }
  const booked = await selectBookedShares(tx, operatorId, [rentalId], today, facts);
  return {
    lines: owingLinesOf(rentalFacts, booked.get(rentalId) ?? []),
    chargeIdsOf: chargeGroupsOf(rentalFacts.lines),
  };
}

/** The owing lines alone: the list "Record a payment" ticks from. */
export async function selectRentalOwingLines(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  today: string,
): Promise<OwingLine[]> {
  return (await selectRentalOwing(tx, operatorId, rentalId, today)).lines;
}

/** As `selectRentalOwingLines`, for a page: in the business's own tenant context. */
export function loadRentalOwingLines(
  database: AnyDatabase,
  operatorId: string,
  rentalId: string,
  today: string,
): Promise<OwingLine[]> {
  return withTenant(database, operatorId, (tx) =>
    selectRentalOwingLines(tx, operatorId, rentalId, today),
  );
}

/** The standings of every rental these Renters pay for. */
export async function loadRenterStandings(
  database: AnyDatabase,
  operatorId: string,
  renterIds: readonly string[],
  today: string,
): Promise<Map<string, RentalStanding & { renterId: string }>> {
  if (renterIds.length === 0) {
    return new Map();
  }
  return withTenant(database, operatorId, async (tx) => {
    const ofRenters = await tx
      .select({ rentalId: rentals.id, renterId: rentals.renterId })
      .from(rentals)
      .where(and(eq(rentals.operatorId, operatorId), inArray(rentals.renterId, [...renterIds])));
    const renterOf = new Map(ofRenters.map((rental) => [rental.rentalId, rental.renterId]));
    // For very many rentals the scope is the whole business: the others are left out below.
    const scope = rentalScopeOf([...renterOf.keys()]);
    const standings = await selectRentalStandings(tx, operatorId, scope, today);
    return new Map(
      [...standings].flatMap(([rentalId, standing]) => {
        const renterId = renterOf.get(rentalId);
        return renterId ? [[rentalId, { ...standing, renterId }] as const] : [];
      }),
    );
  });
}
