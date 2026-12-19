import type { Metadata } from "next";
import {
  debitListTitle,
  describeErrorForLog,
  formatCents,
  formatDateTimeInTimeZone,
  LIST_PARAMS,
  PAYMENT_ACCOUNT_STATE_LABELS,
  requestedListPage,
  type PaymentAccountState,
} from "@fleetapp/core";
import { ActionButton } from "@fleetapp/ui/action-button";
import { Badge, type BadgeTone } from "@fleetapp/ui/badge";
import { Button } from "@fleetapp/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@fleetapp/ui/card";
import { ConfirmButton } from "@fleetapp/ui/confirm-button";
import { RequiredFieldsNote } from "@fleetapp/ui/input";
import { PageHeader } from "@fleetapp/ui/page-header";
import { Pager } from "@fleetapp/ui/pager";
import { RecordItem, RecordList } from "@fleetapp/ui/record-list";
import { InlineRecordLink } from "@fleetapp/ui/row-link";
import { Check, ExternalLink, Landmark } from "lucide-react";
import Link from "next/link";

import { appDb } from "../../../lib/app-db";
import { appPayments } from "../../../lib/payments/app-payments";
import {
  loadPaymentAccount,
  refreshPaymentAccount,
  type PaymentAccountView,
} from "../../../lib/payments/payment-accounts";
import { PAYMENT_SETTINGS_PATH, rentalMoneyPath, SETTINGS_PATH } from "../../../lib/paths";
import { requireUser } from "../../../lib/require-user";
import { wasRefusedOverLimitRecently } from "../../../lib/debits/debit-queries";
import {
  loadDisconnectedPayments,
  type DisconnectedPaymentRow,
  type DisconnectedPayments,
} from "../../../lib/payments/disconnected-payments";
import { choiceSettingValue } from "../../../lib/settings/choice-setting-input";
import { loadOperatorSettings } from "../../../lib/settings/operator-settings";
import { AppShell } from "../../app-shell";
import { ChoiceSettingForm } from "../choice-setting-form";
import { NumberSettingForm } from "../number-setting-form";
import { connectStripeAction, markPaymentCheckedAction } from "./actions";

/** Its own tab name: the layout adds the product's (review A10-2). */
export const metadata: Metadata = { title: "Payments" };

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The card listing what was on its way when Stripe was disconnected: its title and its list's name. */
const PAYMENTS_TO_CHECK = "Payments to check";
/** Said of a Stripe page cut off: unlike a payment that was clearing, it may never have been paid. */
const STRIPE_PAGE_NOTE = " · Stripe's page, may not have been paid";

/** What the time shown on a row is of: a debit we asked for, a bond payment started, a page opened. */
function startedWord(row: Pick<DisconnectedPaymentRow, "purpose" | "isStripePage">): string {
  if (row.isStripePage) {
    return "Opened";
  }
  return row.purpose === "bond" ? "Started" : "Asked for";
}

/** Stripe's own dashboard, where the business runs its account (decision 1). */
const STRIPE_DASHBOARD_URL = "https://dashboard.stripe.com";

const STATE_TONES: Readonly<Record<PaymentAccountState, BadgeTone>> = {
  not_connected: "neutral",
  details_needed: "attention",
  in_review: "attention",
  ready: "good",
  restricted: "danger",
  disconnected: "danger",
};

const STATE_HELP: Readonly<Record<PaymentAccountState, string>> = {
  not_connected:
    "Connect your own Stripe account so Renters can pay you by direct debit and card. Stripe asks for your business, bank and ID details on its own pages; they go to Stripe, not to us.",
  details_needed:
    "Stripe still needs some details from you before it can take payments. Continue where you left off.",
  in_review: "Stripe is checking the details you gave. This usually takes a day or two.",
  ready:
    "Stripe can take payments for you. Ask Stripe to raise your direct debit limits: new accounts start low.",
  restricted:
    "Stripe has limited what this account can do. Open your Stripe dashboard to see why and what it needs.",
  disconnected:
    "This Stripe account was closed or disconnected from us, so Renters are not offered Stripe's page. Contact us to connect a different account.",
};

