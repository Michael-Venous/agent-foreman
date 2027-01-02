import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { holders, homeFrame, threadNodes } from "@t3tools/shared/nodeFrames";

import type { Goal, GoalStore } from "./GoalStore.ts";
import type { T3NodeGraphStore } from "./NodeGraphStore.ts";
import { getActiveRunThreadIds, listArchivedThreadIds } from "./SessionPruneService.ts";

/**
 * Archiving a session leaves its node on the graph. This takes such nodes off one graph, and only
 * that: the session, its history and its place on other graphs stay.
 */

export interface ArchivedNode {
  readonly nodeId: string;
  /** Null when it can be taken off the graph. */
  readonly keptBecause: string | null;
}

/** Null when runs can't be read, and then nothing is safe to remove. */
function activeRuns(stateDir: string): ReadonlySet<string> | null {
  const path = join(stateDir, "statev2.sqlite");
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return getActiveRunThreadIds(db);
  } finally {
    db.close();
  }
}

/** Archived sessions on this graph, each with why it has to stay on it, if it has to. */
export function archivedNodes(
  graph: T3NodeGraphStore,
  goals: GoalStore | null,
  workspaceId: string | null,
): readonly ArchivedNode[] {
  return removableNodes(graph, goals, workspaceId, new Set());
}

function removableNodes(
  graph: T3NodeGraphStore,
  goals: GoalStore | null,
  workspaceId: string | null,
  finished: ReadonlySet<string>,
): readonly ArchivedNode[] {
  const { nodes, helpers, edges, assignments } = graph.getSnapshot(workspaceId);
  const archived = new Set(listArchivedThreadIds(graph.stateDir));
  const runs = activeRuns(graph.stateDir);
  const onGraph = new Set([...nodes.map((n) => n.nodeId), ...Object.keys(helpers)]);
  const why = (id: string): string | null => {
    const frozen = graph.getFrozen(id);
    if (frozen) return `frozen${frozen.reason ? `: ${frozen.reason}` : ""}`;
    const assigned =
      graph.getActiveAssignmentForChild(id) ??
      assignments.find((a) => a.status === "active" && a.ownerId === id);
    if (assigned) return `active assignment ${assigned.id}`;
    if (runs === null) return "its runs can't be read";
    if (runs.has(id)) return "a run is active";
    if (goals === null) return "the goal board can't be read";
    const task = goals
      .tasksOfThread(id)
      .find((t) => t.pause !== null || !["done", "cancelled"].includes(t.status));
    if (task)
      return `“${task.title}” (${task.id}) is ${task.pause !== null || goals.getGoal(task.goalId)?.status === "paused" ? "paused" : task.status}`;
    if (goals.questionsOfThread(id).length > 0) return "it has an open question";
    const child = edges.find(
      (e) => e.owner === id && onGraph.has(e.child) && !archived.has(e.child),
    );
    if (child) return `it still owns ${child.child}`;
    return null;
  };
  return [...onGraph]
    .filter((id) => archived.has(id) || finished.has(id))
    .map((nodeId) => ({ nodeId, keptBecause: why(nodeId) }));
}

/** Takes the named nodes off the graph, unless one isn't archived or has to stay by now. */
export function removeArchivedNodes(
  graph: T3NodeGraphStore,
  goals: GoalStore | null,
  input: { readonly workspaceId: string | null; readonly nodeIds: readonly string[] },
): { readonly archived: readonly ArchivedNode[]; readonly removedIds: readonly string[] } {
  const known = new Map(archivedNodes(graph, goals, input.workspaceId).map((n) => [n.nodeId, n]));
  const archived = [...new Set(input.nodeIds)].map(
    (nodeId) =>
      known.get(nodeId) ?? { nodeId, keptBecause: "not an archived session on this graph" },
  );
  const removedIds = archived.flatMap((n) => (n.keptBecause === null ? [n.nodeId] : []));
  if (removedIds.length > 0) graph.removeNodes(removedIds, input.workspaceId);
  return { archived, removedIds };
}

/** Only board-created work, with no later named reuse. A board task can finish
 * while its agent is still writing its report, so the caller also checks the shell. */
export function finishedWorkers(graph: T3NodeGraphStore, goals: GoalStore) {
  const workers = new Map<string, number>();
  for (const workspace of graph.getSnapshot().workspaces) {
    const { nodes, helpers } = graph.getSnapshot(workspace.id);
    for (const nodeId of [...nodes.map((n) => n.nodeId), ...Object.keys(helpers)]) {
      if (!nodeId.startsWith("goal-session:") || workers.has(nodeId)) continue;
      const tasks = goals.tasksOfThread(nodeId);
      const over = (t: (typeof tasks)[number]) =>
        t.temporary && (t.status === "done" || t.status === "cancelled") && !t.pause;
      if (!tasks.length || !tasks.every(over)) continue;
      if (goals.jobWaitsOf(nodeId).length) continue;
      workers.set(nodeId, Math.max(...tasks.map((t) => t.updatedAt)));
    }
  }
  return workers;
}

/**
 * Takes archived or independently confirmed idle sessions that the board made for one task off every graph once nothing needs them.
 * A session that got more work by name is a lasting one, so it stays. So does a node with a wire, a
 * manager, and one whose frame would lose an open goal: that is how the owner arranged them.
 */
export function pruneTemporaryNodes(
  graph: T3NodeGraphStore,
  goals: GoalStore,
  idle: ReadonlySet<string> = new Set(),
): readonly string[] {
  const finished = new Set([...finishedWorkers(graph, goals).keys()].filter((id) => idle.has(id)));
  const temporary = (id: string) => {
    const tasks = goals.tasksOfThread(id);
    return tasks.length > 0 && tasks.every((t) => t.temporary);
  };
  const removed = new Set<string>();
  for (const { id: workspaceId } of graph.getSnapshot().workspaces) {
    const { nodes, helpers, edges, annotations, legacyMeta } = graph.getSnapshot(workspaceId);
    const ours = new Set(
      [...nodes.map((n) => n.nodeId), ...Object.keys(helpers)].filter(temporary),
    );
    if (ours.size === 0) continue;
    const all = goals.listGoals();
    const lasting = new Set([
      ...edges.flatMap((e) => [e.owner, e.child]),
      ...all.map((g) => g.managerId),
      goals.getMeta("manager"),
    ]);
    const nodeOf = threadNodes(new Set(nodes.map((n) => n.nodeId)), legacyMeta, helpers);
    const holder = holders(annotations);
    const gone = new Set<string>();
    const home = (goal: Goal) =>
      homeFrame(goals.listTasks(goal.id), nodeOf, (id) => (gone.has(id) ? null : holder(id)));
    // Helpers first, because a card stays while one of its helpers does.
    const leaving = removableNodes(graph, goals, workspaceId, finished).toSorted(
      (a, b) => Number(b.nodeId in helpers) - Number(a.nodeId in helpers),
    );
    for (const { nodeId, keptBecause } of leaving) {
      if (keptBecause !== null || !ours.has(nodeId) || lasting.has(nodeId)) continue;
      if (Object.entries(helpers).some(([id, lead]) => lead === nodeId && !gone.has(id))) continue;
      const mine = new Set(goals.tasksOfThread(nodeId).map((t) => t.goalId));
      const open = all.filter((g) => mine.has(g.id) && g.status !== "done");
      const before = open.map(home);
      gone.add(nodeId);
      if (open.some((goal, i) => home(goal) !== before[i])) gone.delete(nodeId);
    }
    if (gone.size === 0) continue;
    graph.removeNodes([...gone], workspaceId);
    for (const id of gone) removed.add(id);
  }
  return [...removed];
}
