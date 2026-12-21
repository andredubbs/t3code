import { detectPivot, developed, filterPivotedSuggestions } from "./offer-quality.mjs";

export function qualifiesLocalOffer(text, input) {
  if (!developed(text, input)) return false;
  const state = detectPivot([
    ...(input.threadArc ?? []).filter((m) => m.role === "user").map((m) => m.text),
    ...(input.quotedFeedback ?? []), input.goal,
  ]);
  return filterPivotedSuggestions([{ text }], state).length > 0;
}

export function refuseLocalOffer(reason) {
  return { outcome: "refused", reason, backend: "local-evidence", text: "" };
}

export async function resolveLocalEvidenceOffer(preload, cache, threadId, runKey, history) {
  const resolved = await cache?.resolveEmptyUpgrade(threadId, runKey, qualifiesLocalOffer).catch(() => null);
  if (resolved?.kind === "refuse") return refuseLocalOffer(resolved.reason);
  if ((resolved?.kind === "stored" || resolved?.kind === "local_preview") && resolved.text) {
    if (!preload.activeResearch()?.size) return refuseLocalOffer("directory_unavailable");
    return resolved.kind === "stored"
      ? { outcome: "stored_offer", reason: null, backend: "stored-offer", text: resolved.text }
      : { outcome: "local_preview", reason: null, backend: "local-preview", text: resolved.text };
  }
  const local = preload.prepareLocalBrief(resolved?.history?.length ? resolved.history : history);
  if (local.state === "refuse") return refuseLocalOffer(local.reason);
  if (!developed(local.text, local.ctx) || !filterPivotedSuggestions([{ text: local.text }],
    detectPivot(local.ctx.sentUserMessages)).length) return refuseLocalOffer("quality_rejected");
  return { outcome: local.state, reason: null, backend: "local-evidence", text: local.text };
}

export async function resolveLocalPreload(preload, cache, identity, isCurrent) {
  if (!isCurrent()) return { ...refuseLocalOffer("stale"), report: false };
  const { threadId, runKey } = identity;
  const local = await resolveLocalEvidenceOffer(preload, cache, threadId, runKey, []);
  // A completed worker report may provide enough evidence without a submitted human goal.
  const canPrepareReport = ["missing_goal", "invalid_history", "missing_evidence"].includes(local.reason);
  const reportOffer = canPrepareReport && preload.activeResearch()?.size
    ? await cache.brief(identity, async () => ({ text: "", options: [] }), qualifiesLocalOffer, false, isCurrent)
    : null;
  if (!isCurrent()) return { ...refuseLocalOffer("stale"), report: false };
  if (!local.text && reportOffer?.report && reportOffer.text) {
    return { ...local, reason: null, outcome: "local_report", text: reportOffer.text, report: true };
  }
  return { ...local, report: false };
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
