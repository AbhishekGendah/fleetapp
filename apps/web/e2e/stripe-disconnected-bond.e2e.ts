import { expectAccessible } from "@fleetapp/e2e/accessibility";
import { expect, test } from "@playwright/test";

import { PHONE_VIEWPORT } from "./e2e-settings";
import { bookedRental, connectStripe, openRentalPage } from "./money-steps";
import { expectNoSidewaysScroll } from "./phone-checks";
import type { RentalParties } from "./rental-steps";
import { openLinkOnPhone } from "./signing-steps";
import { recordStripeDisconnected } from "./test-records";

/**
 * A bond being paid by bank debit when the business's Stripe account is
 * disconnected (docs/plans/bond-at-stripe-disconnect.md): the business is
 * told to check it in Stripe, in Settings and on the rental, and can record
 * the bond by hand; the Renter is told it could not be confirmed, never that
 * it failed. At phone width, by keyboard, with axe. The closing itself is
 * proven in the app's own tests. Named to run after payments.e2e.ts, which
 * expects to find Stripe not yet connected.
 */
const RENTER = {
  name: "Bonnie Bondholder",
  email: "bonnie.bondholder@example.test",
  phone: "0412006006",
};
const PARTIES: RentalParties = { renterName: RENTER.name, carRego: "E2E6006" };
const PAGE_TITLE = "Your payments";
const UNCONFIRMED_NOTE =
  /A bond payment of \$500\.00 through Stripe was under way when Stripe was disconnected/;

let rentalId = "";
let linkUrl = "";

test.describe.serial("a bond payment under way when Stripe is disconnected", () => {
  test.use({ viewport: PHONE_VIEWPORT });

  test("the Renter pays the bond from their bank account, and it is on its way", async ({
    page,
    browser,
  }) => {
    await connectStripe(page);
    rentalId = await bookedRental(page, RENTER, PARTIES);
    await openRentalPage(page, rentalId, PARTIES, "money");
    await page.getByRole("button", { name: "Set up on the spot" }).click();
    await page.getByRole("button", { name: "Send again" }).click();
    await expect(page.getByText(/^Emailed\./)).toBeVisible();
    linkUrl = await page.getByRole("textbox", { name: /copy the link/ }).inputValue();

    const phone = await openLinkOnPhone(browser, linkUrl, {
      email: RENTER.email,
      pageTitle: PAGE_TITLE,
    });
    await phone.getByRole("button", { name: "Pay $500.00 bond" }).click();
    await phone.getByRole("button", { name: "Pay from my bank account" }).click();
    await expect(phone.getByText(/\$500\.00 is on its way from your bank/)).toBeVisible();
    await phone.context().close();

    await openRentalPage(page, rentalId, PARTIES, "money");
    await expect(
      page.getByText(/\$500\.00 is on its way by bank debit.*It counts as held once it clears/),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Record bond received" })).toHaveCount(0);
  });

  test("once Stripe is disconnected the business is told to check it, the Renter that it could not be confirmed, and the bond can be recorded by hand", async ({
    page,
    browser,
  }) => {
    await recordStripeDisconnected(rentalId, true);
    try {
      // Settings lists it with the debits to check, marked as bond; the keyboard opens its rental.
      await page.goto("/settings/payments", { waitUntil: "networkidle" });
      const toCheck = page.getByRole("list", { name: "Payments to check" });
      const row = toCheck.getByRole("listitem").filter({ hasText: RENTER.name });
      await expect(row).toContainText("$500.00");
      await expect(row).toContainText("Bond");
      await expect(row).toContainText("Check in Stripe");
      await expect(row).toContainText(/Started /);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
      await row.getByRole("link", { name: `${PARTIES.carRego} · ${RENTER.name}` }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/rentals/${rentalId}\\?tab=money`));

      // The rental says what happened, and no longer that the bond is on its way.
      await expect(page.getByText(UNCONFIRMED_NOTE)).toContainText(
        "If it was paid, record it here.",
      );
      await expect(page.getByText(/is on its way by bank debit/)).toHaveCount(0);
      const stripePayments = page.getByRole("list", { name: "Payments through Stripe" });
      await expect(stripePayments).toContainText("Stripe was disconnected before we heard back");
      await expect(stripePayments).not.toContainText("Waiting for the bank");
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      // The Renter is never told it failed.
      const phone = await openLinkOnPhone(browser, linkUrl, {
        email: RENTER.email,
        pageTitle: PAGE_TITLE,
      });
      await expect(
        phone.getByText(/^We could not confirm your bond payment of \$500\.00\. Please contact /),
      ).toBeVisible();
      await expect(phone.getByText(/on its way from your bank/)).toHaveCount(0);
      await expect(phone.getByText(/failed/i)).toHaveCount(0);
      await expectNoSidewaysScroll(phone);
      await expectAccessible(phone);
      await phone.context().close();

      // The bug: the whole bond can now be recorded by hand, from the keyboard.
      await page.getByRole("button", { name: "Record bond received" }).focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Record bond received" });
      await expect(dialog.getByRole("textbox", { name: /^Amount/ })).toHaveValue("$500.00");
      await dialog.getByRole("button", { name: "Record bond" }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByText(UNCONFIRMED_NOTE)).toHaveCount(0);
    } finally {
      await recordStripeDisconnected(rentalId, false);
    }
  });
});
