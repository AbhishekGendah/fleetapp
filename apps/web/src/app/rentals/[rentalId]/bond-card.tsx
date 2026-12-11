import {
  BOND_MOVEMENT_KIND_LABELS,
  bondHeldUntil,
  bondOnItsWayText,
  bondUnconfirmedText,
  formatCalendarDate,
  formatCents,
  formatDateTimeInTimeZone,
  operatorSettingsSchema,
  PAYMENT_METHOD_LABELS,
  readSettings,
  todayInTimeZone,
} from "@fleetapp/core";
import { Badge } from "@fleetapp/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, SectionLabel } from "@fleetapp/ui/card";
import { FormDialog } from "@fleetapp/ui/form-dialog";
import { RecordItem, RecordList } from "@fleetapp/ui/record-list";
import { Plus, Undo2 } from "lucide-react";

import { DetailLines } from "../../../components/detail-lines";
import { appDb } from "../../../lib/app-db";
import {
  BOND_OPEN_STATUSES,
  loadBondAccount,
  type BondAccount,
  type BondMovementRow,
} from "../../../lib/bonds/bond-account";
import { bondReceivedStart } from "../../../lib/bonds/bond-input";
import type { RentalDetail } from "../../../lib/rentals/rental-queries";
import type { RentalClock } from "../../../lib/rentals/rental-records";
import type { SignedInUser } from "../../../lib/require-user";
import { recordBondReceivedAction, reverseBondMovementAction } from "./bond-actions";
import { CorrectionForm, ManualPaymentForm } from "../../../components/money-forms";

function entryTitle(movement: BondMovementRow): string {
  const kind = BOND_MOVEMENT_KIND_LABELS[movement.kind];
  return movement.method ? `${kind} · ${PAYMENT_METHOD_LABELS[movement.method]}` : kind;
}

function entryDetails(movement: BondMovementRow, account: BondAccount): React.ReactNode {
  const corrected = account.movements.find((other) => other.id === movement.reversesId);
  return (
    <>
      <span>{formatCalendarDate(movement.occurredOn)}</span>
      {movement.reference ? <span>Reference {movement.reference}</span> : null}
      {corrected ? (
        <span>
          Cancels the {BOND_MOVEMENT_KIND_LABELS[corrected.kind].toLowerCase()} entry of{" "}
          {formatCalendarDate(corrected.occurredOn)}
        </span>
      ) : null}
      {movement.note ? <span>Why: {movement.note}</span> : null}
    </>
  );
}

function BondEntries({ rentalId, account }: { rentalId: string; account: BondAccount }) {
  const correctedIds = new Set(account.movements.map((movement) => movement.reversesId));
  return (
    <RecordList label="Bond entries">
      {account.movements.map((movement) => (
        <RecordItem
          key={movement.id}
          title={entryTitle(movement)}
          aside={correctedIds.has(movement.id) ? <Badge>Corrected</Badge> : null}
          amount={formatCents(movement.amountCents)}
          details={entryDetails(movement, account)}
          actions={
            account.reversibleIds.has(movement.id) ? (
              <FormDialog
                triggerLabel="Correct"
                title="Correct this bond entry"
                triggerIcon={<Undo2 aria-hidden />}
              >
                <CorrectionForm
                  action={reverseBondMovementAction.bind(null, rentalId, movement.id)}
                  label="Why is it being corrected?"
                  hint="E.g. entered twice, or the wrong amount. The entry stays in the list, cancelled out."
                  submitLabel="Correct this entry"
                />
              </FormDialog>
            ) : null
          }
        />
      ))}
    </RecordList>
  );
}

/**
 * The rental's bond: what is required, held and still to receive (worked out
 * from the entries, never stored), every entry, and recording bond received
 * by bank transfer or cash. Card and direct debit come with Stripe.
 */
/** The bond is kept this long after the car came back, under the rental's own settings (rule 14). */
function heldUntil(rental: RentalDetail, returnedAt: Date, timeZone: string): string {
  const settings = readSettings(operatorSettingsSchema, rental.settingsSnapshot);
  return bondHeldUntil(returnedAt, settings.bondHoldDaysAfterReturn, timeZone);
}

