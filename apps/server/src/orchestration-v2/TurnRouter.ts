import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type {
  CloudOverflowRoute,
  CloudProviderUnverifiedError,
} from "../placement/CloudOverflow.ts";

/** A command that starts a turn. A new thread carries its first message in the command that creates it. */
export type TurnStart = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" | "thread.create" }
>;

export const startsTurn = (command: { readonly type: string }): command is TurnStart =>
  command.type === "message.dispatch" ||
  (command.type === "thread.create" &&
    (command as TurnStart & { type: "thread.create" }).initialMessage !== undefined);

/** Joins sending, recovering and moving, whose layers cannot see each other. A missing part changes nothing. */
export interface TurnRouterParts {
  planOverflow?:
    | ((
        command: TurnStart,
      ) => Effect.Effect<typeof CloudOverflowRoute.Service, CloudProviderUnverifiedError>)
    | undefined;
  /** Puts a turn on a live seat before it starts, and a thread's first turn on the account to spend first. */
  beforeStart?: (<C extends TurnStart>(command: C) => Effect.Effect<C>) | undefined;
  /** The thread's own model while it stands in on another. */
  primaryOf?: ((threadId: ThreadId) => ModelSelection | undefined) | undefined;
  /** Moves the thread to a linked machine whose own accounts can run `selection`. */
  moveHost?:
    | ((threadId: ThreadId, selection: ModelSelection) => Effect.Effect<boolean>)
    | undefined;
  /** One question per refused run: asked once, answered once. */
  readonly asked: Map<RunId, "asking" | "stay">;
  /** One thread moves at a time, so the other machine is tried by one before the rest follow. */
  moving: boolean;
  readonly onAnswer: Set<Effect.Effect<void>>;
}

export const TurnRouter = Context.Reference<TurnRouterParts>("t3/orchestration-v2/TurnRouter", {
  defaultValue: () => ({ asked: new Map(), moving: false, onAnswer: new Set() }),
});

/** Asks once per refused run. "asking" holds the thread; the answer wakes the workers, and "stay" falls back here. */
export const offerHost = Effect.fn("TurnRouter.offerHost")(function* (
  router: TurnRouterParts,
  scope: Scope.Scope,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly selection: ModelSelection;
  },
) {
  const { moveHost, asked, onAnswer } = router;
  if (moveHost === undefined) return "stay" as const;
  const answer = asked.get(input.runId);
  if (answer !== undefined) return answer;
  if (router.moving) return "asking" as const;
  router.moving = true;
  if (asked.size > 500) asked.clear();
  asked.set(input.runId, "asking");
  yield* moveHost(input.threadId, input.selection).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not ask other machines to take this thread.", {
        threadId: input.threadId,
        cause,
      }).pipe(Effect.as(false)),
    ),
    Effect.andThen((moved) =>
      Effect.gen(function* () {
        router.moving = false;
        // A moved thread takes no more turns here, so its answer can stay.
        if (!moved) asked.set(input.runId, "stay");
        yield* Effect.forEach(onAnswer, (wake) => wake, { discard: true });
      }),
    ),
    Effect.forkIn(scope),
  );
  return "asking" as const;
});
