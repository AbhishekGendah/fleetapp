import {
  LIST_PAGE_SIZE,
  STRIPE_DISCONNECTED_CODE,
  describeErrorForLog,
  listPageBounds,
  type DebitProblemKind,
  type PaymentPurpose,
  renterShownName,
} from "@fleetapp/core";
import { recordActivity } from "@fleetapp/db/activity";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  paymentChecks,
  payments,
  rentals,
  renters,
  stripeAccounts,
  stripeCheckouts,
  vehicles,
} from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, count, desc, eq, isNotNull, lte, sql, type SQL } from "drizzle-orm";

import { recordUserChange, type ActingUser } from "../acting-user";
import { lockPaymentRental } from "../bonds/bond-records";
import { failDisconnectedPayment } from "../debits/debit-outcome";
import { RENTAL_OF_PAYMENT, VEHICLE_OF_RENTAL } from "../debits/debit-queries";
import type { PaymentDependencies } from "./payment-accounts";
import { IS_PAGE_CHECKED, IS_PAYMENT_DEALT_WITH } from "./payment-checks";
import {
  closeBondPageAsDisconnected,
  findUnsettledBondPage,
  hasNoPaymentRecorded,
  selectUnsettledBondPages,
} from "./stripe-checkouts";

const SYSTEM_ACTOR = { type: "system", id: null } as const;

/** Something of a business's still waiting on Stripe: a payment, or a bond page not settled. */
type WaitingOnStripe =
  | { kind: "payment"; id: string; rentalId: string; purpose: PaymentPurpose }
  | { kind: "bond_page"; id: string; rentalId: string };

/** How AGS is told of each thing closed: a bond payment and a bond page each on its own line. */
function problemKindOf(waiting: WaitingOnStripe): DebitProblemKind {
  if (waiting.kind === "bond_page") {
    return "bond_page_closed_on_disconnect";
  }
  return waiting.purpose === "bond" ? "bond_closed_on_disconnect" : "closed_on_disconnect";
}

/**
 * Everything of the business's still waiting on Stripe, when its Stripe
 * account is disconnected; nothing otherwise. Debits and bond payments
 * still clearing first, then bond pages not settled.
 */
async function waitingOfDisconnected(
  database: AnyDatabase,
  operatorId: string,
): Promise<WaitingOnStripe[]> {
  return withTenant(database, operatorId, async (tx) => {
    const [account] = await tx
      .select({ operatorId: stripeAccounts.operatorId })
      .from(stripeAccounts)
      .where(
        and(eq(stripeAccounts.operatorId, operatorId), isNotNull(stripeAccounts.disconnectedAt)),
      );
    if (!account) {
      return [];
    }
    const waitingPayments = await tx
      .select({ id: payments.id, rentalId: payments.rentalId, purpose: payments.purpose })
      .from(payments)
      .where(and(eq(payments.operatorId, operatorId), eq(payments.status, "pending")))
      .orderBy(payments.rentalId, payments.requestedAt, payments.id);
    const pages = await selectUnsettledBondPages(tx, operatorId);
    return [
      ...waitingPayments.map((payment) => ({ kind: "payment" as const, ...payment })),
      ...pages.map((page) => ({ kind: "bond_page" as const, ...page })),
    ];
  });
}

/**
 * Closes a bond page cut off by the disconnect and logs it against its
 * rental as the system (amount and what it was, rule 7), with whether it
 * was open or finished, so the business knows whether anyone got as far as
 * paying. The rental is locked first, as a payment being recorded for the
 * page does, so the two never cross. A page still "open" in our records
 * long past its time is closed and listed like any other: its news was
 * lost, so news of a payment may have been lost too (second review,
 * finding 2). Whether it was closed now.
 */
async function closeBondPage(
  tx: AnyTransaction,
  operatorId: string,
  page: { id: string; rentalId: string },
  now: Date,
): Promise<boolean> {
  if (!(await lockPaymentRental(tx, operatorId, page.rentalId))) {
    return false;
  }
  const found = await findUnsettledBondPage(tx, operatorId, page.id);
  if (!found || !(await closeBondPageAsDisconnected(tx, operatorId, found, now))) {
    return false;
  }
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.rental,
    entityId: page.rentalId,
    action: ACTIVITY_ACTIONS.checkoutCutOff,
    // No valuesBefore: the rental's Log lists before → after for each key, and these are not the rental's own fields.
    valuesAfter: { purpose: "bond", amountCents: found.amountCents, pageWas: found.status },
  });
  return true;
}

