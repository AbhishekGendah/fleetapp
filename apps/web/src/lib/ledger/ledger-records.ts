import {
  gstForLine,
  isGstRegisteredOn,
  type GstTreatment,
  type RentalStatus,
} from "@fleetapp/core";
import type { AnyDatabase, AnyTransaction } from "@fleetapp/db/client";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  damageRecords,
  handPaymentNamedLines,
  ledgerLines,
  rentals,
} from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { ROW_LOCK } from "@fleetapp/db/row-lock";
import { and, eq } from "drizzle-orm";

import { recordUserChange, type ActingUser } from "../acting-user";
import { selectRentalDebitFacts } from "../debits/debit-facts";
import { collectionChoicesFor, recordDebitPlan } from "../debits/debit-plans";
import type { DebitCollection } from "../debits/debit-plan-input";
import { paidPartsOf, type PaidPart } from "../debits/owing-lines";
import { entryForClosedPayment, type EntryRefusal } from "../money/closed-payment-input";
import type { HandPayment } from "../money/manual-payment-input";
import { findPaymentToRecord, linkHandRecord } from "../payments/payment-checks";
import { usableChargeType } from "./charge-types";
import type { ChargeInput, ReversalInput } from "./ledger-input";
import { ledgerViewOf, selectRentalLedger, type LedgerView } from "./ledger-queries";
import { loadOperatorGst } from "./operator-gst";

/**
 * A rental can take charges and payments once booked, until it is closed. A
 * cancelled booking stays open too, so money already on it can be refunded,
 * reversed or charged (a cancellation fee) and is never stranded (review A4-5).
 */
export const OPEN_FOR_MONEY: ReadonlySet<RentalStatus> = new Set([
  "booked",
  "active",
  "returned",
  "cancelled",
]);

export type LedgerChangeResult =
  | { status: "saved"; ledger: LedgerView; lineId: string }
  | {
      status:
        | "not_found"
        | "not_open"
        | "no_charge_type"
        | "not_reversible"
        | "collection_not_offered"
        | "not_owing";
    }
  | EntryRefusal;

/** An open rental under its lock, as a change to its money reads it. */
interface OpenRental {
  id: string;
  renterId: string;
  status: RentalStatus;
}

/** The rental, locked so two lines added at once are added in turn; null if not this business's. */
async function lockOpenRental(tx: AnyTransaction, operatorId: string, rentalId: string) {
  const [rental] = await tx
    .select({ id: rentals.id, renterId: rentals.renterId, status: rentals.status })
    .from(rentals)
    .where(and(eq(rentals.id, rentalId), eq(rentals.operatorId, operatorId)))
    .for(ROW_LOCK);
  return rental ?? null;
}

/**
 * Runs `work` with the rental locked, when it is this business's and still
 * open for money; otherwise says why not.
 */
function withOpenRental(
  database: AnyDatabase,
  operatorId: string,
  rentalId: string,
  work: (tx: AnyTransaction, rental: OpenRental) => Promise<LedgerChangeResult>,
): Promise<LedgerChangeResult> {
  return withTenant(database, operatorId, async (tx): Promise<LedgerChangeResult> => {
    const rental = await lockOpenRental(tx, operatorId, rentalId);
    if (!rental) {
      return { status: "not_found" };
    }
    return OPEN_FOR_MONEY.has(rental.status) ? work(tx, rental) : { status: "not_open" };
  });
}

/** A line as the log keeps it; a payment that said what it was for lists the IDs of the lines it paid. */
interface LoggedLine {
  id: string;
  kind: string;
  amountCents: number;
  gstCents: number;
  namedLineIds?: readonly string[];
}

/** Amount, kind and IDs only: descriptions and references stay with the ledger (rule 7). */
function logLine(tx: AnyTransaction, actor: ActingUser, line: LoggedLine): Promise<void> {
  const { id, ...valuesAfter } = line;
  return recordUserChange(tx, actor, {
    entityType: ACTIVITY_ENTITY_TYPES.ledgerLine,
    entityId: id,
    action: ACTIVITY_ACTIONS.created,
    valuesAfter,
  });
}

/**
 * Adds the line, logs it and gives back the rental's ledger after it. A
 * payment that says what it is for (`paidParts`: each line it pays, and how
 * much) has that kept with it in the same step: the database takes it only
 * as the payment is entered.
 */
