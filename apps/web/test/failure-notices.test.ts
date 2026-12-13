import {
  DEBIT_CANCELLED_CODE,
  FAILURE_NOTICE_WORDING_VERSION,
  type NoticeReader,
} from "@fleetapp/core";
import {
  activityLog,
  debitFailureNotices,
  debitItems,
  mandateEndNotices,
  operators,
  paymentMandates,
  payments,
  renterLinks,
  users,
} from "@fleetapp/db/schema";
import { connectAs, type TestConnection } from "@fleetapp/db/testing";
import { withTenant } from "@fleetapp/db/tenant-context";
import type { EmailMessage, EmailSender } from "@fleetapp/email";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import type { ActingUser } from "../src/lib/acting-user";
import { setDebitsPaused } from "../src/lib/debits/debit-pause";
import { debitsForOperator } from "../src/lib/debits/debit-run";
import { recordPayment } from "../src/lib/ledger/ledger-records";
import { loadRenterTold } from "../src/lib/notices/renter-told";
import type { NoticeDependencies } from "../src/lib/notices/notice-business";
import { runFailureNotices, sendNoticesForOperator } from "../src/lib/notices/send-failure-notices";
import { handlePaymentEvent, type PaymentDependencies } from "../src/lib/payments/payment-accounts";
import { applyMandateStatus } from "../src/lib/payments/renter-payment-records";
import {
  createStandInPayments,
  type SignedEvent,
  type StandInPayments,
} from "../src/lib/payments/stand-in-provider";
import { emptyRenterForm, parseRenterForm } from "../src/lib/renters/renter-input";
import { createRenter } from "../src/lib/renters/renter-records";
import { openLink } from "../src/lib/renter-links/link-visits";
import { seedOperatorWithUser } from "./car-fixtures";
import { debitTestKit } from "./debit-fixtures";
import { PAYMENTS_APP_URL, PAYMENTS_WEBHOOK_SECRET, paymentsTestKit } from "./payment-fixtures";
import { recordingEmailSender } from "./renter-link-fixtures";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Perth is eight hours ahead of UTC all year. */
const PERTH_OFFSET_HOURS = 8;
const HOURS_PER_DAY = 24;
const RENTER_SUBJECT_START = "About your payment to";
const ACCOUNT_CLOSED = "account_closed";
const OVER_LIMIT = "charge_exceeds_source_limit";

/** The next time it is `hour` o'clock in Perth, at least an hour from now: after anything a test records. */
function nextPerth(hour: number): Date {
  const utcHour = (hour - PERTH_OFFSET_HOURS + HOURS_PER_DAY) % HOURS_PER_DAY;
  const next = new Date(Date.now() + HOUR_MS);
  next.setUTCMinutes(0, 0, 0);
  while (next.getUTCHours() !== utcHour) {
    next.setTime(next.getTime() + HOUR_MS);
  }
  return next;
}

/**
 * Telling people of a payment not paid (docs/plans/phase-4-slice-6.md,
 * step 6b), against Stripe's stand-in and a recording email sender: a
 * notice is written with the failure, once; the Renter and the business
 * are each emailed once; a Renter only in the day, within the limits, and
 * never with anything private; and one business's failure can never reach
 * another's Renter.
 */
