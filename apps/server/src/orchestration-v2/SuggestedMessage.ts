// oxlint-disable effecttsgo/node-builtin-import -- a synchronous digest names the saved suggestion file, as its writer does
import * as NodeCrypto from "node:crypto";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext, SuggestionOrigin } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// T3 pre-fills the composer with a suggested next message. Sent as is, it reads exactly like
// something the person typed, so agents have taken T3's ideas for the person's decisions.
// Both apps send through the server, so it is matched here and no client has to report it.

/** Shorter text is too likely to be something a person would type themselves. */
const MIN_CONTAINED_CHARS = 70;
/** An open thread can still show the offer from a few answers back. */
const RECENT_ANSWERS = 6;

const SavedSuggestions = Schema.fromJsonString(
  Schema.Struct({
    text: Schema.optional(Schema.String),
    history: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))),
  }),
);
const decodeSaved = Schema.decodeUnknownEffect(SavedSuggestions);

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

const OFFER_BLOCK =
  /(?:^|\n)[ \t]{0,3}(`{3,}|~{3,})next-prompt[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]{0,3}\1/gi;

/** The prompts an answer offered in its `next-prompt` block. */
export function offeredPrompts(answer: string): ReadonlyArray<string> {
  return [...answer.matchAll(OFFER_BLOCK)]
    .map((match) => match[2]!.trim())
    .filter((text) => text !== "" && !/^none[.!]?$/i.test(text));
}

/** What a sent message owes to a suggestion, or null when the person wrote it. */
export function suggestionOrigin(
  sent: string,
  suggestions: ReadonlyArray<string>,
): SuggestionOrigin | null {
  const message = squeeze(sent);
  if (message === "") return null;
  let longest = "";
  for (const suggestion of suggestions) {
    const text = squeeze(suggestion);
    if (text === message) return { typed: "" };
    if (
      text.length >= MIN_CONTAINED_CHARS &&
      text.length > longest.length &&
      message.includes(text)
    )
      longest = text;
  }
  if (longest === "") return null;
  const at = message.indexOf(longest);
  return { typed: squeeze(`${message.slice(0, at)} ${message.slice(at + longest.length)}`) };
}

/** The context with this origin, replacing any origin it had. */
export function withSuggestionOrigin(
  context: OrchestrationMessageContext | undefined,
  origin: SuggestionOrigin | null,
): OrchestrationMessageContext | undefined {
  if (origin === null && context?.suggestion === undefined) return context;
  const { suggestion: _suggestion, ...rest } = context ?? { version: 1 as const, records: [] };
  return origin === null ? rest : { ...rest, suggestion: origin };
}

const readSuggestions = Effect.fn("SuggestedMessage.readSuggestions")(function* (
  threadId: ThreadId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const key = NodeCrypto.createHash("sha256").update(String(threadId)).digest("hex");
  const saved = yield* fileSystem
    .readFileString(`${config.stateDir}/composer-opportunities/${key}`)
    .pipe(
      Effect.flatMap(decodeSaved),
      Effect.map((record) => [record.text, ...(record.history ?? []).map((entry) => entry.text)]),
      // Most threads have no saved suggestion.
      Effect.orElseSucceed((): ReadonlyArray<string | undefined> => []),
    );
  const answers = yield* threads
    .getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
      recentMessageLimit: RECENT_ANSWERS,
    })
    .pipe(
      Effect.map(({ messages }) => messages.map((message) => message.text)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  return [...saved, ...answers.flatMap(offeredPrompts)].filter((text) => text !== undefined);
});

/**
 * A person's message or queued edit, marked when its text came from a suggestion. A client's own
 * claim is dropped. Never fails a send: with nothing to compare, the message goes out unmarked.
 */
export const markSuggestedMessage = Effect.fn("SuggestedMessage.mark")(function* <
  Command extends Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" | "queued-run.edit" }
  >,
>(command: Command) {
  if (
    command.type === "message.dispatch" &&
    (command.createdBy !== "user" ||
      command.scheduledTaskId !== undefined ||
      command.guestMessageId !== undefined)
  ) {
    return command;
  }
  const origin = suggestionOrigin(command.text, yield* readSuggestions(command.threadId));
  let current = command.context;
  if (command.type === "queued-run.edit" && current === undefined) {
    // An edit without context keeps the queued one, which may say the old text was a suggestion.
    const threads = yield* ThreadManagement.ThreadManagementService;
    current = yield* threads
      .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
      .pipe(
        Effect.flatMap(({ runs }) =>
          runs[0] === undefined
            ? Effect.undefined
            : threads
                .getMessagesById(command.threadId, [runs[0].userMessageId])
                .pipe(Effect.map((messages) => messages.get(runs[0]!.userMessageId)?.context)),
        ),
        Effect.orElseSucceed(() => undefined),
      );
  }
  const context = withSuggestionOrigin(current, origin);
  return context === current ? command : { ...command, context };
});