/**
 * Closes everything still waiting on a business whose Stripe account was
 * disconnected: its debits (docs/plans/money-fixes-before-slice-6.md, part
 * 4; money review leftover W5) and its bond payments and bond pages
 * (docs/plans/bond-at-stripe-disconnect.md). We will never hear how each
 * ended, so a payment becomes failed with our own reason and a page is
 * marked cut off, for the business to check in Stripe and record by hand
 * if it was paid. Nothing goes on the ledger or a bond. One at a time, its
 * rental locked first, so one that can't be closed never stops the rest.
 * AGS is told of each closed. Safe to run again: each is closed once.
 * Gives back how many it closed; throws once all are tried if any could
 * not be.
 */
export async function closeDisconnectedPayments(
  deps: PaymentDependencies,
  operatorId: string,
): Promise<number> {
  let closed = 0;
  let failed = 0;
  for (const waiting of await waitingOfDisconnected(deps.database, operatorId)) {
    try {
      const isClosed = await withTenant(deps.database, operatorId, (tx) =>
        waiting.kind === "payment"
          ? failDisconnectedPayment(tx, operatorId, waiting, deps.now())
          : closeBondPage(tx, operatorId, waiting, deps.now()),
      );
      if (isClosed) {
        closed += 1;
        deps.reportDebitProblem?.({ kind: problemKindOf(waiting), operatorId, id: waiting.id });
      }
    } catch (error) {
      failed += 1;
      console.error("Something waiting on a disconnected account could not be closed", {
        operatorId,
        kind: waiting.kind,
        id: waiting.id,
        ...describeErrorForLog(error),
      });
    }
  }
  if (failed > 0) {
    throw new Error(`${failed} payments of a disconnected account could not be closed`);
  }
  return closed;
}

/** A payment closed because Stripe was disconnected, as Settings → Payments lists it. */
export interface DisconnectedPaymentRow {
  id: string;
  rentalId: string;
  rego: string;
  renterName: string;
  purpose: PaymentPurpose;
  amountCents: number;
  periodStartsAt: Date | null;
  /** When the debit was asked for, or the Renter's bond payment or page was started. */
  startedAt: Date | null;
  /** A Stripe page cut off, not a payment: we don't know that anyone paid on it. */
  isStripePage: boolean;
  /**
   * For a Stripe page still live at Stripe: until when the Renter may be
   * able to pay on it. It cannot be ticked off before then.
   */
  payableUntil: Date | null;
}

/** One page of the payments closed because Stripe was disconnected that the business has still to check, and how many there are in all. */
export interface DisconnectedPayments {
  payments: DisconnectedPaymentRow[];
  total: number;
  page: number;
  pageCount: number;
}

/**
 * A business's payments, debits and bond alike, that were closed because
 * its Stripe account was disconnected and that it has still to deal with:
 * not said "Checked" of, and not recorded by hand in an entry that stands.
 */
function isPaymentToCheck(operatorId: string): SQL | undefined {
  return and(
    eq(payments.operatorId, operatorId),
    eq(payments.status, "failed"),
    eq(payments.failureCode, STRIPE_DISCONNECTED_CODE),
    sql`not ${IS_PAYMENT_DEALT_WITH}`,
  );
}

/** A business's bond pages cut off by the disconnect, with no payment known for them, still to check. */
function isPageToCheck(tx: AnyTransaction, operatorId: string): SQL | undefined {
  return and(
    eq(stripeCheckouts.operatorId, operatorId),
    eq(stripeCheckouts.purpose, "bond"),
    eq(stripeCheckouts.status, "disconnected"),
    hasNoPaymentRecorded(tx, operatorId),
    sql`not ${IS_PAGE_CHECKED}`,
  );
}

const RENTER_NAME_COLUMNS = {
  renterKind: renters.kind,
  fullName: renters.fullName,
  preferredName: renters.preferredName,
  tradingName: renters.tradingName,
} as const;

/** When a closed payment was started: a debit when asked for, a bond payment when Stripe told us of it. */
const PAYMENT_STARTED_AT =
  sql<Date>`coalesce(${payments.requestedAt}, ${payments.createdAt})`.mapWith(payments.createdAt);