/**
 * Asks Stripe for the account's latest state on each visit; if Stripe
 * can't be reached, what it last said. A disconnected account is not asked:
 * Stripe no longer lets us read it.
 */
async function currentAccount(operatorId: string): Promise<PaymentAccountView | null> {
  const account = await loadPaymentAccount(appDb, operatorId);
  if (!account || !appPayments || account.state === "disconnected") {
    return account;
  }
  try {
    await refreshPaymentAccount(
      { database: appDb, payments: appPayments, now: () => new Date() },
      operatorId,
    );
    return await loadPaymentAccount(appDb, operatorId);
  } catch (error) {
    console.error("Reading a Stripe account's state failed", describeErrorForLog(error));
    return account;
  }
}

/** What Stripe will want only once the business grows: noted, never switching payments off (review A5-1). */
function laterRequirementsText(count: number): string {
  return `Stripe will want ${count === 1 ? "one more detail" : `${count} more details`} from you later, once your business takes more. Payments keep working until then; Stripe will email you.`;
}

/** Where the list sits on the page, so another page of it opens at the list, not the top. */
const PAYMENTS_TO_CHECK_ID = "payments-to-check";

/** The address of a page of the list. */
function paymentsToCheckHref(page: number): string {
  return `${PAYMENT_SETTINGS_PATH}?${LIST_PARAMS.page}=${page}#${PAYMENTS_TO_CHECK_ID}`;
}

/**
 * What pressing "Checked" says first, naming the car and Renter (amounts
 * repeat week to week). The tick adds nothing to the rental and cannot be
 * taken back; one found paid is recorded on its rental first where that is
 * offered ("Record this payment" on a payment's own row ticks it off by
 * itself; a page has no payment of ours to tie an entry to, so its bond is
 * recorded and then it is ticked off here). Where the rental takes no more
 * money, it is refunded in Stripe.
 */
function checkedQuestion(row: DisconnectedPaymentRow): string {
  const what = `${row.isStripePage ? "Stripe page" : "payment"} of ${formatCents(row.amountCents)} for ${row.rego} · ${row.renterName}`;
  const ifPaid = row.isStripePage
    ? "If it was paid, record the bond received on the rental first; if the rental is cancelled or closed, refund it in Stripe."
    : 'If it was paid and is not yet recorded on the rental, use "Record this payment" there instead; if the rental no longer offers that, refund it in Stripe.';
  return `This takes the ${what} off this list for good and adds nothing to the rental. ${ifPaid}`;
}

/**
 * "Checked" for a row, or, for a Stripe page still live at Stripe, when it
 * can be ticked off: until then the Renter may pay on it, and a tick cannot
 * be taken back (review of step 6b part 2, finding B2).
 */
function CheckedAction(props: { row: DisconnectedPaymentRow; timeZone: string }) {
  const { row } = props;
  if (row.payableUntil) {
    return (
      <p className="text-muted-foreground text-sm">
        The Renter may still pay on this page. It can be ticked off after{" "}
        {formatDateTimeInTimeZone(row.payableUntil, props.timeZone)}.
      </p>
    );
  }
  return (
    <ConfirmButton
      label="Checked"
      icon={<Check aria-hidden />}
      variant="outline"
      title="Checked this in Stripe?"
      description={checkedQuestion(row)}
      confirmLabel="Yes, checked"
      pendingLabel="Saving…"
      keepLabel="No, keep it listed"
      action={markPaymentCheckedAction.bind(null, row.isStripePage ? "page" : "payment", row.id)}
    />
  );
}

/**
 * The debits and bond payments that were on their way when the Stripe
 * account was disconnected (docs/plans/money-fixes-before-slice-6.md, part
 * 4; docs/plans/bond-at-stripe-disconnect.md): we never heard how each
 * ended, so the business checks them in Stripe. Each opens its rental's
 * Money tab, where it is recorded if it was paid ("Record this payment"),
 * which takes it off the list; one that was not paid is ticked off with
 * "Checked" (docs/plans/phase-4-slice-6.md, step 6b part 2).
 */
