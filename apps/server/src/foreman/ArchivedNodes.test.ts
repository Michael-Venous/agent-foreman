import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { archivedNodes, removeArchivedNodes } from "./ArchivedNodes.ts";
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
