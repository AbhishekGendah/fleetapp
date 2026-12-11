import {
  STRIPE_DISCONNECTED_CODE,
  describeErrorForLog,
  type DebitProblemKind,
  type PaymentPurpose,
  renterShownName,
  wasPageOverBeforeDisconnect,
} from "@fleetapp/core";
import { recordActivity } from "@fleetapp/db/activity";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  payments,
  rentals,
  renters,
  stripeAccounts,
  stripeCheckouts,
  vehicles,
} from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, count, desc, eq, isNotNull, notExists, sql, type SQL } from "drizzle-orm";

import { lockPaymentRental } from "../bonds/bond-records";
import { failDisconnectedPayment } from "../debits/debit-outcome";
import { RENTAL_OF_PAYMENT, VEHICLE_OF_RENTAL } from "../debits/debit-queries";
import type { PaymentDependencies } from "./payment-accounts";
import {
  closeBondPageAsDisconnected,
  findUnsettledBondPage,
  selectUnsettledBondPages,
  settleCheckout,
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

/** A disconnected business's things still waiting on Stripe, and when it was disconnected. */
interface WaitingOfDisconnected {
  disconnectedAt: Date;
  waiting: WaitingOnStripe[];
}

/**
 * Everything of the business's still waiting on Stripe, when its Stripe
 * account is disconnected; null otherwise. Debits and bond payments still
 * clearing first, then bond pages not settled.
 */
async function waitingOfDisconnected(
  database: AnyDatabase,
  operatorId: string,
): Promise<WaitingOfDisconnected | null> {
  return withTenant(database, operatorId, async (tx) => {
    const [account] = await tx
      .select({ disconnectedAt: stripeAccounts.disconnectedAt })
      .from(stripeAccounts)
      .where(
        and(eq(stripeAccounts.operatorId, operatorId), isNotNull(stripeAccounts.disconnectedAt)),
      );
    if (!account?.disconnectedAt) {
      return null;
    }
    const waitingPayments = await tx
      .select({ id: payments.id, rentalId: payments.rentalId, purpose: payments.purpose })
      .from(payments)
      .where(and(eq(payments.operatorId, operatorId), eq(payments.status, "pending")))
      .orderBy(payments.rentalId, payments.requestedAt, payments.id);
    const pages = await selectUnsettledBondPages(tx, operatorId);
    return {
      disconnectedAt: account.disconnectedAt,
      waiting: [
        ...waitingPayments.map((payment) => ({ kind: "payment" as const, ...payment })),
        ...pages.map((page) => ({ kind: "bond_page" as const, ...page })),
      ],
    };
  });
}

/**
 * Closes a bond page cut off by the disconnect and logs it against its
 * rental as the system (amount and what it was, rule 7), with whether it
 * was open or finished, so the business knows whether anyone got as far as
 * paying. The rental is locked first, as a payment being recorded for the
 * page does, so the two never cross. A page that was over long before the
 * disconnect was not cut off by it: only its "expired" news was lost, so it
 * is marked expired and nobody is asked to check it. Whether it was closed
 * as cut off now.
 */
async function closeBondPage(
  tx: AnyTransaction,
  operatorId: string,
  page: { id: string; rentalId: string },
  times: { now: Date; disconnectedAt: Date },
): Promise<boolean> {
  if (!(await lockPaymentRental(tx, operatorId, page.rentalId))) {
    return false;
  }
  const found = await findUnsettledBondPage(tx, operatorId, page.id);
  if (!found) {
    return false;
  }
  if (
    found.status === "open" &&
    wasPageOverBeforeDisconnect(found.expiresAt, times.disconnectedAt)
  ) {
    await settleCheckout(
      tx,
      operatorId,
      { sessionId: found.sessionId, isComplete: false, isExpired: true },
      times.now,
    );
    return false;
  }
  if (!(await closeBondPageAsDisconnected(tx, operatorId, found, times.now))) {
    return false;
  }
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.rental,
    entityId: page.rentalId,
    action: ACTIVITY_ACTIONS.checkoutCutOff,
    valuesBefore: { status: found.status },
    valuesAfter: { status: "disconnected", purpose: "bond", amountCents: found.amountCents },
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
  const found = await waitingOfDisconnected(deps.database, operatorId);
  if (!found) {
    return 0;
  }
  let closed = 0;
  let failed = 0;
  for (const waiting of found.waiting) {
    try {
      const isClosed = await withTenant(deps.database, operatorId, (tx) =>
        waiting.kind === "payment"
          ? failDisconnectedPayment(tx, operatorId, waiting, deps.now())
          : closeBondPage(tx, operatorId, waiting, {
              now: deps.now(),
              disconnectedAt: found.disconnectedAt,
            }),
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
}

/** The most the page lists; it says how many there are in all when there are more. */
export const DISCONNECTED_PAYMENTS_SHOWN = 50;

/** The payments closed because Stripe was disconnected: the newest, and how many there are in all. */
export interface DisconnectedPayments {
  payments: DisconnectedPaymentRow[];
  total: number;
}

/** A business's payments, debits and bond alike, that were closed because its Stripe account was disconnected. */
function isClosedOnDisconnect(operatorId: string): SQL | undefined {
  return and(
    eq(payments.operatorId, operatorId),
    eq(payments.status, "failed"),
    eq(payments.failureCode, STRIPE_DISCONNECTED_CODE),
  );
}

/** A business's bond pages cut off by the disconnect, with no payment known for them. */
function isPageCutOff(tx: AnyTransaction, operatorId: string): SQL | undefined {
  return and(
    eq(stripeCheckouts.operatorId, operatorId),
    eq(stripeCheckouts.purpose, "bond"),
    eq(stripeCheckouts.status, "disconnected"),
    notExists(
      tx
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.operatorId, operatorId),
            eq(payments.stripeCheckoutSessionId, stripeCheckouts.stripeCheckoutSessionId),
          ),
        ),
    ),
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

function selectClosedPayments(tx: AnyTransaction, operatorId: string) {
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
    .where(isClosedOnDisconnect(operatorId))
    .orderBy(desc(PAYMENT_STARTED_AT), desc(payments.id))
    .limit(DISCONNECTED_PAYMENTS_SHOWN);
}

function selectCutOffPages(tx: AnyTransaction, operatorId: string) {
  return tx
    .select({
      id: stripeCheckouts.id,
      rentalId: stripeCheckouts.rentalId,
      rego: vehicles.rego,
      ...RENTER_NAME_COLUMNS,
      amountCents: stripeCheckouts.amountCents,
      startedAt: stripeCheckouts.createdAt,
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
    .where(isPageCutOff(tx, operatorId))
    .orderBy(desc(stripeCheckouts.createdAt), desc(stripeCheckouts.id))
    .limit(DISCONNECTED_PAYMENTS_SHOWN);
}

async function countRows(rows: PromiseLike<{ total: number }[]>): Promise<number> {
  const [row] = await rows;
  return row?.total ?? 0;
}

/** Newest first; a row with no time (never the case for one asked for) goes last. */
function byNewest(first: DisconnectedPaymentRow, second: DisconnectedPaymentRow): number {
  return (second.startedAt?.getTime() ?? 0) - (first.startedAt?.getTime() ?? 0);
}

/**
 * What of the business's was closed because its Stripe account was
 * disconnected, newest first, for it to check each in Stripe: debits and
 * bond payments closed as failed, and bond pages cut off. Never bank
 * details.
 */
export async function loadDisconnectedPayments(
  database: AnyDatabase,
  operatorId: string,
): Promise<DisconnectedPayments> {
  const listed = await withTenant(database, operatorId, async (tx) => ({
    paymentTotal: await countRows(
      tx.select({ total: count() }).from(payments).where(isClosedOnDisconnect(operatorId)),
    ),
    pageTotal: await countRows(
      tx.select({ total: count() }).from(stripeCheckouts).where(isPageCutOff(tx, operatorId)),
    ),
    closedPayments: await selectClosedPayments(tx, operatorId),
    pages: await selectCutOffPages(tx, operatorId),
  }));
  const rows = [
    ...listed.closedPayments.map((payment) => ({ ...payment, isStripePage: false })),
    ...listed.pages.map((page) => ({
      ...page,
      // The database gives every bond page an amount (stripe_checkouts_amount).
      amountCents: page.amountCents ?? 0,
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
    .slice(0, DISCONNECTED_PAYMENTS_SHOWN);
  return { payments: shown, total: listed.paymentTotal + listed.pageTotal };
}