async function insertLine(
  tx: AnyTransaction,
  actor: ActingUser,
  values: typeof ledgerLines.$inferInsert,
  paidParts: readonly PaidPart[] = [],
): Promise<LedgerChangeResult> {
  const [line] = await tx.insert(ledgerLines).values(values).returning({ id: ledgerLines.id });
  const namedLineIds = paidParts.map((part) => part.lineId);
  if (paidParts.length > 0) {
    await tx.insert(handPaymentNamedLines).values(
      paidParts.map((part) => ({
        operatorId: values.operatorId,
        rentalId: values.rentalId,
        paymentLineId: line!.id,
        namedLineId: part.lineId,
        amountCents: part.amountCents,
      })),
    );
  }
  await logLine(tx, actor, {
    id: line!.id,
    kind: values.kind,
    amountCents: values.amountCents,
    gstCents: values.gstCents,
    ...(namedLineIds.length > 0 ? { namedLineIds } : {}),
  });
  return {
    status: "saved",
    ledger: ledgerViewOf(await selectRentalLedger(tx, actor.operatorId, values.rentalId)),
    lineId: line!.id,
  };
}

/** A damage record of this business, if one was given. */
async function damageOfBusiness(
  tx: AnyTransaction,
  operatorId: string,
  damageRecordId: string | undefined,
): Promise<string | null | "missing"> {
  if (!damageRecordId) {
    return null;
  }
  const [record] = await tx
    .select({ id: damageRecords.id })
    .from(damageRecords)
    .where(and(eq(damageRecords.id, damageRecordId), eq(damageRecords.operatorId, operatorId)));
  return record ? record.id : "missing";
}

/** How a new charge is collected, and whether the business's Stripe account is ready for it. */
export type ChargeCollection = DebitCollection & { isStripeReady: boolean };

/**
 * Adds a one-off charge. Its GST comes from its type's treatment and the
 * business's registration on the charge's date, and is stored on the line
 * for good (rule 9). With a collection chosen, its plan is kept with it
 * ("Lock order": the rental, then the charge and its plan).
 */
export async function addCharge(
  database: AnyDatabase,
  actor: ActingUser,
  rentalId: string,
  input: ChargeInput & { damageRecordId?: string; collection?: ChargeCollection | null },
): Promise<LedgerChangeResult> {
  return withOpenRental(database, actor.operatorId, rentalId, async (tx, rental) => {
    const chargeType = await usableChargeType(tx, actor.operatorId, input.chargeTypeId);
    const damageRecordId = await damageOfBusiness(tx, actor.operatorId, input.damageRecordId);
    if (!chargeType || damageRecordId === "missing") {
      return { status: "no_charge_type" };
    }
    const { collection } = input;
    const offered = collection
      ? await collectionChoicesFor(tx, actor.operatorId, rental, collection.isStripeReady)
      : [];
    if (collection && !offered.includes(collection.plan)) {
      return { status: "collection_not_offered" };
    }
    const saved = await insertChargeLine(tx, actor, {
      rentalId,
      input,
      chargeType,
      damageRecordId,
    });
    if (collection && saved.status === "saved") {
      await recordDebitPlan(tx, actor, rental, saved.lineId, collection);
    }
    return saved;
  });
}

/** The charge's line, its GST worked out for its date. */
async function insertChargeLine(
  tx: AnyTransaction,
  actor: ActingUser,
  charge: {
    rentalId: string;
    input: ChargeInput;
    chargeType: { id: string; gstTreatment: GstTreatment };
    damageRecordId: string | null;
  },
): Promise<LedgerChangeResult> {
  const { rentalId, input, chargeType, damageRecordId } = charge;
  const gst = await loadOperatorGst(tx, actor.operatorId);
  return insertLine(tx, actor, {
    operatorId: actor.operatorId,
    rentalId,
    kind: "charge",
    chargeTypeId: chargeType.id,
    amountCents: input.amountCents,
    gstCents: gstForLine(
      input.amountCents,
      chargeType.gstTreatment,
      isGstRegisteredOn(gst.registeredFrom, input.effectiveOn),
    ),
    description: input.description,
    effectiveOn: input.effectiveOn,
    damageRecordId,
    createdByUserId: actor.userId,
  });
}

