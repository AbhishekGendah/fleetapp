import { expectAccessible } from "@fleetapp/e2e/accessibility";
import { scriptKilobytes } from "@fleetapp/e2e/download-size";
import { expect, test, type Locator, type Page } from "@playwright/test";

import { MINIMUM_TOUCH_TARGET_PX, PHONE_VIEWPORT } from "./e2e-settings";
import { openRentalPage, rentalOutAndCharged } from "./money-steps";
import { expectNoSidewaysScroll } from "./phone-checks";
import type { RentalParties } from "./rental-steps";

/**
 * "Record a payment" says what the payment is for
 * (docs/plans/hand-payment-names-its-charge.md): the form lists what is
 * owing on the rental to tick, the amount follows the ticks until one is
 * typed, a line says what the payment will do, and the ledger then says
 * what it was for. A tick paid meanwhile is refused with the list brought
 * up to date.
 */
const RENTER = { name: "Tessa Ticks", email: "tessa.ticks@example.test", phone: "0412001301" };
const PARTIES: RentalParties = { renterName: RENTER.name, carRego: "E2E1301" };
/** The rental page's JavaScript, compressed: as in money.e2e.ts. */
const RENTAL_PAGE_BUDGET_KB = 400;
const NOTHING_TICKED = "Nothing ticked: this pays the oldest charge first.";
const NO_LONGER_OWING =
  "One of the charges you ticked is no longer owing. Check the list and try again.";

let rentalId = "";

async function openMoney(page: Page): Promise<void> {
  await openRentalPage(page, rentalId, PARTIES, "money");
}

/** A one-off charge added from the Money tab, collected by invoice only (as offered). */
async function addCharge(
  page: Page,
  charge: { type: string; dollars: string; description: string },
): Promise<void> {
  await page.getByRole("button", { name: "Add charge" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/^What for/).selectOption({ label: charge.type });
  await dialog.getByRole("textbox", { name: /^Amount/ }).fill(charge.dollars);
  await dialog.getByRole("textbox", { name: /^Description/ }).fill(charge.description);
  await dialog.getByRole("button", { name: "Add charge" }).click();
  await expect(dialog).toBeHidden();
}

/** "Record a payment", opened from the keyboard. */
async function openPaymentForm(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Record payment" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Record a payment" });
  await expect(dialog).toBeVisible();
  return dialog;
}

const amountBox = (dialog: Locator): Locator => dialog.getByRole("textbox", { name: /^Amount/ });
const tickFor = (dialog: Locator, words: string): Locator =>
  dialog.getByRole("checkbox", { name: new RegExp(words) });

