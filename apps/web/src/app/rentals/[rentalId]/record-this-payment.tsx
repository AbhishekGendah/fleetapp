import { isFailureToCheck } from "@fleetapp/core";
import { FormDialog } from "@fleetapp/ui/form-dialog";
import { ReceiptText } from "lucide-react";

import { ManualPaymentForm } from "../../../components/money-forms";
import { RentalPaymentForm } from "../../../components/rental-payment-form";
import {
  bondRecordStart,
  canRecordBondPayment,
  canRecordDebit,
  debitRecordStart,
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
const TO_CHECK_NOTE =
  "We never heard how this payment ended. Check it in your Stripe account first, and record it only if it shows as paid there or the money came another way.";
const REFUSED_NOTE =
  "This payment did not go through. Record it only once the money has come another way, or if your Stripe account shows it as paid after all.";

/** Said at the top of the form, so nothing is recorded on a guess. */
function recordNote(payment: FailedPaymentRow): string {
  return isFailureToCheck(payment.failureCode) ? TO_CHECK_NOTE : REFUSED_NOTE;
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
 * The button for a failed debit, or nothing when it is not offered (a
 * function, not a piece of the page, so a row with no button has no empty
 * strip for one). The form is the rental's "Record a payment", opened with
 * the debit's amount and its charges still owing ticked.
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
  if (
    !canRecordDebit({ isRentalOpen: choices.isRentalOpen, payment, standing, stillOwingLineIds })
  ) {
    return null;
  }
  return (
    <FormDialog
      triggerLabel={RECORD_THIS_PAYMENT}
      title={RECORD_THIS_PAYMENT}
      triggerIcon={<ReceiptText aria-hidden />}
    >
      <RentalPaymentForm
        action={recordPaymentAction.bind(null, row.rentalId)}
        today={today}
        initialValues={debitRecordStart(payment, { today, standing, stillOwingLineIds })}
        owingChoices={choices.owingChoices}
        warning={recordNote(payment)}
      />
    </FormDialog>
  );
}

/** The button for a failed bond payment, or nothing when it is not offered: the form is "Record bond received". */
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
  if (!canRecordBondPayment({ toReceiveByHandCents, standing })) {
    return null;
  }
  return (
    <FormDialog
      triggerLabel={RECORD_THIS_PAYMENT}
      title={RECORD_THIS_PAYMENT}
      triggerIcon={<ReceiptText aria-hidden />}
    >
      <ManualPaymentForm
        action={recordBondReceivedAction.bind(null, row.rentalId)}
        today={today}
        initialValues={bondRecordStart(payment, { today, standing, toReceiveByHandCents })}
        submitLabel="Record bond"
        note={recordNote(payment)}
      />
    </FormDialog>
  );
}
