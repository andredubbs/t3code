import type { OrchestrationV2ConversationMessage as Message } from "@t3tools/contracts/orchestrationV2";
import { T, useGT } from "gt-react";
import {
  AlertCircleIcon,
  CheckIcon,
  LoaderCircleIcon,
  PencilLineIcon,
  Redo2Icon,
  RotateCcwIcon,
  Undo2Icon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { evaluateClientAcceptance, evaluateClientGuard } from "@t3tools/shared/promptUpgradeGuard";
import { recoverUpgrade, selectUpgradeHistory } from "./upgradeAssignment";
import { reportUpgradeEvent, requestUpgrade, type UpgradeClientErrorCode } from "./upgradeClient";

type Revision = { original: string; upgraded: string; restored?: string };
type HoldUp = {
  source: string;
  code: string;
  title: string;
  recovery: string;
  retryable: boolean;
};

const reference = /!?\[[^\n]*?\]\(t3-context:\/\/v1\/[^\s)]+\)/g;
const SLOW_UPGRADE_NOTICE_MS = 10_000;

function readErrorCode(error: unknown): UpgradeClientErrorCode | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code as UpgradeClientErrorCode;
  }
  if (error instanceof DOMException || error instanceof Error) {
    if (error.name === "TimeoutError" || /timed?\s*out/i.test(error.message)) return "timeout";
    if (/unreachable|failed to fetch|network|econnrefused/i.test(error.message)) {
      return "service_unreachable";
    }
    if (/unrecognized editor/i.test(error.message)) return "unrecognized_editor";
    if (/desktop required/i.test(error.message)) return "desktop_required";
    if (/busy/i.test(error.message)) return "busy";
    if (/unconfigured/i.test(error.message)) return "unconfigured";
  }
  return null;
}

