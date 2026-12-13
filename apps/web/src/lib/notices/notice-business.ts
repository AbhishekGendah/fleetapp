import { operatorDisplayName, todayInTimeZone } from "@fleetapp/core";
import { operators, users } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import type { EmailSender } from "@fleetapp/email";
import { and, asc, eq, isNull } from "drizzle-orm";

import {
  isStripeOfferedToRenters,
  type RenterCheckoutDependencies,
} from "../payments/renter-checkout";
import { contactWaysText } from "../settings/business-contact";
import { loadOperatorSettings } from "../settings/operator-settings";

/** What telling people of a payment not paid needs: the database, the clock, email, and Stripe to offer a link. */
export interface NoticeDependencies extends RenterCheckoutDependencies {
  emailSender: EmailSender;
}

/** How one business's emails of a run came out. */
export interface NoticeSendCount {
  sent: number;
  failed: number;
}

/** What every email of one business's run shares, read once before any rental is locked. */
export interface NoticeBusiness {
  operatorId: string;
  /** The name a Renter's email comes from. */
  operatorName: string;
  timeZone: string;
  /** Today on the business's calendar. */
  today: string;
  /** Where a Renter's reply goes: the business's own email, if it has one. */
  replyTo: string | undefined;
  /** How to reach the business, worded to follow its name. */
  contactWays: string;
  /** The business's own "How to pay" text, a line each. */
  howToPayLines: string[];
  /** Where the business's own email goes: Business details, else its User's sign-in email. */
  ownEmail: string | null;
  /** Who a link the app makes itself is recorded as made by: every link names a User. */
  linkUserId: string | null;
  /** Whether a Renter can be sent to Stripe's page now, so a payments link is worth sending. */
  isStripeOffered: boolean;
}

/**
 * The business as its failure emails need it; null for one that is gone
 * (archived), whose notices are left as they stand: the job no longer
 * visits it (`app.operators_with_notices_waiting`).
 */
export async function loadNoticeBusiness(
  deps: NoticeDependencies,
  operatorId: string,
): Promise<NoticeBusiness | null> {
  const found = await withTenant(deps.database, operatorId, async (tx) => {
    const [operator] = await tx
      .select({
        legalName: operators.legalName,
        tradingName: operators.tradingName,
        phone: operators.phone,
        email: operators.email,
        timeZone: operators.timezone,
        archivedAt: operators.archivedAt,
      })
      .from(operators)
      .where(eq(operators.id, operatorId));
    // One User per business today; the first made still with it is the owner if more are added later.
    const [user] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(eq(users.operatorId, operatorId), isNull(users.archivedAt)))
      .orderBy(asc(users.createdAt), asc(users.id))
      .limit(1);
    return operator ? { operator, user } : null;
  });
  if (!found || found.operator.archivedAt !== null) {
    return null;
  }
  const { operator, user } = found;
  const [settings, stripe] = await Promise.all([
    loadOperatorSettings(deps.database, operatorId),
    isStripeOfferedToRenters(deps, operatorId),
  ]);
  return {
    operatorId,
    operatorName: operatorDisplayName(operator),
    timeZone: operator.timeZone,
    today: todayInTimeZone(deps.now(), operator.timeZone),
    replyTo: operator.email ?? undefined,
    contactWays: contactWaysText(operator),
    howToPayLines: settings.howToPay
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
    ownEmail: operator.email ?? user?.email ?? null,
    linkUserId: user?.id ?? null,
    isStripeOffered: stripe !== null,
  };
}
