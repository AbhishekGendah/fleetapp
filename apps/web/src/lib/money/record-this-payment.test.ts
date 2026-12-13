import {
  DEBIT_CANCELLED_CODE,
  DEBIT_NOT_SENT_CODE,
  DEBIT_UNMATCHED_CODE,
  STRIPE_DISCONNECTED_CODE,
} from "@fleetapp/core";
import { describe, expect, it } from "vitest";

import {
  bondRecordStart,
  canRecordBondPayment,
  canRecordDebit,
  debitRecordStart,
  recordNoteFor,
  standingTexts,
} from "./record-this-payment";

const TODAY = "2026-12-13";
const PAYMENT_ID = "33333333-3333-4333-8333-333333333333";
const LINE_ID = "11111111-1111-4111-8111-111111111111";
const BOUNCED = { id: PAYMENT_ID, amountCents: 350_00, failureCode: "refer_to_customer" };
const CUT_OFF = { ...BOUNCED, failureCode: STRIPE_DISCONNECTED_CODE };
const CANCELLED = { ...BOUNCED, failureCode: DEBIT_CANCELLED_CODE };
const UNMATCHED = { ...BOUNCED, failureCode: DEBIT_UNMATCHED_CODE };
const NOT_SENT = { ...BOUNCED, failureCode: DEBIT_NOT_SENT_CODE };
const SAID = { at: new Date("2026-12-13T02:30:00Z"), byName: "Jo Citizen" };
const CHECKED = { checked: SAID, recorded: null };
const RECORDED = { checked: null, recorded: { ...SAID, wasFoundInStripe: false } };
const FOUND_IN_STRIPE = { checked: null, recorded: { ...SAID, wasFoundInStripe: true } };

describe("when a failed debit offers Record this payment", () => {
  const row = {
    isRentalOpen: true,
    payment: BOUNCED,
    standing: null,
    stillOwingLineIds: [LINE_ID],
  };

  it("offers it while a charge of the debit is still owing", () => {
    expect(canRecordDebit(row)).toBe(true);
    // Said "Checked" (not paid in Stripe): the charge is still to collect, so it can still be recorded.
    expect(canRecordDebit({ ...row, standing: CHECKED })).toBe(true);
  });

  it("offers nothing once recorded, on a rental that takes no money, or with nothing left owing", () => {
    expect(canRecordDebit({ ...row, standing: RECORDED })).toBe(false);
    expect(canRecordDebit({ ...row, isRentalOpen: false })).toBe(false);
    expect(canRecordDebit({ ...row, stillOwingLineIds: [] })).toBe(false);
  });

  it("offers it for one whose end was never heard even with its charges paid, until Checked", () => {
    const paidAnotherWay = { ...row, payment: CUT_OFF, stillOwingLineIds: [] };

    expect(canRecordDebit(paidAnotherWay)).toBe(true);
    expect(canRecordDebit({ ...paidAnotherWay, standing: CHECKED })).toBe(false);
  });

  // Review of step 6b part 2, finding A2: neither has a "Checked" to end the offer with.
  it.each([CANCELLED, UNMATCHED])(
    "offers one cancelled in Stripe or not matched only while its charge is owing",
    (payment) => {
      expect(canRecordDebit({ ...row, payment })).toBe(true);
      expect(canRecordDebit({ ...row, payment, stillOwingLineIds: [] })).toBe(false);
    },
  );

  // Finding B1: Stripe may still tell us it was paid, and records that by itself.
  it("never offers it for a debit we have no record of sending", () => {
    expect(canRecordDebit({ ...row, payment: NOT_SENT })).toBe(false);
  });
});

describe("when a failed bond payment offers it", () => {
  it("offers it while bond can still be received by hand and it is not recorded", () => {
    expect(canRecordBondPayment({ toReceiveByHandCents: 1, standing: null })).toBe(true);
    expect(canRecordBondPayment({ toReceiveByHandCents: 1, standing: CHECKED })).toBe(true);
    expect(canRecordBondPayment({ toReceiveByHandCents: 0, standing: null })).toBe(false);
    expect(canRecordBondPayment({ toReceiveByHandCents: 1, standing: RECORDED })).toBe(false);
  });
});

