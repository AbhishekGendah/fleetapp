"use server";

import { describeErrorForLog, isRecordId } from "@fleetapp/core";
import { failedState, type ChangeFormState } from "@fleetapp/ui/change-form-state";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { appDb } from "../../../lib/app-db";
import { appPayments } from "../../../lib/payments/app-payments";
import {
  markPaymentChecked,
  type CheckedTarget,
} from "../../../lib/payments/disconnected-payments";
import { startStripeOnboarding } from "../../../lib/payments/payment-accounts";
import { onboardingUrls } from "../../../lib/payments/payment-urls";
import { PAYMENT_SETTINGS_PATH, rentalPath } from "../../../lib/paths";
import { requireUser } from "../../../lib/require-user";

const NOT_SET_UP_MESSAGE = "Payments by Stripe are not set up on this site yet.";
const FAILED_MESSAGE = "Stripe could not be reached. Try again in a minute.";

/** Makes the business's Stripe account the first time, then opens Stripe's own onboarding. */
export async function connectStripeAction(_previous: ChangeFormState): Promise<ChangeFormState> {
  const user = await requireUser();
  if (!appPayments) {
    return failedState(NOT_SET_UP_MESSAGE);
  }
  let url: string;
  try {
    url = await startStripeOnboarding(
      { database: appDb, payments: appPayments, now: () => new Date() },
      { userId: user.id, operatorId: user.operatorId },
      onboardingUrls(),
    );
  } catch (error) {
    console.error("Starting Stripe onboarding failed", describeErrorForLog(error));
    return failedState(FAILED_MESSAGE);
  }
  // Outside the try: redirect works by throwing, and must not be caught as a failure.
  redirect(url);
}

const CHECKED_KINDS: readonly CheckedTarget["kind"][] = ["payment", "page"];

/**
 * Bound to one row of "Payments to check": the business has checked it in
 * its Stripe account, so it leaves the list. The business is the session's
 * (rule 1); a row that is not its own, or no longer listed, changes
 * nothing. A failure is thrown, so the page says something went wrong
 * instead of looking as if the row was ticked off.
 */
export async function markPaymentCheckedAction(
  kind: CheckedTarget["kind"],
  id: string,
): Promise<void> {
  const user = await requireUser();
  if (!CHECKED_KINDS.includes(kind) || !isRecordId(id)) {
    return;
  }
  const result = await markPaymentChecked(
    appDb,
    { userId: user.id, operatorId: user.operatorId },
    { kind, id },
    new Date(),
  );
  revalidatePath(PAYMENT_SETTINGS_PATH);
  if (result.status === "checked") {
    // Its Bond card note ends with the tick.
    revalidatePath(rentalPath(result.rentalId));
  }
}
