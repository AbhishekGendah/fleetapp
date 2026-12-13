import {
  isNoticeLapsed,
  plannedPartsLeft,
  type ChargeNoticeTerms,
  type DebitCollectionPlan,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import { qualified } from "@fleetapp/db/qualified";
import { debitItems, debitNotices, debitPlans } from "@fleetapp/db/schema";
import { and, eq, sql } from "drizzle-orm";

import { inRentalScope, type RentalScope } from "./debit-facts";
import { debitRoomOf } from "./debit-room";

/**
 * A one-off charge's plan's current notice (docs/plans/one-off-charge-notice.md):
 * join with NOTICE_OF_PLAN, select PLAN_NOTICE_COLUMNS. The database voids a
 * plan's notice on any change of its terms, so the one it points at states
 * them exactly.
 */
export const NOTICE_OF_PLAN = and(
  eq(debitNotices.id, debitPlans.noticeId),
  eq(debitNotices.operatorId, debitPlans.operatorId),
);

export const PLAN_NOTICE_COLUMNS = {
  noticeId: debitNotices.id,
  noticeDate: debitNotices.noticeDate,
  partsBefore: debitNotices.partsBefore,
};

/**
 * Every one-off charge's plan on the rentals in scope, each with its current
 * notice (PLAN_NOTICE_COLUMNS, all null when it has none).
 */
export async function selectPlansWithNotices(
  tx: AnyTransaction,
  operatorId: string,
  scope: RentalScope,
): Promise<PlanWithNotice[]> {
  return tx
    .select({
      rentalId: debitPlans.rentalId,
      lineId: debitPlans.ledgerLineId,
      plan: debitPlans.plan,
      weeks: debitPlans.weeks,
      ...PLAN_NOTICE_COLUMNS,
    })
    .from(debitPlans)
    .leftJoin(debitNotices, NOTICE_OF_PLAN)
    .where(and(eq(debitPlans.operatorId, operatorId), inRentalScope(debitPlans.rentalId, scope)));
}

/**
 * How many parts of a plan's charge are dealt with (in a debit, or left out
 * of one with nothing left to take), for a query that selects from the
 * plans: within the plan's own business (rule 1). Parts, not rows: a part
 * tried again has a row for each try and is still one part.
 */
export const PARTS_DEALT_WITH =
  sql<number>`(select count(distinct ${qualified(debitItems.instalment)}) from ${debitItems}
  where ${qualified(debitItems.ledgerLineId)} = ${qualified(debitPlans.ledgerLineId)}
    and ${qualified(debitItems.operatorId)} = ${qualified(debitPlans.operatorId)})`.mapWith(Number);

/** A plan's notice as selected with PLAN_NOTICE_COLUMNS (all null when it has none). */
export interface SelectedNotice {
  noticeId: string | null;
  noticeDate: string | null;
  partsBefore: number | null;
}

/** A one-off charge's plan with its current notice, if any. */
export interface PlanWithNotice extends SelectedNotice {
  rentalId: string;
  lineId: string;
  plan: DebitCollectionPlan;
  weeks: number | null;
}

/**
 * The notice that still covers the plan's next part on `today` (the
 * business's day): none when it has none, or it has lapsed (its part's
 * window passed with nothing debited), so a new email is needed.
 */
export function currentNoticeOf(
  selected: SelectedNotice,
  partsDealtWith: number,
  today: string,
): (ChargeNoticeTerms & { id: string }) | null {
  if (!selected.noticeId || !selected.noticeDate || selected.partsBefore === null) {
    return null;
  }
  const notice = {
    id: selected.noticeId,
    noticeDate: selected.noticeDate,
    partsBefore: selected.partsBefore,
  };
  return isNoticeLapsed(notice, partsDealtWith + 1, today) ? null : notice;
}

/** What a planned charge's next part would take: the whole charge, or a split's next share. */
export function nextPartCents(
  plan: { plan: DebitCollectionPlan; weeks: number | null; partsDealtWith: number },
  amountCents: number,
): number {
  return plannedPartsLeft(plan, amountCents, plan.partsDealtWith)[0] ?? 0;
}

/**
 * Whether a charge's part of this many cents would take nothing now, as the
 * debit run would size it: what is still owing on the charge itself, less
 * what is already on its way, leaves nothing (or under 50c) for it, or
 * money on its way for something else covers it for now. Such a charge is
 * covered (paid another way): no debit tonight, so no notice is emailed
 * for it.
 */
export async function coveredOnRental(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<(ledgerLineId: string, partCents: number) => boolean> {
  const room = await debitRoomOf(tx, operatorId, rentalId);
  return (ledgerLineId, partCents) =>
    room.outcomes([{ ledgerLineId, plannedCents: partCents }])[0]?.kind !== "taken";
}
