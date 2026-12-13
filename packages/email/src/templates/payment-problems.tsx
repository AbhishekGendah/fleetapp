import { Link, Text } from "@react-email/components";
import type { ReactElement } from "react";

import { EmailLayout, SmallPrint } from "./email-layout";

/** One thing the business is told about: a payment not paid, or a direct debit that ended. */
export interface PaymentProblem {
  kind: "debit" | "bond" | "direct_debit_ended";
  /** What became of the payment is not known, so it is never called "not paid". */
  isToCheck?: boolean;
  /** Already worded, e.g. "$350.00"; none for a direct debit that ended. */
  amount: string | null;
  renterName: string;
  /** e.g. "1ABC234 Toyota Corolla". */
  rentalSummary: string;
  /** What a debit was for, one line per charge. */
  forLines: readonly string[];
  /** Why, in plain words. */
  reason: string;
  /** What happens next, e.g. "No automatic second try"; none when nothing does. */
  nextStep: string | null;
  /** What the Renter has been told, e.g. "An email was sent to the Renter on Mon 14 Dec". */
  renterTold: string;
  rentalUrl: string;
}

export interface PaymentProblemsEmailProps {
  problems: readonly PaymentProblem[];
  /** How many more are waiting than this email lists. */
  moreCount: number;
  /** The business's Needs attention page. */
  attentionUrl: string;
}

/** A problem's own heading: "Direct debit of $350.00 not paid", "Bond payment to check", "Direct debit ended". */
export function paymentProblemTitle(
  problem: Pick<PaymentProblem, "kind" | "amount" | "isToCheck">,
): string {
  if (problem.kind === "direct_debit_ended") {
    return "Direct debit ended";
  }
  const name = problem.kind === "bond" ? "Bond payment" : "Direct debit";
  const standing = problem.isToCheck ? "to check" : "not paid";
  return problem.amount ? `${name} of ${problem.amount} ${standing}` : `${name} ${standing}`;
}

/**
 * The email's heading and subject: the one problem's own heading without
 * its amount, or how many there are. Never a Renter's name (a subject
 * shows on a locked phone).
 */
export function paymentProblemsTitle(props: Pick<PaymentProblemsEmailProps, "problems">): string {
  const [only, ...others] = props.problems;
  if (only && others.length === 0) {
    return paymentProblemTitle({ kind: only.kind, isToCheck: only.isToCheck, amount: null });
  }
  return `${props.problems.length} payment problems to look at`;
}

function Problem(props: { problem: PaymentProblem }): ReactElement {
  const { problem } = props;
  return (
    <Text>
      <strong>{paymentProblemTitle(problem)}</strong>
      <br />
      {problem.renterName}, {problem.rentalSummary}
      {problem.forLines.length > 0 ? (
        <>
          <br />
          For: {problem.forLines.join("; ")}
        </>
      ) : null}
      <br />
      {problem.reason}.
      {problem.nextStep ? (
        <>
          <br />
          {problem.nextStep}.
        </>
      ) : null}
      <br />
      {problem.renterTold}.
      <br />
      <Link href={problem.rentalUrl}>Open the rental</Link>
    </Text>
  );
}

/**
 * To the business itself: the payments that were not paid and the direct
 * debits that ended since its last such email (docs/plans/phase-4-slice-6.md,
 * step 6b), each with its Renter, rental, amount, reason and what happens
 * next.
 */
export function PaymentProblemsEmail(props: PaymentProblemsEmailProps): ReactElement {
  const title = paymentProblemsTitle(props);
  return (
    <EmailLayout preview={title} heading={title}>
      {props.problems.map((problem, index) => (
        <Problem key={index} problem={problem} />
      ))}
      {props.moreCount > 0 ? (
        <Text>
          And {props.moreCount} more, in the next email and on your{" "}
          <Link href={props.attentionUrl}>Needs attention</Link> list.
        </Text>
      ) : null}
      <SmallPrint>
        Everything that needs a look is on your{" "}
        <Link href={props.attentionUrl}>Needs attention</Link> list.
      </SmallPrint>
    </EmailLayout>
  );
}
