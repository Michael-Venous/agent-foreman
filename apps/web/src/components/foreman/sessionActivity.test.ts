import { expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { activity, listedSessions } from "./sessionActivity";

function shell(changes: Partial<EnvironmentThreadShell> = {}) {
  return {
    id: "parent",
    environmentId: "local",
    lineage: { relationshipToParent: null },
    archivedAt: null,
    pendingBackgroundTasks: [],
    runtime: null,
    ...changes,
  } as EnvironmentThreadShell;
}
it("counts a working family once and escalates its child's approval to the parent", () => {
  const parent = shell({ runningSubagentCount: 2 });
  const child = shell({
    id: "child",
    lineage: { relationshipToParent: "subagent", parentThreadId: parent.id },
  } as Partial<EnvironmentThreadShell>);
  expect(listedSessions([parent, child], new Set())).toEqual([parent]);
  expect(activity(parent).group).toBe("Working");
  expect(activity({ ...parent, pendingSubagentRequest: "approval" })).toEqual({
    group: "Needs you",
    label: "Approval needed",
  });
});
it("keeps waits distinct from a request for the owner", () => {
  expect(activity(shell({ blockedOnThreadWait: true })).group).toBe("Waiting");
  expect(activity(shell({ blockedOnThreadWait: true, hasPendingUserInput: true })).group).toBe(
    "Needs you",
  );
});
it("puts newly finished work in Review until it is seen", () => {
  const when = "2026-12-13T00:00:00.000Z";
  const done = shell({
    latestRun: { status: "completed", completedAt: when },
  } as Partial<EnvironmentThreadShell>);
  expect(activity(done).group).toBe("Review");
  expect(activity(done, Date.parse(when)).group).toBe("Idle");
});
