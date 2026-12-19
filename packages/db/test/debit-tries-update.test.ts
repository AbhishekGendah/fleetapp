import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { runMigrations } from "../src/migrate";
import { ADMIN_APP_ROLE, WEB_APP_ROLE } from "../src/tenancy";
import { asRole, OWNER_ROLE, updatesUpTo, urlFor } from "./filled-database";

/** The last update before debit tries and failure facts (0072). */
const LAST_UPDATE_BEFORE = "0071_hand_payment_named_lines";
const DATABASE_NAME = `debit_tries_update_${process.pid}`;
const RENT_CENTS = 350_00;
const CHECK_VIOLATION = "23514";
const WEEKS = {
  wordy: "2026-11-03",
  pending: "2026-11-10",
  notSent: "2026-11-17",
  bankRefused: "2026-11-24",
  disconnected: "2026-12-01",
  afterUpdate: "2026-12-08",
} as const;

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
 * Debit tries and failure facts' update (0072) on a database filled at 0071
 * the way that code fills it: every part already recorded is a first try;
 * the failures that are certainly ours say so and no other is guessed; the
 * 0071 code's own debits, failures and "found after all" still work while
 * it is still live; and the payments table is as locked down as before.
 */
describe("the debit tries update on a filled database", () => {
  let superuser: Client;
  let web: Client;
  const folder = mkdtempSync(path.join(tmpdir(), "debit-tries-update-"));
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
      `insert into operators (legal_name) values ('Filled Tries Pty Ltd') returning id`,
    );
    await admin.end();
    return operator!.id;
  }

  /** A week's rent and its debit with its part, as the 0071 code records them: no try named. */
  async function debitWeek(week: string): Promise<{ rentId: string; paymentId: string }> {
    const [rent] = await asWeb<{ id: string }>(
      `insert into ledger_lines (operator_id, rental_id, kind, charge_type_id, amount_cents, gst_cents,
         description, effective_on, period_starts_at, period_ends_at)
       values ($1, $2, 'charge', $3, $4, 0, 'Rent', $5::date, $5::date + interval '1 hour',
         $5::date + interval '7 days 1 hour') returning id`,
      [filled.operatorId, filled.rentalId, filled.chargeTypeId, RENT_CENTS, week],
    );
    const [payment] = await asWeb<{ id: string }>(
      `insert into payments (operator_id, renter_id, rental_id, purpose, method, amount_cents, status,
         mandate_id, period_starts_at, requested_at)
       values ($1, $2, $3, 'scheduled_debit', 'becs_debit', $4, 'pending', $5,
         $6::date + interval '1 hour', now()) returning id`,
      [filled.operatorId, filled.renterId, filled.rentalId, RENT_CENTS, filled.mandateId, week],
    );
    await asWeb(
      `insert into debit_items (operator_id, rental_id, payment_id, ledger_line_id, instalment, amount_cents)
       values ($1, $2, $3, $4, 1, $5)`,
      [filled.operatorId, filled.rentalId, payment!.id, rent!.id, RENT_CENTS],
    );
    return { rentId: rent!.id, paymentId: payment!.id };
  }

  /** The 0071 code's own mark of a failure: the status, the code and its own time, nothing more. */
  const failAsBefore = (paymentId: string, failureCode: string) =>
    asWeb(
      `update payments set status = 'failed', failure_code = $2, settled_at = now() where id = $1`,
      [paymentId, failureCode],
    );

  const paymentOf = async (paymentId: string) => {
    const [payment] = await asWeb<{
      status: string;
      failure_code: string | null;
      failure_source: string | null;
      stripe_outcome_at: Date | null;
      not_sent_final_at: Date | null;
    }>(
      `select status, failure_code, failure_source, stripe_outcome_at, not_sent_final_at
       from payments where id = $1`,
      [paymentId],
    );
    return payment!;
  };

  /**
   * The second try or re-send booked after a failed debit, for today, as
   * the code since 0075 books it: a later try is made only from one.
   */
  const book = (failedPaymentId: string, kind: string) =>
    asWeb(
      `insert into debit_retries (operator_id, rental_id, payment_id, kind, due_on)
       select $1, $2, $3, $4::debit_retry_kind, (now() at time zone o.timezone)::date
       from operators o where o.id = $1`,
      [filled.operatorId, filled.rentalId, failedPaymentId, kind],
    );

  /** A later try of a week's part, in a debit of its own, as the code after the update records it. */
  const tryAgain = (week: string, rentId: string, tryKind: string) =>
    asWeb(
      `with debit as (
         insert into payments (operator_id, renter_id, rental_id, purpose, method, amount_cents, status,
           mandate_id, period_starts_at, requested_at, attempt)
         values ($1, $2, $3, 'scheduled_debit', 'becs_debit', $4, 'pending', $5,
           $6::date + interval '1 hour', now(), 2) returning id)
       insert into debit_items (operator_id, rental_id, payment_id, ledger_line_id, instalment,
         amount_cents, try_number, try_kind)
       select $1, $3, debit.id, $7, 1, $4, 2, $8::debit_try_kind from debit`,
      [
        filled.operatorId,
        filled.renterId,
        filled.rentalId,
        RENT_CENTS,
        filled.mandateId,
        week,
        rentId,
        tryKind,
      ],
    );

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

    filled.pendingId = (await debitWeek(WEEKS.pending)).paymentId;
    const notSent = await debitWeek(WEEKS.notSent);
    filled.notSentId = notSent.paymentId;
    filled.notSentRentId = notSent.rentId;
    await failAsBefore(filled.notSentId, "not_sent");
    const bankRefused = await debitWeek(WEEKS.bankRefused);
    filled.bankRefusedId = bankRefused.paymentId;
    filled.bankRefusedRentId = bankRefused.rentId;
    await failAsBefore(filled.bankRefusedId, "refer_to_customer");
    filled.disconnectedId = (await debitWeek(WEEKS.disconnected)).paymentId;
    await failAsBefore(filled.disconnectedId, "stripe_disconnected");
    // Not something the 0071 code writes (it saves Stripe's code only): what the update does if one is there.
    filled.wordyId = (await debitWeek(WEEKS.wordy)).paymentId;
    await failAsBefore(filled.wordyId, "The account of J Citizen is closed");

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

  it("reads every part already recorded as its first try, none lost or added", async () => {
    const parts = await asWeb<{ try_number: number; try_kind: string; amount_cents: number }>(
      `select try_number, try_kind, amount_cents from debit_items`,
    );
    expect(parts).toHaveLength(5);
    expect(parts.every((part) => part.try_number === 1 && part.try_kind === "first")).toBe(true);
    expect(parts.every((part) => part.amount_cents === RENT_CENTS)).toBe(true);
  });

  it("says a failure already recorded is ours only where that is certain, and guesses no other", async () => {
    expect(await paymentOf(filled.notSentId!)).toMatchObject({
      status: "failed",
      failure_code: "not_sent",
      failure_source: "ours",
      // Not final: it is looked up once more before anything could try again.
      not_sent_final_at: null,
    });
    expect((await paymentOf(filled.disconnectedId!)).failure_source).toBe("ours");
    expect(await paymentOf(filled.bankRefusedId!)).toMatchObject({
      failure_code: "refer_to_customer",
      failure_source: null,
      stripe_outcome_at: null,
    });
    expect(await paymentOf(filled.pendingId!)).toMatchObject({
      status: "pending",
      failure_source: null,
    });
  });

  it("clears a failure reason already recorded that is not a code, and refuses one from then on", async () => {
    expect(await paymentOf(filled.wordyId!)).toMatchObject({
      status: "failed",
      failure_code: null,
      failure_source: null,
    });
    const { paymentId } = await debitWeek("2026-12-15");
    expect(await errorCodeOf(failAsBefore(paymentId, "The account of J Citizen is closed"))).toBe(
      CHECK_VIOLATION,
    );
    await failAsBefore(paymentId, "refer_to_customer");
    expect((await paymentOf(paymentId)).failure_code).toBe("refer_to_customer");
  });

  it("keeps the payments table forced under row-level security, and the app's rights as they were", async () => {
    const { rows } = await superuser.query<{ forced: boolean; enabled: boolean }>(
      `select relforcerowsecurity as forced, relrowsecurity as enabled from pg_class
       where oid = 'public.payments'::regclass`,
    );
    expect(rows).toEqual([{ forced: true, enabled: true }]);
    // The app still cannot change what a debit is for; it can write how it ended.
    expect(
      await errorCodeOf(
        asWeb(`update payments set amount_cents = 1 where id = $1`, [filled.pendingId]),
      ),
    ).toBe("42501");
  });

  it("still takes the 0071 code's debit, its failure, and its 'found after all', with nothing left standing", async () => {
    const { paymentId } = await debitWeek(WEEKS.afterUpdate);
    await failAsBefore(paymentId, "not_sent");
    // The 0071 code does not say whose failure it is; one of our own three reasons is marked ours for it.
    expect(await paymentOf(paymentId)).toMatchObject({
      status: "failed",
      failure_source: "ours",
      not_sent_final_at: null,
    });
    // The 0071 code records a debit marked not sent that Stripe says cleared.
    await asWeb(
      `update payments set status = 'succeeded', failure_code = null, stripe_payment_intent_id = $2
       where id = $1`,
      [paymentId, stripeId("pi")],
    );
    expect(await paymentOf(paymentId)).toMatchObject({
      status: "succeeded",
      failure_code: null,
      failure_source: null,
      not_sent_final_at: null,
    });
    // As before the update, only a debit "not sent" can come back: any other failure stays.
    expect(
      await errorCodeOf(
        asWeb(
          `update payments set status = 'succeeded', failure_code = null,
             stripe_payment_intent_id = $2 where id = $1`,
          [filled.disconnectedId, stripeId("pi")],
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it("can try a part recorded before the update again, once its earlier try has ended for good", async () => {
    // Since 0075 a later try is made only from its booked row.
    expect(
      await errorCodeOf(tryAgain(WEEKS.bankRefused, filled.bankRefusedRentId!, "second_try")),
    ).toBe(CHECK_VIOLATION);
    await book(filled.bankRefusedId!, "second_try");
    await tryAgain(WEEKS.bankRefused, filled.bankRefusedRentId!, "second_try");
    // A debit not sent before the update is not final yet: no re-send is booked until it is.
    expect(await errorCodeOf(book(filled.notSentId!, "resend"))).toBe(CHECK_VIOLATION);
    expect(await errorCodeOf(tryAgain(WEEKS.notSent, filled.notSentRentId!, "resend"))).toBe(
      CHECK_VIOLATION,
    );
    await asWeb(`update payments set not_sent_final_at = now() where id = $1`, [filled.notSentId]);
    await book(filled.notSentId!, "resend");
    await tryAgain(WEEKS.notSent, filled.notSentRentId!, "resend");
    const [counted] = await asWeb<{ parts: number }>(
      `select app.debit_parts_dealt_with($1) as parts`,
      [filled.notSentRentId],
    );
    expect(counted!.parts).toBe(1);
  });
});
