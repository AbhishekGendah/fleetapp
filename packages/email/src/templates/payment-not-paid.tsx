import { Text } from "@react-email/components";
import type { ReactElement } from "react";

import { EmailButton, EmailLayout, SmallPrint } from "./email-layout";

/** A payment the Renter's bank did not pay, as their email states it. */
export interface NotPaidPayment {
  kind: "debit" | "bond";
  /** Already worded, e.g. "$350.00". */
  amount: string;
  /** What a debit was for, one line per charge, e.g. "Rent, week from Thu 12 Nov"; none for a bond. */
  forLines: readonly string[];
  /** Whether this debit will be tried again and when, already worded; none for a bond. */
  nextTry: string | null;
}

export interface PaymentNotPaidEmailProps {
  /** Who it greets: the Renter, or a business Renter's contact. Never a driver. */
  renterName: string;
  operatorName: string;
  /** e.g. "1ABC234 Toyota Corolla". */
  rentalSummary: string;
  /** The payments this email is about; none when it only says the direct debit ended. */
  payments: readonly NotPaidPayment[];
  hasDirectDebitEnded: boolean;
  /** The Renter's own payments page, to set up a new direct debit or pay the bond; none if it can't be offered. */
  link: { url: string; validUntil: string } | null;
  /** The business's own "How to pay" text, a line each; none if it has not written one. */
  howToPayLines: readonly string[];
  /** How to reach the business, already worded to follow its name: " on 08 9123 4567 or at hello@example.com"; empty if neither. */
  contactWays: string;
}

/** The heading and the subject's start: about a payment, or about the direct debit alone. */
export function paymentNotPaidTitle(props: Pick<PaymentNotPaidEmailProps, "payments">): string {
  return props.payments.length > 0 ? "About your payment" : "About your direct debit";
}

const PAYMENT_NAMES = { debit: "direct debit", bond: "bond payment" } as const;

function paymentText(payment: NotPaidPayment): string {
  return `A ${PAYMENT_NAMES[payment.kind]} of ${payment.amount}`;
}

/** What was not paid: one payment in a sentence, several as a list. Only facts about these payments. */
function NotPaidPayments(props: PaymentNotPaidEmailProps): ReactElement | null {
  const [only, ...others] = props.payments;
  if (!only) {
    return null;
  }
  const whom = `to ${props.operatorName} for ${props.rentalSummary}`;
  if (others.length === 0) {
    return (
      <>
        <Text>
          {paymentText(only)} {whom} was not paid by your bank.
        </Text>
        {only.forLines.length > 0 ? <Text>It was for: {only.forLines.join("; ")}.</Text> : null}
        {only.nextTry ? <Text>{only.nextTry}</Text> : null}
      </>
    );
  }
  return (
    <>
      <Text>These payments {whom} were not paid by your bank:</Text>
      {props.payments.map((payment, index) => (
        <Text key={index}>
          {paymentText(payment)}
          {payment.forLines.length > 0 ? `, for: ${payment.forLines.join("; ")}` : ""}.
          {payment.nextTry ? ` ${payment.nextTry}` : ""}
        </Text>
      ))}
    </>
  );
}

/** The direct debit's end, and the way to a new one. */
function DirectDebitEnded(props: PaymentNotPaidEmailProps): ReactElement | null {
  if (!props.hasDirectDebitEnded) {
    return null;
  }
  return (
    <Text>
      The direct debit you set up for {props.operatorName} has ended, so no more payments can be
      taken from that bank account.{" "}
      {props.link
        ? "To keep paying by direct debit, set up a new one on your payments page."
        : `To keep paying by direct debit, ask ${props.operatorName} for a new link.`}
    </Text>
  );
}

function hasBond(props: PaymentNotPaidEmailProps): boolean {
  return props.payments.some((payment) => payment.kind === "bond");
}

/**
 * To a Renter whose bank did not pay a debit or a bond payment, or whose
 * direct debit ended (docs/plans/phase-4-slice-6.md, step 6b). Facts about
 * these payments only: never the bank's reason, a total owing, the word
 * "overdue" or a fee. It names the business and how to reach it (Spam Act
 * s 17: a factual message), and links only to the Renter's own payments page.
 */
export function PaymentNotPaidEmail(props: PaymentNotPaidEmailProps): ReactElement {
  const title = paymentNotPaidTitle(props);
  return (
    <EmailLayout
      preview={`${title} to ${props.operatorName}`}
      heading={title}
      senderName={props.operatorName}
    >
      <Text>Hi {props.renterName},</Text>
      <NotPaidPayments {...props} />
      <DirectDebitEnded {...props} />
      {props.link && hasBond(props) && !props.hasDirectDebitEnded ? (
        <Text>You can pay the bond again on your payments page.</Text>
      ) : null}
      {props.link ? <EmailButton href={props.link.url}>Open your payments page</EmailButton> : null}
      {props.howToPayLines.length > 0 ? (
        <>
          <Text>To pay another way:</Text>
          {props.howToPayLines.map((line, index) => (
            <Text key={index}>{line}</Text>
          ))}
        </>
      ) : (
        <Text>To pay another way, contact {props.operatorName}.</Text>
      )}
      <Text>
        Questions? Contact {props.operatorName}
        {props.contactWays}.
      </Text>
      {props.link ? (
        <SmallPrint>
          The link works until {props.link.validUntil}. The first time you open it on a phone, we
          will email you a code to type in. Your bank or card details are entered on Stripe&apos;s
          secure page, never in an email.
        </SmallPrint>
      ) : null}
    </EmailLayout>
  );
}