function DisconnectedPaymentsCard(props: { listed: DisconnectedPayments; timeZone: string }) {
  const { payments: debits, total, page, pageCount } = props.listed;
  if (total === 0) {
    return null;
  }
  return (
    <Card id={PAYMENTS_TO_CHECK_ID}>
      <CardHeader>
        <CardTitle>{PAYMENTS_TO_CHECK}</CardTitle>
        <CardDescription>
          These were on their way, or on Stripe&apos;s page, when Stripe was disconnected, so we
          never heard whether they were paid. Check each in your Stripe account.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {/* Read out when it changes: a row ticked off leaves the list, and its button with it. */}
        <p role="status" className="text-sm font-medium">
          {total} to check.
        </p>
        <ul className="text-muted-foreground flex list-disc flex-col gap-1 pl-5 text-sm">
          <li>
            Not paid: press &quot;Checked&quot;. Whatever it was for stays owing on the rental.
          </li>
          <li>
            Paid: open its rental and record it. &quot;Record this payment&quot; beside a payment
            takes it off this list by itself; for a Stripe page, record the bond received, then
            press &quot;Checked&quot;.
          </li>
          <li>
            Paid, but the rental is cancelled or closed: refund it from your Stripe account, then
            press &quot;Checked&quot;.
          </li>
        </ul>
        <RecordList label={PAYMENTS_TO_CHECK}>
          {debits.map((debit) => (
            <RecordItem
              key={debit.id}
              title={
                <InlineRecordLink asChild isLinkOnPhones>
                  <Link href={rentalMoneyPath(debit.rentalId)}>
                    {debit.rego} · {debit.renterName}
                  </Link>
                </InlineRecordLink>
              }
              aside={<Badge tone="danger">Check in Stripe</Badge>}
              amount={formatCents(debit.amountCents)}
              details={
                <>
                  <span>
                    {debitListTitle(debit, props.timeZone)}
                    {debit.isStripePage ? STRIPE_PAGE_NOTE : null}
                  </span>
                  {debit.startedAt ? (
                    <span>
                      {startedWord(debit)}{" "}
                      {formatDateTimeInTimeZone(debit.startedAt, props.timeZone)}
                    </span>
                  ) : null}
                </>
              }
              actions={<CheckedAction row={debit} timeZone={props.timeZone} />}
            />
          ))}
        </RecordList>
        <Pager page={page} pageCount={pageCount} hrefFor={paymentsToCheckHref} />
      </CardContent>
    </Card>
  );
}

