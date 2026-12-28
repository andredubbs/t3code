import type { RunId } from "@t3tools/contracts/baseSchemas";

import * as DateTime from "effect/DateTime";

// A busy event writer can lag the native stream by minutes. Only keep a
// timestamp per run, never prompt or tool contents. This is a liveness hint,
// not a completion receipt. Run IDs are unique across threads.
const latest = new Map<RunId, number>();
const work = new Set([
  "agentMessage",
  "reasoning",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "webSearch",
  "collabAgentToolCall",
]);

export function recordCodexProgress(runId: RunId | null, kind: string, at: number) {
  if (
    runId == null ||
    !work.has(kind) ||
    !Number.isFinite(at) ||
    at > DateTime.toEpochMillis(DateTime.nowUnsafe())
  )
    return;
  if (at <= (latest.get(runId) ?? 0)) return;
  latest.delete(runId);
  latest.set(runId, at);
  if (latest.size > 4096) {
    const oldest = latest.keys().next().value;
    if (oldest !== undefined) latest.delete(oldest);
  }
}

export function codexProgressAt(runId: RunId, start: number, now: number) {
  const at = latest.get(runId);
  return at !== undefined && at >= start && at <= now ? at : undefined;
}
