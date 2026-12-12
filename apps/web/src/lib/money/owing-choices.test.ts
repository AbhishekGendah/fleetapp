import { describe, expect, it } from "vitest";

import type { LedgerLineView } from "../ledger/ledger-queries";
import { owingChoicesOf } from "./owing-choices";

function ledgerLine(changes: Partial<LedgerLineView>): LedgerLineView {
  return {
    id: "toll",
    rentalId: "rental-1",
    rego: "1BRT482",
    driverId: null,
    kind: "charge",
    chargeTypeLabel: "Toll",
    amountCents: 200_00,
    gstCents: 0,
    description: "Citylink",
    effectiveOn: "2026-12-02",
    method: null,
    reference: null,
    reversesId: null,
    periodStart: null,
    isCorrection: false,
    gstTreatment: "taxable",
    documentId: null,
    documentNumberText: null,
    isFromStripe: false,
    namedLines: [],
    createdAt: new Date("2026-12-02T00:00:00Z"),
    ...changes,
  };
}

const owing = (lineId: string, owingCents: number, onItsWayCents = 0, bookedCents = 0) => ({
  lineId,
  owingCents,
  onItsWayCents,
  bookedCents,
});

describe("what is owing, as the form lists it to tick", () => {
  const lines = [
    ledgerLine({}),
    ledgerLine({
      id: "week",
      chargeTypeLabel: "Weekly rent",
      description: "Rent, 4 to 11 Dec",
      effectiveOn: "2026-12-04",
      periodStart: "2026-12-04",
    }),
    ledgerLine({
      id: "taken-back",
      kind: "refund",
      chargeTypeLabel: null,
      description: "Direct debit returned by the bank",
      effectiveOn: "2026-12-06",
    }),
  ];

  it("names each line by its type, its own words and its day, in the order given", () => {
    const choices = owingChoicesOf(
      [owing("toll", 150_00), owing("week", 350_00), owing("taken-back", 350_00)],
      lines,
    );

    expect(choices).toEqual([
      {
        lineId: "toll",
        title: "Toll",
        detail: "Citylink · 2 Dec 2026",
        owingCents: 150_00,
        note: null,
      },
      {
        lineId: "week",
        title: "Weekly rent",
        detail: "Rent, 4 to 11 Dec",
        owingCents: 350_00,
        note: null,
      },
      {
        lineId: "taken-back",
        title: "Refund",
        detail: "Direct debit returned by the bank · 6 Dec 2026",
        owingCents: 350_00,
        note: null,
      },
    ]);
  });

  it("warns of a debit already collecting a line, and of debits booked for it", () => {
    const [onItsWay, booked, both] = owingChoicesOf(
      [
        owing("week", 350_00, 350_00),
        owing("toll", 150_00, 0, 100_00),
        owing("toll", 150_00, 50_00, 100_00),
      ],
      lines,
    );

    expect(onItsWay?.note).toBe("A debit of $350.00 is on its way for this.");
    expect(booked?.note).toBe("$100.00 of this is booked for direct debits still to come.");
    expect(both?.note).toBe(
      "A debit of $50.00 is on its way for this. $100.00 of this is booked for direct debits still to come.",
    );
  });

  it("leaves out an owing line the ledger shown does not hold", () => {
    expect(owingChoicesOf([owing("added-since", 80_00)], lines)).toEqual([]);
  });
});
