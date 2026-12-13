import {
  debitFailureRule,
  type DebitFailureSource,
  type NoticeReader,
  type PaymentMethod,
  type PaymentPurpose,
  type PaymentStatus,
  type RenterNoticeStanding,
} from "@fleetapp/core";
import type { AnyTransaction } from "@fleetapp/db/client";
import {
  debitFailureNotices,
  debitItems,
  ledgerLines,
  mandateEndNotices,
  payments,
  rentals,
  renters,
  vehicles,
} from "@fleetapp/db/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { VEHICLE_OF_RENTAL } from "../debits/debit-queries";
import { RENTER_OF_RENTAL } from "../rentals/rental-queries";
import { isWaitingFor, type WaitingNotice } from "./notice-rows";

/** A failed debit or bond payment waiting to be told, with the payment as it stands now. */
export interface WaitingFailureNotice extends WaitingNotice {
  kind: "failure";
  payment: {
    id: string;
    purpose: PaymentPurpose;
    method: PaymentMethod;
    amountCents: number;
    status: PaymentStatus;
    failureCode: string | null;
    failureSource: DebitFailureSource | null;
  };
}

/** A direct debit's end waiting to be told. */
export interface WaitingMandateEndNotice extends WaitingNotice {
  kind: "mandate_end";
  renterId: string;
  mandateId: string;
  /** A failed debit's notice for the same reader already says this direct debit ended. */
  isCovered: boolean;
}

/** Which of a reader's waiting notices to read: one rental's, or the business's oldest. */
type WaitingScope = { rentalId: string } | { limit: number };

/** The reader's waiting failure notices, oldest first. */
export async function selectWaitingFailureNotices(
  tx: AnyTransaction,
  operatorId: string,
  reader: NoticeReader,
  scope: WaitingScope,
): Promise<WaitingFailureNotice[]> {
  const query = tx
    .select({
      id: debitFailureNotices.id,
      rentalId: debitFailureNotices.rentalId,
      createdAt: debitFailureNotices.createdAt,
      lastTriedAt: debitFailureNotices.lastTriedAt,
      payment: {
        id: payments.id,
        purpose: payments.purpose,
        method: payments.method,
        amountCents: payments.amountCents,
        status: payments.status,
        failureCode: payments.failureCode,
        failureSource: payments.failureSource,
      },
    })
    .from(debitFailureNotices)
    .innerJoin(
      payments,
      and(
        eq(payments.id, debitFailureNotices.paymentId),
        eq(payments.operatorId, debitFailureNotices.operatorId),
      ),
    )
    .where(
      and(
        isWaitingFor(debitFailureNotices, operatorId, reader),
        "rentalId" in scope ? eq(debitFailureNotices.rentalId, scope.rentalId) : undefined,
      ),
    )
    .orderBy(asc(debitFailureNotices.createdAt), asc(debitFailureNotices.id));
  const rows = await ("limit" in scope ? query.limit(scope.limit) : query);
  return rows.map((row) => ({ kind: "failure", ...row }));
}

/**
 * The direct debits (of these) whose end a failed debit's notice for this
 * reader already tells: the debit used that direct debit and failed with a
 * code that ends it. Whatever became of that notice: it is the one place
 * its reader is told, or shown why not.
 */
async function coveredMandateIds(
  tx: AnyTransaction,
  operatorId: string,
  reader: NoticeReader,
  mandateIds: readonly string[],
): Promise<Set<string>> {
  if (mandateIds.length === 0) {
    return new Set();
  }
  const failures = await tx
    .select({ mandateId: payments.mandateId, failureCode: payments.failureCode })
    .from(debitFailureNotices)
    .innerJoin(
      payments,
      and(
        eq(payments.id, debitFailureNotices.paymentId),
        eq(payments.operatorId, debitFailureNotices.operatorId),
      ),
    )
    .where(
      and(
        eq(debitFailureNotices.operatorId, operatorId),
        eq(debitFailureNotices.reader, reader),
        inArray(payments.mandateId, [...mandateIds]),
      ),
    );
  return new Set(
    failures.flatMap((failure) =>
      failure.mandateId !== null && debitFailureRule(failure.failureCode).hasDirectDebitEnded
        ? [failure.mandateId]
        : [],
    ),
  );
}

/** The reader's waiting "direct debit ended" notices, oldest first, each marked if a failure's notice covers it. */
export async function selectWaitingMandateEndNotices(
  tx: AnyTransaction,
  operatorId: string,
  reader: NoticeReader,
  scope: WaitingScope,
): Promise<WaitingMandateEndNotice[]> {
  const query = tx
    .select({
      id: mandateEndNotices.id,
      rentalId: mandateEndNotices.rentalId,
      renterId: mandateEndNotices.renterId,
      mandateId: mandateEndNotices.mandateId,
      createdAt: mandateEndNotices.createdAt,
      lastTriedAt: mandateEndNotices.lastTriedAt,
    })
    .from(mandateEndNotices)
    .where(
      and(
        isWaitingFor(mandateEndNotices, operatorId, reader),
        "rentalId" in scope ? eq(mandateEndNotices.rentalId, scope.rentalId) : undefined,
      ),
    )
    .orderBy(asc(mandateEndNotices.createdAt), asc(mandateEndNotices.id));
  const rows = await ("limit" in scope ? query.limit(scope.limit) : query);
  const covered = await coveredMandateIds(
    tx,
    operatorId,
    reader,
    rows.map((row) => row.mandateId),
  );
  return rows.map((row) => ({
    kind: "mandate_end",
    ...row,
    isCovered: covered.has(row.mandateId),
  }));
}

