import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/** The standard the app is held to: WCAG 2.2 at level AA (and the levels below). */
const WCAG_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** axe-core's rule that a page has a tab name. */
const TITLE_RULE = "document-title";

/** Waits for the page's tab name: it can arrive just after the content (streamed metadata). */
async function waitForTitle(page: Page): Promise<void> {
  await expect.poll(() => page.title()).not.toBe("");
}

/** What axe-core finds on the page as it is now: each rule and where it was found. */
async function problemsOn(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  return results.violations.map(
    (violation) =>
      `${violation.id} (${violation.impact ?? "unrated"}): ${violation.help} — ${violation.nodes
        .map((node) => node.target.join(" "))
        .join(", ")}`,
  );
}

/**
 * Runs axe-core, the standard accessibility checker, over the page as it is
 * now and fails on any problem, naming each rule and where it was found.
 */
export async function expectAccessible(page: Page): Promise<void> {
  await waitForTitle(page);
  let problems = await problemsOn(page);
  // While a page changes in place (a filter, a tab), its tab name is taken away and put back.
  // Caught in that moment, the page is checked once more with its name back: a page that
  // really has none still fails, on the wait.
  if (problems.some((problem) => problem.startsWith(TITLE_RULE))) {
    await waitForTitle(page);
    problems = await problemsOn(page);
  }
  expect(problems, `Accessibility problems on ${page.url()}`).toEqual([]);
}

/**
 * One accessibility test per page, on a computer and at phone width, and for
 * pages seen signed out, with no sign-in. Both apps list their pages and call this.
 */
export function describePageChecks(options: {
  signedInPages: readonly string[];
  signedOutPages: readonly string[];
  phoneViewport: { width: number; height: number };
}): void {
  const checkEach = (paths: readonly string[]): void => {
    for (const path of paths) {
      test(`${path} has no accessibility problems`, async ({ page }) => {
        await page.goto(path, { waitUntil: "networkidle" });
        await expectAccessible(page);
      });
    }
  };

  checkEach(options.signedInPages);
  test.describe("at phone width", () => {
    test.use({ viewport: options.phoneViewport });
    checkEach(options.signedInPages);
  });
  test.describe("signed out", () => {
    test.use({ storageState: { cookies: [], origins: [] } });
    checkEach(options.signedOutPages);
  });
}
