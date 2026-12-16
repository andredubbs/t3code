import { T, useGT } from "gt-react";
import { Undo2Icon, PencilLineIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// A plain-language invocation works even on providers without a native skill picker.
// The instruction is visible in the editable draft and goes only to the selected agent on send.
const method =
  "Use prompt-upgrade to write one ready-to-send assignment. Return only the prompt. Don’t execute the underlying work. " +
  "Preserve my constraints, corrections and permissions. Start with what I should be able to do. " +
  "Apply Strategic Imagination’s full Reframe privately. Check competing explanations, verify practitioner terms in primary sources and borrow a working mechanism from a neighboring field. Keep private details out of searches.\n\n" +
  "Compare improving today’s approach with removing the need for it. Let a specific finding change the design. Include the hardest real example, the smallest test that could reverse the choice and how to prove the result in use at scale. ";

const idea = method + "Rewrite the idea below.\n\n";
const followUp =
  method +
  "Use our original goal and latest corrections to propose the next useful step. Avoid repeating completed work. If the goal is met, say so.";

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
            ? gt`Ask for a researched follow-up to this conversation when you send`
            : gt`Ask for a researched rewrite of your idea when you send`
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
