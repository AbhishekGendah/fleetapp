import { describe, expect, it } from "vitest";

import {
  bondRecordStart,
  canRecordBondPayment,
  canRecordDebit,
  debitRecordStart,
  standingTexts,
} from "./record-this-payment";

const TODAY = "2026-12-13";
const PAYMENT_ID = "33333333-3333-4333-8333-333333333333";
const LINE_ID = "11111111-1111-4111-8111-111111111111";
const BOUNCED = { id: PAYMENT_ID, amountCents: 350_00, failureCode: "insufficient_funds" };
const CUT_OFF = { ...BOUNCED, failureCode: "stripe_disconnected" };
const SAID = { at: new Date("2026-12-13T02:30:00Z"), byName: "Jo Citizen" };
const CHECKED = { checked: SAID, recorded: null };
const RECORDED = { checked: null, recorded: SAID };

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
      debitRecordStart(BOUNCED, { today: TODAY, standing: null, stillOwingLineIds: [LINE_ID] }),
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
    const details = { today: TODAY, stillOwingLineIds: [] };

    expect(debitRecordStart(CUT_OFF, { ...details, standing: null }).method).toBe("in_stripe");
    expect(debitRecordStart(CUT_OFF, { ...details, standing: CHECKED }).method).toBe(
      "bank_transfer",
    );
  });

  it("never opens a bond entry for more than can still be received", () => {
    const bond = { ...CUT_OFF, amountCents: 500_00 };

    expect(
      bondRecordStart(bond, { today: TODAY, standing: null, toReceiveByHandCents: 500_00 }),
    ).toMatchObject({ amountCents: "$500.00", method: "in_stripe", forPaymentId: PAYMENT_ID });
    expect(
      bondRecordStart(bond, { today: TODAY, standing: null, toReceiveByHandCents: 200_00 })
        .amountCents,
    ).toBe("$200.00");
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

  it("says a later refund in Stripe will not show, only of one closed by the disconnect and recorded", () => {
    expect(standingTexts(CUT_OFF, RECORDED, PERTH)).toHaveLength(2);
    expect(standingTexts(CUT_OFF, RECORDED, PERTH)[1]).toContain("will not show here");
    expect(standingTexts(CUT_OFF, CHECKED, PERTH)).toHaveLength(1);
  });
});
