import * as NodeOS from "node:os";
import type { Settings } from "./LaunchTuning.ts";

// A long write to the shared event store affects every provider in this server.
// Decay on a monotonic clock so an idle server cannot stay throttled.
export function makeProviderPressure(
  now = () => performance.now(),
  overloaded = () => NodeOS.loadavg()[0]! > 2 * NodeOS.availableParallelism(),
) {
  let until = 0;
  let lastStart:
    | { readonly at: number; readonly tier: "severe" | "moderate" | "recovery" }
    | undefined;
  let severeUntil = 0;
  const busy = () => now() < until;
  return {
    busy,
    observe(waitMs: number, streams: number) {
      if (streams < 2 || waitMs < 250) return;
      if (waitMs >= 1000 || overloaded()) {
        const observedAt = now();
        until = observedAt + 10_000;
        if (waitMs >= 1000) severeUntil = observedAt + 4_000;
      }
    },
    // Only intermediate text snapshots use this interval. Completion drains immediately.
    interval(ms: number) {
      return busy() ? Math.max(ms, 400) : ms;
    },
    // Workers inspect this deadline before claiming work. A background start never
    // holds a worker, workspace or provider lease while waiting for its slot.
    backgroundStartWait(settings: Settings = {}) {
      const at = now();
      if (at >= until || lastStart === undefined) return 0;
      const interval =
        lastStart.tier === "severe"
          ? (settings.backgroundStartSevereIntervalMs ?? 2_000)
          : lastStart.tier === "moderate"
            ? (settings.backgroundStartModerateIntervalMs ?? 1_000)
            : (settings.backgroundStartRecoveryIntervalMs ?? 500);
      return Math.max(0, Math.min(lastStart.at + interval, until) - at);
    },
    admitBackgroundStart() {
      const at = now();
      if (at >= until) return;
      lastStart = {
        at,
        tier: at < severeUntil ? "severe" : until - at > 3_000 ? "moderate" : "recovery",
      };
    },
  };
}

export const providerPressure = makeProviderPressure();
