import type { OrchestrationV2ConversationMessage as Message } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { LoaderCircleIcon, PencilLineIcon, Redo2Icon, Undo2Icon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { resumeEvaluation, selectUpgradeHistory } from "./upgradeAssignment";
import { generatorInstructions, pressure, stop } from "./strategicBrief";
import { requestUpgrade } from "./upgradeClient";

type Revision = { original: string; upgraded: string; restored?: string };
const containsCredential =
  /\b(?:password|secret|api[_ -]?key|(?:access|auth)[_ -]?token)\s*[:=]|\bbearer\s+[\w.-]+|-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-|ghp_|github_pat_)[\w-]{16,}/i;
const restricted = (text: string) =>
  containsCredential.test(text) ||
  /\b(?:local[- ]only|on[- ]device only|do not (?:send|upload|share)|no (?:cloud|remote) (?:models?|providers?))/i.test(
    text,
  );
const reference = /!?\[[^\]\n]*\]\(t3-context:\/\/v1\/[^\s)]+\)/g;

export function PromptUpgradeButton({
  prompt,
  messages,
  children,
  onReplace,
}: {
  readonly prompt: string;
  readonly children: React.ReactNode;
  readonly messages: readonly Message[] | undefined;
  readonly onReplace: (expected: string, replacement: string) => boolean;
}) {
  const gt = useGT();
  const [revision, setRevision] = useState<Revision | null>(null);
  const [pending, setPending] = useState(false);
  const active = useRef<{ source: string; controller: AbortController } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the in-flight editor when its source draft changes or leaves the composer
  useLayoutEffect(
    () => () => {
      if (active.current?.source === prompt) active.current.controller.abort();
    },
    [prompt],
  );
  if (
    revision &&
    ((!prompt && revision.restored !== "") ||
      (revision.restored !== undefined && revision.restored !== prompt))
  )
    setRevision(null);

  const redo = revision?.restored !== undefined;
  const disabled = !pending && !revision && !prompt.trim() && !messages?.length;
  const label = pending
    ? gt`Cancel upgrade`
    : redo
      ? gt`Restore edited upgrade`
      : revision
        ? gt`Undo prompt upgrade`
        : gt`Upgrade prompt`;
  const hint = disabled
    ? gt`Write an idea first`
    : pending
      ? gt`Cancel and keep my draft`
      : redo
        ? gt`Restore the upgraded draft with my edits`
        : revision
          ? gt`Return to my original draft`
          : gt`Rewrite here with Claude using relevant messages from this thread. Nothing posts to the thread.`;
  async function upgrade() {
    if (active.current) {
      active.current.controller.abort();
      active.current = null;
      setPending(false);
      return;
    }
    if (revision) {
      if (redo) {
        if (onReplace(prompt, revision.upgraded))
          setRevision({ original: revision.original, upgraded: revision.upgraded });
        return;
      }
      // Preserve text added before or after the suggestion. An edit inside the
      // rewrite has no reliable mapping back, so keep it intact as a redo.
      const intact = prompt.includes(revision.upgraded);
      const restored = intact
        ? prompt.replace(revision.upgraded, () => revision.original)
        : revision.original;
      if (onReplace(prompt, restored))
        setRevision(intact ? null : { original: revision.original, upgraded: prompt, restored });
      return;
    }
    const refs = prompt.match(reference) ?? [];
    const draft = prompt.replace(reference, "").trim();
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
    const history = selectUpgradeHistory(draft || "continue this", human);
    if (!draft && !history.length) {
      toastManager.add({ type: "info", title: gt`Write an idea first` });
      return;
    }
    if (
      generatorInstructions.test(draft) ||
      stop.test(draft) ||
      restricted(draft) ||
      human.some((m) => m.role === "user" && restricted(m.text)) ||
      history.some((m) => restricted(m.text)) ||
      draft.length > 8000 ||
      draft.includes("t3-context:")
    ) {
      toastManager.add({
        type: "info",
        title: gt`This draft needs local editing. Nothing was sent.`,
      });
      return;
    }
    const controller = new AbortController();
    active.current = { source: prompt, controller };
    setPending(true);
    try {
      const candidate = await requestUpgrade(
        { draft, history },
        AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]),
      );
      if (controller.signal.aborted) return;
      // Never insert filtered output. A clearly unfinished comparison can be
      // resumed using safe, local wording drawn from the original context.
      const rejected =
        !candidate.trim() ||
        candidate === "NO_CHANGE" ||
        candidate === draft ||
        generatorInstructions.test(candidate) ||
        pressure.test(candidate) ||
        containsCredential.test(candidate);
      const text = rejected ? resumeEvaluation(draft, history) : candidate;
      if (text === "NO_CHANGE") {
        toastManager.add({ type: "info", title: gt`No clear improvement. Kept your draft.` });
        return;
      }
      const upgraded = [text, ...refs].join(" ");
      if (onReplace(prompt, upgraded)) setRevision({ original: prompt, upgraded });
    } catch {
      if (!controller.signal.aborted)
        toastManager.add({
          type: "error",
          title: gt`Upgrade unavailable. Your draft is unchanged.`,
        });
    } finally {
      if (active.current?.controller === controller) {
        active.current = null;
        setPending(false);
      }
    }
  }
  return (
    <>
      {" "}
      <SharedTooltipTrigger
        label={hint}
        render={
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={label}
            disabled={disabled}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => void upgrade()}
          />
        }
      >
        {pending ? (
          <LoaderCircleIcon className="animate-spin" aria-hidden="true" />
        ) : redo ? (
          <Redo2Icon aria-hidden="true" />
        ) : revision ? (
          <Undo2Icon aria-hidden="true" />
        ) : (
          <PencilLineIcon aria-hidden="true" />
        )}
        <span className="hidden sm:inline">
          {pending ? (
            <T>Cancel</T>
          ) : redo ? (
            <T>Restore edit</T>
          ) : revision ? (
            <T>Undo upgrade</T>
          ) : (
            <T>Upgrade prompt</T>
          )}
        </span>
      </SharedTooltipTrigger>
      {!pending && !revision ? children : null}
    </>
  );
}