/** The business's own Stripe account: connecting it, and what Stripe says it can do. */
export default async function PaymentSettingsPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  const requestedPage = requestedListPage(await props.searchParams);
  const now = new Date();
  const [account, settings, isOverLimit, disconnectedPayments] = await Promise.all([
    currentAccount(user.operatorId),
    loadOperatorSettings(appDb, user.operatorId),
    wasRefusedOverLimitRecently(appDb, user.operatorId, now),
    loadDisconnectedPayments(appDb, user.operatorId, { requestedPage, now }),
  ]);
  const state = account?.state ?? "not_connected";
  const isConnected = state !== "not_connected";
  const laterCount = state === "ready" ? (account?.status.requirementsLater ?? 0) : 0;

  return (
    <AppShell user={user}>
      <PageHeader backHref={SETTINGS_PATH} backLabel="Settings" title="Payments" />
      <Card>
        <CardHeader>
          <CardTitle>Stripe</CardTitle>
          <CardDescription>
            Your business takes payments through its own Stripe account: your name is on the
            Renter&apos;s bank statement, and Stripe&apos;s fees are billed to you. Until it is
            ready, record cash and bank transfers on each rental as now.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {appPayments ? (
            <>
              <div>
                <Badge tone={STATE_TONES[state]}>{PAYMENT_ACCOUNT_STATE_LABELS[state]}</Badge>
              </div>
              <p className="text-sm">{STATE_HELP[state]}</p>
              {laterCount > 0 ? (
                <p className="text-muted-foreground text-sm">{laterRequirementsText(laterCount)}</p>
              ) : null}
              {isOverLimit ? (
                <p className="text-sm font-medium">
                  Stripe refused a debit in the last 30 days for being over your direct-debit limit.
                  Ask Stripe to raise your limits, in your Stripe dashboard.
                </p>
              ) : null}
              {isConnected ? (
                <p className="text-muted-foreground text-sm">
                  Leave Stripe&apos;s emails to customers about direct debits switched on in your
                  Stripe settings: they tell each Renter before and after a debit, as Stripe&apos;s
                  direct debit terms promise.
                </p>
              ) : null}
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                {state === "ready" || state === "disconnected" ? null : (
                  <ActionButton
                    action={connectStripeAction}
                    label={isConnected ? "Continue with Stripe" : "Connect Stripe"}
                    pendingLabel="Opening Stripe…"
                    variant="default"
                    icon={<Landmark aria-hidden />}
                  />
                )}
                {isConnected ? (
                  <Button asChild variant="outline">
                    <a href={STRIPE_DASHBOARD_URL} target="_blank" rel="noreferrer">
                      <ExternalLink aria-hidden />
                      Open your Stripe dashboard
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  </Button>
                ) : null}
              </div>
            </>
          ) : (
            <p className="text-sm">
              Payments by Stripe are not set up on this site yet. Record cash and bank transfers on
              each rental as now.
            </p>
          )}
        </CardContent>
      </Card>
      <DisconnectedPaymentsCard listed={disconnectedPayments} timeZone={user.operatorTimezone} />
      <Card>
        <CardHeader>
          <CardTitle>Direct debits</CardTitle>
          <CardDescription>
            Each rent week is debited from the Renter&apos;s bank once it is charged, from the
            second week on. One-off charges (damage, excess, cleaning, fees) are only debited when
            you choose to, charge by charge, and never before the Renter has been emailed its
            invoice and given notice.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <RequiredFieldsNote />
          <ChoiceSettingForm
            setting="oneOffChargeCollection"
            label="A new one-off charge starts as"
            value={choiceSettingValue("oneOffChargeCollection", settings.oneOffChargeCollection)}
            hint="You can change it on each charge. Invoice only is safest: nothing disputed is taken from a bank without the Renter agreeing. Each new rental keeps the choice it was made with."
          />
          <NumberSettingForm
            setting="oneOffNoticeDays"
            label="Days' notice before a one-off charge is debited"
            hint="Counted from the day its invoice is emailed to the Renter, who is told the date. At least 3. Each new rental keeps the number it was made with."
            value={settings.oneOffNoticeDays}
          />
          <NumberSettingForm
            setting="secondTryWorkingDays"
            label="Try a failed debit again after this many working days"
            hint="When a Renter's bank does not pay a debit and gives no reason, it is tried once more this many working days (Monday to Friday) later, and the Renter is emailed the day. Never a third time. 0 turns the second try off. Stripe charges you a fee for each debit that fails. Each new rental keeps the number it was made with: rentals already made keep theirs (3 if they were made before this setting), so pause a rental's automatic debits to stop its second try."
            value={settings.secondTryWorkingDays}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Overdue</CardTitle>
          <CardDescription>
            When money still owing shows as Overdue in Needs attention, so you know who to follow
            up. Nothing is charged or sent to the Renter.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <RequiredFieldsNote />
          <NumberSettingForm
            setting="paymentGraceDays"
            label="Count as overdue after this many days"
            hint="Days after a charge was due. 0 counts it overdue the day after."
            value={settings.paymentGraceDays}
          />
        </CardContent>
      </Card>
    </AppShell>
  );
}
