/**
 * Puts a thread's waiting reason on the rows a socket sends. Desktop and web draw `waitReason`;
 * the released phone app draws nothing but the title, so phones also get it in front of that.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

import { ASK_PREFIX } from "./ThreadOutcome.ts";
import type { WaitReasonBoardShape } from "./WaitReasonBoard.ts";

export function withWaitReason(
  shell: OrchestrationV2ThreadShell,
  board: WaitReasonBoardShape,
  phone: boolean,
): OrchestrationV2ThreadShell {
  // A running or put-away thread is not waiting; a line from the last sweep would be stale.
  if (shell.activeRunId !== null || shell.settledAt !== null) return shell;
  // Only an ask leads the title, the one place every client draws. A retry needs nobody.
  const outcome = board.outcome(shell.id);
  if (outcome !== undefined) {
    return outcome.startsWith(ASK_PREFIX)
      ? { ...shell, title: `${outcome} - ${shell.title}`, routeNote: outcome }
      : { ...shell, waitReason: outcome, routeNote: outcome };
  }
  const detour = board.detour(shell.id);
  if (detour !== undefined) return { ...shell, routeNote: detour };
  const reason = board.get(shell.id);
  if (reason === undefined) return shell;
  return {
    ...shell,
    waitReason: reason,
    ...(phone ? { title: `${reason} - ${shell.title}` } : {}),
  };
}

/** Generic so the caller's wider stream item type, with its cursor frames, passes through. */
export function annotateShellItem<Item extends { readonly kind: string }>(
  item: Item,
  board: WaitReasonBoardShape,
  phone: boolean,
): Item {
  const row = item as Item & OrchestrationV2ShellStreamItem;
  if (row.kind === "thread.updated") {
    return { ...row, thread: withWaitReason(row.thread, board, phone) };
  }
  if (row.kind === "snapshot") {
    const threads = row.snapshot.threads.map((shell) => withWaitReason(shell, board, phone));
    return { ...row, snapshot: { ...row.snapshot, threads } };
  }
  return item;
}

/** A phone's rename box starts from the title it was shown; drop the reason before saving. */
export function plainRename<Command extends { readonly type: string }>(
  board: WaitReasonBoardShape,
  command: Command,
): Command {
  const rename = command as Command & { readonly threadId?: ThreadId; readonly title?: string };
  if (command.type !== "thread.metadata.update") return command;
  if (rename.title === undefined || rename.threadId === undefined) return command;
  return { ...command, title: board.plainTitle(rename.threadId, rename.title) };
}
