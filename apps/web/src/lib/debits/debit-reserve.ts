import {
  FIRST_TRY_NUMBER,
  instalmentShares,
  isCheckViolation,
  isRentalOpenForDebit,
  isWithinNotice,
  isRentWeekDebitable,
  rentWeekCents,
} from "@fleetapp/core";
import { recordActivity } from "@fleetapp/db/activity";
import type { AnyTransaction } from "@fleetapp/db/client";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ENTITY_TYPES,
  debitItems,
  payments,
  rentals,
} from "@fleetapp/db/schema";
import { and, eq, sql } from "drizzle-orm";

import { partsDealtWithOf, selectDebitParts, type DebitLedgerLine } from "./debit-facts";
import { currentNoticeOf, selectPlansWithNotices } from "./plan-notices";
import { debitsResumedAt, stripeCustomerOf, usableMandateOf } from "./debit-queries";
import { debitRoomOf, type DebitPart, type DebitRoom } from "./debit-room";

const SYSTEM_ACTOR = { type: "system", id: null } as const;

/**
 * How many parts of each of the rental's charges are dealt with: in a debit,
 * or left out of one for good (nothing was left to take for it).
 */
async function partsDealtWith(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
): Promise<ReadonlyMap<string, number>> {
  return partsDealtWithOf(await selectDebitParts(tx, operatorId, [rentalId]));
}

/**
 * The rental's one-off charges planned for a debit whose next part is inside
 * the notice the Renter was emailed for exactly that plan, on `today` (the
 * business's day): no email, no debit, never before its date nor after its
 * window (docs/plans/one-off-charge-notice.md).
 */
async function noticedPlans(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  today: string,
  dealtWith: ReadonlyMap<string, number>,
) {
  const plans = await selectPlansWithNotices(tx, operatorId, [rentalId]);
  return plans.filter((plan) => {
    const done = dealtWith.get(plan.lineId) ?? 0;
    return isWithinNotice(currentNoticeOf(plan, done, today), done + 1, today);
  });
}

type NoticedPlan = Awaited<ReturnType<typeof noticedPlans>>[number];

/**
 * The one-off charges planned for the next weekly debit, and the next
 * instalment of each split, inside their notice, oldest charge first: a
 * charge reversed before it is debited drops out (its reversal stands on
 * the ledger).
 */
function oneOffPartsDue(
  plans: readonly NoticedPlan[],
  lines: readonly DebitLedgerLine[],
  dealtWith: ReadonlyMap<string, number>,
): DebitPart[] {
  const reversed = new Set(lines.flatMap((line) => (line.reversesId ? [line.reversesId] : [])));
  const plansByLine = new Map(plans.map((plan) => [plan.lineId, plan]));
  return lines.flatMap((line): DebitPart[] => {
    const plan = plansByLine.get(line.id);
    const done = dealtWith.get(line.id) ?? 0;
    if (!plan || reversed.has(line.id)) {
      return [];
    }
    if (plan.plan === "next_debit" && done === 0) {
      return [{ ledgerLineId: line.id, instalment: 1, plannedCents: line.amountCents }];
    }
    const shares =
      plan.plan === "split" && plan.weeks ? instalmentShares(line.amountCents, plan.weeks) : [];
    const next = shares[done];
    return next ? [{ ledgerLineId: line.id, instalment: done + 1, plannedCents: next }] : [];
  });
}

/** The Renter's working direct debit, only if they are a customer on the business's Stripe account too. */
export async function debitableMandateOf(
  tx: AnyTransaction,
  operatorId: string,
  renterId: string,
): Promise<{ id: string } | null> {
  const [mandate, customerId] = await Promise.all([
    usableMandateOf(tx, operatorId, renterId),
    stripeCustomerOf(tx, operatorId, renterId),
  ]);
  return mandate && customerId ? mandate : null;
}

/**
 * When a rental's debits are reserved: the moment, the business's own day,
 * and who to tell when the database refuses a one-off part (leftover N1:
 * counted in the run's problems, never only logged).
 */
export interface DebitClock {
  now: Date;
  today: string;
  onOneOffRefused?: () => void;
}

/** A debit reserved before Stripe is asked, ready to send. */
export interface ReservedDebit {
  id: string;
  rentalId: string;
}

