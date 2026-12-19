import { randomUUID } from "node:crypto";

import { Client } from "pg";

/**
 * Records a signed contract for a rental straight in the test database:
 * for tests of what comes after signing, as signing itself is proven in
 * signing.e2e.ts. The PDF row is a stand-in; nothing opens it.
 */
export async function recordSignedContract(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    const fileId = randomUUID();
    const { rows } = await client.query<{ operator_id: string }>(
      "SELECT operator_id FROM rentals WHERE id = $1",
      [rentalId],
    );
    const operatorId = rows[0]?.operator_id;
    await client.query(
      `INSERT INTO files (id, operator_id, purpose, storage_area, object_key, content_type, size_bytes, confirmed_at)
       VALUES ($1, $2, 'issued_document', 'general', $3, 'application/pdf', 10, now())`,
      [fileId, operatorId, `e2e/${fileId}.pdf`],
    );
    await client.query(
      `INSERT INTO issued_documents (operator_id, rental_id, kind, version, file_id, sha256)
       VALUES ($1, $2, 'contract', 1, $3, $4)`,
      [operatorId, rentalId, fileId, "a".repeat(64)],
    );
  } finally {
    await client.end();
  }
}

/**
 * Marks a booked rental as out with the Renter, straight in the test
 * database: for tests of changes during a rental, as the handover itself is
 * proven in handover.e2e.ts.
 */
export async function markRentalOut(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query(
      "UPDATE rentals SET status = 'active', handed_over_at = now() WHERE id = $1",
      [rentalId],
    );
  } finally {
    await client.end();
  }
}

/**
 * Records a finished handover with no photos straight in the test
 * database: the rental out, the car Rented at 1,000 km, the Renter holding
 * it since yesterday. For tests of what comes after a handover (a car
 * swap), as the handover itself is proven in handover.e2e.ts.
 */
export async function recordHandover(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{
      operator_id: string;
      vehicle_id: string;
      renter_id: string;
      user_id: string;
    }>(
      `SELECT r.operator_id, r.vehicle_id, r.renter_id, u.id AS user_id
       FROM rentals r JOIN users u ON u.operator_id = r.operator_id
       WHERE r.id = $1 LIMIT 1`,
      [rentalId],
    );
    const rental = rows[0]!;
    const handedOverAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const inspectionId = randomUUID();
    await client.query(
      `INSERT INTO inspections (id, operator_id, rental_id, vehicle_id, kind, status, photo_names,
         odometer_km, fuel_level, keys_count, started_by_user_id, acceptance_text, completed_at)
       VALUES ($1, $2, $3, $4, 'handover', 'completed', '{}', 1000, 'full', 2, $5,
         'Accepted in the test.', $6)`,
      [inspectionId, rental.operator_id, rentalId, rental.vehicle_id, rental.user_id, handedOverAt],
    );
    await client.query(
      `INSERT INTO possessions (operator_id, rental_id, vehicle_id, renter_id, started_at,
         handover_inspection_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        rental.operator_id,
        rentalId,
        rental.vehicle_id,
        rental.renter_id,
        handedOverAt,
        inspectionId,
      ],
    );
    await client.query("UPDATE rentals SET status = 'active', handed_over_at = $2 WHERE id = $1", [
      rentalId,
      handedOverAt,
    ]);
    await client.query("UPDATE vehicles SET status = 'rented' WHERE id = $1", [rental.vehicle_id]);
  } finally {
    await client.end();
  }
}

/**
 * Records a handed-over rental as back an hour ago, straight in the test
 * database: the Renter's time with the car ends and the car's hold is let
 * go, as the return does. For tests of what shows a rental's past (the
 * timeline), as the return itself is proven in handover.e2e.ts.
 */
export async function recordReturn(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    const returnedAt = new Date(Date.now() - 60 * 60 * 1000);
    await client.query(
      "UPDATE possessions SET ended_at = $2 WHERE rental_id = $1 AND ended_at IS NULL",
      [rentalId, returnedAt],
    );
    await client.query(
      "UPDATE car_holds SET released_at = $2 WHERE rental_id = $1 AND released_at IS NULL",
      [rentalId, returnedAt],
    );
    await client.query("UPDATE rentals SET status = 'returned', returned_at = $2 WHERE id = $1", [
      rentalId,
      returnedAt,
    ]);
    await client.query(
      "UPDATE vehicles SET status = 'available' FROM rentals WHERE rentals.id = $1 AND vehicles.id = rentals.vehicle_id",
      [rentalId],
    );
  } finally {
    await client.end();
  }
}

/**
 * Makes a rental out (`recordHandover`) late back, straight in the test
 * database: booked from three days ago until an hour ago, its car's hold
 * with it, and the car not returned. For tests of a car still out past its
 * return date (docs/plans/find-a-car.md, decision 5).
 */
export async function recordLateBack(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE rentals SET planned_start = now() - interval '3 days', planned_end = now() - interval '1 hour'
       WHERE id = $1`,
      [rentalId],
    );
    await client.query(
      `UPDATE car_holds SET held_during = tstzrange(now() - interval '3 days', now() - interval '1 hour', '[)')
       WHERE rental_id = $1 AND released_at IS NULL`,
      [rentalId],
    );
  } finally {
    await client.end();
  }
}

