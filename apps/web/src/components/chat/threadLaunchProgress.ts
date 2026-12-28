import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

export type ThreadLaunchProgress =
  | "sending"
  | "reconnecting"
  | "preparing"
  | "queued"
  | "held"
  | "starting";

/** Only a projected first run can confirm that the server accepted the message. */
export function deriveThreadLaunchProgress(input: {
  readonly sendingDraft: boolean;
  readonly connected: boolean;
  readonly firstRun?: Pick<OrchestrationV2Run, "ordinal" | "status" | "queueHeld"> | undefined;
}): ThreadLaunchProgress | null {
  if (input.firstRun?.ordinal === 1) {
    if (!input.connected) return null;
    switch (input.firstRun.status) {
      case "preparing":
        return "preparing";
      case "queued":
        return input.firstRun.queueHeld ? "held" : "queued";
      case "starting":
        return "starting";
      default:
        return null;
    }
  }

  return input.sendingDraft ? (input.connected ? "sending" : "reconnecting") : null;
}
