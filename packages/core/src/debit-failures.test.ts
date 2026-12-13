import { describe, expect, it } from "vitest";

import {
  DEBIT_FAILURE_GROUPS,
  DEBIT_FAILURE_RULES,
  debitFailureGroup,
  debitFailureRule,
  debitFailureText,
  KNOWN_DEBIT_FAILURE_CODES,
  renterPaymentOutcome,
  storableFailureCode,
  isStripeLimitFailure,
  STRIPE_LIMIT_FAILURE_CODES,
} from "./debit-failures";
import { OWN_FAILURE_CODES } from "./weekly-debits";

/**
 * Every failure code Stripe lists for an Australian BECS direct debit
 * (docs.stripe.com/payments/au-becs-debit, read 13 Dec 2026): the bank's
 * seven, and the two Stripe gives for a refusal over the business's limit.
 */
const STRIPE_BANK_CODES = [
  "refer_to_customer",
  "debit_not_authorized",
  "account_closed",
  "no_account",
  "invalid_routing_number",
  "recipient_deceased",
  "internal",
];
const STRIPE_CODES = [...STRIPE_BANK_CODES, ...STRIPE_LIMIT_FAILURE_CODES];
const UNKNOWN_CODES = [null, "something_new", "insufficient_funds", "amount_too_large"];
const UNKNOWN_TEXT = "The payment failed and no reason was given";

describe("whose failure a failed debit is", () => {
  it("has a row and plain words for every code Stripe lists, and for our own", () => {
    expect([...KNOWN_DEBIT_FAILURE_CODES].sort()).toEqual(
      [...STRIPE_CODES, ...OWN_FAILURE_CODES].sort(),
    );
    for (const code of KNOWN_DEBIT_FAILURE_CODES) {
      const text = debitFailureText(code);
      // Stripe's own "no reason" code is the one row that reads as an unknown failure does.
      expect(text === UNKNOWN_TEXT).toBe(code === "internal");
      expect(text).toMatch(/^[A-Z]/);
      expect(text).not.toContain(code);
    }
  });

  it("has a rule for every group", () => {
    expect(Object.keys(DEBIT_FAILURE_RULES).sort()).toEqual([...DEBIT_FAILURE_GROUPS].sort());
  });

  it("gives a second try only when the bank gave no reason", () => {
    expect(debitFailureGroup("refer_to_customer")).toBe("renter_bank");
    expect(debitFailureRule("refer_to_customer")).toEqual({
      isRenterEmailed: true,
      nextTry: "second_try",
      canLateFeeFollow: true,
      hasDirectDebitEnded: false,
    });
    const others = KNOWN_DEBIT_FAILURE_CODES.filter((code) => code !== "refer_to_customer");
    for (const code of others) {
      expect(debitFailureRule(code).nextTry).not.toBe("second_try");
    }
  });

  it("ends the direct debit for the three codes Stripe says end it, and tells the Renter", () => {
    for (const code of ["debit_not_authorized", "account_closed", "no_account"]) {
      expect(debitFailureRule(code)).toEqual({
        isRenterEmailed: true,
        nextTry: "none",
        canLateFeeFollow: true,
        hasDirectDebitEnded: true,
      });
      expect(debitFailureText(code)).toMatch(/The direct debit has ended$/);
    }
    expect(debitFailureGroup("invalid_routing_number")).toBe("bank_details");
    expect(debitFailureRule("invalid_routing_number")).toMatchObject({
      isRenterEmailed: true,
      nextTry: "none",
      hasDirectDebitEnded: false,
    });
  });

  it("never emails a Renter, tries again or lets a fee follow for a refusal over the business's limit", () => {
    expect(STRIPE_LIMIT_FAILURE_CODES).toEqual([
      "charge_exceeds_source_limit",
      "charge_exceeds_transaction_limit",
    ]);
    for (const code of STRIPE_LIMIT_FAILURE_CODES) {
      expect(debitFailureGroup(code)).toBe("stripe_limit");
      expect(debitFailureRule(code)).toMatchObject({
        isRenterEmailed: false,
        nextTry: "none",
        canLateFeeFollow: false,
      });
      expect(isStripeLimitFailure(code)).toBe(true);
    }
    // The two limits are different things: the week's total frees up by itself, the other does not.
    expect(debitFailureText("charge_exceeds_source_limit")).toBe(
      "Over your Stripe direct-debit limit for the week. Ask Stripe to raise it",
    );
    expect(debitFailureText("charge_exceeds_transaction_limit")).toBe(
      "Over your Stripe limit for a single direct debit. Ask Stripe to raise it",
    );
    for (const code of [null, "refer_to_customer", "amount_too_large"]) {
      expect(isStripeLimitFailure(code)).toBe(false);
    }
  });

  it("treats no code, and any code not listed, as the cautious row", () => {
    for (const code of [...UNKNOWN_CODES, "recipient_deceased", "internal"]) {
      expect(debitFailureGroup(code)).toBe("unclear");
      expect(debitFailureRule(code)).toEqual({
        isRenterEmailed: false,
        nextTry: "none",
        canLateFeeFollow: false,
        hasDirectDebitEnded: false,
      });
    }
    expect(debitFailureText("recipient_deceased")).toBe(
      "The bank says the account holder may have died",
    );
  });

  it("is not fooled by a code named like something every object has", () => {
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(debitFailureGroup(code)).toBe("unclear");
      expect(debitFailureText(code)).toBe(UNKNOWN_TEXT);
      expect(renterPaymentOutcome({ status: "failed", failureCode: code })).toEqual({
        status: "Failed",
        reason: "It was not paid",
      });
    }
  });

  it("never treats a failure of ours as the Renter's: only one never sent is sent again", () => {
    for (const code of OWN_FAILURE_CODES) {
      expect(debitFailureRule(code)).toMatchObject({
        isRenterEmailed: false,
        canLateFeeFollow: false,
        hasDirectDebitEnded: false,
      });
    }
    expect(debitFailureRule("not_sent").nextTry).toBe("resend");
    expect(debitFailureRule("unmatched").nextTry).toBe("none");
    expect(debitFailureRule("stripe_disconnected").nextTry).toBe("none");
  });

  it("words a code it does not know by how the failure arrived", () => {
    // How it arrived is not known (a debit whose answer never reached us): no more is said.
    expect(debitFailureText("something_new")).toBe(UNKNOWN_TEXT);
    expect(debitFailureText(null, null)).toBe(UNKNOWN_TEXT);
    expect(debitFailureText(null, "bank")).toBe("The bank did not pay it");
    expect(debitFailureText("something_new", "bank")).toBe("The bank did not pay it");
    expect(debitFailureText("something_new", "stripe_refused")).toBe(
      "Stripe did not accept the debit. Check it in your Stripe account",
    );
    // A code with a row reads the same however it arrived.
    expect(debitFailureText("refer_to_customer", "stripe_refused")).toBe(
      "The Renter's bank did not pay it (for example not enough money, or the Renter stopped it)",
    );
  });
});

