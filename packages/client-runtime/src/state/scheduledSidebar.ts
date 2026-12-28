// Only opted-in jobs use this reserved prefix. Never infer ownership from age or provider.
type ScheduleRow = {
  title: string;
  latestUserAuthoredMessageAt?: string | null;
  pinnedAt: string | null;
  runtime: { status: string; lastError: string | null } | null;
  hasPendingApprovals: boolean;
  hasPendingUserInput: boolean;
  hasActionableProposedPlan: boolean;
  pendingGuestMessageCount?: number;
  pendingSubagentRequest?: unknown;
  stallState?: unknown;
  limitRecovery?: unknown;
};
export function isQuietScheduledRun(row: ScheduleRow): boolean {
  return (
    row.title.startsWith("[Scheduled] ") &&
    row.latestUserAuthoredMessageAt === null &&
    !row.pinnedAt &&
    !row.hasPendingApprovals &&
    !row.hasPendingUserInput &&
    !row.hasActionableProposedPlan &&
    !row.pendingGuestMessageCount &&
    !row.pendingSubagentRequest &&
    !row.stallState &&
    !row.limitRecovery &&
    !!row.runtime &&
    !row.runtime.lastError &&
    ["queued", "preparing", "starting", "running"].includes(row.runtime.status)
  );
}