/** Puts a car in the workshop until a day, straight in the test database. */
export async function recordInWorkshop(rego: string, expectedBack: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE vehicles SET status = 'in_service', status_reason = 'New clutch',
         status_expected_back = $2 WHERE rego = $1`,
      [rego, expectedBack],
    );
  } finally {
    await client.end();
  }
}

/**
 * Records a rego on direct debit and an insurance policy covering every
 * test date for a car, straight in the test database: a handover asks why a
 * car goes without them (review A8-2), proven in handover.e2e.ts.
 */
export async function recordCurrentPaperwork(rego: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ id: string; operator_id: string }>(
      "SELECT id, operator_id FROM vehicles WHERE rego = upper($1) AND archived_at IS NULL",
      [rego],
    );
    const car = rows[0];
    if (!car) {
      throw new Error(`No car ${rego} to record paperwork for.`);
    }
    await client.query(
      `INSERT INTO vehicle_registrations (operator_id, vehicle_id, state, term_months, paid_on, cost_cents)
       VALUES ($1, $2, 'WA', 1, '2020-01-01', 0)`,
      [car.operator_id, car.id],
    );
    const policy = await client.query<{ id: string }>(
      `INSERT INTO insurance_policies (operator_id, insurer, policy_number, cover_type, starts_on, ends_on, cost_cents)
       VALUES ($1, 'Test Insurer', $2, 'comprehensive', '2020-01-01', '2099-12-31', 0) RETURNING id`,
      [car.operator_id, randomUUID().slice(0, 8).toUpperCase()],
    );
    await client.query(
      `INSERT INTO insurance_policy_vehicles (operator_id, policy_id, vehicle_id) VALUES ($1, $2, $3)`,
      [car.operator_id, policy.rows[0]!.id, car.id],
    );
  } finally {
    await client.end();
  }
}

/**
 * Adds a charge to a rental as if it had been due `daysAgo` days ago and is
 * still unpaid, straight in the test database (ledger lines are only ever
 * added, never changed). For tests of what is overdue, which would otherwise
 * need a rental out for weeks. Uses the rental's own rent charge type.
 */
export async function recordUnpaidCharge(
  rentalId: string,
  charge: { daysAgo: number; amountCents: number },
): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    // Days are counted on the Operator's own calendar, as the app counts them: a UTC date
    // is a day behind in Perth from 4 pm UTC, which made "N days late" read N + 1.
    await client.query(
      `INSERT INTO ledger_lines (operator_id, rental_id, kind, charge_type_id, amount_cents,
         gst_cents, description, effective_on)
       SELECT line.operator_id, line.rental_id, 'charge', line.charge_type_id, $2, 0,
         'Unpaid towing', (now() AT TIME ZONE operator.timezone)::date - $3::int
       FROM ledger_lines line JOIN operators operator ON operator.id = line.operator_id
       WHERE line.rental_id = $1 AND line.kind = 'charge' LIMIT 1`,
      [rentalId, charge.amountCents, charge.daysAgo],
    );
  } finally {
    await client.end();
  }
}

/**
 * The Renter's email about a failed debit as the follow-up job leaves it
 * once sent (the sending is proven in the app's own tests,
 * failure-notices.test.ts). Written with the database's own rules skipped,
 * as a notice can only be made waiting.
 */
async function recordNoticeSent(client: Client, paymentId: string): Promise<void> {
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  await client.query(
    `INSERT INTO debit_failure_notices (operator_id, rental_id, payment_id, reader, state, tries,
       last_tried_at, sent_at, wording_version)
     SELECT operator_id, rental_id, id, 'renter', 'sent', 1, now(), now(), 1
     FROM payments WHERE id = $1`,
    [paymentId],
  );
  await client.query("COMMIT");
}

/**
 * Gives a rental's Renter a working direct debit and three debits on the
 * rental, straight in the test database, as Stripe's stand-in leaves them:
 * one on its way, one cleared (its payment line on the ledger) and one the
 * bank bounced (its Renter emailed about it), and a rent week left out of
 * its debit because it was paid. For the rental page's screens, as the debits themselves are
 * proven against the stand-in in the app's own tests (weekly-debits.test.ts).
 */
export async function recordDebits(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  const madeUp = (prefix: string) => `${prefix}_e2e${randomUUID().replaceAll("-", "")}`;
  try {
    const { rows } = await client.query<{
      operator_id: string;
      renter_id: string;
      handed_over_at: Date;
    }>("SELECT operator_id, renter_id, handed_over_at FROM rentals WHERE id = $1", [rentalId]);
    const rental = rows[0]!;
    await client.query(
      `INSERT INTO renter_stripe_customers (operator_id, renter_id, stripe_customer_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [rental.operator_id, rental.renter_id, madeUp("cus")],
    );
    const mandate = await client.query<{ id: string }>(
      `INSERT INTO payment_mandates (operator_id, renter_id, method, status, stripe_setup_intent_id,
         stripe_payment_method_id, stripe_mandate_id, set_up_at, activated_at)
       VALUES ($1, $2, 'becs_debit', 'active', $3, $4, $5, now(), now()) RETURNING id`,
      [rental.operator_id, rental.renter_id, madeUp("seti"), madeUp("pm"), madeUp("mandate")],
    );
    const debit = async (
      week: number,
      status: string,
      values: { fee?: number; code?: string; source?: "bank" | "stripe_refused" },
    ) => {
      const result = await client.query<{ id: string }>(
        `INSERT INTO payments (operator_id, renter_id, rental_id, purpose, method, amount_cents, status,
           mandate_id, period_starts_at, requested_at, stripe_payment_intent_id, stripe_fee_cents,
           failure_code, failure_source, settled_at, stripe_outcome_at)
         VALUES ($1, $2, $3, 'scheduled_debit', 'becs_debit', 35000, $4::payment_status, $5,
           $6::timestamptz + make_interval(days => $7::int), now(), $8, $9, $10,
           $11::payment_failure_source, CASE WHEN $4::text = 'pending' THEN NULL ELSE now() END,
           CASE WHEN $4::text = 'succeeded' THEN now() END)
         RETURNING id`,
        [
          rental.operator_id,
          rental.renter_id,
          rentalId,
          status,
          mandate.rows[0]!.id,
          rental.handed_over_at,
          week * 7,
          madeUp("pi"),
          values.fee ?? null,
          values.code ?? null,
          values.source ?? null,
        ],
      );
      return result.rows[0]!.id;
    };
    await debit(3, "pending", {});
    // One the bank bounced, one Stripe refused when asked (over the business's limit), and
    // one failed with a code this app has no words for.
    await debit(5, "failed", { code: "a_code_not_known_yet", source: "bank" });
    await debit(4, "failed", { code: "charge_exceeds_source_limit", source: "stripe_refused" });
    const bounced = await debit(2, "failed", { code: "refer_to_customer", source: "bank" });
    await recordNoticeSent(client, bounced);
    const cleared = await debit(1, "succeeded", { fee: 150 });
    const line = await client.query<{ id: string }>(
      `INSERT INTO ledger_lines (operator_id, rental_id, kind, amount_cents, gst_cents, description,
         effective_on, method)
       VALUES ($1, $2, 'payment', 35000, 0, 'Direct debit received', current_date, 'becs_debit')
       RETURNING id`,
      [rental.operator_id, rentalId],
    );
    await client.query(
      `INSERT INTO payment_ledger_lines (operator_id, rental_id, payment_id, ledger_line_id, reason)
       VALUES ($1, $2, $3, $4, 'settled')`,
      [rental.operator_id, rentalId, cleared, line.rows[0]!.id],
    );
    // A rent week left out of its debit: it was already paid when its turn came.
    await client.query(
      `INSERT INTO debit_items (operator_id, rental_id, payment_id, ledger_line_id, instalment,
         amount_cents, left_out_reason)
       SELECT operator_id, rental_id, NULL, id, 1, 0, 'nothing_owing' FROM ledger_lines
       WHERE rental_id = $1 AND kind = 'charge' AND period_starts_at IS NOT NULL
       ORDER BY effective_on, created_at LIMIT 1`,
      [rentalId],
    );
  } finally {
    await client.end();
  }
}

