import { formatAustralianPhone } from "@fleetapp/core";

/**
 * How to reach the business, worded to follow its name in an email to a
 * Renter: " on 08 9123 4567 or at hello@example.com". Empty when it has
 * neither on file.
 */
export function contactWaysText(business: { phone: string | null; email: string | null }): string {
  const ways = [
    business.phone ? `on ${formatAustralianPhone(business.phone)}` : null,
    business.email ? `at ${business.email}` : null,
  ].filter((way): way is string => way !== null);
  return ways.length > 0 ? ` ${ways.join(" or ")}` : "";
}
