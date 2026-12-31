import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import { T3NodeGraphStore } from "./NodeGraphStore.ts";
import {
  archiveOffGraphThreads,
  cleanupNativeProviderSession,
  listArchivedThreadIds,
  previewArchiveOffGraph,
  previewPruneInactiveOffGraph,
} from "./SessionPruneService.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "foreman-session-prune-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setupState() {
  const dir = makeTempDir();
  const stateDir = join(dir, "state");
  const db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      provider_instance_id TEXT,
      archived_at TEXT,
      updated_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      thread_id TEXT,
      status TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      thread_id TEXT,
      provider_thread_id TEXT,
      driver TEXT,
      provider TEXT,
      provider_instance_id TEXT,
      payload_json TEXT
    );
    CREATE TABLE provider_session_runtime (
      thread_id TEXT,
      provider_name TEXT,
      provider_instance_id TEXT,
      resume_cursor_json TEXT
    );
  `);
  const insert = db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const payload = (input: { lineage?: unknown; pinnedAt?: string | null } = {}) =>
    JSON.stringify({
      lineage: input.lineage ?? { parentThreadId: null, relationshipToParent: null },
      pinnedAt: input.pinnedAt ?? null,
    });
  insert.run("in-graph", "On graph", "codex", null, "2026-12-18T10:00:00Z", null, payload());
  insert.run("off-all", "Off every graph", "opencode", null, "2026-12-18T09:00:00Z", null, payload());
  insert.run("other-graph", "Other workspace", "claudeAgent", null, "2026-12-18T08:00:00Z", null, payload());
  insert.run("pinned", "Pinned", "codex", null, "2026-12-18T07:00:00Z", null, payload({ pinnedAt: "2026-12-17T00:00:00Z" }));
  insert.run("running", "Running", "codex", null, "2026-12-18T06:00:00Z", null, payload());
  insert.run("child", "Side chat", "codex", null, "2026-12-18T05:00:00Z", null, payload({ lineage: { parentThreadId: "off-all", relationshipToParent: "side_chat" } }));
  insert.run("archived-root", "Archived root", "codex", "2026-12-17T00:00:00Z", "2026-12-17T00:00:00Z", null, payload());
  insert.run("archived-child", "Archived side chat", "codex", "2026-12-17T00:00:00Z", "2026-12-17T00:00:00Z", null, payload({ lineage: { parentThreadId: "archived-root", relationshipToParent: "side_chat" } }));
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?)").run("running", "running");

  // stateDir only needs the DB path used by these helpers.
  const graphPath = join(dir, "graph.sqlite");
  const store = new T3NodeGraphStore(graphPath, join(dir, "missing-hapi.db"));
  store.addNode("in-graph");
  const other = store.createWorkspace("Other");
  store.activateWorkspace(other.workspaceId);
  store.addNode("other-graph");
  store.activateWorkspace("default");

  return { dir, stateDir: dir, db, store };
}

describe("off-graph archiving", () => {
  it("previews active top-level unpinned sessions outside the selected graph scope", () => {
    const { stateDir, db, store } = setupState();
    try {
      const all = previewArchiveOffGraph(stateDir, store, { scope: "off_graph_all" });
      expect(all.counts).toEqual({ offGraphAll: 1, offGraphActive: 2 });
      expect(all.candidates.map((candidate) => candidate.threadId)).toEqual(["off-all"]);

      const active = previewArchiveOffGraph(stateDir, store, { scope: "off_graph_active" });
      expect(active.candidates.map((candidate) => candidate.threadId)).toEqual([
        "off-all",
        "other-graph",
      ]);
      expect(active.candidates.find((c) => c.threadId === "other-graph")?.workspaceNames).toEqual([
        "Other",
      ]);
    } finally {
      db.close();
      store.close();
    }
  });

  it("archives eligible sessions and skips busy, pinned, archived or child sessions", async () => {
    const { stateDir, db, store } = setupState();
    const dispatched: string[] = [];
    const orchestrator = {
      dispatch: (command: { readonly type: string; readonly threadId: string }) => {
        if (command.type === "thread.archive") dispatched.push(command.threadId);
        return Effect.void;
      },
    } as unknown as OrchestratorV2Shape;
    try {
      const result = await Effect.runPromise(
        archiveOffGraphThreads({
          stateDir,
          orchestrator,
          threadIds: ["off-all", "running", "pinned", "archived-root", "child", "missing"],
        }),
      );
      expect(result.archivedThreads).toEqual(["off-all"]);
      expect(dispatched).toEqual(["off-all"]);
      expect(result.skippedThreads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: "running", reason: expect.stringMatching(/running|queued/i) }),
          expect.objectContaining({ threadId: "pinned", reason: "Thread is pinned" }),
          expect.objectContaining({ threadId: "archived-root", reason: "Already archived" }),
          expect.objectContaining({ threadId: "child", reason: "Not a top-level session" }),
          expect.objectContaining({ threadId: "missing", reason: "Thread not found" }),
        ]),
      );
    } finally {
      db.close();
      store.close();
    }
  });

  it("orders archived descendants before parents", () => {
    const { stateDir, db, store } = setupState();
    try {
      expect(listArchivedThreadIds(stateDir)).toEqual(["archived-child", "archived-root"]);
    } finally {
      db.close();
      store.close();
    }
  });

  it("selects off-graph sessions inactive >= 7 days descendants-first while protecting graph families, pins, runs, and recent activity", () => {
    const { stateDir, db, store } = setupState();
    try {
      const insert = db.prepare(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const payload = (input: { lineage?: unknown; pinnedAt?: string | null } = {}) =>
        JSON.stringify({
          lineage: input.lineage ?? { parentThreadId: null, relationshipToParent: null },
          pinnedAt: input.pinnedAt ?? null,
        });
      // Old off-graph parent + child (both >7d inactive as of 2026-12-20T12:00:00Z)
      insert.run("old-parent", "Old off-graph", "codex", null, "2026-12-10T00:00:00Z", null, payload());
      insert.run(
        "old-child",
        "Old child",
        "codex",
        null,
        "2026-12-11T00:00:00Z",
        null,
        payload({ lineage: { parentThreadId: "old-parent", relationshipToParent: "subagent" } }),
      );
      // Old child of an on-graph node -> must stay protected!
      insert.run(
        "in-graph-old-child",
        "Graph subagent",
        "antigravity",
        null,
        "2026-12-01T00:00:00Z",
        null,
        payload({ lineage: { parentThreadId: "in-graph", relationshipToParent: "subagent" } }),
      );
      // Old off-graph parent with a recently active child -> both protected!
      insert.run("old-parent-active-child", "Kept parent", "opencode", null, "2026-12-05T00:00:00Z", null, payload());
      insert.run(
        "recent-child",
        "Recent child",
        "opencode",
        null,
        "2026-12-19T00:00:00Z",
        null,
        payload({ lineage: { parentThreadId: "old-parent-active-child", relationshipToParent: "subagent" } }),
      );
      // Old pinned off-graph thread -> protected!
      insert.run(
        "old-pinned",
        "Old pinned",
        "claudeAgent",
        null,
        "2026-12-01T00:00:00Z",
        null,
        payload({ pinnedAt: "2026-12-01T00:00:00Z" }),
      );

      const preview = previewPruneInactiveOffGraph(stateDir, store, {
        minInactiveDays: 7,
        nowMs: Date.parse("2026-12-20T12:00:00Z"),
      });

      expect(preview.minInactiveDays).toBe(7);
      expect(preview.candidates.map((c) => c.threadId)).toEqual(["old-child", "old-parent"]);
    } finally {
      db.close();
      store.close();
    }
  });
});

it("removes only the selected Antigravity database, sidecars and legacy transcript", () => {
  const state = makeTempDir();
  const root = join(state, "providers", "antigravity", "local", "antigravity-acp");
  const conversations = join(root, "conversations");
  const nativeId = "fixture-" + basename(state);
  mkdirSync(conversations, { recursive: true });
  for (const suffix of [".db", ".db-shm", ".db-wal", ".db-journal", ".pb", "-other.db"]) {
    writeFileSync(join(conversations, nativeId + suffix), "fixture");
  }
  const result = cleanupNativeProviderSession(state, { driver: "antigravity", nativeId });
  expect(result.filesDeleted).toBe(5);
  expect(readdirSync(conversations)).toEqual([nativeId + "-other.db"]);
});
