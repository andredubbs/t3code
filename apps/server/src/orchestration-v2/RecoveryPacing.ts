// One admission per seat per scheduler pass. Unsent rows stay in the projection so
// cancellation, snooze, changed selection and newer work are read again before dispatch.
export function recoveryPacing() {
  const retryAt = new Map<string, number>();
  return (nowMs: number) => {
    for (const [key, at] of retryAt) if (at <= nowMs) retryAt.delete(key);
    const admitted = new Set<string>();
    return {
      check(seat: string, model: string, blocked: () => boolean) {
        if (admitted.has(seat)) return "paced";
        const key = JSON.stringify([seat, model]);
        if (retryAt.has(key)) return "cooldown";
        if (blocked()) {
          retryAt.set(key, nowMs + 60_000);
          return "blocked";
        }
        admitted.add(seat);
        return "admit";
      },
      get wakeAt() {
        return Math.min(...retryAt.values(), Infinity);
      },
    };
  };
}

export function recoveryContext(limitResume: boolean, automaticSwitch: boolean) {
  if (!limitResume && !automaticSwitch) return "";
  return "A usage limit interrupted this work. Recover the original objective and apply the latest direct corrections, holds and stops. Before repeating an action, check its actual destination and whether it is still running. Preserve verified results. If a consequential effect is uncertain, reconcile it before retrying and continue independent work. Finish the remaining authorized steps and verify delivery. A failed run can contain successful work.";
}
