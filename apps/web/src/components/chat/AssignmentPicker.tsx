import type { OrchestrationV2ConversationMessage as Message } from "@t3tools/contracts/orchestrationV2";
import { PromptUpgradeButton } from "./PromptUpgradeButton";
import { desktopEditor } from "./upgradeClient";
import { WorkflowComposerButtons } from "../workflowButtons/WorkflowComposerButtons";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PencilLineIcon, Undo2Icon, XIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { isContinuation } from "./assignmentEvidence";
import { assignmentsForDraft, type Assignment } from "./assignmentSelection";

// Local comparisons stay offline and ephemeral. Only add text to
// the end so even a draft containing inline context chips stays intact.
export function AssignmentPicker({
  runKey,
  threadId,
  upgradeRunKey,
  prompt,
  options,
  messages,
  suggestedPrompt,
  instantPrompt,
  onSelectOption,
  onReplace,
}: {
  readonly runKey: string | null;
  readonly threadId?: string | null;
  readonly upgradeRunKey?: string | null;
  readonly prompt: string;
  readonly messages: readonly Message[] | undefined;
  readonly options: readonly Assignment[];
  readonly suggestedPrompt?: string | null;
  readonly instantPrompt?: string | null;
  readonly onSelectOption?: (option: Assignment) => void;
  readonly onReplace: (
    expected: string,
    start: number,
    end: number,
    replacement: string,
  ) => boolean;
}) {
  const gt = useGT();
  const translate = useMessages();
  // A new run invalidates a pending preview or rewrite. Undo belongs to
  // the exact text still in this thread's editor, even while another run starts.
  const [preview, setPreview] = useState<{
    runKey: string | null;
    prompt: string;
    options: readonly Assignment[];
    index: number;
  } | null>(null);
  const [insert, setInsert] = useState<{ original: string; extra: string } | null>(null);
  const label = desktopEditor ? gt`Compare assignments` : gt`Upgrade prompt`;
  const offset = insert ? prompt.indexOf(insert.original + insert.extra) : -1;
  if (insert && offset >= 0 && offset === prompt.lastIndexOf(insert.original + insert.extra)) {
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="me-1"
        aria-label={gt`Undo prompt upgrade`}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          if (
            onReplace(
              prompt,
              offset + insert.original.length,
              offset + insert.original.length + insert.extra.length,
              "",
            )
          )
            setInsert(null);
        }}
      >
        <Undo2Icon aria-hidden="true" />
        <span className="hidden sm:inline">
          <T>Undo upgrade</T>
        </span>
      </Button>
    );
  }
  const row = preview?.options[preview.index];
  const current =
    preview?.runKey === runKey &&
    preview.prompt === prompt &&
    (prompt.length > 0
      ? !isContinuation(prompt) ||
        row?.text === assignmentsForDraft(prompt, options)[preview.index]?.text
      : row?.text === options[preview.index]?.text);
  const picker = (
    <Popover
      open={!!preview && current}
      onOpenChange={(open) =>
        setPreview(
          open
            ? {
                runKey,
                prompt,
                options: prompt ? assignmentsForDraft(prompt, options) : options,
                index: 0,
              }
            : null,
        )
      }
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size={desktopEditor ? "icon-sm" : "sm"}
            variant="ghost"
            aria-label={label}
            title={label}
            className="me-1"
          />
        }
      >
        {desktopEditor ? (
          <ChevronDownIcon aria-hidden="true" />
        ) : (
          <>
            {" "}
            <PencilLineIcon aria-hidden="true" />
            <span className="hidden sm:inline">
              <T>Upgrade prompt</T>
            </span>
          </>
        )}
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        side="top"
        touchBackdrop
        className="w-[min(32rem,calc(100vw-1.5rem))]"
      >
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle>
            <T>Compare assignments</T>
          </PopoverTitle>
          <PopoverClose
            render={<Button type="button" variant="ghost" size="sm" aria-label={gt`Close`} />}
          >
            <XIcon aria-hidden="true" />
          </PopoverClose>
        </div>
        {row && preview && current ? (
          <>
            <div className="my-2 flex flex-wrap gap-1">
              {preview.options.map((choice, index) => (
                <Button
                  type="button"
                  size="sm"
                  variant={index === preview.index ? "secondary" : "ghost"}
                  aria-pressed={index === preview.index}
                  key={translate(choice.label)}
                  onClick={() => setPreview({ ...preview, index })}
                >
                  {translate(choice.label)}
                </Button>
              ))}
            </div>
            <div className="max-h-[min(42dvh,24rem)] overflow-y-auto overscroll-contain">
              <p
                key={row.label}
                className="whitespace-pre-wrap break-words text-sm leading-relaxed"
              >
                {row.text}
              </p>
              {row.source ? (
                <a
                  className="mt-3 flex gap-2 border-t pt-2 text-muted-foreground text-xs leading-relaxed hover:underline"
                  href={row.source}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLinkIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                  {row.reason}
                </a>
              ) : (
                <p className="mt-3 border-t pt-2 text-muted-foreground text-xs leading-relaxed">
                  {row.reason}
                </p>
              )}
            </div>
            <div className="mt-3 flex items-center justify-between gap-3">
              <span className="text-muted-foreground text-xs">
                <T>Local preview. You choose when to send.</T>
              </span>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  const extra = row.text.slice(prompt.length);
                  if (
                    !row.text.startsWith(prompt) ||
                    !extra ||
                    !onReplace(prompt, prompt.length, prompt.length, extra)
                  )
                    return;
                  onSelectOption?.(row);
                  setInsert({ original: prompt, extra });
                  setPreview(null);
                }}
              >
                <T>Use assignment</T>
              </Button>
            </div>
          </>
        ) : (
          <p className="mt-2 text-muted-foreground text-sm">
            {prompt ? (
              <T>This request is best kept as written.</T>
            ) : (
              <T>Type the outcome you want, then compare approaches here.</T>
            )}
          </p>
        )}
      </PopoverPopup>
    </Popover>
  );
  return desktopEditor ? (
    <>
      <PromptUpgradeButton
        key={runKey}
        prompt={prompt}
        messages={messages}
        suggestedPrompt={suggestedPrompt ?? null}
        instantPrompt={instantPrompt ?? null}
        threadId={threadId ?? null}
        runKey={upgradeRunKey ?? null}
        onReplace={(expected, replacement) => onReplace(expected, 0, expected.length, replacement)}
      >
        {picker}
      </PromptUpgradeButton>
      <WorkflowComposerButtons
        key={`${runKey}:workflow`}
        prompt={prompt}
        messages={messages}
        onReplace={(expected, replacement) => onReplace(expected, 0, expected.length, replacement)}
      />
    </>
  ) : (
    picker
  );
}
