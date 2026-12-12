import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  ledgerBalanceCents,
  owingCharges,
  owingChargesWith,
  type DatedLedgerLine,
  type DirectedMoney,
} from "./ledger";

/**
 * Money that says what it is for (docs/plans/hand-payment-names-its-charge.md):
 * a payment entered by hand that named the lines it pays. The examples say
 * what it does; the checks over many made-up ledgers say what can never
 * happen, whatever was named.
 */

function line(
  id: string,
  kind: DatedLedgerLine["kind"],
  amountCents: number,
  effectiveOn: string,
  reversesId: string | null = null,
): DatedLedgerLine {
  return { id, kind, amountCents, effectiveOn, reversesId };
}

const owingOf = (owing: readonly { id: string; owingCents: number }[]): Record<string, number> =>
  Object.fromEntries(owing.map((charge) => [charge.id, charge.owingCents]));
const totalOf = (owing: readonly { owingCents: number }[]): number =>
  owing.reduce((sum, charge) => sum + charge.owingCents, 0);
const naming = (
  lineId: string,
  chargeIds: readonly string[],
  amountCents: number,
): DirectedMoney => ({
  lineId,
  shares: [{ chargeIds, amountCents }],
});

describe("a payment that named what it pays", () => {
  const lines = [
    line("repair", "charge", 300_00, "2026-11-20"),
    line("toll", "charge", 80_00, "2026-12-01"),
    line("fine", "charge", 200_00, "2026-12-02"),
    line("cash", "payment", 100_00, "2026-12-03"),
  ];

  it("pays the lines it named, not the oldest", () => {
    expect(owingOf(owingCharges(lines))).toEqual({ repair: 200_00, toll: 80_00, fine: 200_00 });
    expect(owingOf(owingChargesWith(lines, [naming("cash", ["fine"], 100_00)]))).toEqual({
      repair: 300_00,
      toll: 80_00,
      fine: 100_00,
    });
  });

  it("fills several named lines in the order given, and the oldest charge with the rest", () => {
    const filled = owingChargesWith(lines, [naming("cash", ["toll", "fine"], 100_00)]);
    const withRest = owingChargesWith(lines, [naming("cash", ["toll"], 100_00)]);

    expect(owingOf(filled)).toEqual({ repair: 300_00, fine: 180_00 });
    expect(owingOf(withRest)).toEqual({ repair: 280_00, fine: 200_00 });
  });

  it("directs nothing once it was reversed", () => {
    const reversed = [...lines, line("undo", "reversal", 100_00, "2026-12-04", "cash")];

    expect(owingOf(owingChargesWith(reversed, [naming("cash", ["fine"], 100_00)]))).toEqual({
      repair: 300_00,
      toll: 80_00,
      fine: 200_00,
    });
  });

  it("gives a named line that was reversed nothing: its money pays the oldest charge", () => {
    const reversed = [...lines, line("undo", "reversal", 200_00, "2026-12-04", "fine")];

    expect(owingOf(owingChargesWith(reversed, [naming("cash", ["fine"], 100_00)]))).toEqual({
      repair: 200_00,
      toll: 80_00,
    });
  });
});

const DAYS = ["2026-11-20", "2026-11-27", "2026-12-01", "2026-12-04", "2026-12-11"] as const;
const MONEY_KINDS = ["charge", "payment", "credit", "refund"] as const;
const MOST_CENTS = 500_00;

/** A made-up ledger: lines of every kind on a few days, some of them reversed by a later line. */
const madeUpLedger: fc.Arbitrary<DatedLedgerLine[]> = fc
  .array(
    fc.record({
      kind: fc.constantFrom(...MONEY_KINDS),
      amountCents: fc.integer({ min: 1, max: MOST_CENTS }),
      effectiveOn: fc.constantFrom(...DAYS),
      isReversed: fc.boolean(),
    }),
    { minLength: 1, maxLength: 12 },
  )
  .map((made) => {
    const lines = made.map(({ kind, amountCents, effectiveOn }, index) =>
      line(`line-${index}`, kind, amountCents, effectiveOn),
    );
    const reversals = made.flatMap(({ isReversed }, index) =>
      isReversed
        ? [line(`undo-${index}`, "reversal", lines[index]!.amountCents, DAYS[4], `line-${index}`)]
        : [],
    );
    return [...lines, ...reversals];
  });

/** Money said to be for some lines: any line as the money, any lines named (even ones not there), any amount. */
function madeUpNaming(lines: readonly DatedLedgerLine[]): fc.Arbitrary<DirectedMoney[]> {
  const anyId = fc.constantFrom(...lines.map((made) => made.id), "not-on-this-ledger");
  return fc.array(
    fc.record({
      lineId: anyId,
      shares: fc.array(
        fc.record({
          chargeIds: fc.array(anyId, { maxLength: 4 }),
          amountCents: fc.integer({ min: 0, max: 2 * MOST_CENTS }),
        }),
        { maxLength: 3 },
      ),
    }),
    { maxLength: 6 },
  );
}

const ledgerWithNaming = madeUpLedger.chain((lines) =>
  madeUpNaming(lines).map((directed) => ({ lines, directed })),
);

describe("whatever a payment named, over many made-up ledgers", () => {
  it("what is owing across all charges adds up to the balance, or to nothing when in credit", () => {
    fc.assert(
      fc.property(ledgerWithNaming, ({ lines, directed }) => {
        const owing = owingChargesWith(lines, directed);

        expect(totalOf(owing)).toBe(Math.max(ledgerBalanceCents(lines), 0));
        expect(totalOf(owing)).toBe(totalOf(owingCharges(lines)));
      }),
    );
  });

  it("only a line that stands and raises the balance is owing, for no more than itself, oldest first", () => {
    fc.assert(
      fc.property(ledgerWithNaming, ({ lines, directed }) => {
        const owing = owingChargesWith(lines, directed);
        const reversedIds = new Set(lines.map((made) => made.reversesId));
        const linesById = new Map(lines.map((made) => [made.id, made]));

        for (const charge of owing) {
          const made = linesById.get(charge.id)!;
          expect(["charge", "refund"]).toContain(made.kind);
          expect(reversedIds.has(charge.id)).toBe(false);
          expect(charge.owingCents).toBeGreaterThan(0);
          expect(charge.owingCents).toBeLessThanOrEqual(made.amountCents);
        }
        const days = owing.map((charge) => charge.effectiveOn);
        expect(days).toEqual([...days].sort());
      }),
    );
  });

  it("a payment that named one line pays that line first, up to all it holds", () => {
    const cents = fc.integer({ min: 1, max: MOST_CENTS });
    const day = fc.constantFrom(...DAYS);

    fc.assert(
      fc.property(madeUpLedger, cents, cents, day, day, (others, owed, paid, owedOn, paidOn) => {
        const lines = [
          ...others,
          line("named", "charge", owed, owedOn),
          line("cash", "payment", paid, paidOn),
        ];

        const owing = owingOf(owingChargesWith(lines, [naming("cash", ["named"], paid)]));

        expect(owing["named"] ?? 0).toBeLessThanOrEqual(Math.max(owed - paid, 0));
      }),
    );
  });
});
