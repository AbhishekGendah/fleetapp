import { formatCalendarDate, formatCents, LEDGER_LINE_KIND_LABELS } from "@fleetapp/core";

import type { OwingLine } from "../debits/owing-lines";
import type { LedgerLineView } from "../ledger/ledger-queries";
import type { OwingChoice } from "./payment-for";

/** What a debit is already doing about an owing line, for the business to weigh before ticking it. */
function debitNote(line: OwingLine): string | null {
  const notes = [
    line.onItsWayCents > 0
      ? `A debit of ${formatCents(line.onItsWayCents)} is on its way for this.`
      : null,
    line.bookedCents > 0
      ? `${formatCents(line.bookedCents)} of this is booked for direct debits still to come.`
      : null,
  ].filter((note): note is string => note !== null);
  return notes.length > 0 ? notes.join(" ") : null;
}

/**
 * What is owing on a rental as "Record a payment" lists it to tick: each
 * owing line named from the ledger line that stands for it. Rent's own
 * wording already says its days; anything else gets its day.
 */
export function owingChoicesOf(
  owingLines: readonly OwingLine[],
  ledgerLines: readonly LedgerLineView[],
): OwingChoice[] {
  const linesById = new Map(ledgerLines.map((line) => [line.id, line]));
  return owingLines.flatMap((owing) => {
    const line = linesById.get(owing.lineId);
    if (!line) {
      return [];
    }
    return [
      {
        lineId: owing.lineId,
        title: line.chargeTypeLabel ?? LEDGER_LINE_KIND_LABELS[line.kind],
        detail:
          line.periodStart === null
            ? `${line.description} · ${formatCalendarDate(line.effectiveOn)}`
            : line.description,
        owingCents: owing.owingCents,
        note: debitNote(owing),
      },
    ];
  });
}
