/** Made-up details for the browser tests' throwaway database only. */
export const E2E_PORT = 3100;
export const E2E_BASE_URL = `http://localhost:${E2E_PORT}`;

export const E2E_USER = {
  email: "e2e-user@example.test",
  fullName: "E2E User",
  password: "e2e-only-operator-password-never-used-elsewhere",
} as const;

/** The scheduled jobs' secret in browser test runs only: tests call the jobs with it. */
export const E2E_CRON_SECRET = "an-e2e-only-cron-secret-of-32-characters-or-more";
/** What the Stripe stand-in signs and checks events with, in the browser tests only. */
export const E2E_STRIPE_WEBHOOK_SECRET = "whsec_e2e_only_stand_in_secret";
export const E2E_BUCKETS = { general: "e2e-general", identity: "e2e-identity" } as const;

/** Where the signed-in browser state and authenticator key are kept between tests. */
export const SIGNED_IN_STATE_PATH = "e2e/.state/signed-in.json";
export const AUTHENTICATOR_KEY_PATH = "e2e/.state/authenticator-key.txt";

/**
 * The rental page's JavaScript, compressed (rule 33). Raised only on purpose,
 * with the reason in the commit.
 */
export const RENTAL_PAGE_BUDGET_KB = 400;

export { MINIMUM_TOUCH_TARGET_PX, PHONE_VIEWPORT } from "@fleetapp/e2e/settings";
