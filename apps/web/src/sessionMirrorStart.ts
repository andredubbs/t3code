import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";

import { readComposerDraftPrompt, useComposerDraftStore } from "./composerDraftStore";
import { isElectron } from "./env";
import { resolvePrimaryEnvironmentHttpUrl } from "./environments/primary";
import { readDesktopPrimaryBearerToken } from "./environments/primary/desktopAuth";
import { makeSessionMirror, type SessionMove } from "./sessionMirror";
import type { startAppServices } from "./appInit";

/** Only the Mac's own app: a phone or a browser tab may hold drafts that are long out of date. */
export function startSessionMirror(router: ReturnType<typeof startAppServices>): void {
  if (!isElectron) return;
  const tick = makeSessionMirror({
    unsent: () =>
      Object.entries(useComposerDraftStore.getState().draftsByThreadKey).flatMap(([key, draft]) => {
        if (draft.prompt.trim() === "") return [];
        const ref = parseScopedThreadKey(key);
        return [
          {
            environmentId: ref?.environmentId ?? null,
            threadId: ref?.threadId ?? null,
            text: draft.prompt.slice(0, 200_000),
          },
        ];
      }),
    open: () => {
      const params = router.state.matches.at(-1)?.params as
        | { readonly environmentId?: string; readonly threadId?: string }
        | undefined;
      return params?.environmentId && params.threadId
        ? { environmentId: params.environmentId, threadId: params.threadId }
        : null;
    },
    send: async (body) => {
      try {
        const token = await readDesktopPrimaryBearerToken();
        const reply = await fetch(resolvePrimaryEnvironmentHttpUrl("/api/session-mirror"), {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body,
        });
        return reply.ok ? ((await reply.json()) as { move?: SessionMove | null }) : null;
      } catch {
        // The server is restarting. The text is kept and sent on the next tick.
        return null;
      }
    },
    promptOf: (ref) => readComposerDraftPrompt(ref) ?? "",
    setPrompt: (ref, text) => useComposerDraftStore.getState().setPrompt(ref, text),
    navigate: (ref) =>
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ref.environmentId, threadId: ref.threadId },
      }),
  });
  window.setInterval(() => void tick(), 1_000);
}
