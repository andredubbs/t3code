import { T, useGT } from "gt-react";
import { Undo2Icon, PencilLineIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// A plain-language invocation works even on providers without a native skill picker.
// The instruction is visible in the editable draft and goes only to the selected agent on send.
const method =
  "Use prompt-upgrade privately. Improve the approach and carry out my request in this thread now. " +
  "Return the result. Only give me a rewritten prompt if I specifically ask for one. " +
  "Keep my scope, corrections and permissions. Advice stays advice. For open-ended work, apply the full Reframe internally, verify primary sources, borrow from adjacent fields and challenge unnecessary steps. Verify what you deliver. ";

const idea = method + "My request:\n\n";
const followUp =
  method +
  "Use our original goal and latest corrections. Continue only unfinished authorized work. Respect stops and pending decisions. If complete, say so.";

function upgradePrefix(prompt: string) {
  return prompt.startsWith(idea) ? idea : prompt.startsWith(followUp) ? followUp : "";
}

export function PromptUpgradeButton({
  prompt,
  hasHistory,
  onReplace,
}: {
  readonly prompt: string;
  readonly hasHistory: boolean;
  readonly onReplace: (expected: string, length: number, replacement: string) => void;
}) {
  const gt = useGT();
  const prefix = upgradePrefix(prompt);
  const undo = prefix.length > 0;
  const follow = hasHistory && prompt.length === 0;
  const label = undo ? gt`Undo prompt upgrade` : gt`Upgrade prompt`;
  return (
    <SharedTooltipTrigger
      label={
        undo
          ? gt`Remove the upgrade instructions and keep your draft`
          : follow
            ? gt`When you send, improve the approach and continue the unfinished work here`
            : gt`When you send, improve the request privately and do the work here`
      }
      render={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={label}
          className="me-1"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => onReplace(prompt, prefix.length, undo ? "" : follow ? followUp : idea)}
        />
      }
    >
      {undo ? <Undo2Icon aria-hidden="true" /> : <PencilLineIcon aria-hidden="true" />}
      <span className="hidden sm:inline">{undo ? <T>Undo upgrade</T> : <T>Upgrade prompt</T>}</span>
    </SharedTooltipTrigger>
  );
}