/**
 * A direct debit for one of the rental's charges (found by its description),
 * straight in the test database as the debit run and then the bank's answer
 * leave it: on its way, or refused. The first call gives the Renter a
 * working direct debit and reserves the debit with its part; a later call
 * only changes what came of it. Set with the database's own rules skipped,
 * as the notice a one-off charge's debit needs is proven in the app's own
 * tests (one-off-notice.test.ts). For what Overdue makes of a debit, and
 * of why it failed (the Renter's bank unless another code is given).
 */
export async function recordChargeDebit(
  rentalId: string,
  description: string,
  status: "pending" | "failed",
  failureCode = "refer_to_customer",
): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  const madeUp = (prefix: string) => `${prefix}_e2e${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const updated = await client.query(
      `UPDATE payments SET status = $3::payment_status,
         failure_code = CASE WHEN $3::text = 'failed' THEN $4::text END,
         settled_at = CASE WHEN $3::text = 'pending' THEN NULL ELSE now() END
       WHERE id IN (SELECT item.payment_id FROM debit_items item
         JOIN ledger_lines line ON line.id = item.ledger_line_id
         WHERE line.rental_id = $1 AND line.description = $2)`,
      [rentalId, description, status, failureCode],
    );
    if (updated.rowCount === 0) {
      await client.query(
        `INSERT INTO renter_stripe_customers (operator_id, renter_id, stripe_customer_id)
         SELECT operator_id, renter_id, $2 FROM rentals WHERE id = $1 ON CONFLICT DO NOTHING`,
        [rentalId, madeUp("cus")],
      );
      await client.query(
        `INSERT INTO payment_mandates (operator_id, renter_id, method, status, stripe_setup_intent_id,
           stripe_payment_method_id, stripe_mandate_id, set_up_at, activated_at)
         SELECT operator_id, renter_id, 'becs_debit', 'active', $2, $3, $4, now(), now()
         FROM rentals WHERE id = $1 ON CONFLICT DO NOTHING`,
        [rentalId, madeUp("seti"), madeUp("pm"), madeUp("mandate")],
      );
      await client.query(
        `WITH debit AS (
           INSERT INTO payments (operator_id, renter_id, rental_id, purpose, method, amount_cents,
             status, mandate_id, requested_at, stripe_payment_intent_id, failure_code, settled_at)
           SELECT line.operator_id, rental.renter_id, line.rental_id, 'one_off_debit', 'becs_debit',
             line.amount_cents, $3::payment_status, mandate.id, now(), $4,
             CASE WHEN $3::text = 'failed' THEN $5::text END,
             CASE WHEN $3::text = 'pending' THEN NULL ELSE now() END
           FROM ledger_lines line
           JOIN rentals rental ON rental.id = line.rental_id
           JOIN payment_mandates mandate ON mandate.renter_id = rental.renter_id
             AND mandate.operator_id = rental.operator_id AND mandate.status = 'active'
           WHERE line.rental_id = $1 AND line.description = $2
           RETURNING id, operator_id, rental_id, amount_cents)
         INSERT INTO debit_items (operator_id, rental_id, payment_id, ledger_line_id, instalment,
           amount_cents)
         SELECT debit.operator_id, debit.rental_id, debit.id, line.id, 1, debit.amount_cents
         FROM debit JOIN ledger_lines line
           ON line.rental_id = debit.rental_id AND line.description = $2`,
        [rentalId, description, status, madeUp("pi"), failureCode],
      );
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

/**
 * A second try booked three days ahead for each of the rental's debits the
 * Renter's bank did not pay, as recording the failure leaves it, or none
 * again so later tests find the debit as it was. Written with the
 * database's own rules skipped (a booked try is never removed); the
 * booking itself and the try are proven in the app's own tests
 * (second-try.test.ts).
 */
export async function recordSecondTryBooked(rentalId: string, isBooked: boolean): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("DELETE FROM debit_retries WHERE rental_id = $1", [rentalId]);
    if (isBooked) {
      await client.query(
        `INSERT INTO debit_retries (operator_id, rental_id, payment_id, kind, due_on)
         SELECT payment.operator_id, payment.rental_id, payment.id, 'second_try',
           (now() AT TIME ZONE operator.timezone)::date + 3
         FROM payments payment JOIN operators operator ON operator.id = payment.operator_id
         WHERE payment.rental_id = $1 AND payment.status = 'failed'
           AND payment.failure_code = 'refer_to_customer'`,
        [rentalId],
      );
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

/**
 * The Renter's direct debit as their bank ending it leaves it, or working
 * again so later tests find it set up (the ending itself, and who is told,
 * are proven in the app's own tests).
 */
export async function recordDirectDebitEnded(rentalId: string, isEnded: boolean): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE payment_mandates SET
         status = CASE WHEN $2::boolean THEN 'inactive' ELSE 'active' END::mandate_status,
         end_reason = CASE WHEN $2::boolean THEN 'cancelled' END::mandate_end_reason,
         ended_at = CASE WHEN $2::boolean THEN now() END
       WHERE renter_id = (SELECT renter_id FROM rentals WHERE id = $1)`,
      [rentalId, isEnded],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

