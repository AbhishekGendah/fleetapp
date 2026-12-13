import type { RenterNoticeStanding } from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";
import {
  debitFailureNotices,
  mandateEndNotices,
  paymentMandates,
  renters,
} from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, asc, desc, eq } from "drizzle-orm";

/**
 * What a rental's Renter has been told about payments not paid, for the
 * rental's page (docs/plans/phase-4-slice-6.md, step 6b). Where a notice
 * stands only: never the address it went to, or its words.
 */
export interface RenterTold {
  /** By failed payment (a debit or a bond payment); none for one the Renter is not told of. */
  byPayment: ReadonlyMap<string, RenterNoticeStanding>;
  /** About the end of their latest direct debit; none if they were not to be told of that one. */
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
      )
      // A payment's latest notice wins, should it ever have two.
      .orderBy(asc(debitFailureNotices.createdAt), asc(debitFailureNotices.id));
    // The direct debit the page shows as ended is the Renter's latest: an older one's notice says nothing of it.
    const [latestMandate] = await tx
      .select({ id: paymentMandates.id })
      .from(paymentMandates)
      .where(
        and(
          eq(paymentMandates.operatorId, operatorId),
          eq(paymentMandates.renterId, rental.renterId),
        ),
      )
      .orderBy(desc(paymentMandates.createdAt), desc(paymentMandates.id))
      .limit(1);
    const [directDebitEnd] = latestMandate
      ? await tx
          .select({ state: mandateEndNotices.state, sentAt: mandateEndNotices.sentAt })
          .from(mandateEndNotices)
          .where(
            and(
              eq(mandateEndNotices.operatorId, operatorId),
              eq(mandateEndNotices.mandateId, latestMandate.id),
              eq(mandateEndNotices.reader, "renter"),
            ),
          )
      : [];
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
