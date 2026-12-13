import { expectAccessible } from "@fleetapp/e2e/accessibility";
import { expect, test, type Browser, type Page } from "@playwright/test";

import { PHONE_VIEWPORT } from "./e2e-settings";
import {
  bookedRental,
  connectStripe,
  expectNothingToCheck,
  expectRecordedByHand,
  openRecordForUnheardPayment,
  openRentalPage,
  paymentsToCheckRows,
  recordBondOffered,
} from "./money-steps";
import { expectNoSidewaysScroll } from "./phone-checks";
import type { RentalParties } from "./rental-steps";
import { openLinkOnPhone } from "./signing-steps";
import { recordStripeDisconnected } from "./test-records";

/**
 * Bond being paid through Stripe when the business's Stripe account is
 * disconnected (docs/plans/bond-at-stripe-disconnect.md): the business is
 * told to check it in Stripe, in Settings and on the rental, and can record
 * the bond by hand; the Renter is told it could not be confirmed, never that
 * it failed. One Renter's bank debit was clearing; another had only opened
 * Stripe's page, which is never called a payment under way. At phone width,
 * by keyboard, with axe. The closing itself is proven in the app's own
 * tests. Named to run after payments.e2e.ts, which expects to find Stripe
 * not yet connected.
 */
const PAGE_TITLE = "Your payments";

interface BondCase {
  renter: { name: string; email: string; phone: string };
  parties: RentalParties;
  rentalId: string;
  linkUrl: string;
}

/** Paid the bond from their bank account: still clearing at the disconnect. */
const CLEARING: BondCase = {
  renter: {
    name: "Bonnie Bondholder",
    email: "bonnie.bondholder@example.test",
    phone: "0412006006",
  },
  parties: { renterName: "Bonnie Bondholder", carRego: "E2E6006" },
  rentalId: "",
  linkUrl: "",
};
/** Opened Stripe's page for the bond and went no further. */
const ON_THE_PAGE: BondCase = {
  renter: { name: "Paige Opener", email: "paige.opener@example.test", phone: "0412006007" },
  parties: { renterName: "Paige Opener", carRego: "E2E6007" },
  rentalId: "",
  linkUrl: "",
};

const CLEARING_NOTE =
  /A bond payment of \$500\.00 through Stripe was under way when Stripe was disconnected/;
const PAGE_NOTE =
  /Stripe's page for a bond payment of \$500\.00 was open or just finished when Stripe was disconnected, so we never heard whether it was paid\. The Renter may still be able to pay on it until .*, so check after then\./;

/** Books the rental and sends its payments link, keeping both on the case. */
async function bookWithPaymentsLink(page: Page, bond: BondCase): Promise<void> {
  bond.rentalId = await bookedRental(page, bond.renter, bond.parties);
  await openRentalPage(page, bond.rentalId, bond.parties, "money");
  await page.getByRole("button", { name: "Set up on the spot" }).click();
  await page.getByRole("button", { name: "Send again" }).click();
  await expect(page.getByText(/^Emailed\./)).toBeVisible();
  bond.linkUrl = await page.getByRole("textbox", { name: /copy the link/ }).inputValue();
}

function openPaymentsLink(browser: Browser, bond: BondCase): Promise<Page> {
  return openLinkOnPhone(browser, bond.linkUrl, {
    email: bond.renter.email,
    pageTitle: PAGE_TITLE,
  });
}

