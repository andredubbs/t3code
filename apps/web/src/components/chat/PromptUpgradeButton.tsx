import type { OrchestrationV2ConversationMessage as Message } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, LoaderCircleIcon, PencilLineIcon, Redo2Icon, Undo2Icon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  evaluateClientAcceptance,
  evaluateClientGuard,
} from "@t3tools/shared/promptUpgradeGuard";
import { recoverUpgrade, selectUpgradeHistory } from "./upgradeAssignment";
import { reportUpgradeEvent, requestUpgrade } from "./upgradeClient";

type Revision = { original: string; upgraded: string; restored?: string };
const reference = /!?\[[^\n]*?\]\(t3-context:\/\/v1\/[^\s)]+\)/g;

export function PromptUpgradeButton({
  prompt,
  messages,
  suggestedPrompt,
  children,
  onReplace,
}: {
  readonly prompt: string;
  readonly children: React.ReactNode;
  readonly messages: readonly Message[] | undefined;
  readonly suggestedPrompt?: string | null;
  readonly onReplace: (expected: string, replacement: string) => boolean;
}) {
  const gt = useGT();
  const [revision, setRevision] = useState<Revision | null>(null);
  const [pending, setPending] = useState(false);
  // The draft the editor last left unchanged. Shown until the draft changes.
  const [kept, setKept] = useState<string | null>(null);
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
  if (kept !== null && (kept !== prompt || revision)) setKept(null);

  const redo = revision?.restored !== undefined;
  const disabled = !pending && !revision && !prompt.trim() && !messages?.length;
  const label = pending
    ? gt`Cancel upgrade`
    : redo
      ? gt`Restore edited upgrade`
      : revision
        ? gt`Undo prompt upgrade`
        : kept !== null
          ? gt`Upgrade prompt again`
          : gt`Upgrade prompt`;
  const hint = disabled
    ? gt`Write an idea first`
    : pending
      ? gt`Cancel and keep my draft`
      : redo
        ? gt`Restore the upgraded draft with my edits`
        : revision
          ? gt`Return to my original draft`
          : kept !== null
            ? gt`Nothing useful to add, so your draft is unchanged. Click to try a different approach.`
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
    const plain = prompt.replace(reference, "").trim();
    const marker = /(?:^|\s)\$prompt-upgrade$/i.test(plain);
    const draft = marker ? plain.replace(/\$prompt-upgrade$/i, "").trim() : plain;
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
    const fromSuggestion =
      !!suggestedPrompt &&
      !!draft &&
      (draft.includes(suggestedPrompt.slice(0, 60)) ||
        suggestedPrompt.includes(draft.slice(0, 60)));
    const history = selectUpgradeHistory(draft || "continue this", human, {
      anchorLatest: fromSuggestion,
    });
    if (!draft && !history.length) {
      toastManager.add({ type: "info", title: gt`Write an idea first` });
      return;
    }
    const latestUserText = human.findLast((m) => m.role === "user")?.text ?? "";
    const localBlock = evaluateClientGuard({ draft, history, latestUserText });
    if (localBlock) {
      reportUpgradeEvent({
        outcome: "client_local_blocked",
        rule: localBlock.rule,
        draftChars: draft.length,
        historyCount: history.length,
      });
      toastManager.add({
        type: "info",
        title:
          localBlock.rule === "draft_too_long"
            ? gt`This draft is too long for inline upgrade. Nothing was sent.`
            : gt`This draft needs local editing. Nothing was sent.`,
      });
      return;
    }
    const said = history
      .filter((m) => m.role === "user")
      .map((m) => m.text)
      .join("\n");
    const fits = (candidate: string) => evaluateClientAcceptance(candidate, draft, said) === null;
    setKept(null);
    const controller = new AbortController();
    active.current = { source: prompt, controller };
    setPending(true);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]);
      const input = { draft, history };
      // An echoed complaint about a control can be cleaned locally. Never
      // excuse newly generated insults or authorization on that basis.
      const edit = async (repair = false) => {
        const result = await requestUpgrade(input, signal, repair);
        return result.replace(/\b(?:stupid|damn|fucking) ([a-z][\w-]*)/gi, (phrase, noun) =>
          history.some(
            (m) => m.role === "user" && m.text.toLowerCase().includes(phrase.toLowerCase()),
          )
            ? noun
            : phrase,
        );
      };
      let text: string;
      try {
        text = await edit();
        if (controller.signal.aborted) return;
        // Retry once from the original evidence, under the same deadline.
        if (!fits(text) && !signal.aborted) text = await edit(true);
      } catch (error) {
        if (controller.signal.aborted) return;
        text = recoverUpgrade(draft, history);
        if (!fits(text)) throw error;
      }
      if (controller.signal.aborted) return;
      if (!fits(text)) {
        const finalReason = evaluateClientAcceptance(text, draft, said)?.rule ?? "rejected";
        text = recoverUpgrade(draft, history);
        if (!fits(text)) {
          reportUpgradeEvent({
            outcome: "client_draft_kept",
            rule: finalReason,
            draftChars: draft.length,
            historyCount: history.length,
          });
          // Leave the draft exactly as written and say so beside the button.
          setKept(prompt);
          return;
        }
      }
      const upgraded = [
        text,
        ...(marker && !text.includes("$prompt-upgrade") ? ["$prompt-upgrade"] : []),
        ...refs,
      ].join(" ");
      if (onReplace(prompt, upgraded)) {
        setRevision({ original: prompt, upgraded });
      } else {
        reportUpgradeEvent({
          outcome: "client_replace_failed",
          rule: "draft_changed_or_unmounted",
          draftChars: draft.length,
          historyCount: history.length,
        });
        toastManager.add({
          type: "info",
          title: gt`Your draft changed before the upgrade finished. Kept your newer text.`,
        });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        reportUpgradeEvent({
          outcome: "client_unavailable",
          rule: error instanceof Error ? error.message.slice(0, 48).replace(/[^a-zA-Z0-9_.:-]/g, "_") : "error",
          draftChars: draft.length,
          historyCount: history.length,
        });
        toastManager.add({
          type: "error",
          title: gt`Upgrade unavailable. Your draft is unchanged.`,
        });
      }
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
        ) : kept !== null ? (
          <CheckIcon aria-hidden="true" />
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
          ) : kept !== null ? (
            <T>Draft kept</T>
          ) : (
            <T>Upgrade prompt</T>
          )}
        </span>
      </SharedTooltipTrigger>
      <span role="status" className="sr-only">
        {kept !== null ? <T>Nothing useful to add. Your draft is unchanged.</T> : null}
      </span>
      {!pending && !revision ? children : null}
    </>
  );
}
