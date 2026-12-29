import { expectAccessible } from "@fleetapp/e2e/accessibility";
import { scriptKilobytes } from "@fleetapp/e2e/download-size";
import { expect, test, type Locator, type Page } from "@playwright/test";

import { MINIMUM_TOUCH_TARGET_PX, PHONE_VIEWPORT } from "./e2e-settings";
import { expectRecordedByHand, openRentalPage, rentalOutAndCharged } from "./money-steps";
import { expectNoSidewaysScroll } from "./phone-checks";
import type { RentalParties } from "./rental-steps";
import { recordChargeDebit, recordSecondTryBooked, recordUnpaidCharge } from "./test-records";

/**
 * Overdue money and the rental's money at a glance
 * (docs/plans/look-slice-2-overdue.md): a rental owing a charge long past
 * its grace days shows first in Needs attention on a phone and a computer;
 * Settings → Payments sets the grace days; the navy strip says the next
 * rent; the Money tab adds up charged, paid and owing.
 */
const RENTER = { name: "Olive Overdue", email: "olive.overdue@example.test", phone: "0412009201" };
const PARTIES: RentalParties = { renterName: RENTER.name, carRego: "E2E9201" };
/** Longer late than anything else the browser tests make, so it is always first. */
const DAYS_LATE = 400;
const OVERDUE_WORDS = `$120.00 overdue · ${DAYS_LATE} days late`;
/** Stripe's code for a debit refused over the business's own weekly direct-debit limit. */
const OVER_LIMIT_CODE = "charge_exceeds_source_limit";
/** What recordUnpaidCharge calls its charge. */
const UNPAID_CHARGE = "Unpaid towing";
/** The Renters list searched for the Renter, as other tests' Renters fill its first page. */
const RENTERS_LIST_PATH = `/renters?q=${encodeURIComponent(RENTER.name)}`;
/** The rental page's JavaScript, compressed: as in rental-page.e2e.ts. */
const RENTAL_PAGE_BUDGET_KB = 400;
const COMPUTER_VIEWPORT = { width: 1280, height: 900 } as const;
const EDGE_PX = 4;
const GRACE_BOX = /^Count as overdue after this many days/;

let rentalId = "";

function attentionRows(page: Page): Locator {
  return page
    .getByRole("region", { name: "Needs attention" })
    .getByRole("list", { name: "Most urgent" })
    .getByRole("listitem");
}

/** The address a row's link opens, with its query (`?tab=money`). */
function isAt(path: string): (url: URL) => boolean {
  return (url) => `${url.pathname}${url.search}` === path;
}

const moneyTabPath = () => `/rentals/${rentalId}?tab=money`;

async function expectFirstIsOverdue(row: Locator): Promise<void> {
  await expect(row).toContainText(RENTER.name);
  await expect(row).toContainText(OVERDUE_WORDS);
  await expect(row.getByText("Overdue", { exact: true })).toBeVisible();
}

