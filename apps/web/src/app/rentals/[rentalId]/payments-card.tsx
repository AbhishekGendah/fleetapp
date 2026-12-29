import {
  BOND_NEXT_STEP_TEXT,
  debitLeftOutText,
  debitFailureText,
  debitListTitle,
  debitNextStepText,
  debitPlanLabelOn,
  DIRECT_DEBIT_STATE_LABELS,
  formatCents,
  formatDateTimeInTimeZone,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
  resumeDebitsText,
  retryLeftOutText,
  STRIPE_DISCONNECTED_CODE,
  BOND_PAYMENT_DISCONNECTED_TEXT,
  NEW_DIRECT_DEBIT_TEXT,
  renterFirstName,
  renterToldText,
  todayInTimeZone,
  type DirectDebitState,
} from "@fleetapp/core";
import { ActionButton } from "@fleetapp/ui/action-button";
import { ConfirmButton } from "@fleetapp/ui/confirm-button";
import { FormDialog } from "@fleetapp/ui/form-dialog";
import { Badge } from "@fleetapp/ui/badge";
import { Button } from "@fleetapp/ui/button";
import { Card, CardContent, CardDescription, CardHeader, SectionLabel } from "@fleetapp/ui/card";
import { RecordItem, RecordList } from "@fleetapp/ui/record-list";
import { PauseCircle, PlayCircle, Settings, XCircle } from "lucide-react";
import Link from "next/link";

import { LinkSendChoices } from "../../../components/link-send-choices";
import { CorrectionForm } from "../../../components/money-forms";
import { RenterLinkStatus } from "../../../components/renter-link-status";
import { appDb } from "../../../lib/app-db";
import { BOND_OPEN_STATUSES } from "../../../lib/bonds/bond-account";
import {
  retryHoldOf,
  retryOutlookOf,
  type RetryRentalStanding,
} from "../../../lib/debits/debit-retry-records";
import {
  isWaitingForDebit,
  loadRentalDebitState,
  type ChargePlanRow,
  type LeftOutPartRow,
  type RentalDebit,
  type RentalDebitState,
} from "../../../lib/debits/rental-debits";
import { loadRenterTold, type RenterTold } from "../../../lib/notices/renter-told";
import { appPaymentsLinkDependencies } from "../../../lib/payments/app-payments-links";
import { loadPaymentsLink } from "../../../lib/payments/payments-links";
import { isStripeOfferedToRenters } from "../../../lib/payments/renter-checkout";
import {
  loadRentalPayments,
  type RentalPayments,
} from "../../../lib/payments/renter-payment-records";
import { loadRecordChoices, type RecordChoices } from "../../../lib/payments/record-choices";
import { PAYMENT_SETTINGS_PATH } from "../../../lib/paths";
import type { RentalDetail } from "../../../lib/rentals/rental-queries";
import { callHref, CONTACT_LINK_CLASSES } from "../../../lib/renters/contact-links";
import type { RentalClock } from "../../../lib/rentals/rental-records";
import { NoBusinessEmailWarning } from "../../../components/no-business-email-warning";
import type { SignedInUser } from "../../../lib/require-user";
import {
  cancelPaymentsLinkAction,
  emailPaymentsLinkAction,
  pauseDebitsAction,
  resumeDebitsAction,
  showPaymentsLinkAction,
} from "./payments-actions";
import { recordBondPaymentButton, recordDebitButton, StandingLines } from "./record-this-payment";

export const DIRECT_DEBIT_TONES: Readonly<
  Record<DirectDebitState, "good" | "attention" | "danger" | undefined>
> = {
  active: "good",
  waiting: "attention",
  cancelled: "danger",
  not_set_up: undefined,
};