function selectClosedPayments(tx: AnyTransaction, operatorId: string, limit: number) {
  return tx
    .select({
      id: payments.id,
      rentalId: payments.rentalId,
      rego: vehicles.rego,
      ...RENTER_NAME_COLUMNS,
      purpose: payments.purpose,
      amountCents: payments.amountCents,
      periodStartsAt: payments.periodStartsAt,
      startedAt: PAYMENT_STARTED_AT,
    })
    .from(payments)
    .innerJoin(rentals, RENTAL_OF_PAYMENT)
    .innerJoin(vehicles, VEHICLE_OF_RENTAL)
    .innerJoin(
      renters,
      and(eq(renters.id, payments.renterId), eq(renters.operatorId, payments.operatorId)),
    )
    .where(isPaymentToCheck(operatorId))
    .orderBy(desc(PAYMENT_STARTED_AT), desc(payments.id))
    .limit(limit);
}

function selectCutOffPages(tx: AnyTransaction, operatorId: string, limit: number) {
  return tx
    .select({
      id: stripeCheckouts.id,
      rentalId: stripeCheckouts.rentalId,
      rego: vehicles.rego,
      ...RENTER_NAME_COLUMNS,
      amountCents: stripeCheckouts.amountCents,
      startedAt: stripeCheckouts.createdAt,
      expiresAt: stripeCheckouts.expiresAt,
    })
    .from(stripeCheckouts)
    .innerJoin(
      rentals,
      and(
        eq(rentals.id, stripeCheckouts.rentalId),
        eq(rentals.operatorId, stripeCheckouts.operatorId),
      ),
    )
    .innerJoin(vehicles, VEHICLE_OF_RENTAL)
    .innerJoin(
      renters,
      and(eq(renters.id, rentals.renterId), eq(renters.operatorId, rentals.operatorId)),
    )
    .where(isPageToCheck(tx, operatorId))
    .orderBy(desc(stripeCheckouts.createdAt), desc(stripeCheckouts.id))
    .limit(limit);
}

async function countRows(rows: PromiseLike<{ total: number }[]>): Promise<number> {
  const [row] = await rows;
  return row?.total ?? 0;
}

/** The later ID first, compared as the database orders IDs (plain text order, not the reader's language). */
function byLaterId(first: DisconnectedPaymentRow, second: DisconnectedPaymentRow): number {
  if (first.id === second.id) {
    return 0;
  }
  return first.id < second.id ? 1 : -1;
}

/** Newest first; a row with no time (never the case for one asked for) goes last. The ID settles a tie, so a page never shifts. */
function byNewest(first: DisconnectedPaymentRow, second: DisconnectedPaymentRow): number {
  return (
    (second.startedAt?.getTime() ?? 0) - (first.startedAt?.getTime() ?? 0) ||
    byLaterId(first, second)
  );
}

/**
 * What of the business's was closed because its Stripe account was
 * disconnected and is still to check, newest first, a page at a time, for
 * it to check each in Stripe: debits and bond payments closed as failed,
 * and bond pages cut off. One it has said "Checked" of, or recorded by
 * hand, is no longer listed. Never bank details.
 *
 * The two kinds are read apart and put in one order here: each is read as
 * far as the end of the page asked for, which is enough to know that page.
 */
export async function loadDisconnectedPayments(
  database: AnyDatabase,
  operatorId: string,
  asked: { requestedPage: number; now: Date },
): Promise<DisconnectedPayments> {
  const { requestedPage, now } = asked;
  return withTenant(database, operatorId, async (tx) => {
    const paymentTotal = await countRows(
      tx.select({ total: count() }).from(payments).where(isPaymentToCheck(operatorId)),
    );
    const pageTotal = await countRows(
      tx.select({ total: count() }).from(stripeCheckouts).where(isPageToCheck(tx, operatorId)),
    );
    const total = paymentTotal + pageTotal;
    const { page, pageCount, offset } = listPageBounds(total, requestedPage);
    const end = offset + LIST_PAGE_SIZE;
    const closedPayments = await selectClosedPayments(tx, operatorId, end);
    const pages = await selectCutOffPages(tx, operatorId, end);
    const rows = [
      ...closedPayments.map((payment) => ({
        ...payment,
        isStripePage: false,
        payableUntil: null,
      })),
      ...pages.map(({ expiresAt, ...cutOff }) => ({
        ...cutOff,
        payableUntil: expiresAt.getTime() > now.getTime() ? expiresAt : null,
        // The database gives every bond page an amount (stripe_checkouts_amount).
        amountCents: cutOff.amountCents ?? 0,
        purpose: "bond" as const,
        periodStartsAt: null,
        isStripePage: true,
      })),
    ];
    const shown = rows
      .map(({ renterKind, fullName, preferredName, tradingName, ...row }) => ({
        ...row,
        renterName: renterShownName({ kind: renterKind, fullName, preferredName, tradingName }),
      }))
      .sort(byNewest)
      .slice(offset, end);
    return { payments: shown, total, page, pageCount };
  });
}