test.describe.serial("overdue money", () => {
  test("sets up a rental out, owing a charge due long ago", async ({ page }) => {
    rentalId = await rentalOutAndCharged(page, RENTER, PARTIES);
    await recordUnpaidCharge(rentalId, { daysAgo: DAYS_LATE, amountCents: 120_00 });
  });

  test.describe("on the Operator's phone", () => {
    test.use({ viewport: PHONE_VIEWPORT });

    test("Needs attention shows it first, and one tap opens its Money tab", async ({ page }) => {
      await page.goto("/", { waitUntil: "networkidle" });
      const first = attentionRows(page).first();
      await expectFirstIsOverdue(first);
      // Only the rent past its grace is overdue: this week's rent, charged yesterday, is not.
      await expect(first).not.toContainText("$470.00");
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      const box = (await first.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(MINIMUM_TOUCH_TARGET_PX);
      await page.mouse.click(box.x + EDGE_PX, box.y + EDGE_PX * 2);
      await expect(page).toHaveURL(isAt(moneyTabPath()));
    });
  });

  test.describe("on a computer", () => {
    test.use({ viewport: COMPUTER_VIEWPORT });

    test("first on the dashboard and on the full list, filtered by kind, opened by keyboard", async ({
      page,
    }) => {
      await page.goto("/", { waitUntil: "networkidle" });
      await expectFirstIsOverdue(attentionRows(page).first());
      await expectAccessible(page);

      await page.goto("/attention", { waitUntil: "networkidle" });
      await page.getByLabel("Kind").selectOption({ label: "Overdue payments" });
      await expect(page).toHaveURL(/kind=overdue_payment/);
      const row = page
        .getByRole("table")
        .getByRole("row")
        .filter({ has: page.getByRole("cell") })
        .first();
      await expect(row).toContainText(RENTER.name);
      await expectAccessible(page);

      await row.getByRole("link", { name: `$120.00 overdue, ${RENTER.name}` }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(isAt(moneyTabPath()));
    });
  });

  test.describe("with a direct debit for it, on the Operator's phone", () => {
    test.use({ viewport: PHONE_VIEWPORT });

    const overdueList = async (page: Page): Promise<Locator> => {
      await page.goto("/attention?kind=overdue_payment", { waitUntil: "networkidle" });
      return page.getByRole("main").getByText(RENTER.name);
    };

    test("is not overdue while its debit is on its way, and is again once the bank refuses it", async ({
      page,
    }) => {
      // Money at the bank is not overdue, however old the charge (docs/plans/overdue-and-direct-debits.md).
      await recordChargeDebit(rentalId, UNPAID_CHARGE, "pending");
      await expect(await overdueList(page)).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
      await page.goto(RENTERS_LIST_PATH, { waitUntil: "networkidle" });
      const renterRow = page.getByRole("listitem").filter({ hasText: RENTER.name });
      await expect(renterRow).toHaveCount(1);
      await expect(renterRow.getByText("Overdue", { exact: true })).toHaveCount(0);

      await recordChargeDebit(rentalId, UNPAID_CHARGE, "failed");
      await expect(await overdueList(page)).not.toHaveCount(0);
      await expect(page.getByRole("main")).toContainText(OVERDUE_WORDS);
      // Why the debit failed, in plain words, and what happens next (step 6b).
      await expect(page.getByRole("main")).toContainText(
        "The Renter's bank did not pay it (for example not enough money, or the Renter stopped it) · No automatic second try",
      );
      await expectNoSidewaysScroll(page);
      await page.goto(RENTERS_LIST_PATH, { waitUntil: "networkidle" });
      await expect(renterRow.getByText("Overdue", { exact: true })).toBeVisible();
      await expectAccessible(page);

      // With a second try booked for it, the line gives its day instead (step 6c).
      await recordSecondTryBooked(rentalId, true);
      try {
        await expect(await overdueList(page)).not.toHaveCount(0);
        await expect(page.getByRole("main")).toContainText(
          /or the Renter stopped it\) · We'll try again on or after \w{3} \d{1,2} \w{3}/,
        );
        await expectNoSidewaysScroll(page);
        await expectAccessible(page);
      } finally {
        await recordSecondTryBooked(rentalId, false);
      }
    });
  });

  test.describe("with its debit refused over the Stripe limit, on the Operator's phone", () => {
    test.use({ viewport: PHONE_VIEWPORT });

    test("Needs attention has one line for the limit, opening Settings → Payments by keyboard", async ({
      page,
    }) => {
      await recordChargeDebit(rentalId, UNPAID_CHARGE, "failed", OVER_LIMIT_CODE);
      try {
        await page.goto("/attention?kind=stripe_limit", { waitUntil: "networkidle" });
        const row = page.getByRole("listitem").filter({ hasText: "Stripe direct-debit limit" });
        await expect(row).toHaveCount(1);
        await expect(row.getByText("Refused", { exact: true })).toBeVisible();
        await expect(row).toContainText(/\d+ debits? refused: over your Stripe limit/);
        await expect(row).toContainText("Ask Stripe to raise it");
        await expectNoSidewaysScroll(page);
        await expectAccessible(page);

        await row.getByRole("link", { name: /refused: over your Stripe limit/ }).focus();
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(/\/settings\/payments$/);
      } finally {
        await recordChargeDebit(rentalId, UNPAID_CHARGE, "failed");
      }
    });
  });

  test.describe("the setting and the rental, on the Operator's phone", () => {
    test.use({ viewport: PHONE_VIEWPORT });

    test("Settings → Payments sets the grace days: digits only, two at most, by keyboard", async ({
      page,
    }) => {
      await page.goto("/settings/payments", { waitUntil: "networkidle" });
      const box = page.getByRole("textbox", { name: GRACE_BOX });
      await expect(box).toHaveValue("2");
      await expect(box).toHaveAttribute("aria-required", "true");
      await expect(page.getByText(/are required/).first()).toBeVisible();
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      await box.focus();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("4x5 6");
      await expect(box).toHaveValue("45");
      await page.keyboard.press("Tab");
      await expect(page.getByText("Enter a number of days from 0 to 30.")).toBeVisible();
      await expectAccessible(page);

      await box.focus();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("10");
      await page.keyboard.press("Enter");
      await expect(page.getByText("Saved.")).toBeVisible();
      await page.reload({ waitUntil: "networkidle" });
      await expect(box).toHaveValue("10");

      // Put back as it was: other browser tests count on the default.
      await box.fill("2");
      await page.keyboard.press("Enter");
      await expect(page.getByText("Saved.")).toBeVisible();
    });

    test("the strip says the next rent: a week's rent, a week after the handover", async ({
      page,
    }) => {
      await openRentalPage(page, rentalId, PARTIES);
      const strip = page.getByRole("region", { name: `${PARTIES.carRego} · ${RENTER.name}` });
      const nextRent = strip.getByRole("term").filter({ hasText: /^Next rent$/ });
      await expect(nextRent).toBeVisible();
      await expect(strip.getByText("$350.00", { exact: true })).toBeVisible();
      await expect(
        // A day in next year is written with its year (a week from late December).
        strip.getByText(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}( \d{4})?$/),
      ).toBeVisible();
      expect(await scriptKilobytes(page)).toBeLessThanOrEqual(RENTAL_PAGE_BUDGET_KB);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
    });

    test("a debit the bank bounced is recorded from its own row, its charge already ticked, by keyboard", async ({
      page,
    }) => {
      await openRentalPage(page, rentalId, PARTIES, "money");
      const bounced = page
        .getByRole("list", { name: "Debits from the Renter's bank" })
        .getByRole("listitem")
        .filter({ hasText: "The Renter's bank did not pay it" });
      await bounced.getByRole("button", { name: "Record this payment" }).focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Record this payment" });
      await expect(dialog.getByText(/This payment did not go through/)).toBeVisible();
      await expect(dialog.getByRole("textbox", { name: /^Amount/ })).toHaveValue("$120.00");
      // The charge the debit was for is ticked; the week's rent, also owing, is not.
      await expect(dialog.getByRole("checkbox")).toHaveCount(2);
      await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(1);
      await expect(dialog.getByRole("checkbox", { name: new RegExp(UNPAID_CHARGE) })).toBeChecked();
      await expect(dialog.getByText("Pays the ticked charge in full.")).toBeVisible();
      // The bank refused it, so the money came another way unless Stripe says otherwise.
      await expect(dialog.getByLabel(/^How/)).toHaveValue("bank_transfer");
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
      await dialog.getByLabel(/^How/).selectOption("cash");
      await dialog.getByRole("button", { name: "Record payment" }).click();
      await expect(dialog).toBeHidden();

      await expectRecordedByHand(bounced, false);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
    });

    test("the Money tab adds up charged, paid and owing, and a payment over it shows credit in teal", async ({
      page,
    }) => {
      await openRentalPage(page, rentalId, PARTIES, "money");
      // In the page's main part: the navy strip above it has an Owing of its own.
      const totalOf = (label: string) =>
        page
          .getByRole("main")
          .locator("dt", { hasText: new RegExp(`^${label}$`) })
          .locator("xpath=following-sibling::dd[1]");
      await expect(totalOf("Charged")).toHaveText("$470.00");
      // The bounced debit's charge was recorded as paid by the test before.
      await expect(totalOf("Paid")).toHaveText("$120.00");
      await expect(totalOf("Owing")).toHaveText("$350.00");
      await expect(totalOf("Owing").locator("span")).toHaveClass(/text-destructive/);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      await page.getByRole("button", { name: "Record payment" }).focus();
      await page.keyboard.press("Enter");
      const payment = page.getByRole("dialog");
      await payment.getByRole("textbox", { name: /^Amount/ }).fill("");
      await payment.getByRole("textbox", { name: /^Amount/ }).pressSequentially("380");
      await payment.getByLabel(/^How/).selectOption("cash");
      await payment.getByRole("button", { name: "Record payment" }).click();
      await expect(payment).toBeHidden();

      await expect(totalOf("Paid")).toHaveText("$500.00");
      await expect(totalOf("Owing")).toHaveText("$30.00 in credit");
      await expect(totalOf("Owing").locator("span")).toHaveClass(/text-teal/);
      await expectAccessible(page);

      // Paid up, so it leaves Needs attention.
      await page.goto(`/attention?kind=overdue_payment`, { waitUntil: "networkidle" });
      await expect(page.getByText(RENTER.name)).toHaveCount(0);
    });
  });
});