function NotOfferedCard(props: { isSiteReady: boolean; heading: string }) {
  return (
    <Card>
      <CardHeader>
        <SectionLabel>{props.heading}</SectionLabel>
        <CardDescription>
          {props.isSiteReady
            ? "Once your Stripe account is Ready, Renters set up their direct debit and pay the bond on Stripe's secure page."
            : "Renters cannot pay through Stripe on this site yet: it is still being switched on."}{" "}
          Until then, record cash and transfers by hand.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button asChild variant="outline" className="w-full sm:w-auto">
          <Link href={PAYMENT_SETTINGS_PATH}>
            <Settings aria-hidden />
            Payments settings
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}

/** A payment that failed while Stripe was connected: one whose Renter can be told and can pay again. */
function isFailedForGood(payment: { status: string; failureCode: string | null }): boolean {
  return payment.status === "failed" && payment.failureCode !== STRIPE_DISCONNECTED_CODE;
}

/** The business's clock, for wording a day ("Sat 12 Dec"). */
interface ToldClock {
  timeZone: string;
  today: string;
}

/** What a failed payment's row needs to offer "Record this payment" and say where it stands. */
interface RecordingDetails {
  rentalId: string;
  choices: RecordChoices;
}

/**
 * What Stripe has recorded for the rental: the Renter's direct debit and
 * each payment. Where the direct debit ended or a bond payment failed:
 * what to do next, and whether the Renter has been told.
 */
function PaymentRecords(props: {
  payments: RentalPayments;
  told: RenterTold;
  clock: ToldClock;
  recording: RecordingDetails;
  /** Whether the rental still takes a bond: a draft, a booking or a rental out. */
  canReceiveBond: boolean;
}) {
  const { payments, told, clock, recording } = props;
  const { timeZone } = clock;
  return (
    <>
      <p className="flex flex-wrap items-center gap-2 text-sm">
        Direct debit:
        <Badge tone={DIRECT_DEBIT_TONES[payments.directDebit]}>
          {DIRECT_DEBIT_STATE_LABELS[payments.directDebit]}
        </Badge>
      </p>
      {payments.directDebit === "cancelled" ? (
        <ul className="text-muted-foreground flex flex-col gap-1 text-sm">
          <li>{NEW_DIRECT_DEBIT_TEXT}</li>
          <li>{renterToldText(told.directDebitEnd, clock)}</li>
        </ul>
      ) : null}
      {payments.payments.length > 0 ? (
        <RecordList label="Payments through Stripe">
          {payments.payments.map((payment) => (
            <RecordItem
              key={payment.id}
              title={`Bond · ${PAYMENT_METHOD_LABELS[payment.method]}`}
              amount={formatCents(payment.amountCents)}
              details={
                <>
                  <span>
                    {payment.failureCode === STRIPE_DISCONNECTED_CODE
                      ? BOND_PAYMENT_DISCONNECTED_TEXT
                      : PAYMENT_STATUS_LABELS[payment.status]}
                  </span>
                  <span>{formatDateTimeInTimeZone(payment.createdAt, timeZone)}</span>
                  {payment.takenBackCents > 0 ? (
                    <span>
                      {payment.isDisputed ? "Disputed by the Renter's bank: " : "Refunded: "}
                      {formatCents(payment.takenBackCents)}
                    </span>
                  ) : null}
                  {isFailedForGood(payment) ? (
                    <>
                      {/* Recorded by hand: the bond came after all, so nobody is to pay it again. */}
                      {recording.choices.standings.get(payment.id)?.recorded ? null : (
                        <span>{BOND_NEXT_STEP_TEXT}</span>
                      )}
                      <span>{renterToldText(told.byPayment.get(payment.id) ?? null, clock)}</span>
                    </>
                  ) : null}
                  <StandingLines
                    payment={payment}
                    choices={recording.choices}
                    timeZone={timeZone}
                  />
                </>
              }
              actions={
                payment.status === "failed"
                  ? recordBondPaymentButton({
                      ...recording,
                      payment,
                      today: clock.today,
                      toReceiveByHandCents: props.canReceiveBond
                        ? payments.bond.toReceiveByHandCents
                        : 0,
                    })
                  : null
              }
            />
          ))}
        </RecordList>
      ) : null}
    </>
  );
}

/**
 * A one-off charge still waiting for its debit (docs/plans/one-off-charge-notice.md):
 * from its day once its invoice was emailed, or not at all until it is.
 */
function WaitingDebit({ plan, today }: { plan: ChargePlanRow; today: string }) {
  const parts =
    plan.plan === "split" ? ` · ${(plan.weeks ?? 0) - plan.partsDealtWith} weekly parts left` : "";
  return (
    <RecordItem
      title={`One-off charge · ${plan.description}`}
      aside={<Badge>Waiting</Badge>}
      amount={formatCents(plan.amountCents)}
      details={
        <>
          <span>
            {plan.noticeDate
              ? `${debitPlanLabelOn(plan.plan, plan.noticeDate, today)}${parts}`
              : "Not debited until its invoice is emailed to the Renter"}
          </span>
        </>
      }
    />
  );
}

/**
 * A rent week or one-off charge that was never debited because nothing was
 * left to take for it when its turn came (paid another way): said plainly,
 * so a week with no debit is never a puzzle.
 */
function LeftOutPart({ part, timeZone }: { part: LeftOutPartRow; timeZone: string }) {
  return (
    <RecordItem
      title={
        part.weekStartsAt
          ? `Rent · week from ${formatDateTimeInTimeZone(part.weekStartsAt, timeZone)}`
          : `One-off charge · ${part.description}`
      }
      aside={<Badge>Not debited</Badge>}
      details={
        <>
          {part.reason ? (
            <span>
              {debitLeftOutText({ reason: part.reason, wasDebitTakenBack: part.wasDebitTakenBack })}
            </span>
          ) : null}
          <span>Checked {formatDateTimeInTimeZone(part.leftOutAt, timeZone)}</span>
        </>
      }
    />
  );
}

/**
 * The charges a failed debit's try was made without that are still owing
 * (no notice in time, or held back that night): nothing collects them by
 * itself, so the business is told to. Nothing otherwise.
 */
function leftOutOfRetryText(debit: RentalDebit, choices: RecordChoices): string | null {
  if (!debit.retry || debit.leftLineIds.length === 0) {
    return null;
  }
  const stillOwing = choices.owingChoices
    .filter((choice) => debit.leftLineIds.includes(choice.lineId))
    .map((choice) => choice.title);
  return retryLeftOutText(debit.retry.kind, stillOwing);
}

/** A debit asked of the Renter's bank. One that failed says why, what happens next and whether the Renter was told. */
function DebitRecord(props: {
  debit: RentalDebit;
  /** The rental as it stands for a booked try: open, paused, with a working direct debit. */
  rental: RetryRentalStanding;
  told: RenterTold;
  clock: ToldClock;
  recording: RecordingDetails;
}) {
  const { debit, told, clock, recording } = props;
  const { timeZone } = clock;
  const leftOut = leftOutOfRetryText(debit, recording.choices);
  const renterNotice = told.byPayment.get(debit.id) ?? null;
  // Only as much is promised of a booked try as this page can see will be made.
  const outlook = retryOutlookOf(debit.retry, {
    today: clock.today,
    hold: retryHoldOf(debit.retry, debit, props.rental),
    canRenterStillBeTold: renterNotice?.state === "waiting",
  });
  return (
    <RecordItem
      title={debitListTitle(debit, timeZone)}
      amount={formatCents(debit.amountCents)}
      details={
        <>
          <span>{PAYMENT_STATUS_LABELS[debit.status]}</span>
          <span>Asked for {formatDateTimeInTimeZone(debit.requestedAt, timeZone)}</span>
          {debit.feeCents !== null ? <span>Stripe fee {formatCents(debit.feeCents)}</span> : null}
          {debit.status === "failed" ? (
            <>
              <span>{debitFailureText(debit.failureCode, debit.failureSource)}</span>
              <span>{debitNextStepText({ ...debit, outlook }, clock.today)}</span>
              {leftOut ? <span>{leftOut}</span> : null}
              <span>{renterToldText(renterNotice, clock)}</span>
              <StandingLines payment={debit} choices={recording.choices} timeZone={timeZone} />
            </>
          ) : null}
        </>
      }
      actions={
        debit.status === "failed"
          ? recordDebitButton({ ...recording, payment: debit, today: clock.today })
          : null
      }
    />
  );
}

/**
 * Every debit the business asked Stripe for on this rental and every part
 * it left out, newest first, after the one-off charges still waiting for
 * theirs.
 */
function DebitRecords(props: {
  state: RentalDebitState;
  rental: RetryRentalStanding;
  told: RenterTold;
  clock: ToldClock;
  recording: RecordingDetails;
}) {
  const { debits, leftOut } = props.state;
  const waiting = props.state.plans.filter(isWaitingForDebit);
  if (debits.length === 0 && waiting.length === 0 && leftOut.length === 0) {
    return null;
  }
  const records = [
    ...debits.map((debit) => ({
      at: debit.requestedAt,
      item: (
        <DebitRecord
          key={debit.id}
          debit={debit}
          rental={props.rental}
          told={props.told}
          clock={props.clock}
          recording={props.recording}
        />
      ),
    })),
    ...leftOut.map((part) => ({
      at: part.leftOutAt,
      item: <LeftOutPart key={part.id} part={part} timeZone={props.clock.timeZone} />,
    })),
  ].sort((first, second) => second.at.getTime() - first.at.getTime());
  return (
    <RecordList label="Debits from the Renter's bank">
      {waiting.map((plan) => (
        <WaitingDebit key={plan.ledgerLineId} plan={plan} today={props.state.notice.today} />
      ))}
      {records.map((record) => record.item)}
    </RecordList>
  );
}

/**
 * Pausing a rental's automatic debits (a payment arrangement, a dispute),
 * with why, or resuming them. Charges and invoices carry on either way.
 */
function DebitPauseActions(props: {
  rentalId: string;
  state: RentalDebitState;
  told: RenterTold;
  today: string;
}) {
  if (props.state.isPaused) {
    const booked = props.state.debits.flatMap((debit) =>
      debit.retry
        ? [
            {
              ...debit.retry,
              isRenterStillToBeEmailed: props.told.byPayment.get(debit.id)?.state === "waiting",
            },
          ]
        : [],
    );
    return (
      <ConfirmButton
        label="Resume automatic debits"
        icon={<PlayCircle aria-hidden />}
        variant="outline"
        title="Resume automatic debits?"
        description={resumeDebitsText(booked, props.today)}
        confirmLabel="Yes, resume"
        pendingLabel="Resuming…"
        keepLabel="No, keep them paused"
        action={resumeDebitsAction.bind(null, props.rentalId)}
      />
    );
  }
  return (
    <FormDialog
      triggerLabel="Pause automatic debits"
      title="Pause automatic debits"
      triggerIcon={<PauseCircle aria-hidden />}
    >
      <CorrectionForm
        action={pauseDebitsAction.bind(null, props.rentalId)}
        label="Why are they paused?"
        hint="For a payment arrangement or a dispute. Kept for you; not shown to the Renter. Charges and invoices carry on, and weeks that begin while paused are never debited later."
        submitLabel="Pause automatic debits"
      />
    </FormDialog>
  );
}

/** Sending the Renter the link that gets their direct debit and bond done, while Stripe is offered. */
async function PaymentsLinkActions(props: { rentalId: string; user: SignedInUser; now: Date }) {
  const link = await loadPaymentsLink(appDb, props.user.operatorId, props.rentalId, props.now);
  return (
    <>
      {link ? <RenterLinkStatus link={link} timeZone={props.user.operatorTimezone} /> : null}
      {link ? (
        <ActionButton
          action={cancelPaymentsLinkAction.bind(null, props.rentalId)}
          label="Cancel link"
          pendingLabel="Cancelling…"
          variant="outline"
          icon={<XCircle aria-hidden />}
        />
      ) : null}
      <NoBusinessEmailWarning user={props.user} />
      <LinkSendChoices
        emailAction={emailPaymentsLinkAction.bind(null, props.rentalId)}
        onTheSpotAction={showPaymentsLinkAction.bind(null, props.rentalId)}
        hasLink={link !== null}
        sendLabel="Email the link"
        urlFieldId="payments-link"
        onTheSpotLabel="Set up on the spot"
        onTheSpotInstructions="They type the code we email them, then their own bank or card details on Stripe's page."
      />
    </>
  );
}

/**
 * Whether the page gives the Renter's phone to call: a debit or bond payment
 * failed and is not since recorded by hand, or their direct debit ended
 * (SMS waits for a provider, so a call is the business's quick way to reach
 * them).
 */
function isRenterToCall(
  payments: RentalPayments,
  debits: RentalDebitState,
  standings: RecordChoices["standings"],
): boolean {
  const isToChase = (payment: { id: string; status: string }): boolean =>
    payment.status === "failed" && !standings.get(payment.id)?.recorded;
  return (
    payments.directDebit === "cancelled" ||
    payments.payments.some(isToChase) ||
    debits.debits.some(isToChase)
  );
}

/**
 * The Renter's direct debit and the bond paid through Stripe, and the link
 * that gets them done: emailed, or shown as a code to scan on the spot.
 * The Renter always types their own details, on Stripe's page. What Stripe
 * recorded always shows, even while Stripe re-checks the business's
 * account or once the rental is closed (review A5-7); only sending a new
 * link waits for both.
 */
export async function PaymentsCard(props: {
  rental: RentalDetail;
  user: SignedInUser;
  clock: RentalClock;
}) {
  const { rental, user, clock } = props;
  const isOpen = BOND_OPEN_STATUSES.has(rental.status);
  const deps = appPaymentsLinkDependencies(user.operatorTimezone);
  const [isOffered, payments, told, debits, choices] = await Promise.all([
    isStripeOfferedToRenters(deps, user.operatorId),
    loadRentalPayments(appDb, user.operatorId, rental),
    loadRenterTold(appDb, user.operatorId, rental),
    loadRentalDebitState(appDb, user.operatorId, rental, {
      now: clock.now,
      timeZone: user.operatorTimezone,
    }),
    loadRecordChoices(
      appDb,
      user.operatorId,
      rental,
      todayInTimeZone(clock.now, user.operatorTimezone),
    ),
  ]);
  const recording = { rentalId: rental.id, choices };
  // "How Jamie pays": direct debit and the bond, by Stripe.
  const firstName = renterFirstName(rental.renterFullName, rental.renterPreferredName);
  const heading = `How ${firstName} pays`;
  const toldClock = { timeZone: user.operatorTimezone, today: debits.notice.today };
  const hasRecords =
    payments.payments.length > 0 ||
    debits.debits.length > 0 ||
    debits.leftOut.length > 0 ||
    debits.plans.some(isWaitingForDebit) ||
    payments.directDebit !== "not_set_up";
  if (!hasRecords) {
    if (!isOpen) {
      return null;
    }
    if (!isOffered) {
      return (
        <NotOfferedCard
          isSiteReady={deps.canHearRenterPayments && deps.payments !== null}
          heading={heading}
        />
      );
    }
  }
  const canSendLink = isOpen && isOffered;
  return (
    <Card>
      <CardHeader>
        <SectionLabel>{heading}</SectionLabel>
        <CardDescription>
          Direct debit, weekly debits and bond by Stripe. The Renter sets up their direct debit and
          pays the bond on Stripe&apos;s secure page; each rent week is then debited from their
          bank, and counts as paid once the bank clears it. To change bank account, send the link
          again: the new direct debit replaces the old.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <PaymentRecords
          payments={payments}
          told={told}
          clock={toldClock}
          recording={recording}
          canReceiveBond={isOpen}
        />
        <DebitRecords
          state={debits}
          rental={{
            ...rental,
            isPaused: debits.isPaused,
            hasDirectDebit: payments.directDebit === "active",
          }}
          told={told}
          clock={toldClock}
          recording={recording}
        />
        {told.phone && isRenterToCall(payments, debits, recording.choices.standings) ? (
          <p className="flex flex-wrap items-center gap-x-2 text-sm">
            {firstName}&apos;s phone: {told.phone}
            <a href={callHref(told.phone)} className={CONTACT_LINK_CLASSES}>
              Call
            </a>
          </p>
        ) : null}
        {rental.status === "active" && rental.isLongTerm && payments.directDebit === "active" ? (
          <DebitPauseActions
            rentalId={rental.id}
            state={debits}
            told={told}
            today={toldClock.today}
          />
        ) : null}
        {isOpen && payments.bond.toCollectCents > 0 ? (
          <p className="text-sm">Bond still to pay: {formatCents(payments.bond.toCollectCents)}.</p>
        ) : null}
        {canSendLink ? (
          <PaymentsLinkActions rentalId={rental.id} user={user} now={clock.now} />
        ) : null}
        {isOpen && !isOffered ? (
          <p className="text-muted-foreground text-sm">
            Stripe isn&apos;t taking payments for you right now, so no new link can be sent. See
            Settings → Payments.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
