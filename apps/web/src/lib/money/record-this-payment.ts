import {
  formatDateTimeInTimeZone,
  isFailureToCheck,
  MANUAL_PAYMENT_METHODS,
  STRIPE_DISCONNECTED_CODE,
} from "@fleetapp/core";

import { PAID_IN_STRIPE, type RecordMethod } from "./closed-payment-input";
import { manualPaymentStart, type ManualPaymentField } from "./manual-payment-input";
import {
  namedLinesText,
  rentalPaymentStart,
  type RentalPaymentField,
} from "./rental-payment-input";

/**
 * "Record this payment" on a rental's page, beside a payment through Stripe
 * that failed or was closed (docs/plans/phase-4-slice-6.md, step 6b part
 * 2): when it is offered, what its form opens with, and what the page says
 * once the business has dealt with the payment.
 */

/** A failed payment as its row on the rental's page knows it. */
export interface FailedPaymentRow {
  id: string;
  amountCents: number;
  failureCode: string | null;
}

/** Who said something of a payment, and when. */
interface Said {
  at: Date;
  byName: string;
}

/** Where a failed payment stands with the business; null when nothing was said of it. */
export type RowStanding = { checked: Said | null; recorded: Said | null } | null;

const [DEFAULT_METHOD] = MANUAL_PAYMENT_METHODS;

/**
 * How the form's "How" starts. For a payment whose end we never heard
 * (cut off, or cancelled in Stripe) that the business has not yet said
 * "Checked" of, the likely reason to record it is that Stripe shows it
 * paid. Any other failure was refused by the bank, so the money came
 * another way.
 */
function startingMethodFor(payment: FailedPaymentRow, standing: RowStanding): RecordMethod {
  return isFailureToCheck(payment.failureCode) && !standing?.checked
    ? PAID_IN_STRIPE
    : DEFAULT_METHOD;
}

/**
 * Whether a failed debit offers "Record this payment": on a rental money
 * can be added to, not already recorded in an entry that stands, and with
 * something to record it for: a charge of the debit still owing, or a
 * payment whose end we never heard and the business has not checked (its
 * money may be in Stripe even with its charges since paid another way).
 */
export function canRecordDebit(row: {
  isRentalOpen: boolean;
  payment: FailedPaymentRow;
  standing: RowStanding;
  stillOwingLineIds: readonly string[];
}): boolean {
  if (!row.isRentalOpen || row.standing?.recorded) {
    return false;
  }
  return (
    row.stillOwingLineIds.length > 0 ||
    (isFailureToCheck(row.payment.failureCode) && !row.standing?.checked)
  );
}

/** Whether a failed bond payment offers it: while the bond can still be received by hand, and it is not already recorded. */
export function canRecordBondPayment(row: {
  toReceiveByHandCents: number;
  standing: RowStanding;
}): boolean {
  return row.toReceiveByHandCents > 0 && !row.standing?.recorded;
}

/**
 * What the form opens with for a failed debit: the debit's own amount, its
 * charges still owing already ticked, and the debit it is for.
 */
export function debitRecordStart(
  payment: FailedPaymentRow,
  details: { today: string; standing: RowStanding; stillOwingLineIds: readonly string[] },
): Record<RentalPaymentField, string> {
  return {
    ...rentalPaymentStart(payment.amountCents, details.today),
    method: startingMethodFor(payment, details.standing),
    forPaymentId: payment.id,
    namedLineIds: namedLinesText(details.stillOwingLineIds),
  };
}

/**
 * What the form opens with for a failed bond payment: its amount, or the
 * rest of the bond if that is less (a bond never takes more than is owing).
 */
export function bondRecordStart(
  payment: FailedPaymentRow,
  details: { today: string; standing: RowStanding; toReceiveByHandCents: number },
): Record<ManualPaymentField, string> {
  return {
    ...manualPaymentStart(
      Math.min(payment.amountCents, details.toReceiveByHandCents),
      details.today,
    ),
    method: startingMethodFor(payment, details.standing),
    forPaymentId: payment.id,
  };
}

const REFUND_NOT_SHOWN_TEXT =
  "Stripe is disconnected, so a refund of it made in Stripe later will not show here: correct this entry by hand then.";

/**
 * What the row says once the business has dealt with the payment: that it
 * said "Checked" of it, and that it recorded it by hand, each with who and
 * when. Of one closed by the disconnect and recorded, also that Stripe
 * will not tell us of a refund.
 */
export function standingTexts(
  payment: Pick<FailedPaymentRow, "failureCode">,
  standing: RowStanding,
  timeZone: string,
): string[] {
  if (!standing) {
    return [];
  }
  const said = (what: string, by: Said): string =>
    `${what} ${formatDateTimeInTimeZone(by.at, timeZone)} by ${by.byName}`;
  return [
    ...(standing.checked ? [said("Checked in Stripe", standing.checked)] : []),
    ...(standing.recorded ? [said("Recorded by hand", standing.recorded)] : []),
    ...(standing.recorded && payment.failureCode === STRIPE_DISCONNECTED_CODE
      ? [REFUND_NOT_SHOWN_TEXT]
      : []),
  ];
}
