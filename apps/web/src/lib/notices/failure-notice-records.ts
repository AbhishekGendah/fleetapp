import { failureNoticeReaders, NOTICE_READERS } from "@fleetapp/core";
import { recordActivity } from "@fleetapp/db/activity";
import type { AnyTransaction } from "@fleetapp/db/client";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  debitFailureNotices,
  mandateEndNotices,
  rentals,
} from "@fleetapp/db/schema";
import { and, asc, eq, sql } from "drizzle-orm";

import { mandatesAboutAccountHolder } from "./notice-queries";

const SYSTEM_ACTOR = { type: "system", id: null } as const;

/**
 * The notices of a failed debit or bond payment (docs/plans/phase-4-slice-6.md,
 * step 6b), written in the same step that records the failure, under the
 * rental's lock: the business always, the Renter only when their own bank
 * did not pay (`failureNoticeReaders`). One per payment, reader and reason
 * for good, so Stripe's message arriving twice, or the follow-up reading
 * the same failure, adds nothing, while a debit marked "not sent" that
 * Stripe had after all and the bank then bounced is told again. Nothing is
 * sent here: the follow-up job sends what is waiting.
 */
export async function addFailureNotices(
  tx: AnyTransaction,
  operatorId: string,
  payment: { id: string; rentalId: string },
  failureCode: string | null,
  now: Date,
): Promise<void> {
  const added = await tx
    .insert(debitFailureNotices)
    .values(
      failureNoticeReaders(failureCode).map((reader) => ({
        operatorId,
        rentalId: payment.rentalId,
        paymentId: payment.id,
        failureCode,
        reader,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: debitFailureNotices.id, reader: debitFailureNotices.reader });
  for (const notice of added) {
    await recordActivity(tx, {
      operatorId,
      actor: SYSTEM_ACTOR,
      entityType: ACTIVITY_ENTITY_TYPES.failureNotice,
      entityId: notice.id,
      action: ACTIVITY_ACTIONS.created,
      valuesAfter: {
        paymentId: payment.id,
        rentalId: payment.rentalId,
        reader: notice.reader,
        failureCode,
      },
    });
  }
}

/**
 * The rental a direct debit's end is told about: the Renter's rental that
 * is out, the one out longest when a business Renter has several. One whose
 * debits are paused only if none other is out: its Renter is not emailed
 * while it is. None out, nobody is told: there is nothing to collect by
 * direct debit.
 */
async function rentalOutOf(
  tx: AnyTransaction,
  operatorId: string,
  renterId: string,
): Promise<string | null> {
  const [rental] = await tx
    .select({ id: rentals.id })
    .from(rentals)
    .where(
      and(
        eq(rentals.operatorId, operatorId),
        eq(rentals.renterId, renterId),
        eq(rentals.status, "active"),
      ),
    )
    .orderBy(
      asc(sql`${rentals.debitsPausedAt} is not null`),
      asc(rentals.handedOverAt),
      asc(rentals.id),
    )
    .limit(1);
  return rental?.id ?? null;
}

/**
 * The notices of a direct debit that was working and has ended, for the
 * business and the Renter: written as its end is recorded, once per direct
 * debit. Never called for one a newer direct debit replaced. Only the
 * business's when a debit under it failed with a reason about the account
 * holder (the send job checks again, for a failure that arrives after).
 */
export async function addMandateEndNotices(
  tx: AnyTransaction,
  operatorId: string,
  mandate: { id: string; renterId: string },
  now: Date,
): Promise<void> {
  const rentalId = await rentalOutOf(tx, operatorId, mandate.renterId);
  if (rentalId === null) {
    return;
  }
  const aboutAccountHolder = await mandatesAboutAccountHolder(tx, operatorId, [mandate.id]);
  const readers = NOTICE_READERS.filter(
    (reader) => reader !== "renter" || !aboutAccountHolder.has(mandate.id),
  );
  const added = await tx
    .insert(mandateEndNotices)
    .values(
      readers.map((reader) => ({
        operatorId,
        renterId: mandate.renterId,
        rentalId,
        mandateId: mandate.id,
        reader,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: mandateEndNotices.id, reader: mandateEndNotices.reader });
  for (const notice of added) {
    await recordActivity(tx, {
      operatorId,
      actor: SYSTEM_ACTOR,
      entityType: ACTIVITY_ENTITY_TYPES.mandateEndNotice,
      entityId: notice.id,
      action: ACTIVITY_ACTIONS.created,
      valuesAfter: { mandateId: mandate.id, rentalId, reader: notice.reader },
    });
  }
}
