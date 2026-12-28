import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { getMessages, msg } from "gt-react";
import { onSlowLaunch } from "../rpc/requestLatencyState";
import { toastManager } from "./ui/toast";

export function startSlowRpcRequestToasts(openThread: (ref: ScopedThreadRef) => void) {
  return onSlowLaunch((ref) => {
    let active = true;
    let close: (() => void) | undefined;
    void getMessages().then((m) => {
      if (!active) return;
      const id = toastManager.add({
        title: m(msg("Waiting for thread launch confirmation")),
        description: m(
          msg("Check the conversation for your original message before sending again."),
        ),
        actionProps: {
          children: m(msg("Open conversation")),
          onClick: () => openThread(ref),
        },
        timeout: 0,
        type: "warning",
      });
      close = () => toastManager.close(id);
    });
    return () => {
      active = false;
      close?.();
    };
  });
}
