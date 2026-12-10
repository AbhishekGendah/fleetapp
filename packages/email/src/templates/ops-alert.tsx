import { Text } from "@react-email/components";
import type { ReactElement } from "react";

import { EmailLayout, SmallPrint } from "./email-layout";

export interface OpsAlertEmailProps {
  /** What happened, in a few words: the email's subject and heading. */
  heading: string;
  /** One sentence saying what this is about. */
  intro: string;
  /** Each thing to look at, already worded: counts and our own IDs only, never a person's details (rule 7). */
  lines: readonly string[];
  /** What to do about it. */
  advice: string;
}

/** To AGS, when something outside a nightly run's own report needs a person to look. */
export function OpsAlertEmail(props: OpsAlertEmailProps): ReactElement {
  return (
    <EmailLayout preview={props.heading} heading={props.heading}>
      <Text>{props.intro}</Text>
      {props.lines.map((line) => (
        <Text key={line}>{line}</Text>
      ))}
      <SmallPrint>{props.advice}</SmallPrint>
    </EmailLayout>
  );
}