describe("a payment as the Renter's own copy of their records reads it", () => {
  it("never shows a code, Stripe's or ours", () => {
    for (const failureCode of [...KNOWN_DEBIT_FAILURE_CODES, ...UNKNOWN_CODES, "card_declined"]) {
      const outcome = renterPaymentOutcome({ status: "failed", failureCode });
      expect(outcome.reason).toMatch(/^[A-Z][^_]*$/);
      if (failureCode) {
        expect(outcome.reason).not.toContain(failureCode);
      }
    }
  });

  it("never says Failed for a reason that is ours or the business's", () => {
    for (const failureCode of OWN_FAILURE_CODES) {
      const outcome = renterPaymentOutcome({ status: "failed", failureCode });
      expect(outcome.status).not.toMatch(/fail/i);
      // "Not taken" would be more than we know: one can still be found at Stripe later.
      expect(outcome.status).not.toMatch(/taken/i);
    }
    for (const failureCode of STRIPE_LIMIT_FAILURE_CODES) {
      expect(renterPaymentOutcome({ status: "failed", failureCode })).toEqual({
        status: "Not taken",
        reason: "It was refused before it reached your bank",
      });
    }
  });

  it("says a payment closed at a Stripe disconnect was not confirmed", () => {
    expect(renterPaymentOutcome({ status: "failed", failureCode: "stripe_disconnected" })).toEqual({
      status: "Not confirmed",
      reason: "The business's Stripe account was disconnected before we heard how it ended",
    });
  });

  it("says what the bank did in plain words, and never that an account holder may have died", () => {
    expect(renterPaymentOutcome({ status: "failed", failureCode: "refer_to_customer" })).toEqual({
      status: "Failed",
      reason: "Your bank did not pay it",
    });
    expect(renterPaymentOutcome({ status: "failed", failureCode: "recipient_deceased" })).toEqual({
      status: "Failed",
      reason: "It was not paid",
    });
    expect(renterPaymentOutcome({ status: "succeeded", failureCode: null })).toEqual({
      status: "Paid",
      reason: null,
    });
  });
});

describe("a failure code before it is saved", () => {
  it("keeps a code shaped like Stripe's, known or not", () => {
    for (const code of [...STRIPE_CODES, ...OWN_FAILURE_CODES, "something_new_2"]) {
      expect(storableFailureCode(code)).toBe(code);
    }
  });

  it("never keeps free text, which could name a person or a bank", () => {
    const notCodes = [
      "The account of Jordan Lee is closed",
      "Insufficient_Funds",
      "refer-to-customer",
      "",
      "a".repeat(65),
      "code\nwith a second line",
    ];
    for (const text of notCodes) {
      expect(storableFailureCode(text)).toBeNull();
    }
    expect(storableFailureCode(null)).toBeNull();
  });
});
