import type { RenterNoticeStanding } from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";
import { debitFailureNotices, mandateEndNotices, renters } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, desc, eq } from "drizzle-orm";

/**
 * What a rental's Renter has been told about payments not paid, for the
 * rental's page (docs/plans/phase-4-slice-6.md, step 6b). Where a notice
 * stands only: never the address it went to, or its words.
 */
export interface RenterTold {
  /** By failed payment (a debit or a bond payment); none for one the Renter is not told of. */
  byPayment: ReadonlyMap<string, RenterNoticeStanding>;
  /** About their direct debit ending, the latest time it did; none if they were not to be told. */
  directDebitEnd: RenterNoticeStanding | null;
  /** The Renter's phone (a business's contact's), for the business to call them. */
  phone: string | null;
}

export async function loadRenterTold(
  database: AnyDatabase,
  operatorId: string,
  rental: { id: string; renterId: string },
): Promise<RenterTold> {
  return withTenant(database, operatorId, async (tx) => {
    const failures = await tx
      .select({
        paymentId: debitFailureNotices.paymentId,
        state: debitFailureNotices.state,
        sentAt: debitFailureNotices.sentAt,
      })
      .from(debitFailureNotices)
      .where(
        and(
          eq(debitFailureNotices.operatorId, operatorId),
          eq(debitFailureNotices.rentalId, rental.id),
          eq(debitFailureNotices.reader, "renter"),
        ),
      );
    const [directDebitEnd] = await tx
      .select({ state: mandateEndNotices.state, sentAt: mandateEndNotices.sentAt })
      .from(mandateEndNotices)
      .where(
        and(
          eq(mandateEndNotices.operatorId, operatorId),
          eq(mandateEndNotices.renterId, rental.renterId),
          eq(mandateEndNotices.reader, "renter"),
        ),
      )
      .orderBy(desc(mandateEndNotices.createdAt), desc(mandateEndNotices.id))
      .limit(1);
    const [renter] = await tx
      .select({ phone: renters.phone })
      .from(renters)
      .where(and(eq(renters.operatorId, operatorId), eq(renters.id, rental.renterId)));
    return {
      byPayment: new Map(failures.map(({ paymentId, ...standing }) => [paymentId, standing])),
      directDebitEnd: directDebitEnd ?? null,
      phone: renter?.phone ?? null,
    };
  });
}
