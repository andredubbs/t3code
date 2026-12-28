import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { useEffect } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "../composerDraftStore";

export function useRestoreWorkMoveDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  handoff: OrchestrationV2AppThread["handoff"],
  draft: OrchestrationV2AppThread["moveDraft"],
) {
  const readOnly = threadHandoffClosesComposer(handoff);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Seed this client's persisted composer after the destination thread arrives.
  useEffect(() => {
    if (!draft || readOnly) return;
    const target = scopeThreadRef(environmentId, threadId);
    const marker = `t3code:moved-draft:${scopedThreadKey(target)}`;
    if (localStorage.getItem(marker) !== null) return;
    const store = useComposerDraftStore.getState();
    store.moveComposerContent(scopeThreadRef(draft.environmentId, draft.threadId), target);
    if (!composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(target))) {
      store.setPrompt(target, draft.text);
    }
    localStorage.setItem(marker, "restored");
  }, [draft, environmentId, readOnly, threadId]);
}