test.describe.serial("a payment that says what it is for", () => {
  test("sets up a rental out, owing its rent and two invoices", async ({ page }) => {
    rentalId = await rentalOutAndCharged(page, RENTER, PARTIES);
    await openMoney(page);
    await addCharge(page, { type: "Cleaning", dollars: "80", description: "Seats cleaned" });
    await addCharge(page, { type: "Toll", dollars: "45.50", description: "Citylink" });
    await expect(page.getByText("Citylink")).toBeVisible();
  });

  test.describe("on the Operator's phone", () => {
    test.use({ viewport: PHONE_VIEWPORT });

    test("lists what is owing, fills the amount from the ticks, and says what will happen, by keyboard", async ({
      page,
    }) => {
      await openMoney(page);
      const dialog = await openPaymentForm(page);
      const amount = amountBox(dialog);
      const toll = tickFor(dialog, "Citylink");
      const cleaning = tickFor(dialog, "Seats cleaned");

      // Everything owing is listed, oldest first: the rent, then the two invoices.
      await expect(dialog.getByText("What is it for?")).toBeVisible();
      await expect(
        dialog.getByText("Tick nothing and it pays the oldest charge first."),
      ).toBeVisible();
      await expect(dialog.getByRole("checkbox")).toHaveCount(3);
      await expect(tickFor(dialog, "(Part-week|Weekly) rent")).not.toBeChecked();
      await expect(cleaning).toHaveAccessibleName(/\$80\.00 owing/);
      await expect(dialog.getByText(NOTHING_TICKED)).toBeVisible();
      const wholeBalance = await amount.inputValue();
      expect(wholeBalance).not.toBe("");

      // Ticking fills in the amount with the ticked total.
      await toll.focus();
      await page.keyboard.press("Space");
      await expect(toll).toBeChecked();
      await expect(amount).toHaveValue("$45.50");
      await expect(dialog.getByText("Pays the ticked charge in full.")).toBeVisible();
      await cleaning.focus();
      await page.keyboard.press("Space");
      await expect(amount).toHaveValue("$125.50");
      await expect(dialog.getByText("Pays the ticked charges in full.")).toBeVisible();

      // Unticking everything puts back what the form opened with.
      await page.keyboard.press("Space");
      await toll.focus();
      await page.keyboard.press("Space");
      await expect(amount).toHaveValue(wholeBalance);
      await expect(dialog.getByText(NOTHING_TICKED)).toBeVisible();

      // An amount the person typed is left alone, and the line says where the money goes.
      await page.keyboard.press("Space");
      await cleaning.focus();
      await page.keyboard.press("Space");
      await amount.fill("");
      await amount.pressSequentially("100");
      await expect(
        dialog.getByText(
          "$25.50 short of the ticked charges. The oldest ticked one is paid first.",
        ),
      ).toBeVisible();
      await cleaning.focus();
      await page.keyboard.press("Space");
      await expect(amount).toHaveValue("$100");
      await expect(
        dialog.getByText(
          "$54.50 more than the ticked charge. The rest pays the oldest charge first, or stays as credit.",
        ),
      ).toBeVisible();

      const row = await toll.locator("xpath=ancestor::label").boundingBox();
      expect(row?.height ?? 0).toBeGreaterThanOrEqual(MINIMUM_TOUCH_TARGET_PX);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
    });

    test("records it for the ticked invoice, and the ledger says what it was for", async ({
      page,
    }) => {
      await openMoney(page);
      const dialog = await openPaymentForm(page);
      await tickFor(dialog, "Citylink").check();
      await expect(amountBox(dialog)).toHaveValue("$45.50");
      await dialog.getByLabel(/^How/).selectOption("cash");
      await dialog.getByRole("button", { name: "Record payment" }).focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeHidden();

      await expect(page.getByText(/^For: Citylink, \d{1,2} \w{3} \d{4}$/)).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await scriptKilobytes(page)).toBeLessThanOrEqual(RENTAL_PAGE_BUDGET_KB);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      // Paid, so no longer listed to tick; the rent and the cleaning still are.
      const again = await openPaymentForm(page);
      await expect(again.getByRole("checkbox")).toHaveCount(2);
      await expect(tickFor(again, "Citylink")).toHaveCount(0);
    });

    test("refuses a tick that was paid meanwhile, and brings the list up to date", async ({
      page,
      context,
    }) => {
      await openMoney(page);
      const dialog = await openPaymentForm(page);
      await tickFor(dialog, "Seats cleaned").check();
      await expect(amountBox(dialog)).toHaveValue("$80.00");

      // Someone else at the business records the same cash first.
      const elsewhere = await context.newPage();
      await openMoney(elsewhere);
      const theirs = await openPaymentForm(elsewhere);
      await tickFor(theirs, "Seats cleaned").check();
      await theirs.getByRole("button", { name: "Record payment" }).click();
      await expect(theirs).toBeHidden();
      await elsewhere.close();

      await dialog.getByRole("button", { name: "Record payment" }).click();
      await expect(dialog.getByText(NO_LONGER_OWING)).toBeVisible();
      await expect(tickFor(dialog, "Seats cleaned")).toHaveCount(0);
      await expect(dialog.getByRole("checkbox")).toHaveCount(1);
      await expect(dialog.getByText(NOTHING_TICKED)).toBeVisible();
      await expectAccessible(page);

      // Nothing was saved by the refused try: the cleaning was paid once.
      await page.keyboard.press("Escape");
      await expect(page.getByText(/^For: Seats cleaned, /)).toHaveCount(1);
    });
  });

  test.describe("on a computer", () => {
    test("a payment with nothing ticked is recorded as before, with no 'For' on its line", async ({
      page,
    }) => {
      await openMoney(page);
      const before = await page.getByText(/^For: /).count();
      const dialog = await openPaymentForm(page);
      await amountBox(dialog).fill("10");
      await dialog.getByRole("textbox", { name: /^Reference/ }).fill("no-tick-1");
      await dialog.getByRole("button", { name: "Record payment" }).click();
      await expect(dialog).toBeHidden();

      await expect(page.getByText("Reference NO-TICK-1")).toBeVisible();
      await expect(page.getByText(/^For: /)).toHaveCount(before);
      await expectAccessible(page);
    });
  });
});
