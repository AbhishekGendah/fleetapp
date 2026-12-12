"use client";

import { centsForEditing, fieldErrorsOf, formatCents, requiredDollars } from "@fleetapp/core";
import { Checkbox } from "@fleetapp/ui/checkbox";
import { FormSection } from "@fleetapp/ui/form-section";
import type { FormFields } from "@fleetapp/ui/use-form-fields";
import * as React from "react";

import { REQUIRED_MANUAL_PAYMENT_FIELDS } from "../lib/money/manual-payment-input";
import { paymentForSummary, tickedOwingCents, type OwingChoice } from "../lib/money/payment-for";
import {
  namedLineIdsIn,
  namedLinesText,
  RENTAL_PAYMENT_FIELDS,
  rentalPaymentInputSchema,
  type RentalPaymentField,
} from "../lib/money/rental-payment-input";
import { ChangeFormShell, useChangeForm } from "./change-form-shell";
import { ManualPaymentBoxes, type ChangeAction } from "./money-forms";

/** What one owing line says in the list: what it is, its own words, what is owing, and any debit for it. */
function ChoiceLabel({ choice }: { choice: OwingChoice }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5 py-2">
      <span className="font-semibold">{choice.title}</span>
      <span className="text-muted-foreground break-words">{choice.detail}</span>
      <span className="text-muted-foreground">{formatCents(choice.owingCents)} owing</span>
      {choice.note ? <span className="text-attention font-medium">{choice.note}</span> : null}
    </span>
  );
}

/** The amount a box holds, in cents; null while it holds none. */
function centsIn(text: string): number | null {
  const amount = requiredDollars.safeParse(text);
  return amount.success ? amount.data : null;
}

/**
 * The lines ticked, kept in the form's own values, and what ticking does:
 * they are updated, and the amount follows the ticks for as long as it
 * still holds what the form itself put there (the amount it opened with,
 * or the ticked total). Once the person has typed another amount it is
 * left alone.
 */
function useTickedLines(
  fields: FormFields<RentalPaymentField>,
  choices: readonly OwingChoice[],
  startingAmount: string,
) {
  const [filledInCents, setFilledInCents] = React.useState(() => centsIn(startingAmount));
  const listedIds = new Set(choices.map((choice) => choice.lineId));
  // A line paid since the form opened leaves the list (the page is read again after a refused
  // save): it is no longer ticked, nor sent. Read here, not put right in the form's own values,
  // because changing a value hides the answer that says why the save was refused.
  const tickedIds = namedLineIdsIn(fields.values.namedLineIds).filter((lineId) =>
    listedIds.has(lineId),
  );
  const { setValue } = fields;

  function toggle(lineId: string): void {
    const next = tickedIds.includes(lineId)
      ? tickedIds.filter((tickedId) => tickedId !== lineId)
      : [...tickedIds, lineId];
    setValue("namedLineIds", namedLinesText(next));
    if (centsIn(fields.values.amountCents) !== filledInCents) {
      return;
    }
    const amount =
      next.length > 0 ? centsForEditing(tickedOwingCents(choices, next)) : startingAmount;
    setValue("amountCents", amount);
    setFilledInCents(centsIn(amount));
  }

  return { tickedIds, toggle, sentText: namedLinesText(tickedIds) };
}

/**
 * "What is it for?": the owing lines to tick, and one line saying what the
 * payment will do as it stands. `problem` is what the server or the form's
 * own check says of the ticks (they travel in a box nobody sees, so it is
 * said here).
 */
function WhatForSection(props: {
  choices: readonly OwingChoice[];
  tickedIds: readonly string[];
  onToggle: (lineId: string) => void;
  summary: string;
  problem: string | undefined;
}) {
  return (
    <FormSection title="What is it for?">
      <p className="text-muted-foreground text-sm">
        Tick nothing and it pays the oldest charge first.
      </p>
      <div className="divide-border flex flex-col divide-y">
        {props.choices.map((choice) => (
          <Checkbox
            key={choice.lineId}
            className="items-start [&>input]:mt-2.5 [&>input]:shrink-0"
            checked={props.tickedIds.includes(choice.lineId)}
            onChange={() => props.onToggle(choice.lineId)}
            label={<ChoiceLabel choice={choice} />}
          />
        ))}
      </div>
      {props.problem ? (
        <p role="alert" className="text-destructive text-sm font-medium">
          {props.problem}
        </p>
      ) : null}
      <p
        className="bg-accent text-teal-dark rounded-md px-3 py-2 text-sm font-semibold"
        aria-live="polite"
      >
        {props.summary}
      </p>
    </FormSection>
  );
}

/**
 * Money received by bank transfer or cash on a rental
 * (docs/plans/hand-payment-names-its-charge.md): as any money received by
 * hand, and the business may tick which owing lines it is for. Ticking
 * nothing pays the oldest charge first.
 */
export function RentalPaymentForm(props: {
  action: ChangeAction;
  today: string;
  initialValues: Record<RentalPaymentField, string>;
  owingChoices: readonly OwingChoice[];
  /** Said before saving, e.g. a debit already on its way (slice 5). */
  warning?: string;
}) {
  const form = useChangeForm({
    action: props.action,
    fields: RENTAL_PAYMENT_FIELDS,
    initialValues: props.initialValues,
    validate: (values) => fieldErrorsOf(rentalPaymentInputSchema(props.today).safeParse(values)),
    isRequired: (field) => field !== "namedLineIds" && REQUIRED_MANUAL_PAYMENT_FIELDS.has(field),
  });
  const { fields } = form;
  const ticked = useTickedLines(fields, props.owingChoices, props.initialValues.amountCents);
  const summary = paymentForSummary(centsIn(fields.values.amountCents), {
    count: ticked.tickedIds.length,
    owingCents: tickedOwingCents(props.owingChoices, ticked.tickedIds),
  });
  const whatFor =
    props.owingChoices.length > 0 ? (
      <WhatForSection
        choices={props.owingChoices}
        tickedIds={ticked.tickedIds}
        onToggle={ticked.toggle}
        summary={summary}
        problem={fields.errorFor("namedLineIds")}
      />
    ) : null;
  return (
    <ChangeFormShell form={form} submitLabel="Record payment">
      {props.warning ? <p className="text-sm font-medium">{props.warning}</p> : null}
      <input type="hidden" name="namedLineIds" value={ticked.sentText} />
      <ManualPaymentBoxes fields={fields} today={props.today} afterAmount={whatFor} />
    </ChangeFormShell>
  );
}
