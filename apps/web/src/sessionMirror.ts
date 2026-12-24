import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

/**
 * Keeps this window's unsent messages where the other Mac can pick them up, and puts the other Mac's
 * back in their composers after a move. The server does the rest (apps/server/src/sessionMirror.ts).
 */
export interface UnsentMessage {
  readonly environmentId: string | null;
  readonly threadId: string | null;
  readonly text: string;
}

export interface SessionMove {
  readonly epoch: number;
  readonly drafts: ReadonlyArray<{
    readonly environmentId: string;
    readonly threadId: string;
    readonly text: string;
  }>;
  readonly open: { readonly environmentId: string; readonly threadId: string } | null;
}

export interface SessionMirrorPorts {
  readonly unsent: () => ReadonlyArray<UnsentMessage>;
  readonly open: () => { readonly environmentId: string; readonly threadId: string } | null;
  readonly send: (body: string) => Promise<{ readonly move?: SessionMove | null } | null>;
  readonly promptOf: (ref: ScopedThreadRef) => string;
  readonly setPrompt: (ref: ScopedThreadRef, text: string) => void;
  readonly navigate: (ref: ScopedThreadRef) => void;
}

const HEARTBEAT_TICKS = 10;

const refOf = (place: {
  readonly environmentId: string;
  readonly threadId: string;
}): ScopedThreadRef => ({
  environmentId: EnvironmentId.make(place.environmentId),
  threadId: ThreadId.make(place.threadId),
});

/** One call a second at most, and only when something was typed; every tenth tick asks for a waiting move. */
export function makeSessionMirror(ports: SessionMirrorPorts): () => Promise<void> {
  let sent = "";
  let ticks = 0;
  let applied: number | undefined;
  let busy = false;
  return async () => {
    if (busy) return;
    const body = JSON.stringify({ drafts: ports.unsent(), open: ports.open() });
    ticks += 1;
    if (body === sent && ticks % HEARTBEAT_TICKS !== 0) return;
    busy = true;
    try {
      const reply = await ports.send(
        applied === undefined ? body : JSON.stringify({ ...JSON.parse(body), applied }),
      );
      if (reply === null) return;
      sent = body;
      const move = reply.move;
      if (!move || move.epoch === applied) return;
      for (const draft of move.drafts) {
        const ref = refOf(draft);
        // Anything already typed here wins; the other Mac's text goes below it, not over it.
        const here = ports.promptOf(ref);
        if (here.includes(draft.text)) continue;
        ports.setPrompt(ref, here.trim() === "" ? draft.text : `${here}\n\n${draft.text}`);
      }
      if (move.open) ports.navigate(refOf(move.open));
      applied = move.epoch;
      sent = "";
    } finally {
      busy = false;
    }
  };
}
