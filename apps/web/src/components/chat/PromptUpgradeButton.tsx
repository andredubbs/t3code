import type { OrchestrationV2ConversationMessage as Message } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, LoaderCircleIcon, PencilLineIcon, Redo2Icon, Undo2Icon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { recoverUpgrade, selectUpgradeHistory } from "./upgradeAssignment";
import { generatorInstructions, stop } from "./strategicBrief";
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
// The user's own earlier words may carry an instruction such as "go ahead".
// Quoting that back is faithful. Inventing it is not.
const authorization = /^(?:just do it|go ahead|do it already)$/i;
function acceptable(text: string, draft: string, said = "") {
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
  // Tab suppresses even ordinary phrases like "you still". Here the user
  // explicitly asked for an edit, so only reject new insults or pressure.
  const terms =
    text.match(
      /\b(?:fuck\w*|shit\w*|damn\w*|idiot\w*|stupid|useless|incompetent|just do it|go ahead|do it already)\b/gi,
    ) ?? [];
  const own = said.toLowerCase();
  return terms.every(
    (term) =>
      draft.toLowerCase().includes(term.toLowerCase()) ||
      (authorization.test(term) && own.includes(term.toLowerCase())),
  );
}
const reference = /!?\[[^\]\n]*\]\(t3-context:\/\/v1\/[^\s)]+\)/g;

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
    const said = history
      .filter((m) => m.role === "user")
      .map((m) => m.text)
      .join("\n");
    const fits = (candidate: string) => acceptable(candidate, draft, said);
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
        text = recoverUpgrade(draft, history);
        if (!fits(text)) {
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
