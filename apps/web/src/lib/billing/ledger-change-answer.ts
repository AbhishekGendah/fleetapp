import { needsDocument } from "@fleetapp/core";

import type { IssuingActor } from "../contracts/issued-documents";
import { balanceText } from "../ledger/balance-text";
import type { LedgerLineView } from "../ledger/ledger-queries";
import type { LedgerChangeResult } from "../ledger/ledger-records";
import type { BillingDependencies } from "./billing-context";
import type { IssuedBilling } from "./billing-documents";
import { issuePendingDocumentsQuietly, type IssueReport } from "./billing-run";

/** What a change to a rental's money waits for when its own document could not be made. */
export type WaitingDocument = "invoice" | "receipt" | "paperwork";

const TRIED_AGAIN = "could not be made just now; it will be tried again tonight.";

/** "Tax invoice INV-1003 and Receipt RCT-7 issued." for the Operator's confirmation; empty when none. */
function issuedDocumentsText(issued: readonly IssuedBilling[]): string {
  if (issued.length === 0) {
    return "";
  }
  return `${issued.map((document) => `${document.title} ${document.numberText}`).join(" and ")} issued.`;
}

/** A charge, payment or reversal that was saved, as the ledger stood straight after it. */
export interface SavedLedgerChange {
  /** "Charge added.", "Payment recorded." or "Reversed." */
  saved: string;
  /** What its own document is called in the message, if that could not be made. */
  waiting: WaitingDocument;
  /** The line the change added. */
  lineId: string;
  /** The rental's lines once the change was saved, before anything was issued for it. */
  lines: readonly LedgerLineView[];
  balanceCents: number;
}

export interface LedgerChangeAnswer {
  text: string;
  /** Something could not be made: shown as a warning. */
  isWarning: boolean;
  /** The change's own document is the one still to come. */
  isOwnDocumentMissing: boolean;
}

/**
 * The Operator's confirmation after a charge, payment or reversal: what was
 * saved, the documents issued, the balance, and, when a document could not
 * be made, that it is still to come (money review B, finding B-08: "saved"
 * alone hid a rental whose documents never issued). It says "its" only of
 * the change's own document: a reversal that needs no paperwork, or a
 * charge whose invoice was made before a later document failed, is told
 * that other paperwork is waiting. Pure.
 */
export function ledgerChangeAnswer(
  change: SavedLedgerChange,
  report: IssueReport,
): LedgerChangeAnswer {
  const isOwnDocumentMade = report.issued.some((document) =>
    document.lineIds.includes(change.lineId),
  );
  const isOwnDocumentMissing =
    report.hasUnmadeDocument && !isOwnDocumentMade && needsDocument(change.lines, change.lineId);
  const notMade = isOwnDocumentMissing
    ? `Its ${change.waiting} ${TRIED_AGAIN}`
    : `Other paperwork for this rental ${TRIED_AGAIN}`;
  const sentences = [
    change.saved,
    issuedDocumentsText(report.issued),
    `${balanceText(change.balanceCents)}.`,
    report.hasUnmadeDocument ? notMade : "",
  ];
  return {
    text: sentences.filter((sentence) => sentence !== "").join(" "),
    isWarning: report.hasUnmadeDocument,
    isOwnDocumentMissing,
  };
}

/** A ledger change that was saved, as the ledger hands it back. */
export type SavedLedgerResult = Extract<LedgerChangeResult, { status: "saved" }>;

/** Issues what the rental needs after a saved change, and words the Operator's confirmation. */
export async function issueAndAnswer(
  deps: BillingDependencies,
  actor: IssuingActor,
  rentalId: string,
  result: SavedLedgerResult,
  wording: Pick<SavedLedgerChange, "saved" | "waiting">,
): Promise<LedgerChangeAnswer> {
  const change = {
    ...wording,
    lineId: result.lineId,
    lines: result.ledger.lines,
    balanceCents: result.ledger.balanceCents,
  };
  return ledgerChangeAnswer(change, await issuePendingDocumentsQuietly(deps, actor, rentalId));
}
