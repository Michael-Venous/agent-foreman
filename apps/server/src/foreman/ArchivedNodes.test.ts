import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { archivedNodes, pruneTemporaryNodes, removeArchivedNodes } from "./ArchivedNodes.ts";
import { GoalStore } from "./GoalStore.ts";
import { T3NodeGraphStore } from "./NodeGraphStore.ts";

let dir: string;
let sessions: DatabaseSync;
let graph: T3NodeGraphStore;
let goals: GoalStore;

const session = (id: string, archived = true) => {
  sessions
    .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, 'now', NULL, NULL)")
    .run(id, archived ? "now" : null);
  graph.addNode(id);
};
const kept = () =>
  Object.fromEntries(archivedNodes(graph, goals, null).map((n) => [n.nodeId, n.keptBecause]));
const remove = (...nodeIds: string[]) =>
  removeArchivedNodes(graph, goals, { workspaceId: null, nodeIds }).removedIds;
const onGraph = () => graph.getSnapshot().nodes.map((n) => n.nodeId);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "foreman-archived-nodes-"));
  sessions = new DatabaseSync(join(dir, "statev2.sqlite"));
  sessions.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT, archived_at TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT);`);
  graph = new T3NodeGraphStore(join(dir, "foreman-node-graph.sqlite"), join(dir, "none.db"));
  goals = new GoalStore(":memory:");
});
afterEach(() => {
  goals.close();
  sessions.close();
  rmSync(dir, { recursive: true, force: true });
});

it("previews archived sessions without changing the graph, then removes only the named ones", () => {
  for (const id of ["old", "older"]) session(id);
  session("live", false);
  graph.connectEdge("live", "old");
  const before = onGraph();
  expect(kept()).toEqual({ old: null, older: null });
  expect(onGraph()).toEqual(before);
  expect(remove("old", "live", "unknown")).toEqual(["old"]);
  expect(onGraph().toSorted()).toEqual(["live", "older"]);
  expect(graph.getSnapshot().edges).toEqual([]);
  // Its session is still there.
  expect(
    sessions.prepare("SELECT count(*) AS n FROM orchestration_v2_projection_threads").get(),
  ).toEqual({ n: 3 });
});

it("keeps what is frozen, assigned, running, owns a live session or has work left", () => {
  const ids = ["frozen", "assigned", "running", "owner", "paused", "waiting", "asks", "over"];
  for (const id of ids) session(id);
  for (const id of ["boss", "child"]) session(id, false);
  graph.setFrozen("frozen", true, "keep");
  const batch = graph.createBatch({ ownerId: "boss", barrier: true });
  graph.createAssignment({
    ...{ batchId: batch.id, ownerId: "boss", childId: "assigned", prompt: "x" },
  });
  sessions.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('running', 'queued')");
  graph.connectEdge("owner", "child");
  const goal = goals.createGoal({ title: "Film", result: "x" });
  const work = (title: string) => goals.createTask(goal.id, { title, threadId: title });
  work("waiting");
  const paused = work("paused");
  goals.updateTask(paused.id, {
    status: "working",
    pause: { kind: "pause", words: "pause", at: 1, by: "owner", thread: null, link: null },
  });
  for (const title of ["over", "asks"]) goals.updateTask(work(title).id, { status: "done" });
  goals.addItem({
    ...{ goalId: goal.id, taskId: goals.tasksOfThread("asks")[0]!.id },
    ...{ kind: "question", text: "Which?" },
  });
  expect(kept()).toEqual({
    frozen: "frozen: keep",
    assigned: expect.stringMatching(/^active assignment/),
    running: "a run is active",
    owner: "it still owns child",
    paused: expect.stringMatching(/“paused” .* is paused/),
    waiting: expect.stringMatching(/“waiting” .* is waiting/),
    asks: "it has an open question",
    over: null,
  });
  expect(remove(...ids)).toEqual(["over"]);
  // It is judged again at the removal, not taken from an older preview.
  graph.setFrozen("frozen", false);
  expect(remove("frozen")).toEqual(["frozen"]);
});

it("removes nothing when the goal board can't be read", () => {
  session("old");
  const input = { workspaceId: null, nodeIds: ["old"] };
  expect(removeArchivedNodes(graph, null, input).removedIds).toEqual([]);
});

const spawned = (goalId: string, id: string, status: "done" | "working" = "done") => {
  const task = goals.createTask(goalId, { title: id, threadId: id, temporary: true });
  goals.updateTask(task.id, { status });
  return task;
};

it("takes only finished sessions the board made off every graph, and keeps their threads", () => {
  const goal = goals.createGoal({ title: "Film", result: "x" });
  const main = graph.getSnapshot().workspaceId;
  const other = graph.createWorkspace("Other").workspaceId;
  graph.activateWorkspace(main);
  const ids = ["done", "reused", "frozen", "working", "asks", "wired", "manager", "planned"];
  for (const id of ids) session(id);
  session("live", false);
  session("stranger");
  graph.addNode("done", { workspaceId: other });
  for (const id of ["done", "reused", "frozen", "asks", "wired", "manager", "live"])
    spawned(goal.id, id);
  spawned(goal.id, "working", "working");
  // More work by name makes it a lasting session.
  for (const id of ["reused", "planned"])
    goals.updateTask(goals.createTask(goal.id, { title: id, threadId: id }).id, { status: "done" });
  graph.setFrozen("frozen", true, "keep");
  goals.addItem({
    ...{ goalId: goal.id, taskId: goals.tasksOfThread("asks")[0]!.id },
    ...{ kind: "question", text: "Which?" },
  });
  graph.connectEdge("stranger", "wired");
  goals.setMeta("manager", "manager");

  expect(pruneTemporaryNodes(graph, goals)).toEqual(["done"]);
  expect(onGraph().toSorted()).toEqual([...ids.slice(1), "live", "stranger"].toSorted());
  expect(graph.getSnapshot(other).nodes).toEqual([]);
  expect(
    sessions.prepare("SELECT count(*) AS n FROM orchestration_v2_projection_threads").get(),
  ).toEqual({ n: 10 });
  expect(pruneTemporaryNodes(graph, goals)).toEqual([]);
});

it("keeps the node that holds an open goal in its frame until the goal is done", () => {
  const goal = goals.createGoal({ title: "Film", result: "x" });
  for (const id of ["one", "two"]) {
    session(id);
    spawned(goal.id, id);
  }
  graph.upsertAnnotation({
    ...{ id: "f", kind: "frame", text: "Films", color: "slate" },
    ...{ x: 0, y: 0, width: 600, height: 400, members: ["one", "two"] },
  });
  // One of the two is enough to keep the goal where the owner put it.
  expect(pruneTemporaryNodes(graph, goals)).toHaveLength(1);
  expect(pruneTemporaryNodes(graph, goals)).toEqual([]);
  expect(onGraph()).toHaveLength(1);
  goals.updateGoal(goal.id, { status: "done" });
  expect(pruneTemporaryNodes(graph, goals)).toHaveLength(1);
  expect(onGraph()).toEqual([]);
});

it("clears finished idle work before goal closure without archiving, and checks again on reuse", () => {
  const goal = goals.createGoal({ title: "Backlog", result: "x" });
  const ids = ["done", "busy", "working", "jobs", "reused", "frozen", "asked"].map(
    (x) => "goal-session:" + x,
  );
  for (const id of ids) {
    session(id, false);
    const task = spawned(goal.id, id, id.endsWith("working") ? "working" : "done");
    if (id.endsWith("jobs")) goals.addJobWait(id, ["pending"]);
    if (id.endsWith("reused")) goals.createTask(goal.id, { title: "again", threadId: id });
    if (id.endsWith("frozen")) graph.setFrozen(id, true, "keep");
    if (id.endsWith("asked"))
      goals.addItem({ goalId: goal.id, taskId: task.id, kind: "question", text: "Which?" });
  }
  const idle = new Set(ids.filter((id) => !id.endsWith("busy")));
  expect(pruneTemporaryNodes(graph, goals, idle)).toEqual(["goal-session:done"]);
  expect(pruneTemporaryNodes(graph, goals, idle)).toEqual([]);
  expect(onGraph().toSorted()).toEqual(ids.slice(1).toSorted());
  expect(
    sessions
      .prepare(
        "SELECT count(*) AS n FROM orchestration_v2_projection_threads WHERE archived_at IS NULL",
      )
      .get(),
  ).toEqual({ n: ids.length });
});

it("takes finished and cancelled helpers off their lead's card, and keeps those with work left", () => {
  session("lead", false);
  const goal = goals.createGoal({ title: "Film", result: "x" });
  goals.createTask(goal.id, { title: "lead", threadId: "lead" });
  for (const status of ["done", "cancelled", "working"] as const) {
    const id = `goal-session:${status}`;
    sessions
      .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, 'now', NULL, NULL)")
      .run(id);
    graph.addNode(id, { lead: "lead" });
    const task = goals.createTask(goal.id, { title: status, threadId: id, temporary: true });
    goals.updateTask(task.id, { status });
  }
  // A finished worker that leads one still at work keeps its card.
  sessions
    .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, 'now', NULL, NULL)")
    .run("goal-session:first");
  graph.addNode("goal-session:first");
  const first = goals.createTask(goal.id, {
    ...{ title: "first", threadId: "goal-session:first", temporary: true },
  });
  goals.updateTask(first.id, { status: "done" });
  graph.addNode("goal-session:working-2", { lead: "goal-session:first" });
  const idle = new Set([...Object.keys(graph.getSnapshot().helpers), "goal-session:first"]);
  expect(pruneTemporaryNodes(graph, goals, idle).toSorted()).toEqual([
    "goal-session:cancelled",
    "goal-session:done",
  ]);
  expect(graph.getSnapshot().helpers).toEqual({
    "goal-session:working": "lead",
    "goal-session:working-2": "goal-session:first",
  });
});
