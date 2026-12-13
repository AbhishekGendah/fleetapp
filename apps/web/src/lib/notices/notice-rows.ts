import {
  FAILURE_NOTICE_WORDING_VERSION,
  NOTICE_SEND_CLAIM_MS,
  RENTER_EMAIL_LIMIT_WINDOW_MS,
  type NoticeReader,
  type NoticeState,
} from "@fleetapp/core";
import { recordActivity, type ActivityEntry } from "@fleetapp/db/activity";
import type { AnyTransaction } from "@fleetapp/db/client";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  debitFailureNotices,
  mandateEndNotices,
} from "@fleetapp/db/schema";
import { and, eq, gte, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";

/**
 * The two kinds of notice the send job works (docs/plans/phase-4-slice-6.md,
 * step 6b): a failed debit or bond payment, and a direct debit that ended.
 * They keep the same columns, so one set of steps settles, claims and marks
 * either.
 */
export type NoticeKind = "failure" | "mandate_end";

const NOTICE_TABLES = { failure: debitFailureNotices, mandate_end: mandateEndNotices } as const;
const NOTICE_ENTITY_TYPES = {
  failure: ACTIVITY_ENTITY_TYPES.failureNotice,
  mandate_end: ACTIVITY_ENTITY_TYPES.mandateEndNotice,
} as const;
const SYSTEM_ACTOR = { type: "system", id: null } as const;

/** A notice named for a change: which table it is in and its row. */
export interface NoticeRef {
  kind: NoticeKind;
  id: string;
}

/** A waiting notice as the send job reads it. */
export interface WaitingNotice extends NoticeRef {
  rentalId: string;
  createdAt: Date;
  lastTriedAt: Date | null;
}

/** A change to waiting notices: what is saved, and what the log says of it. */
interface NoticeChange {
  action: ActivityEntry["action"];
  logged: Record<string, unknown>;
  values: { state: NoticeState; updatedAt: Date; sentAt?: Date; wordingVersion?: number };
}

function idsOf(notices: readonly NoticeRef[], kind: NoticeKind): string[] {
  return notices.filter((notice) => notice.kind === kind).map((notice) => notice.id);
}

/**
 * Changes waiting notices of one kind and logs each one changed (rule 19):
 * only a notice still waiting, so a run that lost a race changes nothing.
 * The log keeps the reader and the new state, never an address or the text.
 */
async function changeWaiting(
  tx: AnyTransaction,
  operatorId: string,
  kind: NoticeKind,
  ids: readonly string[],
  change: NoticeChange,
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  const table = NOTICE_TABLES[kind];
  const changed = await tx
    .update(table)
    .set(change.values)
    .where(
      and(
        eq(table.operatorId, operatorId),
        inArray(table.id, [...ids]),
        eq(table.state, "waiting"),
      ),
    )
    .returning({ id: table.id, reader: table.reader });
  for (const notice of changed) {
    await recordActivity(tx, {
      operatorId,
      actor: SYSTEM_ACTOR,
      entityType: NOTICE_ENTITY_TYPES[kind],
      entityId: notice.id,
      action: change.action,
      valuesAfter: { reader: notice.reader, ...change.logged },
    });
  }
}

async function changeEachKind(
  tx: AnyTransaction,
  operatorId: string,
  notices: readonly NoticeRef[],
  change: NoticeChange,
): Promise<void> {
  for (const kind of Object.keys(NOTICE_TABLES) as NoticeKind[]) {
    await changeWaiting(tx, operatorId, kind, idsOf(notices, kind), change);
  }
}

/** Ends notices that will never be sent: held, withdrawn, covered, given up, no address. */
export function settleNotices(
  tx: AnyTransaction,
  operatorId: string,
  notices: readonly NoticeRef[],
  state: Exclude<NoticeState, "waiting" | "sent">,
  now: Date,
): Promise<void> {
  return changeEachKind(tx, operatorId, notices, {
    action: ACTIVITY_ACTIONS.updated,
    logged: { state },
    values: { state, updatedAt: now },
  });
}

/**
 * Takes each notice for this run before its email is sent, and counts the
 * try, so a send cut off part way is still counted. Only a notice still
 * waiting that no run has taken in the last `NOTICE_SEND_CLAIM_MS`: two
 * runs at once never both take one, whatever each read beforehand. Gives
 * back the ones taken; the rest are another run's. Not logged: nothing a
 * person would look up.
 */
export async function claimNotices(
  tx: AnyTransaction,
  operatorId: string,
  notices: readonly NoticeRef[],
  now: Date,
): Promise<NoticeRef[]> {
  const freeSince = new Date(now.getTime() - NOTICE_SEND_CLAIM_MS);
  const claimed: NoticeRef[] = [];
  for (const kind of Object.keys(NOTICE_TABLES) as NoticeKind[]) {
    const ids = idsOf(notices, kind);
    if (ids.length === 0) {
      continue;
    }
    const table = NOTICE_TABLES[kind];
    const rows = await tx
      .update(table)
      .set({ tries: sql`${table.tries} + 1`, lastTriedAt: now, updatedAt: now })
      .where(
        and(
          eq(table.operatorId, operatorId),
          inArray(table.id, ids),
          eq(table.state, "waiting"),
          or(isNull(table.lastTriedAt), lte(table.lastTriedAt, freeSince)),
        ),
      )
      .returning({ id: table.id });
    claimed.push(...rows.map((row) => ({ kind, id: row.id })));
  }
  return claimed;
}

/** Marks the notices that went in one email as sent: one shared time, and the wording they went in. */
export function markNoticesSent(
  tx: AnyTransaction,
  operatorId: string,
  notices: readonly NoticeRef[],
  sentAt: Date,
): Promise<void> {
  return changeEachKind(tx, operatorId, notices, {
    action: ACTIVITY_ACTIONS.sent,
    logged: { state: "sent", wordingVersion: FAILURE_NOTICE_WORDING_VERSION },
    values: {
      state: "sent",
      sentAt,
      wordingVersion: FAILURE_NOTICE_WORDING_VERSION,
      updatedAt: sentAt,
    },
  });
}

/**
 * When the rental's Renter was emailed about a failure in the window the
 * limits look back over, of either kind. Notices that went in one email
 * share a time (`renterEmailLimitReached` counts each time once).
 */
export async function selectRenterEmailTimes(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  now: Date,
): Promise<Date[]> {
  const since = new Date(now.getTime() - RENTER_EMAIL_LIMIT_WINDOW_MS);
  const times: Date[] = [];
  for (const table of Object.values(NOTICE_TABLES)) {
    const rows = await tx
      .select({ sentAt: table.sentAt })
      .from(table)
      .where(
        and(
          eq(table.operatorId, operatorId),
          eq(table.rentalId, rentalId),
          eq(table.reader, "renter"),
          eq(table.state, "sent"),
          gte(table.sentAt, since),
        ),
      );
    times.push(...rows.flatMap((row) => (row.sentAt ? [row.sentAt] : [])));
  }
  return times;
}

/** The condition every "what is waiting for this reader" read shares. */
export function isWaitingFor(
  table: (typeof NOTICE_TABLES)[NoticeKind],
  operatorId: string,
  reader: NoticeReader,
): SQL | undefined {
  return and(
    eq(table.operatorId, operatorId),
    eq(table.reader, reader),
    eq(table.state, "waiting"),
  );
}