/**
 * A bond page's time at Stripe as over: Stripe's page lasts an hour, and
 * until then it cannot be ticked off "Payments to check". Written with the
 * database's own rules skipped: a page's time never changes, and a browser
 * test can neither wait the hour out nor move the app's clock.
 */
export async function recordBondPageOver(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE stripe_checkouts SET expires_at = now() - interval '1 minute'
       WHERE rental_id = $1 AND purpose = 'bond'`,
      [rentalId],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

/** Marks the made-up payments of `recordClosedBondPayments`, so they can be found and removed. */
const CLOSED_BOND_INTENT_PREFIX = "pi_e2eclosedbond";

/**
 * Bond payments of the rental closed as a disconnect closes them, straight
 * in the test database: enough of them to fill more than one page of
 * "Payments to check" (the closing itself is proven in the app's own tests).
 */
export async function recordClosedBondPayments(rentalId: string, count: number): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    for (let made = 0; made < count; made += 1) {
      const id = randomUUID().replaceAll("-", "");
      await client.query(
        `INSERT INTO payments (operator_id, renter_id, rental_id, purpose, method, amount_cents,
           status, failure_code, settled_at, stripe_checkout_session_id, stripe_payment_intent_id)
         SELECT operator_id, renter_id, id, 'bond', 'becs_debit', $2, 'failed',
           'stripe_disconnected', now(), $3, $4 FROM rentals WHERE id = $1`,
        [rentalId, 100_00 + made * 100, `cs_test_e2e${id}`, `${CLOSED_BOND_INTENT_PREFIX}${id}`],
      );
    }
  } finally {
    await client.end();
  }
}

/**
 * Takes those made-up payments away again, with anything said of them, so
 * later tests find the lists as short as before. Only a test database is
 * ever asked to forget a payment: the rules that keep records for good are
 * switched off for this one connection.
 */
export async function removeClosedBondPayments(rentalId: string): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query("SET session_replication_role = replica");
    const made = `SELECT id FROM payments WHERE rental_id = $1
      AND stripe_payment_intent_id LIKE '${CLOSED_BOND_INTENT_PREFIX}%'`;
    await client.query(`DELETE FROM payment_checks WHERE payment_id IN (${made})`, [rentalId]);
    await client.query(`DELETE FROM activity_log WHERE entity_id IN (${made})`, [rentalId]);
    await client.query(
      `DELETE FROM payments WHERE rental_id = $1
       AND stripe_payment_intent_id LIKE '${CLOSED_BOND_INTENT_PREFIX}%'`,
      [rentalId],
    );
  } finally {
    await client.end();
  }
}

/**
 * The business's Stripe account as a disconnect leaves it, the rental's
 * debits and bond payments still waiting closed for the business to check,
 * and its bond page still open cut off (the closing itself is proven in the
 * app's own tests); or connected again, so later tests find Stripe ready.
 */
export async function recordStripeDisconnected(
  rentalId: string,
  isDisconnected: boolean,
): Promise<void> {
  const client = new Client({ connectionString: process.env.E2E_SUPERUSER_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE stripe_accounts SET disconnected_at = CASE WHEN $2::boolean THEN now() END
       WHERE operator_id = (SELECT operator_id FROM rentals WHERE id = $1)`,
      [rentalId, isDisconnected],
    );
    if (isDisconnected) {
      await client.query(
        `UPDATE payments SET status = 'failed', failure_code = 'stripe_disconnected', settled_at = now()
         WHERE rental_id = $1 AND status = 'pending'`,
        [rentalId],
      );
      await client.query(
        `UPDATE stripe_checkouts SET status = 'disconnected', updated_at = now()
         WHERE rental_id = $1 AND purpose = 'bond' AND status = 'open'`,
        [rentalId],
      );
    }
  } finally {
    await client.end();
  }
}
