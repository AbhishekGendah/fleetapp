import {
  ACCOUNT_HOLDER_FAILURE_CODES,
  hasFailureEndedDirectDebit,
  type DebitFailureSource,
  type NoticeReader,
  type PaymentMethod,
  type PaymentPurpose,
  type RentModel,
  type RentalStatus,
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
import { rentalRetrySettingsOf } from "../debits/debit-retry-records";
import { RENTER_OF_RENTAL } from "../rentals/rental-queries";
import { isWaitingFor, type WaitingNotice } from "./notice-rows";

/** A failed debit or bond payment waiting to be told, with the payment as it stands now. */
export interface WaitingFailureNotice extends WaitingNotice {
  kind: "failure";
  /** The failure this notice tells: the payment's code when it was written. */
  failureCode: string | null;
  payment: {
    id: string;
    /** The direct debit it was taken under; none for a bond paid on Stripe's page. */
    mandateId: string | null;
    purpose: PaymentPurpose;
    method: PaymentMethod;
    amountCents: number;
    status: PaymentStatus;
    failureCode: string | null;
    failureSource: DebitFailureSource | null;
  };
}

/**
 * Where a failed debit's notice that also tells of a direct debit's end
 * stands: sent, or still waiting to be. None when there is no such notice,
 * or it ended without being sent (withdrawn, held, given up).
 */
export type CoveringNotice = "sent" | "waiting" | null;

/** A direct debit's end waiting to be told. */
export interface WaitingMandateEndNotice extends WaitingNotice {
  kind: "mandate_end";
  renterId: string;
  mandateId: string;
  /** A failed debit's notice for the same reader that says this direct debit ended. */
  covering: CoveringNotice;
  /** It ended with a failure about the account holder: the Renter's address is never emailed. */
  isAboutAccountHolder: boolean;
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
      failureCode: debitFailureNotices.failureCode,
      payment: {
        id: payments.id,
        mandateId: payments.mandateId,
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
 * For each of these direct debits, where a failed debit's notice for this
 * reader that tells of its end stands: the debit used that direct debit
 * and failed with a code that ends it. Only a notice sent or still to be:
 * one withdrawn, held or given up told its reader nothing.
 */
async function coveringNotices(
  tx: AnyTransaction,
  operatorId: string,
  reader: NoticeReader,
  mandateIds: readonly string[],
): Promise<Map<string, CoveringNotice>> {
  if (mandateIds.length === 0) {
    return new Map();
  }
  const failures = await tx
    .select({
      mandateId: payments.mandateId,
      purpose: payments.purpose,
      failureCode: debitFailureNotices.failureCode,
      state: debitFailureNotices.state,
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
        eq(debitFailureNotices.operatorId, operatorId),
        eq(debitFailureNotices.reader, reader),
        inArray(debitFailureNotices.state, ["waiting", "sent"]),
        inArray(payments.mandateId, [...mandateIds]),
      ),
    );
  const covering = new Map<string, CoveringNotice>();
  for (const failure of failures) {
    if (failure.mandateId === null || !hasFailureEndedDirectDebit(failure)) {
      continue;
    }
    const isSent = failure.state === "sent" || covering.get(failure.mandateId) === "sent";
    covering.set(failure.mandateId, isSent ? "sent" : "waiting");
  }
  return covering;
}

/** The direct debits (of these) a debit failed under with a reason about the account holder. */
export async function mandatesAboutAccountHolder(
  tx: AnyTransaction,
  operatorId: string,
  mandateIds: readonly string[],
): Promise<Set<string>> {
  if (mandateIds.length === 0) {
    return new Set();
  }
  const rows = await tx
    .selectDistinct({ mandateId: payments.mandateId })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, operatorId),
        inArray(payments.mandateId, [...mandateIds]),
        eq(payments.status, "failed"),
        inArray(payments.failureCode, [...ACCOUNT_HOLDER_FAILURE_CODES]),
      ),
    );
  return new Set(rows.flatMap((row) => (row.mandateId === null ? [] : [row.mandateId])));
}

