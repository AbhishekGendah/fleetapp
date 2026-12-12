import { describe, expect, it } from "vitest";

import {
  MOST_NAMED_LINES,
  namedLineIdsIn,
  namedLinesText,
  rentalPaymentInputSchema,
  rentalPaymentStart,
} from "./rental-payment-input";

const TODAY = "2026-12-12";
const LINE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const typed = { amountCents: "80.00", method: "cash", reference: "", occurredOn: TODAY };
const parse = (namedLineIds: string) =>
  rentalPaymentInputSchema(TODAY).safeParse({ ...typed, namedLineIds });

describe("the ticked lines as a form sends them", () => {
  it("goes there and back, each line once", () => {
    expect(namedLineIdsIn(namedLinesText([LINE_ID, OTHER_ID]))).toEqual([LINE_ID, OTHER_ID]);
    expect(namedLineIdsIn(`${LINE_ID}, ${LINE_ID},,`)).toEqual([LINE_ID]);
    expect(namedLineIdsIn(namedLinesText([]))).toEqual([]);
  });
});

describe("a payment received by hand on a rental", () => {
  it("is any hand payment, with nothing ticked or with the lines ticked", () => {
    expect(parse("").data).toEqual({
      amountCents: 80_00,
      method: "cash",
      reference: null,
      occurredOn: TODAY,
      namedLineIds: [],
    });
    expect(parse(`${LINE_ID},${OTHER_ID}`).data?.namedLineIds).toEqual([LINE_ID, OTHER_ID]);
  });

  it("refuses what is not a record's ID, and more lines than a rental could have owing", () => {
    const tooMany = Array.from(
      { length: MOST_NAMED_LINES + 1 },
      (_, index) => `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`,
    );

    expect(parse("not-an-id").success).toBe(false);
    expect(parse(`${LINE_ID},'; drop table`).success).toBe(false);
    expect(parse(namedLinesText(tooMany.slice(1))).success).toBe(true);
    expect(parse(namedLinesText(tooMany)).success).toBe(false);
  });

  it("refuses a huge text before splitting it", () => {
    const commas = ",".repeat(1_000_000);

    expect(parse(commas).success).toBe(false);
    expect(parse(`${LINE_ID}${",".repeat(50)}`).success).toBe(true);
  });

  it("still refuses what any hand payment refuses", () => {
    const schema = rentalPaymentInputSchema(TODAY);

    expect(schema.safeParse({ ...typed, amountCents: "0", namedLineIds: "" }).success).toBe(false);
    expect(schema.safeParse({ ...typed, namedLineIds: undefined }).success).toBe(false);
  });

  it("starts with nothing ticked", () => {
    expect(rentalPaymentStart(350_00, TODAY)).toEqual({
      amountCents: "$350.00",
      method: "bank_transfer",
      reference: "",
      occurredOn: TODAY,
      namedLineIds: "",
    });
  });
});
