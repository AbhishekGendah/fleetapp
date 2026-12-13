import {
  DEBIT_NOT_SENT_CODE,
  DEBIT_UNMATCHED_CODE,
  formatDateTimeInTimeZone,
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

/** An entry made by hand for a payment: also whether it said the money was found in Stripe. */
interface Recorded extends Said {
  wasFoundInStripe: boolean;
}

/** Where a failed payment stands with the business; null when nothing was said of it. */
export type RowStanding = { checked: Said | null; recorded: Recorded | null } | null;

const [DEFAULT_METHOD] = MANUAL_PAYMENT_METHODS;

/**
 * A payment closed when Stripe was disconnected that the business has not
 * yet said "Checked" of: the one kind of failure whose end we never heard
 * and that it can tick off. One cancelled in Stripe took nothing, and one
 * that did not match our record has no "Checked", so neither is treated
 * as likely paid (review of step 6b part 2, finding A2).
 */
function isCutOffAndUnchecked(payment: FailedPaymentRow, standing: RowStanding): boolean {
  return payment.failureCode === STRIPE_DISCONNECTED_CODE && !standing?.checked;
}

/**
 * How the form's "How" starts. For a payment cut off and not yet checked,
 * the likely reason to record it is that Stripe shows it paid, unless it
 * could not be saved that way (`canBeItsOwnAmount`: money found in Stripe
 * is recorded for the payment's whole amount). Any other failure was
 * refused or took nothing, so the money came another way.
 */
function startingMethodFor(
  payment: FailedPaymentRow,
  standing: RowStanding,
  canBeItsOwnAmount = true,
): RecordMethod {
  return isCutOffAndUnchecked(payment, standing) && canBeItsOwnAmount
    ? PAID_IN_STRIPE
    : DEFAULT_METHOD;
}

/**
 * Whether a failed debit offers "Record this payment": on a rental money
 * can be added to, not already recorded in an entry that stands, and with
 * something to record it for: a charge of the debit still owing, or a
 * payment cut off that the business has not checked (its money may be in
 * Stripe even with its charges since paid another way). Never one we have
 * no record of sending: Stripe may still tell us it was paid, and that
 * news is then recorded by itself, so an entry by hand for the same debit
 * would count it twice (finding B1).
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
  if (row.payment.failureCode === DEBIT_NOT_SENT_CODE) {
    return false;
  }
  return row.stillOwingLineIds.length > 0 || isCutOffAndUnchecked(row.payment, row.standing);
}

/** Whether a failed bond payment offers it: while the bond can still be received by hand, and it is not already recorded. */
export function canRecordBondPayment(row: {
  toReceiveByHandCents: number;
  standing: RowStanding;
}): boolean {
  return row.toReceiveByHandCents > 0 && !row.standing?.recorded;
}

/**
 * What the form opens with for a failed debit: its charges still owing
 * already ticked, and the debit it is for. The amount is the debit's own
 * when the money is likely in Stripe (that is the whole payment);
 * otherwise no more than is still owing on those charges, so saving the
 * form as it opens never records money for a part already paid another
 * way (finding A3).
 */
export function debitRecordStart(
  payment: FailedPaymentRow,
  details: {
    today: string;
    standing: RowStanding;
    stillOwingLineIds: readonly string[];
    /** What is owing in all on those lines. */
    stillOwingCents: number;
  },
): Record<RentalPaymentField, string> {
  const method = startingMethodFor(payment, details.standing);
  const amountCents =
    method === PAID_IN_STRIPE || details.stillOwingCents <= 0
      ? payment.amountCents
      : Math.min(payment.amountCents, details.stillOwingCents);
  return {
    ...rentalPaymentStart(amountCents, details.today),
    method,
    forPaymentId: payment.id,
    namedLineIds: namedLinesText(details.stillOwingLineIds),
  };
}

/**
 * What the form opens with for a failed bond payment: its amount, or the
 * rest of the bond if that is less (a bond never takes more than is
 * owing). It starts as found in Stripe only when the whole payment can
 * still be received: for less, that choice is always refused (finding A4).
 */
export function bondRecordStart(
  payment: FailedPaymentRow,
  details: { today: string; standing: RowStanding; toReceiveByHandCents: number },
): Record<ManualPaymentField, string> {
  const canBeItsOwnAmount = details.toReceiveByHandCents >= payment.amountCents;
  return {
    ...manualPaymentStart(
      Math.min(payment.amountCents, details.toReceiveByHandCents),
      details.today,
    ),
    method: startingMethodFor(payment, details.standing, canBeItsOwnAmount),
    forPaymentId: payment.id,
  };
}

const CUT_OFF_NOTE =
  "We never heard how this payment ended. Check it in your Stripe account first, and record it only if it shows as paid there or the money came another way.";
const UNMATCHED_NOTE =
  "This payment did not match our record. Check it in your Stripe account first, and record it only if it shows as paid there or the money came another way.";
const REFUSED_NOTE =
  "This payment did not go through. Record it only once the money has come another way, or if your Stripe account shows it as paid after all.";
const CHARGES_PAID_NOTE =
  "What this debit was for is already paid on the rental. Record it only if Stripe shows it as paid as well: it then stands as credit.";

/**
 * Said at the top of the form, so nothing is recorded on a guess: what we
 * know of how the payment ended, and, for a debit with none of its charges
 * still owing, that recording it adds money on top of what is paid
 * (finding C7). `hasChargesOwing` is left out for a bond payment.
 */
export function recordNoteFor(
  payment: Pick<FailedPaymentRow, "failureCode">,
  hasChargesOwing = true,
): string {
  const howItEnded =
    payment.failureCode === STRIPE_DISCONNECTED_CODE
      ? CUT_OFF_NOTE
      : payment.failureCode === DEBIT_UNMATCHED_CODE
        ? UNMATCHED_NOTE
        : REFUSED_NOTE;
  return hasChargesOwing ? howItEnded : `${howItEnded} ${CHARGES_PAID_NOTE}`;
}

const REFUND_NOT_SHOWN_TEXT =
  "This payment's Stripe account was disconnected from us, so a refund of it made in Stripe later will not show here: correct this entry by hand then.";

/**
 * What the row says once the business has dealt with the payment: that it
 * said "Checked" of it, and that it recorded it by hand, each with who and
 * when. Of one closed by the disconnect and recorded as found in Stripe,
 * also that Stripe will not tell us of a refund (money that came another
 * way is not in Stripe to refund: finding C5).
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
    ...(standing.recorded?.wasFoundInStripe && payment.failureCode === STRIPE_DISCONNECTED_CODE
      ? [REFUND_NOT_SHOWN_TEXT]
      : []),
  ];
}