/** The case's row in Settings → Payments; the keyboard opens its rental's Money tab. */
async function openFromPaymentsToCheck(page: Page, bond: BondCase): Promise<void> {
  const row = paymentsToCheckRows(page, bond.renter.name);
  await row.getByRole("link", { name: `${bond.parties.carRego} · ${bond.renter.name}` }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/rentals/${bond.rentalId}\\?tab=money`));
}

test.describe.serial("bond being paid through Stripe when Stripe is disconnected", () => {
  test.use({ viewport: PHONE_VIEWPORT });

  // Connected again, so later tests find Stripe ready.
  test.afterAll(async () => {
    if (CLEARING.rentalId) {
      await recordStripeDisconnected(CLEARING.rentalId, false);
    }
  });

  test("one Renter pays the bond from their bank account, and another only opens Stripe's page", async ({
    page,
    browser,
  }) => {
    await connectStripe(page);
    await bookWithPaymentsLink(page, CLEARING);
    const paying = await openPaymentsLink(browser, CLEARING);
    await paying.getByRole("button", { name: "Pay $500.00 bond" }).click();
    await paying.getByRole("button", { name: "Pay from my bank account" }).click();
    await expect(paying.getByText(/\$500\.00 is on its way from your bank/)).toBeVisible();
    await paying.context().close();

    await openRentalPage(page, CLEARING.rentalId, CLEARING.parties, "money");
    await expect(
      page.getByText(/\$500\.00 is on its way by bank debit.*It counts as held once it clears/),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Record bond received" })).toHaveCount(0);

    await bookWithPaymentsLink(page, ON_THE_PAGE);
    const looking = await openPaymentsLink(browser, ON_THE_PAGE);
    await looking.getByRole("button", { name: "Pay $500.00 bond" }).click();
    await expect(looking.getByRole("button", { name: "Pay from my bank account" })).toBeVisible();
    await looking.context().close();
  });

  test("once Stripe is disconnected the business is told to check the bank debit, the Renter that it could not be confirmed, and the bond can be recorded by hand", async ({
    page,
    browser,
  }) => {
    await recordStripeDisconnected(CLEARING.rentalId, true);
    await recordStripeDisconnected(ON_THE_PAGE.rentalId, true);

    // Settings lists it with the debits to check, marked as bond; the keyboard opens its rental.
    await page.goto("/settings/payments", { waitUntil: "networkidle" });
    const row = paymentsToCheckRows(page, CLEARING.renter.name);
    await expect(row).toContainText("$500.00");
    await expect(row).toContainText("Bond");
    await expect(row).toContainText("Check in Stripe");
    await expect(row).toContainText(/Started /);
    await expect(row).not.toContainText("may not have been paid");
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
    await openFromPaymentsToCheck(page, CLEARING);

    // The rental says what happened, and no longer that the bond is on its way.
    await expect(page.getByText(CLEARING_NOTE)).toContainText("If it was paid, record it here.");
    await expect(page.getByText(/is on its way by bank debit/)).toHaveCount(0);
    const stripePayments = page.getByRole("list", { name: "Payments through Stripe" });
    await expect(stripePayments).toContainText("Stripe was disconnected before we heard back");
    await expect(stripePayments).not.toContainText("Waiting for the bank");
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);

    // The Renter is never told it failed.
    const phone = await openPaymentsLink(browser, CLEARING);
    await expect(
      phone.getByText(/^We could not confirm your bond payment of \$500\.00\. Please contact /),
    ).toBeVisible();
    await expect(phone.getByText(/on its way from your bank/)).toHaveCount(0);
    await expect(phone.getByText(/failed/i)).toHaveCount(0);
    await expectNoSidewaysScroll(phone);
    await expectAccessible(phone);
    await phone.context().close();

    // The bug: the whole bond can now be recorded by hand.
    await expect(page.getByRole("button", { name: "Record bond received" })).toBeVisible();
    // Found paid in Stripe: recorded from the payment itself, by keyboard (step 6b part 2).
    const closed = stripePayments
      .getByRole("listitem")
      .filter({ hasText: "Stripe was disconnected" });
    const dialog = await openRecordForUnheardPayment(page, closed, "$500.00");
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
    await dialog.getByRole("button", { name: "Record bond" }).click();
    await expect(dialog).toBeHidden();

    await expect(page.getByText(CLEARING_NOTE)).toHaveCount(0);
    await expectRecordedByHand(closed, true);
    // Held under the payment's own method, and still the business's entry to correct.
    const entry = page
      .getByRole("list", { name: "Bond entries" })
      .getByRole("listitem")
      .filter({ hasText: "Direct debit" });
    await expect(entry).toContainText("$500.00");
    await expect(entry.getByRole("button", { name: "Correct" })).toBeVisible();
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);

    // It has left the list in Settings, and the Renter is no longer told it could not be confirmed.
    await expectNothingToCheck(page, CLEARING.renter.name);
    const after = await openPaymentsLink(browser, CLEARING);
    await expect(after.getByText(/We could not confirm your bond payment/)).toHaveCount(0);
    await after.context().close();
  });

  test("a page that was only opened is never called a payment under way, to the business or the Renter", async ({
    page,
    browser,
  }) => {
    await page.goto("/settings/payments", { waitUntil: "networkidle" });
    const row = paymentsToCheckRows(page, ON_THE_PAGE.renter.name);
    await expect(row).toContainText("Bond · Stripe's page, may not have been paid");
    await expect(row).toContainText(/Opened /);
    await openFromPaymentsToCheck(page, ON_THE_PAGE);

    // It may still be paid at Stripe for a while, so the business is told when to check.
    await expect(page.getByText(PAGE_NOTE)).toContainText("If it was paid, record it here.");
    await expect(page.getByText(/under way/)).toHaveCount(0);
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);

    const phone = await openPaymentsLink(browser, ON_THE_PAGE);
    await expect(
      phone.getByText(
        /^If you paid your bond of \$500\.00 on Stripe's page, we could not confirm it\. Please contact /,
      ),
    ).toBeVisible();
    await expect(phone.getByText(/We could not confirm your bond payment/)).toHaveCount(0);
    await expectNoSidewaysScroll(phone);
    await expectAccessible(phone);
    await phone.context().close();
  });

  test("a page checked in Stripe is ticked off by keyboard, which ends the notes for the business and the Renter", async ({
    page,
    browser,
  }) => {
    await page.goto("/settings/payments", { waitUntil: "networkidle" });
    const row = paymentsToCheckRows(page, ON_THE_PAGE.renter.name);
    await row.getByRole("button", { name: "Checked" }).focus();
    await page.keyboard.press("Enter");
    const question = page.getByRole("alertdialog", { name: "Checked this in Stripe?" });
    await expect(question).toContainText(
      "This takes the Stripe page of $500.00 off this list and adds nothing to the rental. If it was paid, record the bond received on the rental first.",
    );
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
    // Backing out leaves it listed.
    await question.getByRole("button", { name: "No, keep it listed" }).click();
    await expect(row).toHaveCount(1);

    await row.getByRole("button", { name: "Checked" }).focus();
    await page.keyboard.press("Enter");
    await question.getByRole("button", { name: "Yes, checked" }).click();
    await expect(row).toHaveCount(0);
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);

    // The rental no longer says it was never confirmed, and the bond is still to receive.
    await openRentalPage(page, ON_THE_PAGE.rentalId, ON_THE_PAGE.parties, "money");
    await expect(page.getByText(PAGE_NOTE)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Record bond received" })).toBeVisible();
    await page.getByRole("button", { name: "Record bond received" }).focus();
    await page.keyboard.press("Enter");
    await recordBondOffered(page, "$500.00");

    const phone = await openPaymentsLink(browser, ON_THE_PAGE);
    await expect(phone.getByText(/we could not confirm it/)).toHaveCount(0);
    await phone.context().close();
  });
});
