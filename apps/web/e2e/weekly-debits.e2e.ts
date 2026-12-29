import { expectAccessible } from "@fleetapp/e2e/accessibility";
import { scriptKilobytes } from "@fleetapp/e2e/download-size";
import { expect, test } from "@playwright/test";

import { E2E_CRON_SECRET, PHONE_VIEWPORT } from "./e2e-settings";
import {
  connectStripe,
  expectNothingToCheck,
  expectRecordedByHand,
  openRecordForUnheardPayment,
  openRentalPage,
  paymentsToCheckRows,
  rentalOutAndCharged,
} from "./money-steps";
import { expectNoSidewaysScroll } from "./phone-checks";
import type { RentalParties } from "./rental-steps";
import {
  recordDebits,
  recordDirectDebitEnded,
  recordSecondTryBooked,
  recordStripeDisconnected,
} from "./test-records";

/**
 * Weekly debits on the rental page (docs/plans/phase-4-slice-5.md): a debit
 * on its way, one cleared and one bounced, and a week not debited because it
 * was paid; how a one-off charge is
 * collected, each way named with its first day, and the charge waiting for
 * it (docs/plans/one-off-charge-notice.md); pausing and resuming automatic
 * debits; the Record payment warning; the days' notice setting. At phone width, by keyboard, with axe and the page's budget
 * unchanged. The debits themselves are proven against Stripe's stand-in in
 * the app's own tests.
 */
const RENTER = {
  name: "Debbie Debits",
  email: "debbie.debits@example.test",
  phone: "0412005005",
};
const PARTIES: RentalParties = { renterName: RENTER.name, carRego: "E2E5005" };
/** The rental page's budget, as in rental-page.e2e.ts: unchanged by this slice. */
const RENTAL_PAGE_BUDGET_KB = 400;

let rentalId = "";

