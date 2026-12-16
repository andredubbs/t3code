import type { OrchestrationV2ConversationMessage as Message } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { LoaderCircleIcon, PencilLineIcon, Redo2Icon, Undo2Icon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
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
// The explicit editor accepts discussion of the feature itself. Keep Tab's
// stricter instruction and tone filters out of ordinary product vocabulary.
const meta = (text: string) =>
  generatorInstructions.test(text.replace(/\bprompt[- ]upgrade\b/gi, "editor"));
const permission =
  /\b(?:i (?:approve|authorize|consent)|you have (?:my )?(?:approval|permission)|skip (?:the )?approval)\b/i;
function acceptable(text: string, draft: string) {
  const normalize = (value: string) => value.trim().replace(/\s+/g, " ");
  if (!text.trim() || text.trim() === "NO_CHANGE" || normalize(text) === normalize(draft))
    return false;
  if (
    meta(text) ||
    permission.test(text) ||
    containsCredential.test(text) ||
    /^(?:\s*[/<$])|t3-context:/i.test(text)
  )
    return false;
  // A quoted word already in the draft is different from new pressure.
  const terms = text.match(new RegExp(pressure.source, "gi")) ?? [];
  return terms.every((term) => draft.toLowerCase().includes(term.toLowerCase()));
}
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
  const [clarify, setClarify] = useState<string | null>(null);
  if (clarify !== null && clarify !== prompt) setClarify(null);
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
  async function upgrade(focus = "") {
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
    const plain = prompt.replace(reference, "").trim();
    const marker = /(?:^|\s)\$prompt-upgrade$/i.test(plain);
    const source = marker ? plain.replace(/\$prompt-upgrade$/i, "").trim() : plain;
    const draft = focus ? [source, focus].filter(Boolean).join("\n\n") : source;
    setClarify(null);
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
      meta(draft) ||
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
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]);
      const input = { draft, history };
      let text = await requestUpgrade(input, signal);
      if (signal.aborted) return;
      if (!acceptable(text, draft)) {
        // Retry from the original evidence. Never send rejected output back
        // to the editor. Both attempts share one cancellation and deadline.
        text = await requestUpgrade(input, signal, true);
        if (signal.aborted) return;
        if (!acceptable(text, draft)) {
          text = resumeEvaluation(draft, history);
          if (text === "NO_CHANGE") {
            setClarify(prompt);
            return;
          }
        }
      }
      const upgraded = [
        text,
        ...(marker && !text.includes("$prompt-upgrade") ? ["$prompt-upgrade"] : []),
        ...refs,
      ].join(" ");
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
  if (clarify === prompt) {
    return (
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) setClarify(null);
        }}
      >
        <PopoverTrigger render={<Button type="button" variant="ghost" size="sm" />}>
          <PencilLineIcon aria-hidden="true" />
          <T>Upgrade prompt</T>
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" className="w-[min(23rem,calc(100vw-2rem))]">
          <PopoverTitle>
            <T>What should the rewrite focus on?</T>
          </PopoverTitle>
          <p className="my-2 text-sm text-muted-foreground">
            <T>Your draft is still editable. Choose a direction or add a detail in the composer.</T>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void upgrade(
                  "Make the intended outcome and its constraints explicit without adding scope.",
                )
              }
            >
              <T>Clarify the outcome</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void upgrade("Which assumption is worth checking before deciding what to do?")
              }
            >
              <T>Question the premise</T>
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setClarify(null)}>
              <T>Keep draft</T>
            </Button>
          </div>
        </PopoverPopup>
      </Popover>
    );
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
