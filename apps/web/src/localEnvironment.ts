import { isElectron } from "./env";
import { isHostedStaticApp } from "./hostedPairing";

export function isLocalEnvironmentDisabled(): boolean {
  return (
    typeof window !== "undefined" && window.desktopBridge?.getLocalEnvironmentEnabled() === false
  );
}

// A server-hosted tab has a primary even before discovery completes.
// Only the standalone hosted client relies entirely on remote connections.
export function requiresPrimaryDraftTarget(): boolean {
  return isElectron || !isHostedStaticApp();
}
