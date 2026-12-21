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
