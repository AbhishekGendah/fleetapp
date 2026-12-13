import { FormDialog } from "@fleetapp/ui/form-dialog";
import { ReceiptText } from "lucide-react";

import { ManualPaymentForm } from "../../../components/money-forms";
import { RentalPaymentForm } from "../../../components/rental-payment-form";
import { tickedOwingCents } from "../../../lib/money/payment-for";
import {
  bondRecordStart,
  canRecordBondPayment,
  canRecordDebit,
  debitRecordStart,
  recordNoteFor,
  standingTexts,
  type FailedPaymentRow,
} from "../../../lib/money/record-this-payment";
import type { RecordChoices } from "../../../lib/payments/record-choices";
import { recordBondReceivedAction } from "./bond-actions";
import { recordPaymentAction } from "./money-actions";

/**
 * "Record this payment" beside a payment through Stripe that failed or was
 * closed (docs/plans/phase-4-slice-6.md, step 6b part 2): the entry made by
 * hand is tied to that payment, so it is recorded once, leaves "Payments to
 * check", and can say the money was found in Stripe after all.
 */

const RECORD_THIS_PAYMENT = "Record this payment";

/**
 * The pop-up both forms open in. Once the payment is recorded its button
 * goes, but the pop-up is kept (`isOffered` false): saving redraws the
 * page, and without it a warning the form is still showing ("held twice,
 * refund one") and "Payment recorded" would vanish with the button (review
 * of step 6b part 2, finding C1).
 */
function RecordDialog(props: { isOffered: boolean; children: React.ReactNode }) {
  return (
    <FormDialog
      triggerLabel={RECORD_THIS_PAYMENT}
      title={RECORD_THIS_PAYMENT}
      triggerIcon={<ReceiptText aria-hidden />}
      isTriggerHidden={!props.isOffered}
    >
      {props.children}
    </FormDialog>
  );
}

/** What the page says of a failed payment the business has dealt with; nothing otherwise. */
export function StandingLines(props: {
  payment: FailedPaymentRow;
  choices: RecordChoices;
  timeZone: string;
}) {
  const standing = props.choices.standings.get(props.payment.id) ?? null;
  return (
    <>
      {standingTexts(props.payment, standing, props.timeZone).map((text) => (
        <span key={text}>{text}</span>
      ))}
    </>
  );
}

/**
 * The button for a failed debit, or nothing when it is neither offered nor
 * just used (a function, not a piece of the page, so a row with no button
 * has no empty strip for one). The form is the rental's "Record a
 * payment", opened with its charges still owing ticked.
 */
export function recordDebitButton(row: {
  rentalId: string;
  payment: FailedPaymentRow;
  choices: RecordChoices;
  today: string;
}): React.ReactNode {
  const { payment, choices, today } = row;
  const standing = choices.standings.get(payment.id) ?? null;
  const debitLineIds = new Set(choices.chargeLineIdsByDebit.get(payment.id) ?? []);
  const stillOwingLineIds = choices.owingChoices
    .map((choice) => choice.lineId)
    .filter((lineId) => debitLineIds.has(lineId));
  const isOffered = canRecordDebit({
    isRentalOpen: choices.isRentalOpen,
    payment,
    standing,
    stillOwingLineIds,
  });
  if (!isOffered && !standing?.recorded) {
    return null;
  }
  return (
    <RecordDialog isOffered={isOffered}>
      <RentalPaymentForm
        action={recordPaymentAction.bind(null, row.rentalId)}
        today={today}
        initialValues={debitRecordStart(payment, {
          today,
          standing,
          stillOwingLineIds,
          stillOwingCents: tickedOwingCents(choices.owingChoices, stillOwingLineIds),
        })}
        owingChoices={choices.owingChoices}
        warning={recordNoteFor(payment, stillOwingLineIds.length > 0)}
      />
    </RecordDialog>
  );
}

/** The button for a failed bond payment, or nothing when it is neither offered nor just used: the form is "Record bond received". */
export function recordBondPaymentButton(row: {
  rentalId: string;
  payment: FailedPaymentRow;
  choices: RecordChoices;
  today: string;
  /** What of the bond can still be recorded by hand; nothing on a rental that takes no bond now. */
  toReceiveByHandCents: number;
}): React.ReactNode {
  const { payment, choices, today, toReceiveByHandCents } = row;
  const standing = choices.standings.get(payment.id) ?? null;
  const isOffered = canRecordBondPayment({ toReceiveByHandCents, standing });
  if (!isOffered && !standing?.recorded) {
    return null;
  }
  return (
    <RecordDialog isOffered={isOffered}>
      <ManualPaymentForm
        action={recordBondReceivedAction.bind(null, row.rentalId)}
        today={today}
        initialValues={bondRecordStart(payment, { today, standing, toReceiveByHandCents })}
        submitLabel="Record bond"
        note={recordNoteFor(payment)}
      />
    </RecordDialog>
  );
}
