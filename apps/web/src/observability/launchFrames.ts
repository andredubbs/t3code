import * as Effect from "effect/Effect";
import { runtime } from "../lib/runtime";
import { hasDelegate } from "./clientTracer";

// Keep identifiers in memory only. The draft and server routes share the original message ID.
const pending = new Map<string, { start: number; optimistic: boolean }>();
const visible = () => document.visibilityState === "visible" && document.hasFocus();

export function markDraftLaunch(id: string, start: number) {
  if (!hasDelegate() || !visible()) return;
  if (pending.size >= 32) pending.delete(pending.keys().next().value!);
  pending.set(id, { start, optimistic: false });
}

function frame(phase: "optimistic" | "projected" | "stream", start: number) {
  requestAnimationFrame(() => {
    if (!visible()) return;
    const ms = performance.now() - start;
    if (ms < 0 || ms > 300_000) return;
    runtime.runFork(
      Effect.void.pipe(
        Effect.withSpan("web.foreground.frame", {
          attributes: { "frame.phase": phase, "frame.ms": Math.round(ms) },
        }),
      ),
    );
  });
}

export function observeLaunchFrames(
  optimistic: ReadonlyArray<{ readonly id: string }>,
  committed: ReadonlySet<string>,
) {
  if (!pending.size) return;
  for (const [id, entry] of pending) {
    if (!visible() || performance.now() - entry.start > 300_000) {
      pending.delete(id);
    } else if (committed.has(id)) {
      pending.delete(id);
      frame("projected", entry.start);
    } else if (!entry.optimistic && optimistic.some((message) => message.id === id)) {
      entry.optimistic = true;
      frame("optimistic", entry.start);
    }
  }
}

// Estimate age at the next frame only on this computer. Never compare clocks across machines.
// Skip the first snapshot (it may be scrollback) and cap telemetry at one sample per second.
let previous: { id: string; updatedAt: string } | undefined;
let nextSample = 0;
export function observeStreamFrame(id: string, updatedAt: string) {
  if (!hasDelegate() || !visible() || !id) {
    previous = undefined;
    return;
  }
  const prior = previous;
  previous = { id, updatedAt };
  if (prior?.id !== id || prior.updatedAt === updatedAt || performance.now() < nextSample) return;
  const age = Date.now() - Date.parse(updatedAt);
  if (!Number.isFinite(age) || age < 0) return;
  nextSample = performance.now() + 1_000;
  frame("stream", performance.now() - age);
}
