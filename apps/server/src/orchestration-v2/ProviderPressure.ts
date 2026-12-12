import { availableParallelism, loadavg } from "node:os";

// A long write to the shared event store affects every provider in this server.
// Decay on a monotonic clock so an idle server cannot stay throttled.
export function makeProviderPressure(
  now = () => performance.now(),
  overloaded = () => loadavg()[0]! > 2 * availableParallelism(),
) {
  let until = 0;
  let nextStart = 0;
  const busy = () => now() < until;
  return {
    busy,
    observe(waitMs: number, streams: number) {
      if (streams < 2 || waitMs < 250) return;
      if (waitMs >= 1000 || overloaded()) until = now() + 10_000;
    },
    // Only intermediate text snapshots use this interval. Completion drains immediately.
    interval(ms: number) {
      return busy() ? Math.max(ms, 400) : ms;
    },
    // Bound additional latency for new background starts, even under sustained pressure.
    // This is not a lease. Cancellation never needs to release a reserved resource.
    startDelay(message: { readonly createdBy: string; readonly scheduledTaskId?: unknown }) {
      if (!busy() || (message.createdBy !== "agent" && message.scheduledTaskId === undefined))
        return 0;
      const at = now();
      const delay = Math.min(6_000, Math.max(0, nextStart - at));
      nextStart = at + delay + 1_000;
      return delay;
    },
  };
}

export const providerPressure = makeProviderPressure();