/** What a debit is asked with, apart from its amount: the total of its parts. */
export type DebitDetails = Omit<
  typeof payments.$inferInsert,
  "operatorId" | "method" | "status" | "amountCents"
>;

/**
 * Deals with these parts, once: each takes what is left for its own charge
 * (docs/plans/money-fixes-before-slice-6.md, part 1) and is recorded at
 * that amount in one debit, reserved here before Stripe is asked (the
 * payments row: pending, no Stripe ID yet, the direct debit it will use).
 * A part with nothing left to take is recorded as left out, with no debit
 * and why, and logged: it is never looked at again, so a charge added later
 * is not collected under its name. A part held back only by money on its
 * way for something else is not recorded at all: it is looked at again
 * next time. The one-per-week rule refuses a second debit for the same
 * week, so two runs can't both reserve it (rule 20): then nothing is
 * recorded here. Null when no debit was reserved.
 */
async function reserveParts(
  tx: AnyTransaction,
  operatorId: string,
  debit: DebitDetails,
  parts: readonly DebitPart[],
  room: DebitRoom,
): Promise<ReservedDebit | null> {
  const outcomes = room.outcomes(parts);
  const taken = parts.flatMap((part, index) => {
    const outcome = outcomes[index];
    return outcome?.kind === "taken" ? [{ ...part, amountCents: outcome.cents }] : [];
  });
  const leftOut = parts.flatMap((part, index) => {
    const outcome = outcomes[index];
    return outcome?.kind === "left_out" ? [{ ...part, reason: outcome.reason }] : [];
  });
  const amountCents = taken.reduce((total, part) => total + part.amountCents, 0);
  const reserved =
    amountCents > 0 ? await insertDebit(tx, operatorId, { ...debit, amountCents }) : null;
  if (amountCents > 0 && !reserved) {
    return null;
  }
  // Always a part's first try here: a later try is made by its own code, never by the nightly reserve.
  const partOf = (part: DebitPart) => ({
    operatorId,
    rentalId: debit.rentalId,
    ledgerLineId: part.ledgerLineId,
    instalment: part.instalment,
    tryNumber: FIRST_TRY_NUMBER,
    tryKind: "first" as const,
  });
  const rows = [
    ...taken.map((part) => ({
      ...partOf(part),
      paymentId: reserved?.id ?? null,
      amountCents: part.amountCents,
    })),
    ...leftOut.map((part) => ({ ...partOf(part), amountCents: 0, leftOutReason: part.reason })),
  ];
  if (rows.length > 0) {
    await tx.insert(debitItems).values(rows);
  }
  for (const part of leftOut) {
    await recordActivity(tx, {
      operatorId,
      actor: SYSTEM_ACTOR,
      entityType: ACTIVITY_ENTITY_TYPES.ledgerLine,
      entityId: part.ledgerLineId,
      action: ACTIVITY_ACTIONS.leftOutOfDebit,
      valuesAfter: { rentalId: debit.rentalId, instalment: part.instalment, reason: part.reason },
    });
  }
  return reserved;
}

/**
 * The debit's own row, logged; none when the one-per-week rule refuses it.
 * That rule is named, so only "this week's try of that number is already
 * there" is quiet: a clash with any other rule is an error, never silence.
 * A first try unless the debit says which try of its week it is.
 */
export async function insertDebit(
  tx: AnyTransaction,
  operatorId: string,
  debit: DebitDetails & { amountCents: number },
): Promise<ReservedDebit | null> {
  const [reserved] = await tx
    .insert(payments)
    .values({
      ...debit,
      operatorId,
      method: "becs_debit",
      status: "pending",
      attempt: debit.attempt ?? FIRST_TRY_NUMBER,
    })
    .onConflictDoNothing({
      target: [payments.operatorId, payments.rentalId, payments.periodStartsAt, payments.attempt],
      // The partial unique index payments_one_debit_per_week.
      where: sql`${payments.periodStartsAt} is not null`,
    })
    .returning({ id: payments.id, rentalId: payments.rentalId });
  if (!reserved) {
    return null;
  }
  await recordActivity(tx, {
    operatorId,
    actor: SYSTEM_ACTOR,
    entityType: ACTIVITY_ENTITY_TYPES.payment,
    entityId: reserved.id,
    action: ACTIVITY_ACTIONS.created,
    valuesAfter: {
      rentalId: reserved.rentalId,
      purpose: debit.purpose,
      amountCents: debit.amountCents,
    },
  });
  return reserved;
}

