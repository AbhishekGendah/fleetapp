import { expect, type Locator, type Page } from "@playwright/test";

import { E2E_CRON_SECRET } from "./e2e-settings";
import {
  addCarToBook,
  addRenter,
  fillRental,
  morningInDays,
  rentalIdOnPage,
  type NewRenter,
  type RentalParties,
} from "./rental-steps";
import { recordHandover, recordSignedContract } from "./test-records";

/** A Renter, a car and a rental booked from the day after tomorrow for four weeks. Gives its id. */
export async function bookedRental(
  page: Page,
  renter: NewRenter,
  parties: RentalParties,
): Promise<string> {
  await addRenter(page, renter);
  await addCarToBook(page, parties.carRego);
  await fillRental(page, parties, morningInDays(2), morningInDays(30));
  await page.getByRole("button", { name: "Book", exact: true }).click();
  return rentalIdOnPage(page, parties);
}

/**
 * A Renter, a car and a rental booked, signed and handed over yesterday,
 * then the daily run (rent charged, then its invoice issued). Gives the
 * rental's id.
 */
export async function rentalOutAndCharged(
  page: Page,
  renter: NewRenter,
  parties: RentalParties,
): Promise<string> {
  const rentalId = await bookedRental(page, renter, parties);
  await recordSignedContract(rentalId);
  await recordHandover(rentalId);
  await runNightly(page);
  return rentalId;
}

/** The daily run, as Vercel's scheduler calls it: rent charged or corrected, then documents issued. */
export async function runNightly(page: Page): Promise<void> {
  const run = await page.request.get("/api/cron/rent", {
    headers: { authorization: `Bearer ${E2E_CRON_SECRET}` },
  });
  expect(run.ok()).toBe(true);
}

/** A rental page's tabs by their address (`?tab=`); Overview is the plain address. */
export type RentalTabKey = "money" | "papers" | "log";

/** Opens the rental's page (at one of its tabs) and waits for it to be the rental asked for. */
export async function openRentalPage(
  page: Page,
  rentalId: string,
  parties: RentalParties,
  tab?: RentalTabKey,
): Promise<void> {
  await page.goto(`/rentals/${rentalId}${tab ? `?tab=${tab}` : ""}`, { waitUntil: "networkidle" });
  await rentalIdOnPage(page, parties);
}

/** Stripe's stand-in connected for the business, if an earlier test has not done it. */
export async function connectStripe(page: Page): Promise<void> {
  await page.goto("/settings/payments", { waitUntil: "networkidle" });
  const connect = page.getByRole("button", { name: "Connect Stripe" });
  if (await connect.isVisible()) {
    await connect.click();
  }
  await expect(page.getByText("Ready: cards and direct debit on")).toBeVisible();
}

/**
 * The "Record bond received" dialog, just opened: it offers the whole bond
 * still to receive, which is recorded as offered.
 */
export async function recordBondOffered(page: Page, amountOffered: string): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Record bond received" });
  await expect(dialog.getByRole("textbox", { name: /^Amount/ })).toHaveValue(amountOffered);
  await dialog.getByRole("button", { name: "Record bond" }).click();
  await expect(dialog).toBeHidden();
}

/** A Renter's rows in Settings → Payments' "Payments to check" (the page already open). */
export function paymentsToCheckRows(page: Page, renterName: string): Locator {
  return page
    .getByRole("list", { name: "Payments to check" })
    .getByRole("listitem")
    .filter({ hasText: renterName });
}

/** Opens Settings → Payments and expects nothing of this Renter's left to check. */
export async function expectNothingToCheck(page: Page, renterName: string): Promise<void> {
  await page.goto("/settings/payments", { waitUntil: "networkidle" });
  // The page itself is up (not an error page) before nothing is looked for on it.
  await expect(page.getByRole("heading", { level: 1, name: "Payments" })).toBeVisible();
  await expect(paymentsToCheckRows(page, renterName)).toHaveCount(0);
}

/**
 * Opens "Record this payment" from a payment's own row, by keyboard, for a
 * payment whose end was never heard: it says to check Stripe first, and
 * opens with the payment's amount, as found in Stripe. Gives the dialog.
 */
export async function openRecordForUnheardPayment(
  page: Page,
  row: Locator,
  amountOffered: string,
): Promise<Locator> {
  await row.getByRole("button", { name: "Record this payment" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Record this payment" });
  await expect(dialog.getByText(/We never heard how this payment ended/)).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: /^Amount/ })).toHaveValue(amountOffered);
  await expect(dialog.getByLabel(/^How/)).toHaveValue("in_stripe");
  return dialog;
}

/**
 * A payment's row once recorded by hand: what the form said as it closed
 * is still there to read though its button has gone, the row says who and
 * when, and "Record this payment" is offered no more. One closed by the
 * disconnect and found in Stripe also warns that a later refund there will
 * not show.
 */
export async function expectRecordedByHand(
  row: Locator,
  wasCutOffAndFoundInStripe: boolean,
): Promise<void> {
  await expect(row.getByRole("status")).toContainText(/[Rr]ecorded\./);
  await expect(row).toContainText(/Recorded by hand .* by /);
  await expect(row.getByRole("button", { name: "Record this payment" })).toHaveCount(0);
  if (wasCutOffAndFoundInStripe) {
    await expect(row).toContainText("a refund of it made in Stripe later will not show here");
  }
}
