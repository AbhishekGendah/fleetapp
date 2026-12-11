import { drawnSignatureInput, MILLISECONDS_PER_DAY } from "@fleetapp/core";
import { operators } from "@fleetapp/db/schema";
import { withTenant } from "@fleetapp/db/tenant-context";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import type { EmailMessage } from "@fleetapp/email";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import type { BillingDependencies } from "../src/lib/billing/billing-context";
import { listBillingDocuments } from "../src/lib/billing/billing-queries";
import {
  catchUpOperator,
  catchUpWork,
  issuePendingDocuments,
  issuePendingDocumentsQuietly,
} from "../src/lib/billing/billing-run";
import {
  issueAndAnswer,
  type LedgerChangeAnswer,
  type WaitingDocument,
} from "../src/lib/billing/ledger-change-answer";
import { completeReturn } from "../src/lib/handover/complete-return";
import { startReturn } from "../src/lib/handover/handover-records";
import { forEachOperator } from "../src/lib/jobs/due-operators";
import { listChargeTypes } from "../src/lib/ledger/charge-types";
import { loadRentalLedger } from "../src/lib/ledger/ledger-queries";
import {
  addCharge,
  recordPayment,
  reverseLine,
  type LedgerChangeResult,
} from "../src/lib/ledger/ledger-records";
import { chargeRentFor } from "../src/lib/ledger/rent-job";
import {
  createMemoryFileStorage,
  type MemoryFileStorage,
} from "../src/lib/storage/memory-file-storage";
import { seedOperatorWithUser } from "./car-fixtures";
import { checklistKit, HANDOVER_KM, TEST_SIGNATURE } from "./handover-fixtures";
import { TEST_TIME_ZONE } from "./rental-fixtures";
import { recordingEmailSender } from "./renter-link-fixtures";

/**
 * Every moment is in 2030 on Perth's clock (UTC+8), so each run sees the
 * same periods; the test rentals charge $350.00 a week.
 */
const HANDOVER_TUESDAY = new Date("2030-04-02T02:00:00Z");
const WEDNESDAY_3RD = new Date("2030-04-03T04:00:00Z");
const LONG_AGO = new Date("2020-01-01T00:00:00Z");
const HALF_AN_HOUR_MS = 30 * 60 * 1000;
const WEEK_RENT_CENTS = 350_00;
const CLEANING_CENTS = 120_00;
const NOT_MADE = "could not be made just now; it will be tried again tonight.";