/** The rentals with a notice waiting for their Renter, of either kind. */
export async function selectRentalsWithRenterNotices(
  tx: AnyTransaction,
  operatorId: string,
): Promise<string[]> {
  const rentalIds: string[] = [];
  for (const table of [debitFailureNotices, mandateEndNotices]) {
    const rows = await tx
      .selectDistinct({ rentalId: table.rentalId })
      .from(table)
      .where(isWaitingFor(table, operatorId, "renter"));
    rentalIds.push(...rows.map((row) => row.rentalId));
  }
  return [...new Set(rentalIds)].sort();
}

/** Who and what a notice is about, as its emails name them. */
export interface NoticeParty {
  rentalId: string;
  renterId: string;
  /** The Renter as the business knows them: a person's name, or a business's legal name. */
  renterName: string;
  /** Who the Renter's own email greets: a business's contact (the email is theirs), else the Renter. */
  greetingName: string;
  /** The Renter's email, or a business Renter's contact's. Never a driver's. */
  renterEmail: string | null;
  isRenterArchived: boolean;
  isPaused: boolean;
  /** e.g. "1ABC234 Toyota Corolla". */
  rentalSummary: string;
}

/** The party of each of these rentals. */
export async function selectNoticeParties(
  tx: AnyTransaction,
  operatorId: string,
  rentalIds: readonly string[],
): Promise<Map<string, NoticeParty>> {
  if (rentalIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      rentalId: rentals.id,
      renterId: rentals.renterId,
      renterName: renters.fullName,
      greetingName: sql<string>`coalesce(${renters.contactName}, ${renters.fullName})`,
      renterEmail: renters.email,
      isRenterArchived: sql<boolean>`${renters.archivedAt} is not null`,
      isPaused: sql<boolean>`${rentals.debitsPausedAt} is not null`,
      rentalSummary: sql<string>`${vehicles.rego} || ' ' || ${vehicles.make} || ' ' || ${vehicles.model}`,
    })
    .from(rentals)
    .innerJoin(renters, RENTER_OF_RENTAL)
    .innerJoin(vehicles, VEHICLE_OF_RENTAL)
    .where(and(eq(rentals.operatorId, operatorId), inArray(rentals.id, [...rentalIds])));
  return new Map(rows.map((row) => [row.rentalId, row]));
}

/** What each of these debits was for: its charges as the Renter reads them, oldest first. */
export async function selectDebitForLines(
  tx: AnyTransaction,
  operatorId: string,
  paymentIds: readonly string[],
): Promise<Map<string, string[]>> {
  if (paymentIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({ paymentId: debitItems.paymentId, description: ledgerLines.description })
    .from(debitItems)
    .innerJoin(
      ledgerLines,
      and(
        eq(ledgerLines.id, debitItems.ledgerLineId),
        eq(ledgerLines.operatorId, debitItems.operatorId),
      ),
    )
    .where(
      and(eq(debitItems.operatorId, operatorId), inArray(debitItems.paymentId, [...paymentIds])),
    )
    .orderBy(asc(ledgerLines.effectiveOn), asc(ledgerLines.createdAt), asc(ledgerLines.id));
  const forLines = new Map<string, string[]>();
  for (const row of rows) {
    if (row.paymentId === null) {
      continue;
    }
    const known = forLines.get(row.paymentId) ?? [];
    forLines.set(
      row.paymentId,
      known.includes(row.description) ? known : [...known, row.description],
    );
  }
  return forLines;
}

/** Which notices to read the Renter's standing from, and what they are keyed by. */
const RENTER_STANDING_SOURCES = {
  failure: { table: debitFailureNotices, key: debitFailureNotices.paymentId },
  mandate_end: { table: mandateEndNotices, key: mandateEndNotices.mandateId },
} as const;

/**
 * Where the Renter's own notice stands for each of these payments
 * ("failure") or direct debits ("mandate_end"); none for one the Renter is
 * not told of.
 */
export async function selectRenterStandings(
  tx: AnyTransaction,
  operatorId: string,
  kind: keyof typeof RENTER_STANDING_SOURCES,
  keys: readonly string[],
): Promise<Map<string, RenterNoticeStanding>> {
  if (keys.length === 0) {
    return new Map();
  }
  const { table, key } = RENTER_STANDING_SOURCES[kind];
  const rows = await tx
    .select({ key, state: table.state, sentAt: table.sentAt })
    .from(table)
    .where(
      and(eq(table.operatorId, operatorId), eq(table.reader, "renter"), inArray(key, [...keys])),
    );
  return new Map(rows.map(({ key: standingOf, ...standing }) => [standingOf, standing]));
}