export function PromptUpgradeButton({
  prompt,
  messages,
  suggestedPrompt,
  instantPrompt,
  threadId,
  runKey,
  children,
  onReplace,
}: {
  readonly prompt: string;
  readonly children: React.ReactNode;
  readonly messages: readonly Message[] | undefined;
  readonly suggestedPrompt?: string | null;
  /** The next prompt the last answer wrote. An empty Upgrade inserts it with no request. */
  readonly instantPrompt?: string | null;
  readonly threadId?: string | null;
  readonly runKey?: string | null;
  readonly onReplace: (expected: string, replacement: string) => boolean;
}) {
  const gt = useGT();
  const [revision, setRevision] = useState<Revision | null>(null);
  const [pending, setPending] = useState(false);
  const [slowPending, setSlowPending] = useState(false);
  // The draft the editor last left unchanged. Shown until the draft changes.
  const [kept, setKept] = useState<string | null>(null);
  // Explicit hold-up reason + recovery action when a click cannot proceed.
  const [holdUp, setHoldUp] = useState<HoldUp | null>(null);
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
  if (holdUp !== null && (holdUp.source !== prompt || revision)) setHoldUp(null);

  function describeLocalHoldUp(rule: string): Omit<HoldUp, "source"> {
    switch (rule) {
      case "draft_too_long":
        return {
          code: rule,
          title: gt`This draft is too long for inline upgrade (48,000-character limit).`,
          recovery: gt`Trim the draft or send it directly.`,
          retryable: false,
        };
      case "credential_draft":
      case "credential_selected_history":
        return {
          code: rule,
          title: gt`Draft or recent history contains a credential or secret. Nothing was sent.`,
          recovery: gt`Remove the secret before upgrading, or edit locally.`,
          retryable: false,
        };
      case "cloud_ban_draft":
      case "cloud_ban_history":
        return {
          code: rule,
          title: gt`This thread bans sending drafts to a cloud model. Nothing was sent.`,
          recovery: gt`Edit locally or start a new thread without a cloud ban.`,
          retryable: false,
        };
      case "explicit_no_rewrite":
        return {
          code: rule,
          title: gt`This draft asks not to be rewritten. Nothing was sent.`,
          recovery: gt`Edit locally or remove the no-rewrite instruction.`,
          retryable: false,
        };
      case "local_stop":
        return {
          code: rule,
          title: gt`Short stop or literal-reply drafts need local editing. Nothing was sent.`,
          recovery: gt`Edit locally or add what you want done next.`,
          retryable: false,
        };
      default:
        return {
          code: rule,
          title: gt`This draft needs local editing. Nothing was sent.`,
          recovery: gt`Edit locally and send when ready.`,
          retryable: false,
        };
    }
  }

  function describeFailureHoldUp(error: unknown): Omit<HoldUp, "source"> {
    const code = readErrorCode(error) ?? "backend_error";
    switch (code) {
      case "brief_refused": {
        const reason = (error as { detail?: string }).detail;
        const title =
          reason === "pending_decision"
            ? gt`This turn is waiting for a decision.`
            : reason === "withdrawn"
              ? gt`The result was withdrawn.`
              : reason === "restricted"
                ? gt`The thread’s limits rule out a research brief.`
                : reason === "no_method"
                  ? gt`No active research method fits this result.`
                  : reason === "directory_unavailable" || reason === "operation_unavailable"
                    ? gt`The local research library is unavailable.`
                    : reason === "quality_rejected"
                      ? gt`The brief did not preserve the request.`
                      : gt`I couldn’t verify an outcome for this request.`;
        return {
          code,
          title,
          recovery: gt`The composer is unchanged. No model was called.`,
          retryable: false,
        };
      }
      case "timeout":
        return {
          code,
          title: gt`Upgrade timed out before the editor finished.`,
          recovery: gt`Click Retry upgrade, or edit your draft locally.`,
          retryable: true,
        };
      case "quota_exhausted":
        return {
          code,
          title: gt`Upgrade models are currently rate-limited (quota reached).`,
          recovery: gt`Wait for quota to reset or check Limits, then click Retry upgrade.`,
          retryable: true,
        };
      case "busy":
        return {
          code,
          title: gt`All local upgrade slots are busy right now.`,
          recovery: gt`Wait a moment, then click Retry upgrade.`,
          retryable: true,
        };
      case "service_unreachable":
      case "invalid_config":
        return {
          code,
          title: gt`Local upgrade service isn't reachable.`,
          recovery: gt`Run t3-upgrade-doctor to restart it, then click Retry upgrade.`,
          retryable: true,
        };
      case "unconfigured":
        return {
          code,
          title: gt`No text-generation model is configured for upgrades.`,
          recovery: gt`Select a text-generation model in Settings, then click Retry upgrade.`,
          retryable: true,
        };
      case "unrecognized_editor":
        return {
          code,
          title: gt`Local upgrade editor handshake didn't match this window.`,
          recovery: gt`Reload T3 or run t3-upgrade-doctor, then click Retry upgrade.`,
          retryable: true,
        };
      case "invalid_payload":
        return {
          code,
          title: gt`Upgrade request was rejected by the local editor.`,
          recovery: gt`Shorten the draft slightly or click Retry upgrade.`,
          retryable: true,
        };
      case "desktop_required":
        return {
          code,
          title: gt`Prompt Upgrade only runs in the T3 desktop app.`,
          recovery: gt`Open this thread in T3 Desktop or edit locally.`,
          retryable: false,
        };
      default:
        return {
          code,
          title: gt`Upgrade model couldn't respond right now.`,
          recovery: gt`Click Retry upgrade to try again, or edit your draft locally.`,
          retryable: true,
        };
    }
  }

  const redo = revision?.restored !== undefined;
  const disabled = !pending && !revision && !prompt.trim() && !messages?.length;
  const label = pending
    ? gt`Cancel upgrade`
    : redo
      ? gt`Restore edited upgrade`
      : revision
        ? gt`Undo prompt upgrade`
        : holdUp !== null
          ? holdUp.code === "brief_refused"
            ? gt`Check again for a brief`
            : holdUp.retryable
              ? gt`Retry prompt upgrade`
              : gt`Edit draft locally`
          : kept !== null
            ? gt`Upgrade prompt again`
            : gt`Upgrade prompt`;
  const hint = disabled
    ? gt`Write an idea first`
    : pending
      ? slowPending
        ? gt`Still upgrading. You can cancel and keep your draft.`
        : gt`Cancel and keep my draft`
      : redo
        ? gt`Restore the upgraded draft with my edits`
        : revision
          ? gt`Return to my original draft`
          : holdUp !== null
            ? `${holdUp.title} ${holdUp.recovery}`
            : kept !== null
              ? gt`Nothing useful to add, so your draft is unchanged. Click to try a different approach.`
              : gt`Prepare a full prompt here using relevant messages from this thread. Nothing posts to the thread.`;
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
    // A displayed offer may be stale. Recheck current evidence on each empty click.
    const refs = prompt.match(reference) ?? [];
    const plain = prompt.replace(reference, "").trim();
    const marker = /(?:^|\s)\$prompt-upgrade$/i.test(plain);
    const draft = marker ? plain.replace(/\$prompt-upgrade$/i, "").trim() : plain;
    if (!draft && !marker && !refs.length && instantPrompt) {
      if (onReplace(prompt, instantPrompt)) {
        setKept(null);
        setHoldUp(null);
        setRevision({ original: prompt, upgraded: instantPrompt });
      }
      return;
    }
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
      anchorLatest: !draft || fromSuggestion,
      emptyBrief: !draft,
    });
    if (!draft && !history.length) {
      toastManager.add({ type: "info", title: gt`Write an idea first` });
      return;
    }
    const latestUserText = human.findLast((m) => m.role === "user")?.text ?? "";
    const localBlock = evaluateClientGuard({ draft, history, latestUserText });
    if (localBlock) {
      const nextHoldUp = describeLocalHoldUp(localBlock.rule);
      reportUpgradeEvent({
        outcome: "client_local_blocked",
        rule: localBlock.rule,
        draftChars: draft.length,
        historyCount: history.length,
      });
      setKept(null);
      setHoldUp({ source: prompt, ...nextHoldUp });
      toastManager.add({
        type: "info",
        title: nextHoldUp.title,
        description: nextHoldUp.recovery,
      });
      return;
    }
    const said = history
      .filter((m) => m.role === "user")
      .map((m) => m.text)
      .join("\n");
    const fits = (candidate: string) => evaluateClientAcceptance(candidate, draft, said) === null;
    setKept(null);
    setHoldUp(null);
    const controller = new AbortController();
    active.current = { source: prompt, controller };
    setSlowPending(false);
    setPending(true);
    const slowTimer = setTimeout(() => {
      if (!controller.signal.aborted) setSlowPending(true);
    }, SLOW_UPGRADE_NOTICE_MS);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
      const input = {
        draft,
        history,
        ...(draft && draft === suggestedPrompt ? { acceptedSuggestion: true } : {}),
        ...(threadId ? { threadId } : {}),
        ...(runKey ? { runKey } : {}),
      };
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
        if (draft && !fits(text) && !signal.aborted) text = await edit(true);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!draft) throw error;
        text = recoverUpgrade(draft, history);
        if (!fits(text)) throw error;
      }
      if (controller.signal.aborted) return;
      if (!fits(text)) {
        if (!draft)
          throw Object.assign(new Error("Unusable local brief"), {
            code: "brief_refused",
            detail: "quality_rejected",
          });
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
        const nextHoldUp = describeFailureHoldUp(error);
        reportUpgradeEvent({
          outcome: "client_unavailable",
          rule: nextHoldUp.code,
          draftChars: draft.length,
          historyCount: history.length,
        });
        setHoldUp({ source: prompt, ...nextHoldUp });
        toastManager.add({
          type: "error",
          title: nextHoldUp.title,
          description: nextHoldUp.recovery,
        });
      }
    } finally {
      clearTimeout(slowTimer);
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
        ) : holdUp !== null ? (
          holdUp.retryable ? (
            <RotateCcwIcon aria-hidden="true" />
          ) : (
            <AlertCircleIcon aria-hidden="true" />
          )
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
          ) : holdUp !== null ? (
            holdUp.code === "brief_refused" ? (
              <T>Check again</T>
            ) : holdUp.retryable ? (
              <T>Retry upgrade</T>
            ) : (
              <T>Edit locally</T>
            )
          ) : kept !== null ? (
            <T>Draft kept</T>
          ) : (
            <T>Upgrade prompt</T>
          )}
        </span>
      </SharedTooltipTrigger>
      <span role="status" className="sr-only">
        {pending && slowPending ? (
          <T>Still waiting on the upgrade editor. Click Cancel to keep your draft.</T>
        ) : holdUp !== null ? (
          `${holdUp.title} ${holdUp.recovery}`
        ) : kept !== null ? (
          <T>Nothing useful to add. Your draft is unchanged.</T>
        ) : null}
      </span>
      {!pending && !revision ? children : null}
    </>
  );
}