/** The reader's waiting "direct debit ended" notices, oldest first, each with what else tells of that end. */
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
  const mandateIds = rows.map((row) => row.mandateId);
  const covering = await coveringNotices(tx, operatorId, reader, mandateIds);
  const aboutAccountHolder = await mandatesAboutAccountHolder(tx, operatorId, mandateIds);
  return rows.map((row) => ({
    kind: "mandate_end",
    ...row,
    covering: covering.get(row.mandateId) ?? null,
    isAboutAccountHolder: aboutAccountHolder.has(row.mandateId),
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
  /** Where the rental stands, for whether a booked second try can still be made on it. */
  status: RentalStatus;
  rentModel: RentModel;
  isLongTerm: boolean | null;
  /** e.g. "1ABC234 Toyota Corolla". */
  rentalSummary: string;
  /** The rental's own notice days for a one-off charge, from its copy of the settings (rule 14). */
  oneOffNoticeDays: number;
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
      status: rentals.status,
      rentModel: rentals.rentModel,
      isLongTerm: rentals.isLongTerm,
      rentalSummary: sql<string>`${vehicles.rego} || ' ' || ${vehicles.make} || ' ' || ${vehicles.model}`,
      settingsSnapshot: rentals.settingsSnapshot,
    })
    .from(rentals)
    .innerJoin(renters, RENTER_OF_RENTAL)
    .innerJoin(vehicles, VEHICLE_OF_RENTAL)
    .where(and(eq(rentals.operatorId, operatorId), inArray(rentals.id, [...rentalIds])));
  return new Map(
    rows.map(({ settingsSnapshot, ...row }) => [
      row.rentalId,
      {
        ...row,
        // The same reading the night goes by, so the email and the try cannot disagree.
        oneOffNoticeDays: rentalRetrySettingsOf(settingsSnapshot, {
          operatorId,
          rentalId: row.rentalId,
        }).oneOffNoticeDays,
      },
    ]),
  );
}

/** A charge a debit was for, as the Renter reads it. */
export interface DebitChargeLine {
  description: string;
  /** A one-off charge; not a week's rent. */
  isOneOff: boolean;
}

/** The charges each of these debits was for, oldest first, each named once. */
export async function selectDebitChargeLines(
  tx: AnyTransaction,
  operatorId: string,
  paymentIds: readonly string[],
): Promise<Map<string, DebitChargeLine[]>> {
  if (paymentIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      paymentId: debitItems.paymentId,
      description: ledgerLines.description,
      isOneOff: sql<boolean>`${ledgerLines.periodStartsAt} is null`,
    })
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
  const chargeLines = new Map<string, DebitChargeLine[]>();
  for (const { paymentId, ...line } of rows) {
    // A part left out of its debit names no payment; the filter above already leaves it out.
    if (paymentId === null) {
      continue;
    }
    const known = chargeLines.get(paymentId) ?? [];
    const isNamedAlready = known.some((each) => each.description === line.description);
    chargeLines.set(paymentId, isNamedAlready ? known : [...known, line]);
  }
  return chargeLines;
}

/** What each of these debits was for: its charges as the Renter reads them, oldest first. */
export async function selectDebitForLines(
  tx: AnyTransaction,
  operatorId: string,
  paymentIds: readonly string[],
): Promise<Map<string, string[]>> {
  const chargeLines = await selectDebitChargeLines(tx, operatorId, paymentIds);
  return new Map(
    [...chargeLines].map(([paymentId, lines]) => [
      paymentId,
      lines.map((line) => line.description),
    ]),
  );
}

/** Which notices to read the Renter's standing from, and what they are keyed by. */
const RENTER_STANDING_SOURCES = {
  failure: { table: debitFailureNotices, key: debitFailureNotices.paymentId },
  mandate_end: { table: mandateEndNotices, key: mandateEndNotices.mandateId },
} as const;

/**
 * Where the Renter's own notice stands for each of these payments
 * ("failure") or direct debits ("mandate_end"); none for one the Renter is
 * not told of. A payment's latest notice, should it ever have two.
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
    )
    .orderBy(asc(table.createdAt), asc(table.id));
  return new Map(rows.map(({ key: standingOf, ...standing }) => [standingOf, standing]));
}
