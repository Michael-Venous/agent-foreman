import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { T3NodeGraphStore } from "./NodeGraphStore.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "foreman-node-graph-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("T3NodeGraphStore", () => {
  it("lists a helper on its lead's card, gives it a card when asked, and folds it back", () => {
    const dir = makeTempDir();
    const path = join(dir, "graph.sqlite");
    const store = new T3NodeGraphStore(path, join(dir, "missing-hapi.db"));
    const cards = () => store.getSnapshot().nodes.map((n) => n.nodeId).toSorted();
    const frame = () => store.getSnapshot().annotations.find((a) => a.id === "f")!;
    try {
      store.addNode("lead", { x: 20, y: 40 });
      store.upsertAnnotation({
        ...{ id: "f", kind: "frame", text: "Cars", color: "blue", members: ["lead"] },
        ...{ x: 0, y: 0, width: 240, height: 140 },
      });
      const before = frame();
      store.addNode("helper", { near: ["lead"], lead: "lead" });
      // Creating its session places it again, which changes nothing.
      store.addNode("helper", { near: [] });
      expect(cards()).toEqual(["lead"]);
      expect(store.getSnapshot().helpers).toEqual({ helper: "lead" });
      expect(frame()).toEqual(before);
      // It still counts as on the graph, so no cleanup takes it for a forgotten session.
      expect(store.getGraphMembershipMap().workspacesByThreadId.has("helper")).toBe(true);

      store.addNode("helper", { card: true });
      expect(cards()).toEqual(["helper", "lead"]);
      expect(store.getSnapshot().helpers).toEqual({});
      expect(frame().members).toContain("helper");
      expect(() => store.foldNode("helper", "helper")).toThrow();
      store.foldNode("helper", "lead");
      expect(cards()).toEqual(["lead"]);
      expect(frame().members).toEqual(["lead"]);

      // A helper's own helper goes on the card that is there.
      store.addNode("deeper", { lead: "helper" });
      expect(store.getSnapshot().helpers).toEqual({ helper: "lead", deeper: "lead" });
      expect(() => store.foldNode("lead", "helper")).toThrow();
      store.addNode("other", { lead: "nowhere" });
      expect(cards()).toEqual(["lead", "other"]);

      // Nothing disappears with its lead, and an older server reads the same rows as cards.
      store.removeNodes(["lead"]);
      expect(cards()).toEqual(["deeper", "helper", "other"]);
    } finally {
      store.close();
    }
  });

  it("manages workspaces, nodes, layout, DAG edges with cycle prevention, annotations, junctions, and freeze state", () => {
    const dir = makeTempDir();
    const store = new T3NodeGraphStore(join(dir, "graph.sqlite"), join(dir, "missing-hapi.db"));
    try {
      const initial = store.getSnapshot();
      expect(initial.workspaces).toHaveLength(1);
      expect(initial.workspaceId).toBe("default");

      store.addNode("node-a", { x: 100, y: 120 });
      store.addNode("node-b", { x: 340, y: 260 });
      store.connectEdge("node-a", "node-b");
      expect(() => store.connectEdge("node-b", "node-a")).toThrow(/cycle/i);

      store.upsertAnnotation({
        id: "frame-1",
        kind: "frame",
        text: "Fumaris",
        color: "blue",
        x: 60,
        y: 60,
        width: 520,
        height: 360,
        members: ["node-a", "node-b"],
      });
      store.upsertJunction({
        id: "j-1",
        x: 200,
        y: 220,
        owner: "node-a",
        label: "Fan-out",
        rotation: 90,
        targets: ["node-b"],
      });
      store.setFrozen("node-b", true, "Manual hold");

      const snap = store.getSnapshot();
      expect(snap.nodes).toHaveLength(2);
      expect(snap.edges).toEqual([
        expect.objectContaining({ owner: "node-a", child: "node-b" }),
      ]);
      expect(snap.annotations).toHaveLength(1);
      expect(snap.junctions).toHaveLength(1);
      expect(snap.frozen["node-b"]?.reason).toBe("Manual hold");

      const cloned = store.createWorkspace("Clone", "default");
      expect(cloned.nodes).toHaveLength(2);
      expect(cloned.annotations).toHaveLength(1);
      expect(cloned.junctions).toHaveLength(1);

      store.activateWorkspace(cloned.workspaceId);
      expect(store.getSnapshot().activeWorkspaceId).toBe(cloned.workspaceId);
      expect(() => store.deleteWorkspace(cloned.workspaceId)).toThrow(/active/i);
    } finally {
      store.close();
    }
  });

  it("imports workspaces, positions, annotations, junctions, freeze states, and session metadata from legacy hapi.db", () => {
    const dir = makeTempDir();
    const hapiDbPath = join(dir, "hapi.db");
    const hapi = new DatabaseSync(hapiDbPath);
    hapi.exec(`
      CREATE TABLE node_workspaces (id TEXT PRIMARY KEY, namespace TEXT, name TEXT, kind TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE node_graph_state (namespace TEXT PRIMARY KEY, active_workspace_id TEXT);
      CREATE TABLE node_members (workspace_id TEXT, session_id TEXT, x REAL, y REAL, added_at INTEGER);
      CREATE TABLE node_edges (workspace_id TEXT, child_id TEXT, owner_id TEXT, created_at INTEGER, created_by TEXT);
      CREATE TABLE node_junctions (workspace_id TEXT, id TEXT, data TEXT);
      CREATE TABLE node_edge_routes (workspace_id TEXT, child_id TEXT, junction_id TEXT);
      CREATE TABLE node_annotations (workspace_id TEXT, id TEXT, data TEXT);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT);
      CREATE TABLE manual_pauses (session_id TEXT PRIMARY KEY, paused_at INTEGER, kind TEXT);

      INSERT INTO node_workspaces VALUES ('ws-codex', 'default', 'codex', 'preset', 1, 2);
      INSERT INTO node_graph_state VALUES ('default', 'ws-codex');
      INSERT INTO node_members VALUES ('ws-codex', 'sess-1', 120, 240, 10);
      INSERT INTO node_members VALUES ('ws-codex', 'sess-2', 420, 240, 11);
      INSERT INTO node_edges VALUES ('ws-codex', 'sess-2', 'sess-1', 12, 'user');
      INSERT INTO node_annotations VALUES ('ws-codex', 'ann-1', '{"id":"ann-1","kind":"frame","text":"Fumaris","color":"blue","x":80,"y":180,"width":600,"height":240,"members":["sess-1","sess-2"]}');
      INSERT INTO sessions VALUES ('sess-1', '{"flavor":"agy","name":"fumaris dev AG","path":"/home/mrbcftw/fumaris","agySessionId":"agy-uuid-1","model":"gemini-4-neon-high"}');
      INSERT INTO sessions VALUES ('sess-2', '{"flavor":"codex","name":"fumaris review","path":"/home/mrbcftw/fumaris","codexSessionId":"codex-uuid-2"}');
      INSERT INTO manual_pauses VALUES ('sess-2', 999, 'freeze');
    `);
    hapi.close();

    const store = new T3NodeGraphStore(join(dir, "graph.sqlite"), hapiDbPath);
    try {
      const snap = store.getSnapshot();
      expect(snap.activeWorkspaceId).toBe("ws-codex");
      expect(snap.nodes).toHaveLength(2);
      expect(snap.edges).toHaveLength(1);
      expect(snap.annotations).toHaveLength(1);
      expect(snap.legacyMeta["sess-1"]).toMatchObject({
        flavor: "agy",
        title: "fumaris dev AG",
        nativeSessionId: "agy-uuid-1",
      });
      expect(snap.frozen["sess-2"]).toBeDefined();
    } finally {
      store.close();
    }
  });

  it("manages scratchlist, scheduled sends, subtree traversal, and auto-layout", () => {
    const dir = makeTempDir();
    const store = new T3NodeGraphStore(join(dir, "graph.sqlite"), join(dir, "missing-hapi.db"));
    try {
      store.addNode("root", { x: 0, y: 0 });
      store.addNode("child-1", { x: 0, y: 0 });
      store.addNode("grandchild", { x: 0, y: 0 });
      store.connectEdge("root", "child-1");
      store.connectEdge("child-1", "grandchild");

      expect(store.getSubtree("root")).toEqual(["child-1", "grandchild"]);
      expect(store.getParent("grandchild")).toBe("child-1");

      const laidOut = store.autoLayout();
      const rootPos = laidOut.nodes.find((n) => n.nodeId === "root");
      const childPos = laidOut.nodes.find((n) => n.nodeId === "child-1");
      expect((childPos?.y ?? 0) > (rootPos?.y ?? 0)).toBe(true);

      const note = store.upsertScratchItem("root", "Keep files in one folder");
      expect(store.listScratchlist("root")).toHaveLength(1);
      store.upsertScratchItem("root", "Updated note", note.id);
      expect(store.listScratchlist("root")[0]?.text).toBe("Updated note");
      expect(store.deleteScratchItem(note.id).deleted).toBe(true);
      expect(store.listScratchlist("root")).toHaveLength(0);

      const due = store.createScheduledSend("root", "Check build", Date.now() - 1000);
      const future = store.createScheduledSend("root", "Later", Date.now() + 60_000);
      const claimed = store.claimDueScheduledSends(Date.now());
      expect(claimed.map((c) => c.id)).toEqual([due.id]);
      store.markScheduledSend(due.id, "sent");
      expect(store.cancelScheduledSend(future.id).cancelled).toBe(true);
      expect(store.listScheduledSends()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("persists edge report modes, batch assignments, and cancels active assignments on disconnect", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "graph.sqlite");
    const store = new T3NodeGraphStore(dbPath, join(dir, "missing-hapi.db"));
    try {
      store.connectEdge("mgr", "worker-1");
      store.connectEdge("mgr", "worker-2");
      expect(store.getEdgeForChild("worker-1")?.reportMode).toBe("on_assignment");

      store.setEdgeReportMode("worker-2", "always");
      expect(store.getEdgeForChild("worker-2")?.reportMode).toBe("always");

      const batch = store.createBatch({ ownerId: "mgr", barrier: true });
      const a1 = store.createAssignment({
        batchId: batch.id,
        ownerId: "mgr",
        childId: "worker-1",
        childRunId: "run-1",
        prompt: "Build mesh",
        title: "Blender",
      });
      const a2 = store.createAssignment({
        batchId: batch.id,
        ownerId: "mgr",
        childId: "worker-2",
        childRunId: "run-2",
        prompt: "Run tests",
        title: "Testing",
      });

      expect(store.listActiveAssignments()).toHaveLength(2);
      expect(store.getAssignmentForChildRun("worker-1", "run-1")?.id).toBe(a1.id);

      store.recordAssignmentTerminal(a1.id, "completed", "Mesh built cleanly");
      expect(store.listUnsettledAssignments().map((a) => a.id)).toEqual([a1.id, a2.id]);

      store.disconnectEdge("worker-2");
      expect(store.getAssignment(a2.id)?.status).toBe("cancelled");
      expect(store.getAssignment(a1.id)?.status).toBe("completed");
      expect(store.getSnapshot().edges.map((e) => e.child)).toEqual(["worker-1"]);
    } finally {
      store.close();
    }

    const reopened = new T3NodeGraphStore(dbPath, join(dir, "missing-hapi.db"));
    try {
      expect(reopened.listUnsettledAssignments()).toHaveLength(1);
      expect(reopened.listUnsettledAssignments()[0]?.resultSummary).toBe("Mesh built cleanly");
    } finally {
      reopened.close();
    }
  });
});

it("prunes deleted sessions across workspaces without losing surviving frame members", () => {
  const dir = makeTempDir();
  const store = new T3NodeGraphStore(join(dir, "graph.sqlite"), join(dir, "missing.db"));
  try {
    const first = store.getSnapshot().workspaceId;
    for (const id of ["old", "keep"]) store.addNode(id);
    store.upsertAnnotation({
      id: "films", kind: "frame", text: "Films", color: "blue",
      x: 0, y: 0, width: 500, height: 300, members: ["old", "keep"],
    });
    const second = store.createWorkspace("Copy", first).workspaceId;
    store.cleanupDeletedThreads(["old", "old", "off-map"]);
    store.cleanupDeletedThreads(["old"]);
    for (const id of [first, second]) {
      const snapshot = store.getSnapshot(id);
      expect(snapshot.nodes.map((n) => n.nodeId)).toEqual(["keep"]);
      expect(snapshot.annotations[0]?.members).toEqual(["keep"]);
    }
  } finally {
    store.close();
  }
});