/** A payment received by hand on a rental, with the owing lines it is for, if it says. */
export type RentalPayment = HandPayment & { namedLineIds?: readonly string[] };

/**
 * How the payment's money is counted against the lines it says it is for,
 * read under the rental's lock; null when one of them is not owing. The
 * IDs come from a form, so they count for nothing until found among this
 * business's own lines of this rental (rule 1); one with nothing left owing
 * since the form was opened (paid, or reversed) is refused, never quietly
 * dropped.
 */
async function paidPartsFor(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  input: RentalPayment,
): Promise<PaidPart[] | null> {
  const namedLineIds = input.namedLineIds ?? [];
  if (namedLineIds.length === 0) {
    return [];
  }
  const facts = await selectRentalDebitFacts(tx, operatorId, rentalId);
  return paidPartsOf(facts, namedLineIds, input.amountCents);
}

/**
 * Records a payment received by hand (cash or bank transfer). It carries no
 * GST of its own. It may say which owing lines it is for
 * (docs/plans/hand-payment-names-its-charge.md): how much of it pays each
 * is worked out here, once, and kept with it; otherwise, and for what is
 * left after them, its money pays the oldest charge first.
 *
 * From "Record this payment" it names the failed or closed payment through
 * Stripe it is for (docs/plans/phase-4-slice-6.md, step 6b part 2): that
 * payment is checked under the rental's lock and tied to the new line, so
 * it is recorded once.
 *
 * Takes the database itself, not a transaction already open: the database
 * accepts what a payment is for only from the transaction that wrote the
 * payment line (migration 0071), and a line written inside a nested
 * transaction (a savepoint) does not count as that.
 */
export async function recordPayment(
  database: AnyDatabase,
  actor: ActingUser,
  rentalId: string,
  input: RentalPayment,
): Promise<LedgerChangeResult> {
  return withOpenRental(database, actor.operatorId, rentalId, async (tx) => {
    const entry = entryForClosedPayment(
      input,
      input.forPaymentId
        ? await findPaymentToRecord(tx, actor.operatorId, {
            rentalId,
            paymentId: input.forPaymentId,
            isBond: false,
          })
        : null,
    );
    if (entry.status !== "ok") {
      return entry;
    }
    const paidParts = await paidPartsFor(tx, actor.operatorId, rentalId, input);
    if (paidParts === null) {
      return { status: "not_owing" };
    }
    const saved = await insertLine(
      tx,
      actor,
      {
        operatorId: actor.operatorId,
        rentalId,
        kind: "payment",
        amountCents: input.amountCents,
        gstCents: 0,
        description: "Payment received",
        effectiveOn: input.occurredOn,
        method: entry.method,
        reference: input.reference,
        createdByUserId: actor.userId,
      },
      paidParts,
    );
    if (saved.status === "saved" && entry.closedPayment) {
      await linkHandRecord(tx, actor, {
        rentalId,
        paymentId: entry.closedPayment.id,
        ledgerLineId: saved.lineId,
      });
    }
    return saved;
  });
}

/**
 * Corrects a line the only way the ledger allows (rule 11): a reversal that
 * undoes it exactly (amount and GST), dated today, with the reason as its
 * description. Each line once; never a reversal of a reversal.
 */
export async function reverseLine(
  database: AnyDatabase,
  actor: ActingUser,
  target: { rentalId: string; lineId: string },
  input: ReversalInput,
  today: string,
): Promise<LedgerChangeResult> {
  return withTenant(database, actor.operatorId, async (tx): Promise<LedgerChangeResult> => {
    const rental = await lockOpenRental(tx, actor.operatorId, target.rentalId);
    if (!rental) {
      return { status: "not_found" };
    }
    const ledger = ledgerViewOf(await selectRentalLedger(tx, actor.operatorId, target.rentalId));
    const reversed = ledger.lines.find((line) => line.id === target.lineId);
    if (!reversed || !ledger.reversibleIds.has(reversed.id)) {
      return { status: reversed ? "not_reversible" : "not_found" };
    }
    return insertLine(tx, actor, {
      operatorId: actor.operatorId,
      rentalId: target.rentalId,
      kind: "reversal",
      amountCents: reversed.amountCents,
      gstCents: reversed.gstCents,
      description: input.note,
      effectiveOn: today,
      reversesId: reversed.id,
      createdByUserId: actor.userId,
    });
  });
}