/** Money review B, findings B-01, B-02 and B-08 (docs/plans/credit-taken-back-and-document-catch-up.md). */
describe("documents after a credit is taken back, and the nightly catch-up", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let storage: MemoryFileStorage;
  let sentEmails: EmailMessage[];

  function deps(at: Date, files: MemoryFileStorage = storage): BillingDependencies {
    return {
      database: web.db,
      storage: files,
      emailSender: recordingEmailSender(sentEmails),
      now: () => at,
    };
  }

  /** The real store, but saving fails whenever `isDown` says so of the save's number (from 1). */
  function storageDownWhen(isDown: (saveNumber: number) => boolean): MemoryFileStorage {
    let saves = 0;
    return {
      ...storage,
      save: (...saved) => {
        saves += 1;
        return isDown(saves)
          ? Promise.reject(new Error("Storage is down."))
          : storage.save(...saved);
      },
    };
  }

  /** A GST-registered business of its own, so each test decides which rentals are waiting. */
  async function newBusiness(name: string) {
    const actor: ActingUser = await seedOperatorWithUser(admin, name);
    await withTenant(web.db, actor.operatorId, (tx) =>
      tx
        .update(operators)
        .set({ gstRegistered: true, gstRegisteredFrom: "2020-01-01", email: "hi@catch-up.test" })
        .where(eq(operators.id, actor.operatorId)),
    );
    return { actor, kit: checklistKit(web, storage, sentEmails, actor) };
  }

  /** Rentals out since Tuesday 2 April, their first week charged in the order given. */
  async function rentalsCharged(
    business: Awaited<ReturnType<typeof newBusiness>>,
    count: number,
    chargeOrder: readonly number[] = Array.from({ length: count }, (_, index) => index),
  ): Promise<string[]> {
    const rentalIds: string[] = [];
    for (let made = 0; made < count; made += 1) {
      rentalIds.push((await business.kit.rentalOut(HANDOVER_TUESDAY)).rentalId);
    }
    for (const index of chargeOrder) {
      await chargeRentFor(web.db, business.actor.operatorId, WEDNESDAY_3RD, [rentalIds[index]!]);
    }
    return chargeOrder.map((index) => rentalIds[index]!);
  }

  async function documentsOf(actor: ActingUser, rentalId: string) {
    return (await listBillingDocuments(web.db, actor.operatorId, rentalId)).map((document) => [
      document.kind,
      document.numberText,
      document.totalCents,
    ]);
  }

  async function cleaningTypeId(actor: ActingUser): Promise<string> {
    const types = await listChargeTypes(web.db, actor.operatorId);
    return types.find((type) => type.label === "Cleaning")!.id;
  }

  async function addCleaning(actor: ActingUser, rentalId: string) {
    return addCharge(web.db, actor, rentalId, {
      chargeTypeId: await cleaningTypeId(actor),
      amountCents: CLEANING_CENTS,
      description: "Interior cleaning",
      effectiveOn: "2030-04-03",
    });
  }

  beforeAll(() => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    storage = createMemoryFileStorage();
    sentEmails = [];
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close()]);
  });

  it("puts a credit taken back after its credit note on an invoice, and later charges still get theirs", async () => {
    const { actor, kit } = await newBusiness("Credit Back Rentals Pty Ltd");
    const handover = new Date("2030-03-07T02:00:00Z");
    const after = (days: number, extraMs = 0) =>
      new Date(handover.getTime() + days * MILLISECONDS_PER_DAY + extraMs);
    const { rentalId } = await kit.rentalOut(handover);
    await chargeRentFor(web.db, actor.operatorId, after(15), [rentalId]);
    await issuePendingDocuments(deps(after(15)), actor, rentalId);
    // The car comes back early: the days not used are credited, on a credit note.
    const started = await startReturn(web.db, actor, rentalId);
    const returnId = "inspectionId" in started ? started.inspectionId : "";
    await kit.fillChecklist(returnId, HANDOVER_KM + 300);
    const returnedAt = after(16, HALF_AN_HOUR_MS);
    await completeReturn(
      kit.handoverDeps(),
      actor,
      returnId,
      {
        shownFingerprint: await kit.shown(returnId),
        returnedAt,
        signature: drawnSignatureInput(TEST_SIGNATURE),
        carAfter: { status: "available", statusReason: null, statusExpectedBack: null },
      },
      { timeZone: TEST_TIME_ZONE, now: returnedAt },
    );
    await chargeRentFor(web.db, actor.operatorId, after(20), [rentalId]);
    await issuePendingDocuments(deps(after(20)), actor, rentalId);
    expect(await documentsOf(actor, rentalId)).toEqual([
      ["invoice", "INV-1001", 1_050_00],
      ["credit_note", "INV-1002", 250_00],
    ]);
    const credit = (await loadRentalLedger(web.db, actor.operatorId, rentalId)).lines.find(
      (line) => line.kind === "credit",
    )!;

    const reversed = await reverseLine(
      web.db,
      actor,
      { rentalId, lineId: credit.id },
      { note: "Credit given by mistake" },
      "2030-03-27",
    );
    const issued = await issuePendingDocuments(deps(after(20)), actor, rentalId);

    expect(reversed.status).toBe("saved");
    expect(issued.map((document) => [document.kind, document.title, document.numberText])).toEqual([
      ["invoice", "Tax invoice", "INV-1003"],
    ]);
    expect(issued[0]).toMatchObject({ totalCents: 250_00, gstCents: 22_73 });
    const ledger = await loadRentalLedger(web.db, actor.operatorId, rentalId);
    const takenBack = ledger.lines.find((line) => line.reversesId === credit.id)!;
    expect(takenBack).toMatchObject({ kind: "reversal", documentNumberText: "INV-1003" });
    expect(credit.documentNumberText).toBe("INV-1002");

    // The rental is not stuck: a charge added afterwards gets its own invoice, and its email.
    await addCleaning(actor, rentalId);
    sentEmails.length = 0;
    const later = await issuePendingDocuments(deps(after(21)), actor, rentalId);
    expect(later.map((document) => [document.numberText, document.totalCents])).toEqual([
      ["INV-1004", CLEANING_CENTS],
    ]);
    expect(sentEmails.map((email) => email.subject)).toEqual([
      "Tax invoice INV-1004 from Credit Back Rentals Pty Ltd",
    ]);
  });

  it("carries on past a rental whose document cannot be made, and reports the business as failed", async () => {
    const business = await newBusiness("One Stuck Rentals Pty Ltd");
    const { actor } = business;
    const [stuck, fine] = await rentalsCharged(business, 2);
    const firstSaveFails = storageDownWhen((saveNumber) => saveNumber === 1);

    const night = await forEachOperator([actor.operatorId], "Issuing documents", (operatorId) =>
      catchUpWork(deps(WEDNESDAY_3RD, firstSaveFails), operatorId, LONG_AGO, () => false),
    );

    expect(await documentsOf(actor, stuck!)).toEqual([]);
    expect(await documentsOf(actor, fine!)).toEqual([["invoice", "INV-1001", WEEK_RENT_CENTS]]);
    expect(night).toMatchObject({ operators: 1, failedOperators: 1, unreachedOperators: 0 });

    // The next night, with the store back, the one left over gets the next number: no gap.
    const nextNight = await catchUpOperator(deps(WEDNESDAY_3RD), actor.operatorId, LONG_AGO);
    expect(nextNight).toEqual({ issued: 1, failedRentals: 0, isCutShort: false });
    expect(await documentsOf(actor, stuck!)).toEqual([["invoice", "INV-1002", WEEK_RENT_CENTS]]);
  });

  it("still emails the documents issued before one that failed", async () => {
    const business = await newBusiness("Half Issued Rentals Pty Ltd");
    const { actor } = business;
    const [rentalId] = await rentalsCharged(business, 1);
    await addCleaning(actor, rentalId!);
    sentEmails.length = 0;
    const secondSaveFails = storageDownWhen((saveNumber) => saveNumber === 2);

    const failed = await issuePendingDocuments(
      deps(WEDNESDAY_3RD, secondSaveFails),
      actor,
      rentalId!,
    ).catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(Error);
    expect(await documentsOf(actor, rentalId!)).toEqual([["invoice", "INV-1001", WEEK_RENT_CENTS]]);
    expect(sentEmails.map((email) => email.subject)).toEqual([
      "Tax invoice INV-1001 from Half Issued Rentals Pty Ltd",
    ]);
  });

  it("works through rentals longest wait first, and stops cleanly between two when time runs out", async () => {
    const business = await newBusiness("Waiting Order Rentals Pty Ltd");
    const { actor } = business;
    // Charged in an order that is neither the order they were made in nor any order of their IDs.
    const waiting = await rentalsCharged(business, 4, [2, 0, 3, 1]);
    let saves = 0;
    const counting = storageDownWhen(() => {
      saves += 1;
      return false;
    });

    const cutShort = await forEachOperator([actor.operatorId], "Issuing documents", (operatorId) =>
      catchUpWork(deps(WEDNESDAY_3RD, counting), operatorId, LONG_AGO, () => saves >= 1),
    );

    expect(cutShort).toMatchObject({
      done: 1,
      failedOperators: 0,
      unfinishedOperatorIds: [actor.operatorId],
    });
    expect(await documentsOf(actor, waiting[0]!)).toEqual([
      ["invoice", "INV-1001", WEEK_RENT_CENTS],
    ]);

    const rest = await catchUpOperator(deps(WEDNESDAY_3RD), actor.operatorId, LONG_AGO);
    expect(rest).toEqual({ issued: 3, failedRentals: 0, isCutShort: false });
    const numbers = await Promise.all(
      waiting.map(async (rentalId) => (await documentsOf(actor, rentalId))[0]?.[1]),
    );
    expect(numbers).toEqual(["INV-1001", "INV-1002", "INV-1003", "INV-1004"]);
  });

  it("names the business as failed and unfinished when a rental fails and time then runs out", async () => {
    const business = await newBusiness("Failed And Cut Short Rentals Pty Ltd");
    const { actor } = business;
    const [stuck, fine, unreached] = await rentalsCharged(business, 3);
    let saves = 0;
    const firstSaveFails = storageDownWhen((saveNumber) => {
      saves = saveNumber;
      return saveNumber === 1;
    });

    const night = await forEachOperator([actor.operatorId], "Issuing documents", (operatorId) =>
      catchUpWork(deps(WEDNESDAY_3RD, firstSaveFails), operatorId, LONG_AGO, () => saves >= 2),
    );

    expect(night).toMatchObject({
      failedOperators: 1,
      unfinishedOperatorIds: [actor.operatorId],
    });
    expect(await documentsOf(actor, stuck!)).toEqual([]);
    expect(await documentsOf(actor, fine!)).toEqual([["invoice", "INV-1001", WEEK_RENT_CENTS]]);
    expect(await documentsOf(actor, unreached!)).toEqual([]);
  });

  it("counts a rental whose documents were issued but whose emailing step broke", async () => {
    const business = await newBusiness("Email Step Rentals Pty Ltd");
    const { actor } = business;
    const [rentalId] = await rentalsCharged(business, 1);
    await addCleaning(actor, rentalId!);
    sentEmails.length = 0;
    // Issuing reads the clock and sends nothing, so a clock that breaks once an email has gone breaks only the emailing.
    const emailingBreaks: BillingDependencies = {
      ...deps(WEDNESDAY_3RD),
      now: () => {
        if (sentEmails.length > 0) {
          throw new Error("The clock broke.");
        }
        return WEDNESDAY_3RD;
      },
    };

    const night = await catchUpOperator(emailingBreaks, actor.operatorId, LONG_AGO);
    const nextNight = await catchUpOperator(deps(WEDNESDAY_3RD), actor.operatorId, LONG_AGO);

    expect(night).toEqual({ issued: 2, failedRentals: 1, isCutShort: false });
    expect(await documentsOf(actor, rentalId!)).toEqual([
      ["invoice", "INV-1001", WEEK_RENT_CENTS],
      ["invoice", "INV-1002", CLEANING_CENTS],
    ]);
    expect(sentEmails).toHaveLength(1);
    // Nothing is left to issue, so the next run has nothing to do for it.
    expect(nextNight).toEqual({ issued: 0, failedRentals: 0, isCutShort: false });
  });

  describe("what the business is told after a change", () => {
    /** The answer the money actions give for a saved change, issuing through `billing`. */
    async function answerAfter(
      billing: BillingDependencies,
      actor: ActingUser,
      rentalId: string,
      result: LedgerChangeResult,
      saved: string,
      waiting: WaitingDocument,
    ): Promise<LedgerChangeAnswer> {
      if (result.status !== "saved") {
        throw new Error(`The change was refused: ${result.status}`);
      }
      return issueAndAnswer(billing, actor, rentalId, result, { saved, waiting });
    }

    const payCash = (actor: ActingUser, rentalId: string) =>
      recordPayment(web.db, actor, rentalId, {
        amountCents: 100_00,
        method: "cash",
        reference: null,
        occurredOn: "2030-04-03",
      });

    const reverse = (actor: ActingUser, rentalId: string, lineId: string) =>
      reverseLine(web.db, actor, { rentalId, lineId }, { note: "Not needed" }, "2030-04-03");

    it("says so when a charge's invoice, a payment's receipt or a reversal's credit note could not be made", async () => {
      const business = await newBusiness("Told So Rentals Pty Ltd");
      const { actor } = business;
      const [rentalId] = await rentalsCharged(business, 1);
      await issuePendingDocuments(deps(WEDNESDAY_3RD), actor, rentalId!);
      const rent = (await loadRentalLedger(web.db, actor.operatorId, rentalId!)).lines[0]!;
      const down = deps(
        WEDNESDAY_3RD,
        storageDownWhen(() => true),
      );

      const afterCharge = await answerAfter(
        down,
        actor,
        rentalId!,
        await addCleaning(actor, rentalId!),
        "Charge added.",
        "invoice",
      );
      const afterPayment = await answerAfter(
        down,
        actor,
        rentalId!,
        await payCash(actor, rentalId!),
        "Payment recorded.",
        "receipt",
      );
      // The week's rent is on INV-1001, so taking it back needs a credit note.
      const afterReversal = await answerAfter(
        down,
        actor,
        rentalId!,
        await reverse(actor, rentalId!, rent.id),
        "Reversed.",
        "paperwork",
      );

      expect(afterCharge).toEqual({
        text: `Charge added. Owing $470.00. Its invoice ${NOT_MADE}`,
        isWarning: true,
        isOwnDocumentMissing: true,
      });
      expect(afterPayment).toEqual({
        text: `Payment recorded. Owing $370.00. Its receipt ${NOT_MADE}`,
        isWarning: true,
        isOwnDocumentMissing: true,
      });
      expect(afterReversal).toEqual({
        text: `Reversed. Owing $20.00. Its paperwork ${NOT_MADE}`,
        isWarning: true,
        isOwnDocumentMissing: true,
      });

      // With the store back, the next change issues everything that waited and warns of nothing.
      const caughtUp = await answerAfter(
        deps(WEDNESDAY_3RD),
        actor,
        rentalId!,
        await payCash(actor, rentalId!),
        "Payment recorded.",
        "receipt",
      );
      expect(caughtUp).toMatchObject({ isWarning: false, isOwnDocumentMissing: false });
      expect(caughtUp.text).toBe(
        "Payment recorded. Tax invoice INV-1002 and Adjustment note INV-1003 and Receipt RCT-1 and Receipt RCT-2 issued. In credit $80.00.",
      );
    });

    it("says other paperwork is waiting when the change's own document was made, or it needs none", async () => {
      const business = await newBusiness("Other Paperwork Rentals Pty Ltd");
      const { actor } = business;
      const [rentalId] = await rentalsCharged(business, 1);
      await issuePendingDocuments(deps(WEDNESDAY_3RD), actor, rentalId!);
      // A payment whose receipt is still waiting: receipts come after invoices.
      await payCash(actor, rentalId!);
      const secondSaveFails = () =>
        deps(
          WEDNESDAY_3RD,
          storageDownWhen((saveNumber) => saveNumber === 2),
        );

      // The charge's own invoice is made; it is the receipt after it that fails.
      const charge = await addCleaning(actor, rentalId!);
      const afterCharge = await answerAfter(
        secondSaveFails(),
        actor,
        rentalId!,
        charge,
        "Charge added.",
        "invoice",
      );
      // A toll never invoiced and then taken back: neither line gets a document, ever.
      const down = deps(
        WEDNESDAY_3RD,
        storageDownWhen(() => true),
      );
      const toll = await addCleaning(actor, rentalId!);
      const tollId = toll.status === "saved" ? toll.lineId : "";
      await issuePendingDocumentsQuietly(down, actor, rentalId!);
      const afterReversal = await answerAfter(
        down,
        actor,
        rentalId!,
        await reverse(actor, rentalId!, tollId),
        "Reversed.",
        "paperwork",
      );

      expect(afterCharge).toEqual({
        text: `Charge added. Tax invoice INV-1002 issued. Owing $370.00. Other paperwork for this rental ${NOT_MADE}`,
        isWarning: true,
        isOwnDocumentMissing: false,
      });
      expect(afterReversal).toEqual({
        text: `Reversed. Owing $370.00. Other paperwork for this rental ${NOT_MADE}`,
        isWarning: true,
        isOwnDocumentMissing: false,
      });
    });
  });
});
