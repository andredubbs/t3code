import type { ScopedThreadRef } from "@t3tools/contracts/environment";

type Warn = (ref: ScopedThreadRef) => () => void;
let warn: Warn | undefined;

export function onSlowLaunch(listener: Warn) {
  warn = listener;
  return () => {
    if (warn === listener) warn = undefined;
  };
}

// Each launch owns its warning. A late response or interruption clears only its own toast.
export function trackLaunch(ref: ScopedThreadRef) {
  let close: (() => void) | undefined;
  const timer = setTimeout(() => {
    close = warn?.(ref);
  }, 15_000);
  return () => {
    clearTimeout(timer);
    close?.();
  };
}
