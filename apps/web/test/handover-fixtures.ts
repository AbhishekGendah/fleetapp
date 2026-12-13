import { drawnSignatureInput } from "@fleetapp/core";
import { SAMPLE_JPEG } from "@fleetapp/core/testing";
import type { TestConnection } from "@fleetapp/db/testing";
import type { EmailMessage } from "@fleetapp/email";
import { expect } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { recordBondReceived } from "../src/lib/bonds/bond-records";
import { issueDocument } from "../src/lib/contracts/issued-documents";
import { confirmUpload, type FileDependencies } from "../src/lib/files/stored-files";
import { checklistFingerprint } from "../src/lib/handover/checklist-fingerprint";
import { completeHandover } from "../src/lib/handover/complete-handover";
import {
  startChecklistPhotoUpload,
  type ChecklistPhotoTarget,
} from "../src/lib/handover/handover-photos";
import { loadHandover, loadReturn } from "../src/lib/handover/handover-queries";
import { saveHandoverDetails, startHandover } from "../src/lib/handover/handover-records";
import type { MemoryFileStorage } from "../src/lib/storage/memory-file-storage";
import { addRenterReadyToRent, bookTestRental, TEST_TIME_ZONE } from "./rental-fixtures";
import { recordingEmailSender } from "./renter-link-fixtures";

/** A real one-pixel PNG: a signature must be a picture of a sensible size (review G5-1). */
export const TEST_SIGNATURE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PHOTO_SIZES = { contentType: "image/jpeg", sizeBytes: 300_000 };
export const TEST_DETAILS = {
  fuelLevel: "full" as const,
  keysCount: 2,
  accessories: null,
  notes: null,
};
/** The test car's kilometres at its handover; it starts at 12,000. */
export const HANDOVER_KM = 12_500;

/** What the checklist tests share: one Operator, stand-in storage, a recording inbox. */
export function checklistKit(
  web: TestConnection,
  storage: MemoryFileStorage,
  sentEmails: EmailMessage[],
  actor: ActingUser,
) {
  const deps = (): FileDependencies & { storage: MemoryFileStorage } => ({
    database: web.db,
    storage,
    now: () => new Date(),
  });
  const handoverDeps = () => ({ ...deps(), emailSender: recordingEmailSender(sentEmails) });

  /** A booked rental for a Renter with everything on file, its contract signed and bond held. */
  async function readyRental(options: { isBondHeld?: boolean; isPaperworkOnFile?: boolean } = {}) {
    const renterId = await addRenterReadyToRent(web, deps(), actor);
    const booked = await bookTestRental(web, actor, renterId, "booked", options);
    await signAndHoldBond(booked.rentalId, options);
    return { ...booked, renterId };
  }

  /** The contract signed and, unless asked otherwise, the bond held. */
  async function signAndHoldBond(rentalId: string, options: { isBondHeld?: boolean } = {}) {
    await issueDocument(deps(), actor, {
      rentalId: rentalId,
      kind: "contract",
      templateVersionId: null,
      pdf: new TextEncoder().encode("%PDF-1.4 signed"),
    });
    if (options.isBondHeld !== false) {
      await recordBondReceived(web.db, actor, rentalId, {
        amountCents: 500_00,
        method: "cash",
        reference: null,
        occurredOn: "2026-10-30",
      });
    }
  }

  /** The phone starting to send a checklist photo: step one of `takePhoto`. */
  function startPhoto(inspectionId: string, target: ChecklistPhotoTarget) {
    return startChecklistPhotoUpload(
      deps(),
      actor,
      inspectionId,
      target,
      { photo: PHOTO_SIZES, thumbnail: { ...PHOTO_SIZES, sizeBytes: 30_000 } },
      TEST_TIME_ZONE,
    );
  }

  /** The phone starting to send the checklist's first listed photo again. */
  async function startListedPhoto(inspectionId: string) {
    const view =
      (await loadHandover(web.db, actor.operatorId, inspectionId)) ??
      (await loadReturn(web.db, actor.operatorId, inspectionId));
    return startPhoto(inspectionId, { photoName: view?.photoNames[0] ?? "" });
  }

  async function takePhoto(inspectionId: string, target: ChecklistPhotoTarget): Promise<string> {
    const start = await startPhoto(inspectionId, target);
    if (start.status !== "allowed") {
      throw new Error(`The photo was not allowed: ${start.status}`);
    }
    const [photoPermission, thumbnailPermission] = storage.permissions.slice(-2);
    storage.receive(photoPermission!.area, photoPermission!.key, SAMPLE_JPEG);
    storage.receive(thumbnailPermission!.area, thumbnailPermission!.key, SAMPLE_JPEG);
    expect(
      await confirmUpload(deps(), actor, start.thumbnail.fileId, ["vehicle_photo_thumbnail"]),
    ).toBe("confirmed");
    expect(await confirmUpload(deps(), actor, start.photo.fileId, ["vehicle_photo"])).toBe(
      "confirmed",
    );
    return start.photo.fileId;
  }

  /** Every photo on the checklist's list taken, and the details saved. */
  async function fillChecklist(inspectionId: string, odometerKm: number): Promise<void> {
    const view =
      (await loadHandover(web.db, actor.operatorId, inspectionId)) ??
      (await loadReturn(web.db, actor.operatorId, inspectionId));
    for (const photoName of view?.photoNames ?? []) {
      await takePhoto(inspectionId, { photoName });
    }
    await saveHandoverDetails(web.db, actor, inspectionId, { ...TEST_DETAILS, odometerKm });
  }

  /** A checklist with every photo taken and the details saved. */
  async function filledHandover(rentalId: string): Promise<string> {
    const started = await startHandover(web.db, actor, rentalId);
    const inspectionId = "inspectionId" in started ? started.inspectionId : "";
    await fillChecklist(inspectionId, HANDOVER_KM);
    return inspectionId;
  }

  /** The fingerprint the signing screen would show for a checklist as it stands. */
  async function shown(inspectionId: string): Promise<string> {
    const view =
      (await loadHandover(web.db, actor.operatorId, inspectionId)) ??
      (await loadReturn(web.db, actor.operatorId, inspectionId));
    return view ? checklistFingerprint(view) : "";
  }

  /**
   * A rental whose car went out at `handedOverAt`, the Renter accepting on the
   * phone. The handover charges the rent due by `now`: the real time unless a
   * test says what the clock read when the car went out.
   */
  async function rentalOut(handedOverAt: Date, now: () => Date = () => new Date()) {
    const booked = await readyRental();
    const inspectionId = await filledHandover(booked.rentalId);
    const result = await completeHandover(
      { ...handoverDeps(), now },
      actor,
      inspectionId,
      {
        shownFingerprint: await shown(inspectionId),
        signature: drawnSignatureInput(TEST_SIGNATURE),
        bondOverrideReason: null,
        directDebitOverrideReason: null,
        insuranceOverrideReason: null,
        regoOverrideReason: null,
      },
      { timeZone: TEST_TIME_ZONE, now: handedOverAt },
    );
    expect(result.status).toBe("completed");
    return booked;
  }

  return {
    deps,
    handoverDeps,
    readyRental,
    signAndHoldBond,
    takePhoto,
    startListedPhoto,
    fillChecklist,
    filledHandover,
    rentalOut,
    shown,
  };
}
