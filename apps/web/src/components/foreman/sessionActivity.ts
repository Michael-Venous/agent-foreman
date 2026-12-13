import {
  resolveThreadConnectionStatus,
  type EnvironmentThreadShell as Shell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";

export const groups = ["Needs you", "Review", "Working", "Waiting", "Idle"] as const;
export type Group = (typeof groups)[number];

export function listedSessions(shells: readonly Shell[], delegated: ReadonlySet<string>) {
  return shells.filter(
    (s) =>
      s.archivedAt === null &&
      !isShownUnderParent({ environmentId: s.environmentId, threadId: s.id }, s.lineage, delegated),
  );
}

export function activity(s: Shell, seen = 0): { group: Group; label: string } {
  if (s.hasPendingApprovals || s.pendingSubagentRequest === "approval")
    return { group: "Needs you", label: "Approval needed" };
  if (s.hasPendingUserInput || s.pendingSubagentRequest || s.pendingGuestMessageCount)
    return {
      group: "Needs you",
      label: s.pendingSubagentRequest
        ? "Agent question"
        : s.pendingGuestMessageCount
          ? "Guest request"
          : "Input needed",
    };
  const connection = resolveThreadConnectionStatus(s);
  if (connection)
    return { group: "Waiting", label: connection === "offline" ? "Offline" : "Connecting" };
  if (s.hasActionableProposedPlan && s.interactionMode === "plan")
    return { group: "Needs you", label: "Review plan" };
  const status = s.latestRun?.status;
  const runtime = s.runtime?.status;
  if (s.blockedOnThreadWait) return { group: "Waiting", label: "Waiting for session" };
  if (runtime === "queued" || (status === "queued" && !s.runtime?.activeRunId))
    return { group: "Waiting", label: "Queued" };
  if (runtime === "waiting" || (status === "waiting" && runtime !== "running"))
    return { group: "Waiting", label: "Waiting" };
  if (
    isThreadWorking(s) ||
    s.remoteWorking ||
    (s.runningSubagentCount ?? 0) > 0 ||
    s.pendingBackgroundTasks?.length ||
    [status, runtime].some((v) => v === "running" || v === "preparing" || v === "starting")
  ) {
    const n = s.runningSubagentCount ?? 0;
    return {
      group: "Working",
      label: n
        ? `Working · ${n} sub`
        : s.pendingBackgroundTasks?.length && !s.runtime?.activeRunId
          ? "Background"
          : "Working",
    };
  }
  const visited = Math.max(seen, Date.parse(s.lastVisitedAt ?? "") || 0);
  if (status === "failed" || runtime === "failed")
    return {
      group:
        visited < (Date.parse(s.latestRun?.completedAt ?? s.updatedAt) || 0) ? "Review" : "Idle",
      label: s.runtime?.lastErrorClass === "usage_limit" ? "Usage limit" : "Failed",
    };
  if (
    status === "completed" &&
    !s.settledAt &&
    Date.parse(s.latestRun?.completedAt ?? "") > visited
  )
    return { group: "Review", label: "Finished" };
  return { group: "Idle", label: "Idle" };
}
