import { detectPivot, filterPivotedSuggestions } from "./offer-quality.mjs";

// Safety, grounding and repetition are checked where the offer meets its thread
// (authoredFor). The only extra rule here is to respect a change of direction.
// Never score an offer on its vocabulary, length or paragraph count.
export function qualifiesLocalOffer(text, input) {
  const state = detectPivot([
    ...(input.threadArc ?? []).filter((m) => m.role === "user").map((m) => m.text),
    ...(input.quotedFeedback ?? []), input.goal,
  ]);
  return filterPivotedSuggestions([{ text }], state).length > 0;
}

export function refuseLocalOffer(reason) {
  return { outcome: "refused", reason, backend: "stored-offer", text: "" };
}

// Return the saved offer for this exact run, or say there is none. An empty
// composer is better than text assembled without anyone thinking about it.
export async function resolveStoredOffer(cache, threadId, runKey) {
  const resolved = await cache?.resolveStoredOffer(threadId, runKey).catch(() => null);
  if (resolved?.kind === "refuse") return refuseLocalOffer(resolved.reason);
  if (resolved?.kind !== "stored" || !resolved.text) return refuseLocalOffer("no_offer");
  return { outcome: "stored_offer", reason: null, backend: "stored-offer", text: resolved.text,
    agentWritten: resolved.agentWritten === true };
}

export async function resolveLocalPreload(cache, identity, isCurrent) {
  if (!isCurrent()) return refuseLocalOffer("stale");
  const offer = await resolveStoredOffer(cache, identity.threadId, identity.runKey);
  return isCurrent() ? offer : refuseLocalOffer("stale");
}

// Reference-counted shared in-flight brief job decoupled from any single caller's
// AbortSignal: an early disconnect removes only that caller and only aborts the
// underlying generator once zero live callers remain (or the upper ceiling hits).
export function createSharedBriefJob(key, startFn, { maxDurationMs = 45_000 } = {}) {
  const jobController = new AbortController();
  const waiters = new Set();
  let settled = false;
  let started = false;
  let promise;
  const deadline = setTimeout(() => {
    if (!settled) jobController.abort(new Error("BriefJobTimeout"));
  }, maxDurationMs);
  deadline.unref?.();

  const cleanup = () => {
    settled = true;
    clearTimeout(deadline);
    for (const waiter of waiters) waiter.detach();
    waiters.clear();
  };

  const ensureStarted = () => {
    if (!started) {
      started = true;
      let raw;
      try {
        raw = startFn(jobController.signal);
      } catch (err) {
        raw = Promise.reject(err);
      }
      promise = Promise.resolve(raw).finally(cleanup);
    }
    return promise;
  };

  const attach = (callerSignal) => {
    const empty = { text: "", options: [] };
    if (callerSignal?.aborted) return Promise.resolve(empty);
    const runPromise = ensureStarted();
    if (settled) return runPromise;
    return new Promise((resolve, reject) => {
      const waiter = {
        detach() {
          if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = () => {
        waiter.detach();
        waiters.delete(waiter);
        if (waiters.size === 0 && !settled) {
          jobController.abort(callerSignal?.reason ?? new Error("AllCallersAborted"));
        }
        resolve(empty);
      };
      waiters.add(waiter);
      if (callerSignal) callerSignal.addEventListener("abort", onAbort, { once: true });
      runPromise.then(
        (value) => {
          waiter.detach();
          waiters.delete(waiter);
          if (!callerSignal?.aborted) resolve(value);
        },
        (err) => {
          waiter.detach();
          waiters.delete(waiter);
          if (!callerSignal?.aborted) reject(err);
        },
      );
    });
  };

  return {
    key,
    get promise() {
      return ensureStarted();
    },
    get waiterCount() {
      return waiters.size;
    },
    get aborted() {
      return jobController.signal.aborted;
    },
    attach,
  };
}
