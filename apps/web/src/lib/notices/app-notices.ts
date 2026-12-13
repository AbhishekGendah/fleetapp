import "server-only";

import { env } from "../../env";
import { appDb } from "../app-db";
import { appEmailSender } from "../email-sender";
import { appPayments, canHearRenterPayments } from "../payments/app-payments";
import type { NoticeDependencies } from "./notice-business";

/** What telling people of a payment not paid needs in the running app. */
export function appNoticeDependencies(): NoticeDependencies {
  return {
    database: appDb,
    emailSender: appEmailSender,
    payments: appPayments,
    canHearRenterPayments,
    appUrl: env.APP_URL,
    now: () => new Date(),
  };
}