describe("telling people of a payment not paid", () => {
  let admin: TestConnection;
  let web: TestConnection;
  let superuser: TestConnection;
  let stripe: StandInPayments;
  let businessCount = 0;
  let renterCount = 0;
  const kit = paymentsTestKit(() => ({ web, stripe }));
  const debitKit = debitTestKit(() => ({ web, superuser }));

  const paymentDeps = (now: Date): PaymentDependencies => ({
    database: web.db,
    payments: stripe,
    now: () => now,
  });
  const deliver = (event: SignedEvent, now = new Date()) =>
    handlePaymentEvent(paymentDeps(now), event.payload, event.signature);

  /** What sending needs, with every email kept in `sent`. */
  function noticeDeps(
    now: Date,
    sent: EmailMessage[],
    emailSender: EmailSender = recordingEmailSender(sent),
  ): NoticeDependencies {
    return {
      database: web.db,
      payments: stripe,
      canHearRenterPayments: true,
      appUrl: PAYMENTS_APP_URL,
      now: () => now,
      emailSender,
    };
  }

  /** One run of the send job for a business; the emails it sent. */
  async function sendAt(now: Date, owner: ActingUser): Promise<EmailMessage[]> {
    const sent: EmailMessage[] = [];
    await sendNoticesForOperator(noticeDeps(now, sent), owner.operatorId);
    return sent;
  }

  /** A new business taking payments by Stripe, with nothing waiting. */
  async function newBusiness(): Promise<ActingUser & { name: string; userEmail: string }> {
    businessCount += 1;
    const name = `Notice Test ${businessCount} Pty Ltd`;
    const owner = await seedOperatorWithUser(admin, name);
    await kit.connectStripe(owner);
    const [user] = await superuser.db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, owner.userId));
    return { ...owner, name, userEmail: user!.email };
  }

  async function newRenter(owner: ActingUser, email: string | null = null): Promise<string> {
    renterCount += 1;
    const parsed = parseRenterForm(
      {
        ...emptyRenterForm(),
        fullName: `Riley Renter ${renterCount}`,
        phone: "0412345678",
        ...(email ? { email } : {}),
      },
      "2026-10-30",
    );
    return createRenter(web.db, owner, parsed.data!);
  }

  const emailOf = (label: string) => `${label}.${Date.now()}.${renterCount}@example.test`;

  /** A rental out whose week's debit is on its way at the bank, for a Renter with this email. */
  async function debitOnItsWay(owner: ActingUser, email: string | null, renterId?: string) {
    const ofRenter = renterId ?? (await newRenter(owner, email));
    if (!renterId) {
      await debitKit.addDirectDebit(owner, ofRenter);
    }
    const { rentalId } = await debitKit.rentalOut(owner, { renterId: ofRenter });
    await debitsForOperator(paymentDeps(new Date()), owner.operatorId);
    const [debit] = await withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(payments)
        .where(and(eq(payments.operatorId, owner.operatorId), eq(payments.rentalId, rentalId))),
    );
    return { rentalId, renterId: ofRenter, debit: debit! };
  }

  /** A rental out whose week's debit the bank did not pay. */
  async function failedDebit(owner: ActingUser, email: string | null, failureCode?: string) {
    const made = await debitOnItsWay(owner, email);
    await deliver(stripe.settleDebit(made.debit.stripePaymentIntentId!, false, { failureCode }));
    return made;
  }

  async function failureNoticesOf(owner: ActingUser, rentalId: string) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(debitFailureNotices)
        .where(
          and(
            eq(debitFailureNotices.operatorId, owner.operatorId),
            eq(debitFailureNotices.rentalId, rentalId),
          ),
        )
        .orderBy(asc(debitFailureNotices.reader)),
    );
  }

  async function mandateNoticesOf(owner: ActingUser, renterId: string) {
    return withTenant(web.db, owner.operatorId, (tx) =>
      tx
        .select()
        .from(mandateEndNotices)
        .where(
          and(
            eq(mandateEndNotices.operatorId, owner.operatorId),
            eq(mandateEndNotices.renterId, renterId),
          ),
        )
        .orderBy(asc(mandateEndNotices.reader)),
    );
  }

  const statesOf = (notices: readonly { reader: NoticeReader; state: string }[]) =>
    Object.fromEntries(notices.map((notice) => [notice.reader, notice.state]));

  /** The Renter's bank (or the Renter) ends their working direct debit, as Stripe's news records it. */
  async function endDirectDebit(owner: ActingUser, renterId: string, now = new Date()) {
    await withTenant(web.db, owner.operatorId, async (tx) => {
      const [mandate] = await tx
        .select({ stripeMandateId: paymentMandates.stripeMandateId })
        .from(paymentMandates)
        .where(
          and(
            eq(paymentMandates.operatorId, owner.operatorId),
            eq(paymentMandates.renterId, renterId),
            eq(paymentMandates.status, "active"),
          ),
        );
      await applyMandateStatus(
        tx,
        owner.operatorId,
        { mandateId: mandate!.stripeMandateId, stripeStatus: "inactive" },
        now,
      );
    });
  }

  /**
   * Emails the rental's Renter had about earlier failures, as time passing
   * would leave them: written on the superuser's connection with the rules
   * skipped, since a notice can only be made waiting.
   */
  async function emailedBefore(owner: ActingUser, rentalId: string, sentAts: readonly Date[]) {
    await superuser.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const sentAt of sentAts) {
        await tx.execute(sql`
          insert into debit_failure_notices (operator_id, rental_id, payment_id, reader, state, tries,
            last_tried_at, sent_at, wording_version, created_at, updated_at)
          values (${owner.operatorId}, ${rentalId}, gen_random_uuid(), 'renter', 'sent', 1,
            ${sentAt.toISOString()}::timestamptz, ${sentAt.toISOString()}::timestamptz, 1,
            ${sentAt.toISOString()}::timestamptz, ${sentAt.toISOString()}::timestamptz)`);
      }
    });
  }

  /** Runs with the console's error log kept, for a run that is meant to log one. */
  async function loggingErrors<Result>(
    work: () => Promise<Result>,
  ): Promise<{ result: Result; logged: string }> {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = await work();
      return { result, logged: JSON.stringify(spy.mock.calls) };
    } finally {
      spy.mockRestore();
    }
  }

  const failingSender: EmailSender = {
    send: () => Promise.reject(new Error("The email service is down for riley@example.test")),
  };

  beforeAll(async () => {
    admin = connectAs(inject("adminAppRoleUrl"));
    web = connectAs(inject("webAppRoleUrl"));
    superuser = connectAs(inject("superuserUrl"));
    stripe = createStandInPayments(PAYMENTS_WEBHOOK_SECRET);
  });

  afterAll(async () => {
    await Promise.all([admin.close(), web.close(), superuser.close()]);
  });

  describe("a notice is written with the failure, once", () => {
    it("writes one for the business and one for the Renter when the Renter's bank did not pay", async () => {
      const owner = await newBusiness();
      const made = await debitOnItsWay(owner, emailOf("once"));
      const bounce = stripe.settleDebit(made.debit.stripePaymentIntentId!, false);
      await deliver(bounce);
      // Stripe's message again, and its news read again: nothing is added.
      await deliver(bounce);
      await deliver(stripe.settleDebit(made.debit.stripePaymentIntentId!, false));

      const notices = await failureNoticesOf(owner, made.rentalId);
      expect(notices.map((notice) => notice.reader)).toEqual(["business", "renter"]);
      for (const notice of notices) {
        expect(notice).toMatchObject({
          paymentId: made.debit.id,
          state: "waiting",
          tries: 0,
          sentAt: null,
          wordingVersion: null,
        });
      }
    });

    it("writes one for the business alone when the failure was not the Renter's bank's", async () => {
      const owner = await newBusiness();
      for (const failureCode of [OVER_LIMIT, "recipient_deceased", "a_code_stripe_adds_later"]) {
        const { rentalId } = await failedDebit(owner, emailOf("business-only"), failureCode);
        expect(statesOf(await failureNoticesOf(owner, rentalId))).toEqual({ business: "waiting" });
      }
    });

    it("fails a debit cancelled in the business's Stripe account at once, with its own reason, for the business alone", async () => {
      const owner = await newBusiness();
      const made = await debitOnItsWay(owner, emailOf("cancelled"));
      const cancelledAt = new Date(Date.now() - 60_000);

      await deliver(
        stripe.cancelDebit(made.debit.stripePaymentIntentId!, { occurredAt: cancelledAt }),
      );

      const [debit] = await withTenant(web.db, owner.operatorId, (tx) =>
        tx.select().from(payments).where(eq(payments.id, made.debit.id)),
      );
      expect(debit).toMatchObject({
        status: "failed",
        failureCode: DEBIT_CANCELLED_CODE,
        // Nobody's bank reported anything: never read as the Renter's bank refusing it.
        failureSource: null,
        stripeOutcomeAt: cancelledAt,
      });
      expect(statesOf(await failureNoticesOf(owner, made.rentalId))).toEqual({
        business: "waiting",
      });
    });

    it("logs each notice as the system's, with no address or wording", async () => {
      const owner = await newBusiness();
      const email = emailOf("logged");
      const { rentalId, debit } = await failedDebit(owner, email);
      await sendAt(nextPerth(12), owner);

      const notices = await failureNoticesOf(owner, rentalId);
      const logged = await withTenant(web.db, owner.operatorId, (tx) =>
        tx
          .select({
            actorType: activityLog.actorType,
            action: activityLog.action,
            valuesAfter: activityLog.valuesAfter,
          })
          .from(activityLog)
          .where(
            and(
              eq(activityLog.operatorId, owner.operatorId),
              inArray(
                activityLog.entityId,
                notices.map((notice) => notice.id),
              ),
            ),
          )
          .orderBy(asc(activityLog.occurredAt)),
      );
      expect(logged.map((entry) => entry.actorType)).toEqual(Array(4).fill("system"));
      expect(logged.map((entry) => entry.action).sort()).toEqual([
        "created",
        "created",
        "sent",
        "sent",
      ]);
      expect(logged.filter((entry) => entry.action === "created")[0]?.valuesAfter).toMatchObject({
        paymentId: debit.id,
        rentalId,
      });
      const everything = JSON.stringify(logged);
      expect(everything).not.toContain(email);
      expect(everything).not.toContain("Riley");
      expect(everything).not.toContain("not paid by your bank");
    });
  });

  describe("the emails", () => {
    it("emails the Renter and the business once each, and never again", async () => {
      const owner = await newBusiness();
      const email = emailOf("both");
      const { rentalId } = await failedDebit(owner, email);
      const noon = nextPerth(12);

      const sent = await sendAt(noon, owner);

      expect(sent.map((message) => message.to)).toEqual([email, owner.userEmail]);
      const [toRenter, toBusiness] = sent;
      expect(toRenter!.subject).toBe(`${RENTER_SUBJECT_START} ${owner.name}`);
      expect(toRenter!.text).toContain("A direct debit of $350.00");
      expect(toRenter!.text).toContain("was not paid by your bank");
      expect(toRenter!.text).toContain("It was for: Rent ");
      expect(toRenter!.text).toContain("We will not try this debit again automatically.");
      expect(toBusiness!.subject).toBe("Direct debit not paid");
      expect(toBusiness!.text).toContain("Direct debit of $350.00 not paid");
      expect(toBusiness!.text).toContain("Riley Renter");
      expect(toBusiness!.text).toContain("The Renter's bank did not pay it");
      expect(toBusiness!.text).toContain("No automatic second try");
      expect(toBusiness!.text).toContain("The Renter was emailed on");
      expect(toBusiness!.text).toContain(`${PAYMENTS_APP_URL}/rentals/${rentalId}?tab=money`);

      const notices = await failureNoticesOf(owner, rentalId);
      expect(statesOf(notices)).toEqual({ business: "sent", renter: "sent" });
      for (const notice of notices) {
        expect(notice).toMatchObject({
          tries: 1,
          sentAt: noon,
          wordingVersion: FAILURE_NOTICE_WORDING_VERSION,
        });
      }
      expect(await sendAt(new Date(noon.getTime() + HOUR_MS), owner)).toEqual([]);
      expect(await sendAt(new Date(noon.getTime() + DAY_MS), owner)).toEqual([]);
    });

    it("tells the Renter only facts about this payment: no reason, total, fee or the word overdue", async () => {
      const owner = await newBusiness();
      const { debit } = await failedDebit(owner, emailOf("facts"));

      const [toRenter] = await sendAt(nextPerth(12), owner);

      const said = `${toRenter!.subject}\n${toRenter!.text}\n${toRenter!.html}`.toLowerCase();
      for (const never of [
        "overdue",
        "refer_to_customer",
        "not enough money",
        "stopped it",
        "late fee",
        "total",
        "owing",
        "balance",
        debit.stripePaymentIntentId!.toLowerCase(),
      ]) {
        expect(said).not.toContain(never);
      }
      // The subject shows on a locked phone: no amount there either.
      expect(toRenter!.subject).not.toContain("$");
    });

    it("sends the business's email to the address in Business details when there is one", async () => {
      const owner = await newBusiness();
      const ownEmail = emailOf("accounts");
      await superuser.db
        .update(operators)
        .set({ email: ownEmail })
        .where(eq(operators.id, owner.operatorId));
      await failedDebit(owner, emailOf("replying"));

      const [toRenter, toBusiness] = await sendAt(nextPerth(12), owner);

      expect(toBusiness!.to).toBe(ownEmail);
      // The Renter's reply goes to the business, which is also how to reach it.
      expect(toRenter!.replyTo).toBe(ownEmail);
      expect(toRenter!.text).toContain(`at ${ownEmail}`);
    });

    it("keeps a reason about the account holder out of the business's email", async () => {
      const owner = await newBusiness();
      await failedDebit(owner, emailOf("unclear"), "recipient_deceased");

      const sent = await sendAt(nextPerth(12), owner);

      expect(sent.map((message) => message.to)).toEqual([owner.userEmail]);
      expect(sent[0]!.text).toContain("The reason is on the rental's page");
      expect(sent[0]!.text).not.toContain("died");
      expect(sent[0]!.text).toContain("The Renter is not emailed about this one");
    });

    it("lists several failures in one email to the business, with no Renter named in the subject", async () => {
      const owner = await newBusiness();
      await failedDebit(owner, emailOf("first"));
      await failedDebit(owner, emailOf("second"), OVER_LIMIT);

      const sent = await sendAt(nextPerth(12), owner);

      const toBusiness = sent.filter((message) => message.to === owner.userEmail);
      expect(toBusiness).toHaveLength(1);
      expect(toBusiness[0]!.subject).toBe("2 payment problems to look at");
      expect(toBusiness[0]!.text).toContain("Over your Stripe direct-debit limit for the week");
      // One Renter's bank did not pay; the other's debit never reached a bank, so only one is emailed.
      expect(
        sent.filter((message) => message.subject.startsWith(RENTER_SUBJECT_START)),
      ).toHaveLength(1);
    });
  });

  describe("what the rental's page says the Renter was told", () => {
    it("follows the Renter's notice, gives their phone, and is read by their own business only", async () => {
      const owner = await newBusiness();
      const other = await newBusiness();
      const { rentalId, renterId, debit } = await failedDebit(owner, emailOf("told"));
      const rental = { id: rentalId, renterId };

      const before = await loadRenterTold(web.db, owner.operatorId, rental);
      expect(before.byPayment.get(debit.id)).toEqual({ state: "waiting", sentAt: null });
      expect(before.directDebitEnd).toBeNull();
      expect(before.phone).toBe("0412 345 678");

      const sentAt = nextPerth(12);
      await sendAt(sentAt, owner);
      const after = await loadRenterTold(web.db, owner.operatorId, rental);
      expect(after.byPayment.get(debit.id)).toEqual({ state: "sent", sentAt });

      const seenByOther = await loadRenterTold(web.db, other.operatorId, rental);
      expect(seenByOther).toEqual({ byPayment: new Map(), directDebitEnd: null, phone: null });
    });

    it("has nothing for a failure the Renter is not told of, and the latest end of their direct debit", async () => {
      const owner = await newBusiness();
      const { rentalId, renterId, debit } = await failedDebit(
        owner,
        emailOf("not-told"),
        OVER_LIMIT,
      );
      await endDirectDebit(owner, renterId);

      const told = await loadRenterTold(web.db, owner.operatorId, { id: rentalId, renterId });

      expect(told.byPayment.has(debit.id)).toBe(false);
      expect(told.directDebitEnd).toEqual({ state: "waiting", sentAt: null });
    });
  });

  describe("when a Renter is emailed", () => {
    it("waits for the day to email a Renter, and tells the business at once", async () => {
      const owner = await newBusiness();
      const email = emailOf("night");
      const { rentalId } = await failedDebit(owner, email);
      const night = nextPerth(23);

      const atNight = await sendAt(night, owner);

      expect(atNight.map((message) => message.to)).toEqual([owner.userEmail]);
      expect(atNight[0]!.text).toContain("The Renter will be emailed (between 7:30am and 9pm)");
      expect(statesOf(await failureNoticesOf(owner, rentalId))).toEqual({
        business: "sent",
        renter: "waiting",
      });

      // 6:30am is still too early; 9:30am is not.
      const early = new Date(night.getTime() + 7.5 * HOUR_MS);
      expect(await sendAt(early, owner)).toEqual([]);
      const morning = new Date(night.getTime() + 10.5 * HOUR_MS);
      expect((await sendAt(morning, owner)).map((message) => message.to)).toEqual([email]);
    });

    it("holds the fourth email in a week, and says so to the business", async () => {
      const owner = await newBusiness();
      const { rentalId } = await failedDebit(owner, emailOf("week"));
      const noon = nextPerth(12);
      await emailedBefore(
        owner,
        rentalId,
        [1, 3, 6].map((days) => new Date(noon.getTime() - days * DAY_MS)),
      );

      const sent = await sendAt(noon, owner);

      expect(sent.map((message) => message.to)).toEqual([owner.userEmail]);
      expect(sent[0]!.text).toContain("Email to the Renter held: three already sent this week");
      const notices = (await failureNoticesOf(owner, rentalId)).filter(
        (notice) => notice.state !== "sent",
      );
      expect(statesOf(notices)).toEqual({ renter: "held_week" });
      // Held for good: it does not go once the week has passed.
      expect(await sendAt(new Date(noon.getTime() + 8 * DAY_MS), owner)).toEqual([]);
    });

    it("sends the third email in a week, and holds the eleventh in 30 days", async () => {
      const owner = await newBusiness();
      const third = await failedDebit(owner, emailOf("third"));
      const eleventh = await failedDebit(owner, emailOf("eleventh"));
      const noon = nextPerth(12);
      const daysAgo = (days: number) => new Date(noon.getTime() - days * DAY_MS);
      await emailedBefore(owner, third.rentalId, [2, 5, 8, 9].map(daysAgo));
      await emailedBefore(
        owner,
        eleventh.rentalId,
        [2, 5, 8, 10, 12, 14, 16, 18, 20, 29].map(daysAgo),
      );

      await sendAt(noon, owner);

      const stillOf = async (rentalId: string) =>
        (await failureNoticesOf(owner, rentalId)).find(
          (notice) => notice.reader === "renter" && notice.sentAt?.getTime() === noon.getTime(),
        )?.state;
      expect(await stillOf(third.rentalId)).toBe("sent");
      const heldOf = (await failureNoticesOf(owner, eleventh.rentalId)).filter(
        (notice) => notice.state === "held_month",
      );
      expect(heldOf.map((notice) => notice.reader)).toEqual(["renter"]);
    });

    it("does not email a Renter whose debits the business has paused", async () => {
      const owner = await newBusiness();
      const { rentalId } = await failedDebit(owner, emailOf("paused"));
      await setDebitsPaused(web.db, owner, rentalId, { reason: "Payment arrangement" });

      const sent = await sendAt(nextPerth(12), owner);

      expect(sent.map((message) => message.to)).toEqual([owner.userEmail]);
      expect(sent[0]!.text).toContain("The Renter was not emailed: debits are paused");
      expect(statesOf(await failureNoticesOf(owner, rentalId))).toEqual({
        business: "sent",
        renter: "held_paused",
      });
    });

    it("says so when the Renter has no email address", async () => {
      const owner = await newBusiness();
      const { rentalId } = await failedDebit(owner, null);

      const sent = await sendAt(nextPerth(12), owner);

      expect(sent.map((message) => message.to)).toEqual([owner.userEmail]);
      expect(sent[0]!.text).toContain("The Renter has no email address. Call them");
      expect(statesOf(await failureNoticesOf(owner, rentalId))).toEqual({
        business: "sent",
        renter: "no_address",
      });
    });

    it("does not email a Renter who paid another way before the email could go", async () => {
      const owner = await newBusiness();
      const { rentalId, debit } = await failedDebit(owner, emailOf("paid"));
      const [part] = await withTenant(web.db, owner.operatorId, (tx) =>
        tx
          .select({ ledgerLineId: debitItems.ledgerLineId })
          .from(debitItems)
          .where(
            and(eq(debitItems.operatorId, owner.operatorId), eq(debitItems.paymentId, debit.id)),
          ),
      );
      // Paid by transfer for the very week the debit was for.
      const paid = await recordPayment(web.db, owner, rentalId, {
        amountCents: 350_00,
        method: "bank_transfer",
        reference: "PAID",
        occurredOn: new Date().toISOString().slice(0, 10),
        namedLineIds: [part!.ledgerLineId],
      });
      expect(paid.status).toBe("saved");

      const sent = await sendAt(nextPerth(12), owner);

      // The business still hears that the debit failed; the Renter has nothing left to be told.
      expect(sent.map((message) => message.to)).toEqual([owner.userEmail]);
      expect(sent[0]!.text).toContain("The Renter was not emailed: it was paid or put right first");
      expect(statesOf(await failureNoticesOf(owner, rentalId))).toEqual({
        business: "sent",
        renter: "withdrawn",
      });
    });

    it("emails a business Renter's contact, never its driver", async () => {
      const owner = await newBusiness();
      const contactEmail = emailOf("contact");
      const driverEmail = emailOf("driver");
      const driverId = await newRenter(owner, driverEmail);
      const made = await debitOnItsWay(owner, emailOf("before-business"));
      // The Renter as a business with a contact, and its driver named on the rental, as the
      // business Renter screens leave them (a business's handover is proven in its own tests).
      await superuser.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`update renters set kind = 'organisation',
          full_name = 'Acme Rides Pty Ltd', contact_name = 'Dana Wells', email = ${contactEmail}
          where id = ${made.renterId}`);
        await tx.execute(
          sql`update rentals set driver_id = ${driverId} where id = ${made.rentalId}`,
        );
      });
      await deliver(stripe.settleDebit(made.debit.stripePaymentIntentId!, false));

      const sent = await sendAt(nextPerth(12), owner);

      expect(sent.map((message) => message.to)).toEqual([contactEmail, owner.userEmail]);
      expect(sent[0]!.text).toContain("Hi Dana Wells,");
      expect(JSON.stringify(sent)).not.toContain(driverEmail);
    });
  });

  describe("sending that fails", () => {
    it("tries again at the next run, and never logs an address", async () => {
      const owner = await newBusiness();
      const email = emailOf("retry");
      const { rentalId } = await failedDebit(owner, email);
      const noon = nextPerth(12);

      const { logged } = await loggingErrors(() =>
        expect(
          sendNoticesForOperator(noticeDeps(noon, [], failingSender), owner.operatorId),
        ).rejects.toThrow("2 emails about payments not paid could not be sent"),
      );

      expect(logged).not.toContain(email);
      expect(logged).not.toContain("riley@example.test");
      for (const notice of await failureNoticesOf(owner, rentalId)) {
        expect(notice).toMatchObject({ state: "waiting", tries: 1, lastTriedAt: noon });
      }
      // A run minutes later leaves them to the run that claimed them; the next one sends.
      expect(await sendAt(new Date(noon.getTime() + 5 * MINUTE_MS), owner)).toEqual([]);
      const later = await sendAt(new Date(noon.getTime() + 3 * HOUR_MS), owner);
      expect(later.map((message) => message.to)).toEqual([email, owner.userEmail]);
      for (const notice of await failureNoticesOf(owner, rentalId)) {
        expect(notice).toMatchObject({ state: "sent", tries: 2 });
      }
    });

    it("gives up after three days, and the row says so", async () => {
      const owner = await newBusiness();
      const { rentalId } = await failedDebit(owner, emailOf("gave-up"));
      const noon = nextPerth(12);
      await loggingErrors(() =>
        sendNoticesForOperator(noticeDeps(noon, [], failingSender), owner.operatorId).catch(
          () => undefined,
        ),
      );

      const sent = await sendAt(new Date(noon.getTime() + 3 * DAY_MS + HOUR_MS), owner);

      expect(sent).toEqual([]);
      expect(statesOf(await failureNoticesOf(owner, rentalId))).toEqual({
        business: "gave_up",
        renter: "gave_up",
      });
    });
  });

  describe("a direct debit that ended", () => {
    it("tells the Renter, with a new payments link, and the business, once the news has settled", async () => {
      const owner = await newBusiness();
      const email = emailOf("ended");
      const { rentalId, renterId } = await debitOnItsWay(owner, email);
      const endedAt = nextPerth(12);
      await endDirectDebit(owner, renterId, endedAt);
      // Stripe's news again changes nothing: the direct debit is already ended.
      await endDirectDebit(owner, renterId, endedAt).catch(() => undefined);

      expect(statesOf(await mandateNoticesOf(owner, renterId))).toEqual({
        business: "waiting",
        renter: "waiting",
      });
      // A failed debit's own notice may still be on its way: nothing goes for 15 minutes.
      expect(await sendAt(new Date(endedAt.getTime() + 10 * MINUTE_MS), owner)).toEqual([]);

      const sent = await sendAt(new Date(endedAt.getTime() + HOUR_MS), owner);

      expect(sent.map((message) => message.to)).toEqual([email, owner.userEmail]);
      const [toRenter, toBusiness] = sent;
      expect(toRenter!.subject).toBe(`About your direct debit to ${owner.name}`);
      expect(toRenter!.text).toContain("has ended");
      expect(toRenter!.text).not.toContain("was not paid by your bank");
      expect(toBusiness!.subject).toBe("Direct debit ended");
      expect(toBusiness!.text).toContain("Ask the Renter for a new direct debit");

      // The link in the email is the rental's own payments link, made by the system.
      const token = /\/r\/([\w-]+)/.exec(toRenter!.text)?.[1];
      const visit = await openLink(web.db, token!);
      expect(visit).toMatchObject({ purpose: "set_up_payments", rentalId, renterId });
      const [link] = await withTenant(web.db, owner.operatorId, (tx) =>
        tx
          .select({ id: renterLinks.id, tokenHash: renterLinks.tokenHash })
          .from(renterLinks)
          .where(
            and(eq(renterLinks.operatorId, owner.operatorId), eq(renterLinks.rentalId, rentalId)),
          ),
      );
      expect(link!.tokenHash).not.toContain(token);
      const [logged] = await withTenant(web.db, owner.operatorId, (tx) =>
        tx
          .select({ actorType: activityLog.actorType, action: activityLog.action })
          .from(activityLog)
          .where(
            and(eq(activityLog.operatorId, owner.operatorId), eq(activityLog.entityId, link!.id)),
          ),
      );
      expect(logged).toEqual({ actorType: "system", action: "sent" });
    });

    it("is one email with the failed debit that ended it, whichever news came first", async () => {
      const owner = await newBusiness();
      const first = await debitOnItsWay(owner, emailOf("ended-first"));
      const second = await debitOnItsWay(owner, emailOf("failed-first"));
      await endDirectDebit(owner, first.renterId);
      await deliver(
        stripe.settleDebit(first.debit.stripePaymentIntentId!, false, {
          failureCode: ACCOUNT_CLOSED,
        }),
      );
      await deliver(
        stripe.settleDebit(second.debit.stripePaymentIntentId!, false, {
          failureCode: ACCOUNT_CLOSED,
        }),
      );
      await endDirectDebit(owner, second.renterId);

      const sent = await sendAt(nextPerth(12), owner);

      // One to each Renter and one to the business listing the two failed debits: no "ended" twice.
      expect(sent).toHaveLength(3);
      const toRenters = sent.filter((message) => message.subject.startsWith(RENTER_SUBJECT_START));
      expect(toRenters).toHaveLength(2);
      for (const toRenter of toRenters) {
        expect(toRenter.text).toContain("was not paid by your bank");
        expect(toRenter.text).toContain("has ended");
        expect(toRenter.text).toMatch(/\/r\/[\w-]+/);
      }
      expect(sent[2]!.subject).toBe("2 payment problems to look at");
      expect(sent[2]!.text).not.toContain("Direct debit ended");
      for (const renterId of [first.renterId, second.renterId]) {
        expect(statesOf(await mandateNoticesOf(owner, renterId))).toEqual({
          business: "covered",
          renter: "covered",
        });
      }
    });

    it("tells nobody when the Renter has no rental out", async () => {
      const owner = await newBusiness();
      const renterId = await newRenter(owner, emailOf("no-rental"));
      await debitKit.addDirectDebit(owner, renterId);

      await endDirectDebit(owner, renterId);

      expect(await mandateNoticesOf(owner, renterId)).toEqual([]);
    });

    it("tells nobody once a new direct debit is in place", async () => {
      const owner = await newBusiness();
      const { renterId } = await debitOnItsWay(owner, emailOf("replaced"));
      const endedAt = nextPerth(12);
      await endDirectDebit(owner, renterId, endedAt);
      // The Renter sets up a new one (their Stripe customer is already there).
      await superuser.db.execute(sql`
        insert into payment_mandates (operator_id, renter_id, method, status,
          stripe_setup_intent_id, stripe_payment_method_id, stripe_mandate_id, set_up_at, activated_at)
        values (${owner.operatorId}, ${renterId}, 'becs_debit', 'active',
          'seti_new' || md5(random()::text), 'pm_new' || md5(random()::text),
          'mandate_new' || md5(random()::text), now(), now())`);

      expect(await sendAt(new Date(endedAt.getTime() + HOUR_MS), owner)).toEqual([]);
      expect(statesOf(await mandateNoticesOf(owner, renterId))).toEqual({
        business: "withdrawn",
        renter: "withdrawn",
      });
    });
  });

  describe("a bond payment by bank debit that was not paid", () => {
    it("tells the Renter, with their payments link, and the business", async () => {
      const owner = await newBusiness();
      const sentByOwner: EmailMessage[] = [];
      const bondKit = paymentsTestKit(() => ({ web, stripe }), sentByOwner);
      const rental = await bondKit.bookedRental(owner);
      const visit = await bondKit.openedPaymentsLink(owner, rental.rentalId);
      const sessionId = await bondKit.visitStripe(visit, "bond");
      await deliver(stripe.finishCheckout(sessionId, "becs_debit"));
      const bounce = stripe.settlePayment(sessionId, false);
      await deliver(bounce);
      await deliver(bounce);

      expect(statesOf(await failureNoticesOf(owner, rental.rentalId))).toEqual({
        business: "waiting",
        renter: "waiting",
      });

      const sent = await sendAt(nextPerth(12), owner);

      expect(sent.map((message) => message.to)).toEqual([
        "pat.payer@example.test",
        owner.userEmail,
      ]);
      expect(sent[0]!.text).toContain("A bond payment of");
      expect(sent[0]!.text).toContain("You can pay the bond again on your payments page.");
      expect(sent[0]!.text).toMatch(/\/r\/[\w-]+/);
      expect(sent[0]!.text).not.toContain("We will not try");
      expect(sent[1]!.subject).toBe("Bond payment not paid");
      expect(sent[1]!.text).toContain("No second try");
    });
  });

  describe("one business at a time", () => {
    it("never emails another business's Renter, and reads only its own notices", async () => {
      const first = await newBusiness();
      const second = await newBusiness();
      const firstEmail = emailOf("first-business");
      const secondEmail = emailOf("second-business");
      const ofFirst = await failedDebit(first, firstEmail);
      const ofSecond = await failedDebit(second, secondEmail);

      // The second business cannot see the first's notices, even asking for them by name.
      const seen = await withTenant(web.db, second.operatorId, (tx) =>
        tx
          .select({ id: debitFailureNotices.id })
          .from(debitFailureNotices)
          .where(eq(debitFailureNotices.rentalId, ofFirst.rentalId)),
      );
      expect(seen).toEqual([]);

      const noon = nextPerth(12);
      const sentForSecond = await sendAt(noon, second);

      expect(sentForSecond.map((message) => message.to)).toEqual([secondEmail, second.userEmail]);
      const saidToSecond = JSON.stringify(sentForSecond);
      expect(saidToSecond).not.toContain(first.name);
      expect(saidToSecond).not.toContain(ofFirst.rentalId);
      expect(statesOf(await failureNoticesOf(first, ofFirst.rentalId))).toEqual({
        business: "waiting",
        renter: "waiting",
      });
      expect(statesOf(await failureNoticesOf(second, ofSecond.rentalId))).toEqual({
        business: "sent",
        renter: "sent",
      });
    });

    it("works every business with a notice waiting, and one failing does not stop the others", async () => {
      const failing = await newBusiness();
      const working = await newBusiness();
      const failingEmail = emailOf("failing");
      const workingEmail = emailOf("working");
      await failedDebit(failing, failingEmail);
      await failedDebit(working, workingEmail);
      const sent: EmailMessage[] = [];
      const pickySender: EmailSender = {
        send: (message) =>
          message.to === failingEmail
            ? Promise.reject(new Error("refused"))
            : recordingEmailSender(sent).send(message),
      };

      const { result: run } = await loggingErrors(() =>
        runFailureNotices(noticeDeps(nextPerth(12), sent, pickySender)),
      );

      // Other test files' businesses may have notices waiting too: these two are among them.
      expect(run.operators).toBeGreaterThanOrEqual(2);
      expect(run.failedOperators).toBeGreaterThanOrEqual(1);
      const reached = sent.map((message) => message.to);
      expect(reached).toContain(workingEmail);
      expect(reached).toContain(working.userEmail);
      expect(reached).toContain(failing.userEmail);
      expect(reached).not.toContain(failingEmail);
    });
  });
});