/**
 * The rental as a debit of this kind reads it, under the lock the caller
 * already holds: none when it is not open for that debit, or its automatic
 * debits are paused. Read here, at the moment the debit is put together,
 * so a rental closed since the night's list was made gets no debit.
 */
async function debitableRental(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  kind: "scheduled_debit" | "one_off_debit",
) {
  const [rental] = await tx
    .select({
      renterId: rentals.renterId,
      status: rentals.status,
      rentModel: rentals.rentModel,
      isLongTerm: rentals.isLongTerm,
      handedOverAt: rentals.handedOverAt,
      debitsPausedAt: rentals.debitsPausedAt,
    })
    .from(rentals)
    .where(and(eq(rentals.id, rentalId), eq(rentals.operatorId, operatorId)));
  const isDebitable =
    rental !== undefined && isRentalOpenForDebit(kind, rental) && rental.debitsPausedAt === null;
  return isDebitable ? { renterId: rental.renterId, handedOverAt: rental.handedOverAt } : null;
}

/**
 * The rent week to debit now, if any: the one that started in the last 7
 * days (not the first, not one begun while paused) and is not dealt with yet.
 */
function rentWeekDue(
  lines: readonly DebitLedgerLine[],
  dealtWith: ReadonlyMap<string, number>,
  times: { handedOverAt: Date; now: Date; resumedAt: Date | null },
): { id: string; startsAt: Date } | null {
  for (const line of lines) {
    const isOpenWeek =
      line.kind === "charge" &&
      !line.isCorrection &&
      line.periodStartsAt !== null &&
      !dealtWith.has(line.id) &&
      isRentWeekDebitable({ weekStartsAt: line.periodStartsAt, ...times });
    if (isOpenWeek && line.periodStartsAt) {
      return { id: line.id, startsAt: line.periodStartsAt };
    }
  }
  return null;
}

/**
 * The week's debit for one long-term rental that is out, with the rental
 * already locked by the caller: the rent week due now, plus the one-off
 * charges due with it (their notice date come by `today`, the business's
 * day). Each part takes only what is left for its own charge; nothing
 * under 50c. Only the scheduled amount, never the whole balance (design
 * 06). A week with nothing left to take is closed all the same, so it is
 * dealt with once. Null when no debit was reserved.
 */
export async function reserveWeeklyDebit(
  tx: AnyTransaction,
  operatorId: string,
  rentalId: string,
  clock: DebitClock,
): Promise<ReservedDebit | null> {
  const rental = await debitableRental(tx, operatorId, rentalId, "scheduled_debit");
  const mandate = rental ? await debitableMandateOf(tx, operatorId, rental.renterId) : null;
  const handedOverAt = rental?.handedOverAt;
  if (!rental || !mandate || !handedOverAt) {
    return null;
  }
  const room = await debitRoomOf(tx, operatorId, rentalId);
  const dealtWith = await partsDealtWith(tx, operatorId, rentalId);
  const week = rentWeekDue(room.lines, dealtWith, {
    handedOverAt,
    now: clock.now,
    resumedAt: await debitsResumedAt(tx, operatorId, rentalId),
  });
  if (!week) {
    return null;
  }
  const plans = await noticedPlans(tx, operatorId, rentalId, clock.today, dealtWith);
  return reserveWeekParts(tx, operatorId, room, clock, {
    debit: {
      renterId: rental.renterId,
      rentalId,
      purpose: "scheduled_debit",
      mandateId: mandate.id,
      periodStartsAt: week.startsAt,
      requestedAt: clock.now,
    },
    rentPart: {
      ledgerLineId: week.id,
      instalment: 1,
      plannedCents: rentWeekCents(room.lines, week.startsAt),
    },
    oneOffs: oneOffPartsDue(plans, room.lines, dealtWith),
  });
}

/**
 * A week's debit reserved from its parts: the rent first, then the one-off
 * charges, oldest first, so when the whole rental's ceiling bites the
 * week's rent is kept and the newest one-off gives way first. A one-off
 * part the database refuses (its notice, or a clock running ahead) drops
 * out on its own: the week's rent is still debited.
 */
