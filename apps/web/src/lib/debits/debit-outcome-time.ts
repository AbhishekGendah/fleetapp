import {
  DEBIT_CANCELLED_CODE,
  DEBIT_LOOKUP_CLOCK_MARGIN_MS,
  describeErrorForLog,
} from "@fleetapp/core";

import type { DebitRead, PaymentsProvider } from "../payments/payments-provider";

/**
 * Stripe's own time for a debit that ended by being cancelled: it carries
 * the time, and no failure event exists to look for. None for a debit the
 * bank refused first and that was cancelled afterwards: its outcome is the
 * bank's, on the bank's day, not the later cancelling.
 */
export function cancelOutcomeTimeOf(read: DebitRead): Date | null {
  return read.failureCode === DEBIT_CANCELLED_CODE ? read.cancelledAt : null;
}

/**
 * Stripe's own time for the outcome a read shows, asked of Stripe (money
 * review A-04): a debit as read says that it cleared or failed, never
 * when. None for a debit still on its way, or when Stripe no longer has
 * the time; the outcome then keeps only our own. `since` is a time the
 * outcome cannot be before (when we reserved the debit), less the margin
 * for Stripe's clock.
 *
 * The time is worth having, never worth the outcome: if Stripe cannot be
 * asked just now (busy, slow, an answer we cannot read), the outcome is
 * recorded with our own time alone, and the failure is logged. Money that
 * cleared is never left off the ledger for want of its date.
 */
export async function stripeOutcomeTimeOf(
  provider: Pick<PaymentsProvider, "findDebitOutcomeTime">,
  accountId: string,
  read: DebitRead,
  since: Date,
): Promise<Date | null> {
  if (read.status === "processing") {
    return null;
  }
  const cancelledAt = cancelOutcomeTimeOf(read);
  if (cancelledAt) {
    return cancelledAt;
  }
  try {
    return await provider.findDebitOutcomeTime(accountId, {
      paymentIntentId: read.paymentIntentId,
      status: read.status,
      since: new Date(since.getTime() - DEBIT_LOOKUP_CLOCK_MARGIN_MS),
    });
  } catch (error) {
    console.error("Stripe's time of a debit's outcome could not be read: recorded with our own", {
      paymentId: read.paymentId,
      ...describeErrorForLog(error),
    });
    return null;
  }
}