/**
 * Until when the Renter may still be able to pay on a Stripe page the
 * disconnect cut off, in the business's time; nothing once it is past.
 * Paid at Stripe after the business has looked would be missed, so it is
 * told to check after then (review B-2 of
 * docs/plans/bond-at-stripe-disconnect.md).
 */
function pagePayableUntilText(account: BondAccount, clock: RentalClock): string | null {
  const lastsUntil = account.unconfirmedPageExpiresAt;
  return lastsUntil && lastsUntil.getTime() > clock.now.getTime()
    ? formatDateTimeInTimeZone(lastsUntil, clock.timeZone)
    : null;
}

export async function BondCard({
  rental,
  user,
  clock,
}: {
  rental: RentalDetail;
  user: SignedInUser;
  clock: RentalClock;
}) {
  const account = await loadBondAccount(appDb, user.operatorId, rental);
  if (rental.bondCents === 0 && account.movements.length === 0) {
    return null;
  }
  const today = todayInTimeZone(clock.now, clock.timeZone);
  const canReceive = BOND_OPEN_STATUSES.has(rental.status) && account.toReceiveByHandCents > 0;
  // Money that arrived on a booking since cancelled is owed back (review A5-8).
  const toRefundCents = rental.status === "cancelled" ? account.heldCents : 0;
  return (
    <Card>
      <CardHeader>
        <SectionLabel>Bond</SectionLabel>
        <CardDescription>
          Entries are never changed: a mistake is corrected by an entry that cancels it. No GST
          applies to a bond.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <DetailLines
          lines={[
            ["Required", formatCents(rental.bondCents)],
            ["Held now", formatCents(account.heldCents)],
            ["Still to receive", formatCents(account.owingCents)],
            ...(account.onItsWayCents > 0
              ? ([["On its way by bank debit", formatCents(account.onItsWayCents)]] as const)
              : []),
            ...(rental.returnedAt
              ? ([
                  [
                    "Held until",
                    formatCalendarDate(heldUntil(rental, rental.returnedAt, clock.timeZone)),
                  ],
                ] as const)
              : []),
          ]}
        />
        {account.onItsWayCents > 0 ? (
          <p className="text-sm">
            {bondOnItsWayText(account.onItsWayCents)} It counts as held once it clears. If it
            bounces, you can record the bond then.
          </p>
        ) : null}
        {account.owingCents > 0 && account.unconfirmedCents > 0 ? (
          <p role="status" className="text-attention text-sm font-medium">
            {bondUnconfirmedText(account, {
              canRecordByHand: BOND_OPEN_STATUSES.has(rental.status),
              pagePayableUntilText: pagePayableUntilText(account, clock),
            })}
          </p>
        ) : null}
        {toRefundCents > 0 ? (
          <p role="status" className="text-attention text-sm font-medium">
            Bond to refund: {formatCents(toRefundCents)}. This booking was cancelled, so the bond is
            owed back. Refund a Stripe payment from your Stripe dashboard: the refund then shows
            here by itself.
          </p>
        ) : null}
        {account.movements.length > 0 ? (
          <BondEntries rentalId={rental.id} account={account} />
        ) : null}
        {account.movements.some((movement) => movement.isFromStripe) ? (
          <p className="text-muted-foreground text-sm">
            Entries from Stripe are put right only in your Stripe dashboard (a refund there), which
            shows here by itself.
          </p>
        ) : null}
        {canReceive ? (
          <FormDialog
            triggerLabel="Record bond received"
            title="Record bond received"
            triggerIcon={<Plus aria-hidden />}
            isMainAction
          >
            <ManualPaymentForm
              action={recordBondReceivedAction.bind(null, rental.id)}
              today={today}
              initialValues={bondReceivedStart(account.toReceiveByHandCents, today)}
              submitLabel="Record bond"
            />
          </FormDialog>
        ) : null}
      </CardContent>
    </Card>
  );
}
