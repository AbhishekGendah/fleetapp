import type { AnyDatabase } from "@fleetapp/db/client";
import { debitItems, payments } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, eq } from "drizzle-orm";

import { selectRentalOwing } from "../debits/debit-standing";
import { selectRentalLedger } from "../ledger/ledger-queries";
import { OPEN_FOR_MONEY } from "../ledger/ledger-records";
import { owingChoicesOf } from "../money/owing-choices";
import type { OwingChoice } from "../money/payment-for";
import { selectPaymentStandings, type PaymentStanding } from "./payment-checks";

/**
 * What "Record this payment" needs on a rental's page
 * (docs/plans/phase-4-slice-6.md, step 6b part 2): where each failed
 * payment stands with the business, the charges each failed debit was for,
 * and what is owing now, to tick.
 */
export interface RecordChoices {
  standings: ReadonlyMap<string, PaymentStanding>;
  /**
   * The ledger lines each failed debit was for, by the debit's ID: each
   * charge with every line it stands with (a rent week's corrections), as
   * what is owing names a week by the oldest of its lines still owing,
   * which need not be the line the debit was made for (review of step 6b
   * part 2, finding A5). Only on a rental a payment can be added to.
   */
  chargeLineIdsByDebit: ReadonlyMap<string, readonly string[]>;
  /** Everything owing on the rental; none when no payment can be added to it. */
  owingChoices: readonly OwingChoice[];
  isRentalOpen: boolean;
}

export async function loadRecordChoices(
  database: AnyDatabase,
  operatorId: string,
  rental: { id: string; status: string },
  today: string,
): Promise<RecordChoices> {
  const isRentalOpen = (OPEN_FOR_MONEY as ReadonlySet<string>).has(rental.status);
  return withTenant(database, operatorId, async (tx) => {
    const standings = await selectPaymentStandings(tx, operatorId, rental.id);
    if (!isRentalOpen) {
      return { standings, chargeLineIdsByDebit: new Map(), owingChoices: [], isRentalOpen };
    }
    const parts = await tx
      .select({ paymentId: payments.id, ledgerLineId: debitItems.ledgerLineId })
      .from(debitItems)
      .innerJoin(
        payments,
        and(eq(payments.id, debitItems.paymentId), eq(payments.operatorId, debitItems.operatorId)),
      )
      .where(
        and(
          eq(debitItems.operatorId, operatorId),
          eq(debitItems.rentalId, rental.id),
          eq(payments.status, "failed"),
        ),
      )
      .orderBy(debitItems.createdAt, debitItems.id);
    const owing = await selectRentalOwing(tx, operatorId, rental.id, today);
    const chargeLineIdsByDebit = new Map<string, string[]>();
    for (const part of parts) {
      chargeLineIdsByDebit.set(part.paymentId, [
        ...(chargeLineIdsByDebit.get(part.paymentId) ?? []),
        ...owing.chargeIdsOf(part.ledgerLineId),
      ]);
    }
    const owingChoices = owingChoicesOf(
      owing.lines,
      await selectRentalLedger(tx, operatorId, rental.id),
    );
    return { standings, chargeLineIdsByDebit, owingChoices, isRentalOpen };
  });
}