/** What "Checked" is said of: a payment closed by the disconnect, or a bond page cut off. */
export interface CheckedTarget {
  kind: "payment" | "page";
  id: string;
}

/** A thing on the list, as "Checked" needs it. */
interface ToCheck {
  rentalId: string;
  purpose: PaymentPurpose;
  amountCents: number;
}

/**
 * The business's own thing still on the list that can be ticked off now;
 * none if it is not listed, or is another business's (rule 1). Never a
 * Stripe page still live at Stripe: the Renter may yet pay on it, and a
 * tick cannot be taken back (review of step 6b part 2, finding B2).
 */
async function findToCheck(
  tx: AnyTransaction,
  operatorId: string,
  target: CheckedTarget,
  now: Date,
): Promise<ToCheck | null> {
  if (target.kind === "payment") {
    const [payment] = await tx
      .select({
        rentalId: payments.rentalId,
        purpose: payments.purpose,
        amountCents: payments.amountCents,
      })
      .from(payments)
      .where(and(isPaymentToCheck(operatorId), eq(payments.id, target.id)));
    return payment ?? null;
  }
  const [page] = await tx
    .select({ rentalId: stripeCheckouts.rentalId, amountCents: stripeCheckouts.amountCents })
    .from(stripeCheckouts)
    .where(
      and(
        isPageToCheck(tx, operatorId),
        eq(stripeCheckouts.id, target.id),
        lte(stripeCheckouts.expiresAt, now),
      ),
    );
  return page ? { ...page, purpose: "bond", amountCents: page.amountCents ?? 0 } : null;
}

/** Whether "Checked" was kept, with the rental whose pages it changes. */
export type MarkCheckedResult = { status: "checked"; rentalId: string } | { status: "not_listed" };

/**
 * The business says it has checked, in its Stripe account, a payment or
 * page on the list (docs/plans/phase-4-slice-6.md, step 6b part 2): who
 * and when are kept, and it leaves the list, the rental's Bond card note
 * and the Renter's link page. Nothing goes on the ledger or the bond: if it
 * was paid, it is recorded on the rental ("Record this payment"). The
 * rental is locked first, as an entry by hand takes it, so the two never
 * cross. Logged against the payment, or the rental for a page (amount and
 * what it was, rule 7). "not_listed" when it is no longer on the list
 * (pressed twice, or recorded meanwhile), or is a Stripe page the Renter
 * may still pay on at `now`: nothing is written.
 */
export async function markPaymentChecked(
  database: AnyDatabase,
  actor: ActingUser,
  target: CheckedTarget,
  now: Date,
): Promise<MarkCheckedResult> {
  return withTenant(database, actor.operatorId, async (tx) => {
    const listed = await findToCheck(tx, actor.operatorId, target, now);
    if (!listed || !(await lockPaymentRental(tx, actor.operatorId, listed.rentalId))) {
      return { status: "not_listed" as const };
    }
    // Read again now the rental is held: an entry by hand may have been made for it meanwhile.
    const toCheck = await findToCheck(tx, actor.operatorId, target, now);
    if (!toCheck) {
      return { status: "not_listed" as const };
    }
    const isPayment = target.kind === "payment";
    await tx.insert(paymentChecks).values({
      operatorId: actor.operatorId,
      rentalId: toCheck.rentalId,
      checkedByUserId: actor.userId,
      ...(isPayment ? { paymentId: target.id } : { checkoutId: target.id }),
    });
    await recordUserChange(tx, actor, {
      entityType: isPayment ? ACTIVITY_ENTITY_TYPES.payment : ACTIVITY_ENTITY_TYPES.rental,
      entityId: isPayment ? target.id : toCheck.rentalId,
      action: ACTIVITY_ACTIONS.markedChecked,
      valuesAfter: {
        purpose: toCheck.purpose,
        amountCents: toCheck.amountCents,
        // A page has no log of its own: which one it was is kept here (finding B7).
        ...(isPayment ? {} : { wasStripePage: true, checkoutId: target.id }),
      },
    });
    return { status: "checked" as const, rentalId: toCheck.rentalId };
  });
}
