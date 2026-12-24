import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import { T3NodeGraphStore } from "./NodeGraphStore.ts";
import { previewCleanup, runCleanup } from "./SessionCleanup.ts";

const NOW = Date.parse("2026-12-20T00:00:00Z");
const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

let dir: string;
let db: DatabaseSync;
let graph: T3NodeGraphStore;

const thread = (
  id: string,
  age: number,
  input: { parent?: string; relationship?: string; pinned?: boolean; active?: string } = {},
) =>
  db
    .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, 'codex', ?, NULL, ?)")
    .run(
      id,
      id,
      day(age),
      JSON.stringify({
        lineage: {
          parentThreadId: input.parent ?? null,
          relationshipToParent: input.parent ? (input.relationship ?? "subagent") : null,
        },
        pinnedAt: input.pinned ? day(1) : null,
        activeProviderThreadId: input.active ?? null,
      }),
    );
const conversation = (id: string, threadId: string, age: number, nativeId: string) =>
  db
    .prepare(
      `INSERT INTO orchestration_v2_projection_provider_threads
       VALUES (?, ?, NULL, 'claudeAgent', NULL, 'claude', ?, ?)`,
    )
    .run(id, threadId, day(age), JSON.stringify({ nativeThreadRef: { nativeId } }));
const preview = () => previewCleanup(dir, graph, NOW, () => 10);
const ids = () =>
  preview()
    .map((c) => c.id)
    .toSorted();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "session-cleanup-"));
  db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT,
      provider_instance_id TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, requested_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT,
      thread_id TEXT, owner_node_id TEXT, driver TEXT, provider TEXT, provider_instance_id TEXT,
      updated_at TEXT, payload_json TEXT);
    CREATE TABLE provider_session_runtime (thread_id TEXT, provider_name TEXT,
      provider_instance_id TEXT, resume_cursor_json TEXT);
  `);
  graph = new T3NodeGraphStore(join(dir, "graph.sqlite"), join(dir, "missing.db"));
  thread("main", 0, { active: "now" });
  graph.addNode("main");
});
afterEach(() => {
  graph.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("session cleanup", () => {
  it("lists old finished subagents and nothing the owner still uses", () => {
    thread("old", 8, { parent: "main" });
    thread("recent", 3, { parent: "main" });
    thread("pinned", 9, { parent: "main", pinned: true });
    thread("fork", 9, { parent: "main", relationship: "fork" });
    thread("placed", 9, { parent: "main" });
    graph.addNode("placed");
    thread("standalone", 90);
    expect(ids()).toEqual(["old"]);
  });

  it("keeps a subagent while anything below it is still in use, and deletes children first", () => {
    thread("a", 20, { parent: "main" });
    thread("a-child", 1, { parent: "a" });
    thread("b", 20, { parent: "main" });
    thread("b-child", 20, { parent: "b" });
    expect(preview().map((c) => c.id)).toEqual(["b-child", "b"]);
  });

  it("counts a late run as activity and never touches running sessions", () => {
    thread("late", 20, { parent: "main" });
    thread("busy", 20, { parent: "main" });
    const run = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)");
    run.run("late", "completed", day(2));
    run.run("busy", "running", day(20));
    expect(ids()).toEqual([]);
  });

  it("lists only replaced conversations that nothing else can resume", () => {
    conversation("now", "main", 0, "native-now-1");
    conversation("cleared", "main", 20, "native-old-1");
    conversation("cleared-lately", "main", 5, "native-old-2");
    conversation("shared", "main", 20, "native-shared");
    db.prepare("INSERT INTO provider_session_runtime VALUES ('x', 'claude', 'claude', ?)").run(
      JSON.stringify({ sessionId: "native-shared" }),
    );
    expect(ids()).toEqual(["cleared"]);
  });

  it("deletes only what the owner saw", async () => {
    thread("seen", 8, { parent: "main" });
    thread("unseen", 8, { parent: "main" });
    const deleted: string[] = [];
    const orchestrator = {
      dispatch: (command: { readonly threadId: string }) =>
        Effect.sync(() => void deleted.push(command.threadId)),
    } as unknown as OrchestratorV2Shape;
    const result = await Effect.runPromise(
      runCleanup({ stateDir: dir, graph, orchestrator, now: NOW, ids: ["seen"] }),
    );
    expect(deleted).toEqual(["seen"]);
    expect(result.subagents).toBe(1);
  });
});