async function reserveWeekParts(
  tx: AnyTransaction,
  operatorId: string,
  room: DebitRoom,
  clock: DebitClock,
  week: { debit: DebitDetails; rentPart: DebitPart; oneOffs: readonly DebitPart[] },
): Promise<ReservedDebit | null> {
  if (week.oneOffs.length === 0) {
    return reserveParts(tx, operatorId, week.debit, [week.rentPart], room);
  }
  const withOneOffs = await unlessRefused(tx, (savepoint) =>
    reserveParts(savepoint, operatorId, week.debit, [week.rentPart, ...week.oneOffs], room),
  );
  if (withOneOffs !== REFUSED) {
    return withOneOffs;
  }
  console.error("A week's one-off parts were refused; its rent is debited alone", {
    operatorId,
    rentalId: week.debit.rentalId,
  });
  clock.onOneOffRefused?.();
  return reserveParts(tx, operatorId, week.debit, [week.rentPart], room);
}

/** What `unlessRefused` gives back when the database refused the work by a check. */
export const REFUSED = Symbol("refused");

/**
 * Runs work in a savepoint: if the database refuses it by a check (the
 * one-off notice rule, migration 0064), only that work is undone and the
 * rest of the transaction carries on. Anything else is thrown as it came.
 */
export async function unlessRefused<Result>(
  tx: AnyTransaction,
  work: (savepoint: AnyTransaction) => Promise<Result>,
): Promise<Result | typeof REFUSED> {
  try {
    return await tx.transaction(work);
  } catch (error) {
    if (isCheckViolation(error)) {
      return REFUSED;
    }
    throw error;
  }
}

/**
 * The rental's "Debit on [date]" charges whose day has come, each debited on
 * its own by the nightly run (never at once: docs/plans/one-off-charge-notice.md),
 * with the rental already locked by the caller: what is left to take for
 * the charge itself. None when the Renter has no usable direct debit; a
 * charge reversed or already dealt with is left, and one with nothing left
 * to take is closed without a debit. None when the rental is no longer
 * open for a debit of its own, or is paused: read again here, under the
 * lock (it was open when the night's list was made).
 */
export async function reserveNoticedOwnDebits(
  tx: AnyTransaction,
  operatorId: string,
  rental: { id: string; renterId: string },
  clock: DebitClock,
): Promise<ReservedDebit[]> {
  if (!(await debitableRental(tx, operatorId, rental.id, "one_off_debit"))) {
    return [];
  }
  const dealtWith = await partsDealtWith(tx, operatorId, rental.id);
  const plans = (await noticedPlans(tx, operatorId, rental.id, clock.today, dealtWith)).filter(
    (plan) => plan.plan === "own_debit" && !dealtWith.has(plan.lineId),
  );
  const mandate =
    plans.length > 0 ? await debitableMandateOf(tx, operatorId, rental.renterId) : null;
  if (!mandate) {
    return [];
  }
  const reserved: ReservedDebit[] = [];
  for (const plan of plans) {
    // Each on its own: one the database refuses never takes the others, or the week's rent, with it.
    const debit = await unlessRefused(tx, (savepoint) =>
      reserveOwnDebit(savepoint, operatorId, rental, mandate, plan.lineId, clock.now),
    );
    if (debit === REFUSED) {
      console.error("A one-off debit was refused by its notice rule", {
        operatorId,
        rentalId: rental.id,
      });
      clock.onOneOffRefused?.();
    } else if (debit) {
      reserved.push(debit);
    }
  }
  return reserved;
}

/** One "Debit on [date]" charge dealt with on its own, read afresh so its room counts the ones before it. */
async function reserveOwnDebit(
  tx: AnyTransaction,
  operatorId: string,
  rental: { id: string; renterId: string },
  mandate: { id: string },
  ledgerLineId: string,
  now: Date,
): Promise<ReservedDebit | null> {
  const room = await debitRoomOf(tx, operatorId, rental.id);
  const charge = room.lines.find((line) => line.id === ledgerLineId && line.kind === "charge");
  const isReversed = room.lines.some((line) => line.reversesId === ledgerLineId);
  if (!charge || isReversed) {
    return null;
  }
  return reserveParts(
    tx,
    operatorId,
    {
      renterId: rental.renterId,
      rentalId: rental.id,
      purpose: "one_off_debit",
      mandateId: mandate.id,
      requestedAt: now,
    },
    [{ ledgerLineId, instalment: 1, plannedCents: charge.amountCents }],
    room,
  );
}