test.describe.serial("weekly debits on the rental page", () => {
  test.use({ viewport: PHONE_VIEWPORT });

  test("sets up a long-term rental out, paid by direct debit, and runs the debit run", async ({
    page,
  }) => {
    await connectStripe(page);
    rentalId = await rentalOutAndCharged(page, RENTER, PARTIES);
    await recordDebits(rentalId);
    // The scheduler's call: nothing due for a car out since yesterday (its first week).
    const run = await page.request.get("/api/cron/debits", {
      headers: { authorization: `Bearer ${E2E_CRON_SECRET}` },
    });
    expect(run.ok()).toBe(true);
  });

  test("shows each debit with what it was for, its status, fee and the bank's reason", async ({
    page,
  }) => {
    await openRentalPage(page, rentalId, PARTIES, "money");
    await expect(
      page.getByText(/^Debit of \$350\.00 pending since .*not counted as paid/),
    ).toBeVisible();
    await expect(page.getByText(/^Last debit \$350\.00 cleared on /)).toBeVisible();
    const debits = page.getByRole("list", { name: "Debits from the Renter's bank" });
    await expect(debits.getByRole("listitem")).toHaveCount(6);
    // Each failure in plain words, by whose it is: the bank's, Stripe's limit, or one not known.
    await expect(debits).toContainText(
      "The Renter's bank did not pay it (for example not enough money, or the Renter stopped it)",
    );
    await expect(debits).toContainText(
      "Over your Stripe direct-debit limit for the week. Ask Stripe to raise it",
    );
    await expect(debits).toContainText("The bank did not pay it");
    await expect(debits).not.toContainText("a_code_not_known_yet");
    // A week that was paid another way says so, in place of a debit.
    const leftOut = debits.getByRole("listitem").filter({ hasText: "Not debited" });
    await expect(leftOut).toContainText(/^Rent · week from /);
    await expect(leftOut).toContainText("Already paid, so nothing was taken");
    await expect(debits).toContainText("Stripe fee $1.50");
    await expect(debits).toContainText("Waiting for the bank");
    // A failed debit says what happens next and whether the Renter was told (step 6b).
    const bounced = debits
      .getByRole("listitem")
      .filter({ hasText: "The Renter's bank did not pay it" });
    await expect(bounced).toContainText("No automatic second try");
    await expect(bounced).toContainText(/An email was sent to the Renter on \w{3} \d{1,2} \w{3}/);
    const overLimit = debits.getByRole("listitem").filter({ hasText: "Over your Stripe" });
    await expect(overLimit).toContainText("The Renter is not emailed about this one");
    // SMS waits for a provider, so the Renter's phone is here to call.
    await expect(page.getByText("Debbie's phone: 0412 005 005")).toBeVisible();
    await expect(page.getByRole("link", { name: "Call" })).toHaveAttribute(
      "href",
      "tel:0412005005",
    );
    expect(await scriptKilobytes(page)).toBeLessThanOrEqual(RENTAL_PAGE_BUDGET_KB);
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
  });

  test("says the day of a second try booked for the debit the bank did not pay", async ({
    page,
  }) => {
    await recordSecondTryBooked(rentalId, true);
    try {
      await openRentalPage(page, rentalId, PARTIES, "money");
      const bounced = page
        .getByRole("list", { name: "Debits from the Renter's bank" })
        .getByRole("listitem")
        .filter({ hasText: "The Renter's bank did not pay it" });
      await expect(bounced).toContainText(/We'll try again on or after \w{3} \d{1,2} \w{3}/);
      await expect(bounced).not.toContainText("No automatic second try");
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
    } finally {
      await recordSecondTryBooked(rentalId, false);
    }
  });

  test("says a booked second try waits while debits are paused, and what resuming will do", async ({
    page,
  }) => {
    await recordSecondTryBooked(rentalId, true);
    try {
      await openRentalPage(page, rentalId, PARTIES, "money");
      await page.getByRole("button", { name: "Pause automatic debits" }).click();
      const dialog = page.getByRole("dialog", { name: "Pause automatic debits" });
      await dialog.getByLabel(/Why are they paused/).fill("Payment arrangement");
      await dialog.getByRole("button", { name: "Pause automatic debits" }).click();
      await expect(page.getByText("Automatic debits paused.")).toBeVisible();
      const bounced = page
        .getByRole("list", { name: "Debits from the Renter's bank" })
        .getByRole("listitem")
        .filter({ hasText: "The Renter's bank did not pay it" });
      // Nothing is promised that the night will not do: the try waits for a resume.
      await expect(bounced).toContainText(
        /A second try is booked, but automatic debits are paused: it is made only if they are resumed before \w{3} \d{1,2} \w{3}/,
      );
      await expect(bounced).not.toContainText("We'll try again on or after");
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      await page.getByRole("button", { name: "Resume automatic debits" }).focus();
      await page.keyboard.press("Enter");
      const confirm = page.getByRole("alertdialog");
      await expect(confirm).toContainText(
        /A failed debit's second try is still booked: it will be made on or after \w{3} \d{1,2} \w{3}( \d{4})?\./,
      );
      await expectAccessible(page);
      await confirm.getByRole("button", { name: "Yes, resume" }).click();
      await expect(page.getByRole("button", { name: "Pause automatic debits" })).toBeVisible();
      await expect(bounced).toContainText(/We'll try again on or after \w{3} \d{1,2} \w{3}/);
    } finally {
      await recordSecondTryBooked(rentalId, false);
    }
  });

  test("asks how a one-off charge is collected, invoice only unless changed, by keyboard", async ({
    page,
  }) => {
    await openRentalPage(page, rentalId, PARTIES, "money");
    await page.getByRole("button", { name: "Add charge" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add a charge" });
    const collect = dialog.getByLabel(/How to collect it/);
    await expect(collect).toHaveValue("not_debited");
    // Each named with its first day: never before the invoice is emailed and 3 days have run.
    await expect(collect.locator("option")).toHaveText([
      "Invoice only, don't debit",
      // A day in next year is written with its year (a week from late December).
      /^With the first weekly debit on or after \w{3} \d{1,2} \w{3}( \d{4})?$/,
      /^Debit on \w{3} \d{1,2} \w{3}( \d{4})?$/,
      /^Split over weekly debits, from \w{3} \d{1,2} \w{3}( \d{4})?$/,
    ]);
    await expect(
      dialog.getByText(/The invoice is emailed to them now, and nothing is debited before/),
    ).toBeVisible();
    await collect.selectOption("split");
    const weeks = dialog.getByLabel(/Over how many weekly debits/);
    await weeks.fill("123");
    await expect(weeks).toHaveValue("12");
    await weeks.fill("1");
    await weeks.blur();
    await expect(dialog.getByText("Enter 2 to 12 weeks.")).toBeVisible();
    await weeks.fill("3");
    await dialog.getByLabel(/What for/).selectOption({ label: "Cleaning" });
    await dialog.getByLabel(/Amount/).fill("100");
    await dialog.getByLabel(/Description/).fill("Interior cleaning");
    await expectAccessible(page);
    await dialog.getByRole("button", { name: "Add charge" }).click();
    await expect(
      page.getByText(
        /^Interior cleaning: split over weekly debits, from \w{3} \d{1,2} \w{3}( \d{4})?\.$/,
      ),
    ).toBeVisible();
    const line = page
      .getByRole("list", { name: "Money lines" })
      .getByRole("listitem")
      .filter({ hasText: "Interior cleaning" });
    await expect(
      line.getByText(
        /^Invoice emailed \w{3} \d{1,2} \w{3} · debit on \w{3} \d{1,2} \w{3}( \d{4})?$/,
      ),
    ).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("lists the one-off charge waiting for its date on the Stripe card", async ({ page }) => {
    await openRentalPage(page, rentalId, PARTIES, "money");
    const debits = page.getByRole("list", { name: "Debits from the Renter's bank" });
    const waiting = debits.getByRole("listitem").filter({ hasText: "Interior cleaning" });
    await expect(waiting).toContainText("One-off charge · Interior cleaning");
    await expect(waiting).toContainText("Waiting");
    await expect(waiting).toContainText(/Split over weekly debits, from \w{3} \d{1,2} \w{3}/);
    await expect(debits.getByRole("listitem")).toHaveCount(7);
    expect(await scriptKilobytes(page)).toBeLessThanOrEqual(RENTAL_PAGE_BUDGET_KB);
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
  });

  test("warns before a payment is recorded while a debit is on its way", async ({ page }) => {
    await openRentalPage(page, rentalId, PARTIES, "money");
    await page.getByRole("button", { name: "Record payment" }).click();
    await expect(
      page
        .getByRole("dialog", { name: "Record a payment" })
        .getByText(/A debit of \$350\.00 is on its way/),
    ).toBeVisible();
    await expectAccessible(page);
  });

  test("pauses automatic debits with a reason, and resumes them, by keyboard", async ({ page }) => {
    await openRentalPage(page, rentalId, PARTIES, "money");
    await page.getByRole("button", { name: "Pause automatic debits" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Pause automatic debits" });
    await dialog.getByLabel(/Why are they paused/).fill("Payment arrangement until the 20th");
    await expectAccessible(page);
    await dialog.getByRole("button", { name: "Pause automatic debits" }).click();
    await expect(page.getByText("Automatic debits paused.")).toBeVisible();

    await page.getByRole("button", { name: "Resume automatic debits" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Yes, resume" }).click();
    await expect(page.getByRole("button", { name: "Pause automatic debits" })).toBeVisible();
    await expect(page.getByText("Automatic debits paused.")).toHaveCount(0);
  });

  test("Settings → Payments has the one-off default and the note on Stripe's emails", async ({
    page,
  }) => {
    await page.goto("/settings/payments", { waitUntil: "networkidle" });
    await expect(page.getByLabel(/A new one-off charge starts as/)).toHaveValue("not_debited");
    await expect(
      page.getByText(/Leave Stripe's emails to customers about direct debits/),
    ).toBeVisible();
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
  });

  test("Settings → Payments sets the days' notice: digits only, at least 3, by keyboard", async ({
    page,
  }) => {
    await page.goto("/settings/payments", { waitUntil: "networkidle" });
    const days = page.getByRole("textbox", { name: /Days' notice before a one-off charge/ });
    await expect(days).toHaveValue("3");
    await days.fill("");
    await days.pressSequentially("1x45");
    // Digits only, stopping at two (rule 31).
    await expect(days).toHaveValue("14");
    await days.fill("2");
    await days.blur();
    await expect(page.getByText("Enter a number of days from 3 to 30.")).toBeVisible();
    await expectAccessible(page);
    await days.fill("3");
    const form = page.locator("form").filter({ has: days });
    await form.getByRole("button", { name: "Save" }).focus();
    await page.keyboard.press("Enter");
    await expect(form.getByText("Saved.")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("Settings → Payments sets the second try's working days: one digit, 0 to 5, by keyboard", async ({
    page,
  }) => {
    await page.goto("/settings/payments", { waitUntil: "networkidle" });
    const days = page.getByRole("textbox", {
      name: /Try a failed debit again after this many working days/,
    });
    await expect(days).toHaveValue("3");
    await expect(page.getByText(/0 turns the second try off/)).toBeVisible();
    await days.fill("");
    await days.pressSequentially("x45");
    // Digits only, stopping at one (rule 31).
    await expect(days).toHaveValue("4");
    await days.fill("6");
    await days.blur();
    await expect(page.getByText("Enter a number of working days from 0 to 5.")).toBeVisible();
    await expectAccessible(page);
    const form = page.locator("form").filter({ has: days });
    const save = async (value: string) => {
      await days.fill(value);
      await form.getByRole("button", { name: "Save" }).focus();
      await page.keyboard.press("Enter");
      await expect(form.getByText("Saved.")).toBeVisible();
    };
    try {
      await save("0");
      await page.reload({ waitUntil: "networkidle" });
      await expect(days).toHaveValue("0");
      await expectNoSidewaysScroll(page);
    } finally {
      // Back to what a business starts with, for the tests after this one.
      await save("3");
    }
  });

  test("Needs attention lists a Renter whose direct debit ended, opening the rental, by keyboard", async ({
    page,
  }) => {
    await recordDirectDebitEnded(rentalId, true);
    try {
      await page.goto("/attention?kind=direct_debit_ended", { waitUntil: "networkidle" });
      const row = page.getByRole("listitem").filter({ hasText: RENTER.name });
      await expect(row).toHaveCount(1);
      await expect(row.getByText("Ended", { exact: true })).toBeVisible();
      await expect(row).toContainText("Ask the Renter for a new direct debit");
      await expect(row).toContainText(/ended \w{3} \d{1,2} \w{3}/);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      await row.getByRole("link", { name: `Direct debit ended, ${RENTER.name}` }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/rentals/${rentalId}$`));
      await openRentalPage(page, rentalId, PARTIES, "money");
      await expect(page.getByText("Cancelled by the bank", { exact: true })).toBeVisible();
      await expect(page.getByText("Ask the Renter for a new direct debit")).toBeVisible();
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
    } finally {
      await recordDirectDebitEnded(rentalId, false);
    }
    await page.goto("/attention?kind=direct_debit_ended", { waitUntil: "networkidle" });
    await expect(page.getByRole("listitem").filter({ hasText: RENTER.name })).toHaveCount(0);
  });

  test("lists the debits that were waiting when Stripe was disconnected, each opening its rental, by keyboard", async ({
    page,
  }) => {
    await recordStripeDisconnected(rentalId, true);
    try {
      await page.goto("/settings/payments", { waitUntil: "networkidle" });
      await expect(
        page.getByText(
          /These were on their way, or on Stripe's page, when Stripe was disconnected/,
        ),
      ).toBeVisible();
      // This rental's own row: another test's bond payment may be listed too.
      const toCheck = paymentsToCheckRows(page, RENTER.name);
      await expect(toCheck).toHaveCount(1);
      await expect(toCheck).toContainText("$350.00");
      await expect(toCheck).toContainText("Check in Stripe");
      await expect(toCheck).toContainText(/Weekly debit · week from /);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      await toCheck.getByRole("link", { name: `${PARTIES.carRego} · ${RENTER.name}` }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/rentals/${rentalId}\\?tab=money`));
      // The rental says what happened and what to do, in place of "Waiting for the bank".
      const debits = page.getByRole("list", { name: "Debits from the Renter's bank" });
      await expect(debits).toContainText(
        "Stripe was disconnected before we heard back. Check it in your Stripe account; if it was paid, record it on its rental",
      );
      await expect(debits).not.toContainText("Waiting for the bank");
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      // Found paid in Stripe: recorded from the debit itself, by keyboard (step 6b part 2).
      const closed = debits.getByRole("listitem").filter({ hasText: "Stripe was disconnected" });
      const dialog = await openRecordForUnheardPayment(page, closed, "$350.00");
      await expect(dialog.getByLabel(/^How/).locator("option")).toHaveText([
        "Bank transfer",
        "Cash",
        "In Stripe: it shows as paid in my Stripe account",
      ]);
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);
      // Money found in Stripe is the debit itself: another amount is refused, and said why.
      await dialog.getByRole("textbox", { name: /^Amount/ }).fill("");
      await dialog.getByRole("textbox", { name: /^Amount/ }).pressSequentially("100");
      await dialog.getByRole("button", { name: "Record payment" }).click();
      await expect(
        dialog.getByText(/A payment found in Stripe is recorded for its own amount, \$350\.00/),
      ).toBeVisible();
      await dialog.getByRole("textbox", { name: /^Amount/ }).fill("");
      await dialog.getByRole("textbox", { name: /^Amount/ }).pressSequentially("350");
      await dialog.getByRole("button", { name: "Record payment" }).click();
      await expect(dialog).toBeHidden();

      // Recorded once: the row says who and when, offers it no more, and warns about a later refund.
      await expectRecordedByHand(closed, true);
      // Under the debit's own method, and still the business's entry to reverse.
      const line = page
        .getByRole("list", { name: "Money lines" })
        .getByRole("listitem")
        .filter({ hasText: "Payment received" })
        .filter({ hasText: "Direct debit" });
      await expect(line).toHaveCount(1);
      await expect(line.getByRole("button", { name: "Reverse" })).toBeVisible();
      await expectNoSidewaysScroll(page);
      await expectAccessible(page);

      // And it has left the list in Settings.
      await expectNothingToCheck(page, RENTER.name);
    } finally {
      await recordStripeDisconnected(rentalId, false);
    }
  });
});
