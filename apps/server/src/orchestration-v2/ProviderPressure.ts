import * as NodeOS from "node:os";

// A long write to the shared event store affects every provider in this server.
// Decay on a monotonic clock so an idle server cannot stay throttled.
export function makeProviderPressure(
  now = () => performance.now(),
  overloaded = () => NodeOS.loadavg()[0]! > 2 * NodeOS.availableParallelism(),
) {
  let until = 0;
  let nextStart = 0;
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
    backgroundStartWait() {
      return busy() ? Math.max(0, Math.min(nextStart, until) - now()) : 0;
    },
    admitBackgroundStart() {
      const at = now();
      if (at >= until) return;
      const interval = at < severeUntil ? 2_000 : until - at > 3_000 ? 1_000 : 500;
      nextStart = at + interval;
    },
  };
}

export const providerPressure = makeProviderPressure();