describe("what the form opens with", () => {
  it("is the debit's amount with its owing charges ticked, by bank transfer for a bounced debit", () => {
    expect(
      debitRecordStart(BOUNCED, {
        today: TODAY,
        standing: null,
        stillOwingLineIds: [LINE_ID],
        stillOwingCents: 350_00,
      }),
    ).toEqual({
      amountCents: "$350.00",
      method: "bank_transfer",
      reference: "",
      occurredOn: TODAY,
      forPaymentId: PAYMENT_ID,
      namedLineIds: LINE_ID,
    });
  });

  it("starts as found in Stripe for one whose end was never heard, until Checked", () => {
    const details = { today: TODAY, stillOwingLineIds: [], stillOwingCents: 0 };

    expect(debitRecordStart(CUT_OFF, { ...details, standing: null }).method).toBe("in_stripe");
    expect(debitRecordStart(CUT_OFF, { ...details, standing: CHECKED }).method).toBe(
      "bank_transfer",
    );
  });

  // Finding A2: "nothing was taken" and "In Stripe: it shows as paid" never go together.
  it.each([CANCELLED, UNMATCHED])(
    "never starts as found in Stripe for one cancelled in Stripe or not matched",
    (payment) => {
      const start = debitRecordStart(payment, {
        today: TODAY,
        standing: null,
        stillOwingLineIds: [LINE_ID],
        stillOwingCents: 350_00,
      });

      expect(start.method).toBe("bank_transfer");
    },
  );

  // Finding A3: $350 bounced, $200 of its charge since paid in cash.
  it("opens at what is still owing on the debit's charges when part is already paid", () => {
    const partPaid = { today: TODAY, stillOwingLineIds: [LINE_ID], stillOwingCents: 150_00 };

    expect(debitRecordStart(BOUNCED, { ...partPaid, standing: null }).amountCents).toBe("$150.00");
    expect(debitRecordStart(CUT_OFF, { ...partPaid, standing: CHECKED }).amountCents).toBe(
      "$150.00",
    );
    // Found in Stripe is the payment itself: always its own amount.
    expect(debitRecordStart(CUT_OFF, { ...partPaid, standing: null })).toMatchObject({
      amountCents: "$350.00",
      method: "in_stripe",
    });
    // More owing than the debit was for: never more than the debit.
    expect(
      debitRecordStart(BOUNCED, { ...partPaid, standing: null, stillOwingCents: 900_00 })
        .amountCents,
    ).toBe("$350.00");
  });

  it("never opens a bond entry for more than can still be received", () => {
    const bond = { ...CUT_OFF, amountCents: 500_00 };

    expect(
      bondRecordStart(bond, { today: TODAY, standing: null, toReceiveByHandCents: 500_00 }),
    ).toMatchObject({ amountCents: "$500.00", method: "in_stripe", forPaymentId: PAYMENT_ID });
    // Finding A4: found in Stripe is saved only for the whole payment, so it is not offered first for less.
    expect(
      bondRecordStart(bond, { today: TODAY, standing: null, toReceiveByHandCents: 200_00 }),
    ).toMatchObject({ amountCents: "$200.00", method: "bank_transfer" });
  });
});

describe("what the form says first", () => {
  it("says to check Stripe for one never heard of or not matched, and that any other did not go through", () => {
    expect(recordNoteFor(CUT_OFF)).toMatch(/^We never heard how this payment ended\./);
    expect(recordNoteFor(UNMATCHED)).toMatch(/^This payment did not match our record\./);
    expect(recordNoteFor(BOUNCED)).toMatch(/^This payment did not go through\./);
    expect(recordNoteFor(CANCELLED)).toMatch(/^This payment did not go through\./);
  });

  // Finding C7: recording it then would be money on top of what is paid.
  it("warns when none of the debit's charges is still owing", () => {
    expect(recordNoteFor(CUT_OFF, false)).toContain("already paid on the rental");
    expect(recordNoteFor(CUT_OFF, true)).not.toContain("already paid on the rental");
  });
});

describe("what the page says of a payment dealt with", () => {
  const PERTH = "Australia/Perth";

  it("says nothing of one nothing was said of", () => {
    expect(standingTexts(BOUNCED, null, PERTH)).toEqual([]);
  });

  it("says who checked or recorded it, and when on the business's clock", () => {
    const [checked] = standingTexts(BOUNCED, CHECKED, PERTH);
    const [recorded, ...more] = standingTexts(BOUNCED, RECORDED, PERTH);

    expect(checked).toMatch(/^Checked in Stripe .*13 Dec.*10:30.* by Jo Citizen$/);
    expect(recorded).toMatch(/^Recorded by hand .* by Jo Citizen$/);
    expect(more).toEqual([]);
  });

  // Finding C5: money that came another way is not in Stripe to refund.
  it("says a later refund in Stripe will not show, only of one closed by the disconnect and recorded as found in Stripe", () => {
    expect(standingTexts(CUT_OFF, FOUND_IN_STRIPE, PERTH)).toHaveLength(2);
    expect(standingTexts(CUT_OFF, FOUND_IN_STRIPE, PERTH)[1]).toContain("will not show here");
    expect(standingTexts(CUT_OFF, RECORDED, PERTH)).toHaveLength(1);
    expect(standingTexts(BOUNCED, FOUND_IN_STRIPE, PERTH)).toHaveLength(1);
    expect(standingTexts(CUT_OFF, CHECKED, PERTH)).toHaveLength(1);
  });
});
