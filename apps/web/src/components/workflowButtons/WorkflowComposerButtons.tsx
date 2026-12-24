import type { OrchestrationV2ConversationMessage as Message } from "@t3tools/contracts/orchestrationV2";
import { evaluateClientAcceptance, evaluateClientGuard } from "@t3tools/shared/promptUpgradeGuard";
import { T, useGT } from "gt-react";
import { FlagIcon, ListChecksIcon, LoaderCircleIcon, Undo2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { selectUpgradeHistory } from "../chat/upgradeAssignment";
import { reportUpgradeEvent, requestUpgrade } from "../chat/upgradeClient";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type WorkflowMode, workflowDraft } from "./seeds";

type Revision = { original: string; filled: string };

const reference = /!?\[[^\n]*?\]\(t3-context:\/\/v1\/[^\s)]+\)/g;

// Finish it and Check it. Each press writes a request for this thread into the
// composer. Undo restores the draft exactly; nothing posts until send.
function WorkflowButton({
  mode,
  prompt,
  messages,
  onReplace,
}: {
  readonly mode: WorkflowMode;
  readonly prompt: string;
  readonly messages: readonly Message[] | undefined;
  readonly onReplace: (expected: string, replacement: string) => boolean;
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState<Revision | null>(null);
  const active = useRef<AbortController | null>(null);
  if (revision && !prompt.includes(revision.filled)) setRevision(null);

  const name = mode === "finish" ? gt`Finish it` : gt`Check it`;
  const label = pending
    ? mode === "finish"
      ? gt`Cancel Finish it`
      : gt`Cancel Check it`
    : revision
      ? mode === "finish"
        ? gt`Undo Finish it`
        : gt`Undo Check it`
      : name;
  const disabled = !pending && !revision && !messages?.length;
  const hint = disabled
    ? gt`Nothing in this thread yet`
    : pending
      ? gt`Cancel and keep my draft`
      : revision
        ? gt`Return to my original draft`
        : mode === "finish"
          ? gt`Fill the composer with a request to finish this thread's work through to the outcome. Nothing posts until you send.`
          : gt`Fill the composer with a request to check each claim against what it should be checked against. Nothing posts until you send.`;

  async function press() {
    if (active.current) {
      active.current.abort();
      active.current = null;
      setPending(false);
      return;
    }
    if (revision) {
      const restored = prompt.replace(revision.filled, () => revision.original);
      if (onReplace(prompt, restored)) setRevision(null);
      return;
    }
    const refs = prompt.match(reference) ?? [];
    const typed = prompt.replace(reference, "").trim();
    const draft = workflowDraft(mode, typed);
    const human = (messages ?? []).filter(
      (m) =>
        !m.streaming &&
        !m.notification &&
        !m.scheduledTaskId &&
        !m.senderThreadId &&
        !m.linkedSender &&
        !m.workflowScript &&
        !m.idleCompaction &&
        !m.delegatedCompletion &&
        (m.role === "assistant" || m.createdBy === "user"),
    );
    const history = selectUpgradeHistory(draft, human, { anchorLatest: true });
    const latestUserText = human.findLast((m) => m.role === "user")?.text ?? "";
    const said = history
      .filter((m) => m.role === "user")
      .map((m) => m.text)
      .join("\n");
    const fill = (text: string, outcome: string) => {
      const filled = [text, ...refs].join(" ");
      if (onReplace(prompt, filled)) setRevision({ original: prompt, filled });
      reportUpgradeEvent({
        outcome,
        rule: mode,
        draftChars: typed.length,
        historyCount: history.length,
      });
    };
    // A thread that bans cloud rewrites or holds a secret still gets the
    // request, written locally from the seed and never sent anywhere.
    if (evaluateClientGuard({ draft, history, latestUserText })) {
      fill(draft, "workflow_local");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
      let text = draft;
      try {
        const written = await requestUpgrade({ draft, history }, signal);
        if (evaluateClientAcceptance(written, draft, said) === null) text = written;
      } catch {
        if (controller.signal.aborted) return;
      }
      if (controller.signal.aborted) return;
      fill(text, text === draft ? "workflow_fallback" : "workflow_press");
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
      }
    }
  }

  return (
    <SharedTooltipTrigger
      label={hint}
      render={
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={label}
          data-workflow-button={mode}
          disabled={disabled}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => void press()}
        />
      }
    >
      {pending ? (
        <LoaderCircleIcon className="animate-spin" aria-hidden="true" />
      ) : revision ? (
        <Undo2Icon aria-hidden="true" />
      ) : mode === "finish" ? (
        <FlagIcon aria-hidden="true" />
      ) : (
        <ListChecksIcon aria-hidden="true" />
      )}
      <span className="hidden sm:inline">
        {pending ? (
          <T>Cancel</T>
        ) : revision ? (
          <T>Undo</T>
        ) : mode === "finish" ? (
          <T>Finish it</T>
        ) : (
          <T>Check it</T>
        )}
      </span>
    </SharedTooltipTrigger>
  );
}

export function WorkflowComposerButtons(props: {
  readonly prompt: string;
  readonly messages: readonly Message[] | undefined;
  readonly onReplace: (expected: string, replacement: string) => boolean;
}) {
  return (
    <>
      <WorkflowButton mode="finish" {...props} />
      <WorkflowButton mode="check" {...props} />
    </>
  );
}
