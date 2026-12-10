import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { runMigrations } from "../src/migrate";
import { ADMIN_APP_ROLE, WEB_APP_ROLE } from "../src/tenancy";
import { asRole, OWNER_ROLE, updatesUpTo, urlFor } from "./filled-database";

/** The last update before debit parts left out (0065). */
const LAST_UPDATE_BEFORE = "0064_one_off_charge_notice";
const DATABASE_NAME = `debit_parts_left_out_update_${process.pid}`;
const RENT_CENTS = 350_00;
/** A debit the 0064 code cut short at what was owing, its part still recorded as planned. */
const CUT_SHORT_CENTS = 100_00;
const CHECK_VIOLATION = "23514";
const WEEKS = ["2026-11-10", "2026-11-17", "2026-11-24", "2026-12-01", "2026-12-08"] as const;

function stripeId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

async function errorCodeOf(action: Promise<unknown>): Promise<string | undefined> {
  try {
    await action;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

/**
 * Debit parts left out's update (0065) on a database filled at 0064 the way
 * that code fills it: every part already recorded stays exactly as it was
 * (also one recorded for more than its debit asked, as the 0064 code did
 * when it cut a debit short); a part can now be left out; the 0064 code's
 * ordinary weekly debit still works, and only a debit it cuts short is
 * refused until the new code is live.
 */
describe("the debit parts left out update on a filled database", () => {
  let superuser: Client;
  let web: Client;
  const folder = mkdtempSync(path.join(tmpdir(), "debit-parts-left-out-update-"));
  const filled: Record<string, string> = {};
  const url = (role: string, base: string) => urlFor(role, base, DATABASE_NAME);
  const asWeb = <Row extends Record<string, unknown>>(query: string, values: unknown[] = []) =>
    asRole<Row>(web, filled.operatorId!, query, values);

  async function addOperator(): Promise<string> {
    const admin = new Client({ connectionString: url(ADMIN_APP_ROLE, inject("adminRoleUrl")) });
    await admin.connect();
    const [operator] = await asRole<{ id: string }>(
      admin,
      null,
      `insert into operators (legal_name) values ('Filled Parts Pty Ltd') returning id`,
    );
    await admin.end();
    return operator!.id;
  }

  async function addRentWeek(week: string): Promise<string> {
    const [rent] = await asWeb<{ id: string }>(
      `insert into ledger_lines (operator_id, rental_id, kind, charge_type_id, amount_cents, gst_cents,
         description, effective_on, period_starts_at, period_ends_at)
       values ($1, $2, 'charge', $3, $4, 0, 'Rent', $5::date, $5::date + interval '1 hour',
         $5::date + interval '7 days 1 hour') returning id`,
      [filled.operatorId, filled.rentalId, filled.chargeTypeId, RENT_CENTS, week],
    );
    return rent!.id;
  }

  /** A week's debit with its rent part, as the 0064 code records them. */
  async function debitWeek(week: string, debitCents: number): Promise<string> {
    const rentId = await addRentWeek(week);
    const [payment] = await asWeb<{ id: string }>(
      `insert into payments (operator_id, renter_id, rental_id, purpose, method, amount_cents, status,
         mandate_id, period_starts_at, requested_at)
       values ($1, $2, $3, 'scheduled_debit', 'becs_debit', $4, 'pending', $5,
         $6::date + interval '1 hour', now()) returning id`,
      [filled.operatorId, filled.renterId, filled.rentalId, debitCents, filled.mandateId, week],
    );
    await asWeb(
      `insert into debit_items (operator_id, rental_id, payment_id, ledger_line_id, instalment, amount_cents)
       values ($1, $2, $3, $4, 1, $5)`,
      [filled.operatorId, filled.rentalId, payment!.id, rentId, RENT_CENTS],
    );
    return rentId;
  }

  beforeAll(async () => {
    const owner = new Client({ connectionString: inject("superuserUrl") });
    await owner.connect();
    await owner.query(`CREATE DATABASE ${DATABASE_NAME} OWNER ${OWNER_ROLE}`);
    await owner.end();
    updatesUpTo(LAST_UPDATE_BEFORE, folder);
    await runMigrations(url(OWNER_ROLE, inject("ownerUrl")), folder);
    superuser = new Client({ connectionString: url("postgres", inject("superuserUrl")) });
    await superuser.connect();
    web = new Client({ connectionString: url(WEB_APP_ROLE, inject("webRoleUrl")) });
    await web.connect();

    filled.operatorId = await addOperator();
    const [renter] = await asWeb<{ id: string }>(
      `insert into renters (operator_id, full_name, email) values ($1, 'Pat Payer', 'p@example.test') returning id`,
      [filled.operatorId],
    );
    filled.renterId = renter!.id;
    const [mandate] = await asWeb<{ id: string }>(
      `insert into payment_mandates (operator_id, renter_id, method, status, stripe_setup_intent_id,
         stripe_payment_method_id, stripe_mandate_id, set_up_at, activated_at)
       values ($1, $2, 'becs_debit', 'active', $3, $4, $5, now(), now()) returning id`,
      [filled.operatorId, filled.renterId, stripeId("seti"), stripeId("pm"), stripeId("mandate")],
    );
    filled.mandateId = mandate!.id;
    const [chargeType] = await asWeb<{ id: string }>(
      `insert into charge_types (operator_id, built_in) values ($1, 'weekly_rent') returning id`,
      [filled.operatorId],
    );
    filled.chargeTypeId = chargeType!.id;
    const [car] = await asWeb<{ id: string }>(
      `insert into vehicles (operator_id, rego, rego_state, make, model, year)
       values ($1, $2, 'WA', 'Kia', 'Niro', 2023) returning id`,
      [filled.operatorId, `F${randomUUID().slice(0, 6).toUpperCase()}`],
    );
    const [rental] = await asWeb<{ id: string }>(
      `insert into rentals (operator_id, renter_id, vehicle_id, type, status, planned_start,
         planned_end, charge_weekday, bond_cents, settings_snapshot, settings_version, driver_id)
       values ($1, $2, $3, 'fixed_term', 'booked', now() + interval '2 days', now() + interval '30 days',
         2, 0, '{}', 1, $2) returning id`,
      [filled.operatorId, filled.renterId, car!.id],
    );
    filled.rentalId = rental!.id;
    filled.wholeWeekId = await debitWeek(WEEKS[0], RENT_CENTS);
    filled.cutShortWeekId = await debitWeek(WEEKS[1], CUT_SHORT_CENTS);

    await runMigrations(url(OWNER_ROLE, inject("ownerUrl")));
  });

  afterAll(async () => {
    await web?.end();
    await superuser?.end();
    const cleaner = new Client({ connectionString: inject("superuserUrl") });
    await cleaner.connect();
    await cleaner.query(`DROP DATABASE IF EXISTS ${DATABASE_NAME} WITH (FORCE)`);
    await cleaner.end();
    rmSync(folder, { recursive: true, force: true });
  });

  it("leaves every part already recorded as it was, each still in its debit", async () => {
    const parts = await asWeb<{ ledger_line_id: string; amount_cents: number; in_debit: boolean }>(
      `select ledger_line_id, amount_cents,
         payment_id is not null and left_out_reason is null as in_debit from debit_items`,
    );
    expect(parts).toHaveLength(2);
    expect(parts.map((part) => part.ledger_line_id).sort()).toEqual(
      [filled.wholeWeekId, filled.cutShortWeekId].sort(),
    );
    expect(parts.every((part) => part.in_debit && part.amount_cents === RENT_CENTS)).toBe(true);
  });

  it("can now leave a part out, once, with no debit and nothing taken", async () => {
    const rentId = await addRentWeek(WEEKS[2]);
    const leaveOut = (amountCents: number, reason: string | null) =>
      asWeb(
        `insert into debit_items (operator_id, rental_id, payment_id, ledger_line_id, instalment,
           amount_cents, left_out_reason)
         values ($1, $2, null, $3, 1, $4, $5)`,
        [filled.operatorId, filled.rentalId, rentId, amountCents, reason],
      );
    expect(await errorCodeOf(leaveOut(1, "nothing_owing"))).toBe(CHECK_VIOLATION);
    expect(await errorCodeOf(leaveOut(0, null))).toBe(CHECK_VIOLATION);
    await leaveOut(0, "nothing_owing");
  });

  it("still takes the 0064 code's weekly debit, and refuses only one it cuts short", async () => {
    await debitWeek(WEEKS[3], RENT_CENTS);
    expect(await errorCodeOf(debitWeek(WEEKS[4], CUT_SHORT_CENTS))).toBe(CHECK_VIOLATION);
  });
});
