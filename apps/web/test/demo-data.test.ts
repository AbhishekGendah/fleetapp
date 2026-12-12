import {
  billingDocuments,
  carSwaps,
  ledgerLines,
  damageRecords,
  handPaymentNamedLines,
  insuranceClaims,
  issuedDocuments,
  possessions,
  rentalChanges,
  rentals,
  organisationDrivers,
  renters,
  vehicles,
} from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import { and, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import type { DemoContext } from "../src/lib/demo-data/demo-context";
import { isDemoDataAllowedFor } from "../src/lib/demo-data/demo-gate";
import { DEMO_CAR_COUNT, DEMO_RENTALS, DEMO_RENTERS } from "../src/lib/demo-data/demo-plan";
import { seedOperatorWithUser } from "./car-fixtures";
import { demoTestContext, runEveryDemoStep, WHOLE_DEMO_RUN_MS } from "./demo-fixtures";

describe("demo data", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let actor: ActingUser;
  let otherOperator: ActingUser;
  let context: DemoContext;

  function countOf(table: typeof vehicles | typeof renters | typeof rentals, operatorId: string) {
    return withTenant(web.db, operatorId, async (tx) => {
      const [row] = await tx
        .select({ total: count() })
        .from(table)
        .where(eq(table.operatorId, operatorId));
      return row?.total ?? 0;
    });
  }

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    actor = await seedOperatorWithUser(admin, "Demo Data Rentals Pty Ltd");
    otherOperator = await seedOperatorWithUser(admin, "Other Demo Rentals Pty Ltd");
    context = await demoTestContext(web, actor);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close()]);
  });

  it("is allowed only on a test site whose email stays in the test inbox", () => {
    expect(isDemoDataAllowedFor({ APP_STAGE: "development", EMAIL_TRANSPORT: "dev_outbox" })).toBe(
      true,
    );
    expect(isDemoDataAllowedFor({ APP_STAGE: undefined, EMAIL_TRANSPORT: "dev_outbox" })).toBe(
      true,
    );
    expect(isDemoDataAllowedFor({ APP_STAGE: "production", EMAIL_TRANSPORT: "dev_outbox" })).toBe(
      false,
    );
    expect(isDemoDataAllowedFor({ APP_STAGE: "development", EMAIL_TRANSPORT: "postmark" })).toBe(
      false,
    );
  });

  it(
    "fills the business with cars, Renters and rentals in every state, and adds nothing the second time",
    async () => {
      await runEveryDemoStep(context);

      expect(await countOf(vehicles, actor.operatorId)).toBe(DEMO_CAR_COUNT);
      // The people, and one business (Acme Rides) whose drivers are some of them.
      expect(await countOf(renters, actor.operatorId)).toBe(DEMO_RENTERS.length + 1);
      const links = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ removedAt: organisationDrivers.removedAt })
          .from(organisationDrivers)
          .where(eq(organisationDrivers.operatorId, actor.operatorId)),
      );
      expect(links.filter((link) => link.removedAt === null)).toHaveLength(3);
      expect(links.filter((link) => link.removedAt !== null)).toHaveLength(1);
      expect(await countOf(rentals, actor.operatorId)).toBe(DEMO_RENTALS.length);
      const statuses = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ status: rentals.status, total: count() })
          .from(rentals)
          .where(eq(rentals.operatorId, actor.operatorId))
          .groupBy(rentals.status),
      );
      expect(Object.fromEntries(statuses.map((row) => [row.status, row.total]))).toEqual({
        active: 14,
        returned: 3,
        booked: 10,
        draft: 6,
        cancelled: 4,
      });
      const [handedOver] = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ total: count() })
          .from(issuedDocuments)
          .where(
            and(
              eq(issuedDocuments.operatorId, actor.operatorId),
              eq(issuedDocuments.kind, "handover_report"),
            ),
          ),
      );
      const [held] = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ total: count() })
          .from(possessions)
          .where(eq(possessions.operatorId, actor.operatorId)),
      );
      // 17 handovers, plus the car swap's handover of the new car.
      expect(handedOver?.total).toBe(18);
      expect(held?.total).toBe(18);
      const swaps = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ status: carSwaps.status })
          .from(carSwaps)
          .where(eq(carSwaps.operatorId, actor.operatorId)),
      );
      expect(swaps).toEqual([{ status: "completed" }]);
      const damage = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ status: damageRecords.status, claimStatus: insuranceClaims.status })
          .from(damageRecords)
          .leftJoin(insuranceClaims, eq(insuranceClaims.damageRecordId, damageRecords.id))
          .where(eq(damageRecords.operatorId, actor.operatorId)),
      );
      expect(damage).toHaveLength(5);
      const changes = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ kind: rentalChanges.kind, status: rentalChanges.status })
          .from(rentalChanges)
          .where(eq(rentalChanges.operatorId, actor.operatorId)),
      );
      expect(changes.map((change) => `${change.kind}:${change.status}`).sort()).toEqual([
        "end_date:applied",
        "weekly_rate:waiting_for_signature",
      ]);
      expect(damage.map((record) => record.claimStatus ?? "none").sort()).toEqual([
        "declined",
        "lodged",
        "none",
        "none",
        "paid",
      ]);

      // Every handed-over rental's rent is on its ledger; all but the two overdue ones paid.
      const lines = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ kind: ledgerLines.kind, amountCents: ledgerLines.amountCents })
          .from(ledgerLines)
          .where(eq(ledgerLines.operatorId, actor.operatorId)),
      );
      // One of them paid a cleaning charge in cash as well, recorded as being for the cleaning.
      expect(lines.filter((line) => line.kind === "payment")).toHaveLength(16);
      const namedLines = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ description: ledgerLines.description, amountCents: ledgerLines.amountCents })
          .from(handPaymentNamedLines)
          .innerJoin(ledgerLines, eq(ledgerLines.id, handPaymentNamedLines.namedLineId)),
      );
      expect(namedLines).toEqual([
        { description: "Demo data: interior cleaning", amountCents: 60_00 },
      ]);
      const charged = lines
        .filter((line) => line.kind === "charge")
        .reduce((sum, line) => sum + line.amountCents, 0);
      const paid = lines
        .filter((line) => line.kind === "payment")
        .reduce((sum, line) => sum + line.amountCents, 0);
      expect(charged).toBeGreaterThan(paid);

      // Each payment has its receipt, and every rent charge is on an invoice.
      const documents = await withTenant(web.db, actor.operatorId, (tx) =>
        tx
          .select({ kind: billingDocuments.kind })
          .from(billingDocuments)
          .where(eq(billingDocuments.operatorId, actor.operatorId)),
      );
      expect(documents.filter((document) => document.kind === "receipt")).toHaveLength(16);
      expect(documents.filter((document) => document.kind === "invoice").length).toBeGreaterThan(0);

      expect(await runEveryDemoStep(context)).toBe(0);
      expect(await countOf(vehicles, otherOperator.operatorId)).toBe(0);
    },
    WHOLE_DEMO_RUN_MS,
  );
});
