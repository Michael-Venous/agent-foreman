import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Effect from "effect/Effect";

import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import type { T3NodeGraphStore } from "./NodeGraphStore.ts";
import {
  cleanupNativeProviderSession,
  collectNativeSessionsForThreads,
  extractNativeIdFromCursor,
  extractNativeIdFromProviderThread,
  getActiveRunThreadIds,
  normalizeDriver,
  pruneSettledThreads,
  type NativeSessionRef,
} from "./SessionPruneService.ts";

/**
 * Finds what the off-graph cleanup leaves behind: finished subagents of sessions still on the
 * graph, and conversations a session has replaced by clearing. Nothing is deleted until the owner
 * has approved a first list on the goal board; after that it runs daily.
 */

export const SUBAGENT_DAYS = 7;
export const CONVERSATION_DAYS = 14;
/** Goal store meta. Set when the owner approves the first list. */
export const CLEANUP_APPROVED_KEY = "cleanup-approved";
export const CLEANUP_LAST_KEY = "cleanup-last";
const DAY_MS = 86_400_000;

export interface CleanupCandidate {
  /** Thread ID of a subagent, or provider thread ID of a replaced conversation. */
  readonly id: string;
  readonly kind: "subagent" | "conversation";
  readonly title: string;
  readonly parent: string | null;
  readonly lastActiveAt: string;
  readonly bytes: number;
  readonly native: readonly NativeSessionRef[];
}

interface ThreadRow {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly parentId: string | null;
  readonly subagent: boolean;
  readonly pinned: boolean;
  readonly activeProviderThreadId: string | null;
}

/** Transcript sizes by native ID, read once per preview. */
function transcriptSizes(): (ref: NativeSessionRef) => number {
  const claude = new Map<string, number>();
  const codex: Array<readonly [string, number]> = [];
  const visit = (dir: string, depth: number, found: (name: string, size: number) => void) => {
    if (depth < 0 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path, depth - 1, found);
      else if (entry.isFile() && entry.name.endsWith(".jsonl"))
        found(entry.name, statSync(path, { throwIfNoEntry: false })?.size ?? 0);
    }
  };
  try {
    visit(join(homedir(), ".claude", "projects"), 1, (name, size) =>
      claude.set(name.slice(0, -6), size),
    );
    visit(join(homedir(), ".codex", "sessions"), 4, (name, size) => codex.push([name, size]));
  } catch {
    // Sizes are only shown to the owner.
  }
  return (ref) =>
    ref.driver === "claudeAgent"
      ? (claude.get(ref.nativeId) ?? 0)
      : ref.driver === "codex"
        ? (codex.find(([name]) => name.includes(ref.nativeId))?.[1] ?? 0)
        : 0;
}

export function previewCleanup(
  stateDir: string,
  graph: T3NodeGraphStore,
  now: number,
  sizes = transcriptSizes(),
): readonly CleanupCandidate[] {
  const path = join(stateDir, "statev2.sqlite");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const threads = new Map<string, ThreadRow>();
    const children = new Map<string, string[]>();
    for (const row of db
      .prepare(
        `SELECT thread_id, title, updated_at,
           json_extract(payload_json, '$.lineage.parentThreadId') AS parent_id,
           json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship,
           json_extract(payload_json, '$.pinnedAt') AS pinned_at,
           json_extract(payload_json, '$.activeProviderThreadId') AS active_id
         FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL`,
      )
      .all() as Array<Record<string, string | null>>) {
      const thread: ThreadRow = {
        id: row.thread_id!,
        title: row.title || row.thread_id!.slice(0, 8),
        updatedAt: row.updated_at!,
        parentId: row.parent_id ?? null,
        subagent: row.relationship === "subagent",
        pinned: row.pinned_at != null,
        activeProviderThreadId: row.active_id ?? null,
      };
      threads.set(thread.id, thread);
      if (thread.parentId)
        children.set(thread.parentId, [...(children.get(thread.parentId) ?? []), thread.id]);
    }
    const lastRun = new Map(
      (
        db
          .prepare(
            `SELECT thread_id, MAX(requested_at) AS at FROM orchestration_v2_projection_runs
             GROUP BY thread_id`,
          )
          .all() as Array<{ thread_id: string; at: string | null }>
      ).map((row) => [row.thread_id, row.at]),
    );
    const running = getActiveRunThreadIds(db);
    const onGraph = graph.getGraphMembershipMap().workspacesByThreadId;
    const lastActive = (thread: ThreadRow) => {
      const run = lastRun.get(thread.id);
      return run && run > thread.updatedAt ? run : thread.updatedAt;
    };
    const olderThan = (at: string, days: number) => now - Date.parse(at) >= days * DAY_MS;

    // Deleting a session deletes the ones below it, so all of them must be finished.
    const memo = new Map<string, boolean>();
    const removable = (id: string): boolean => {
      const known = memo.get(id);
      if (known !== undefined) return known;
      memo.set(id, false);
      const thread = threads.get(id)!;
      const result =
        thread.subagent &&
        !thread.pinned &&
        !running.has(id) &&
        (onGraph.get(id)?.size ?? 0) === 0 &&
        olderThan(lastActive(thread), SUBAGENT_DAYS) &&
        (children.get(id) ?? []).every(removable);
      memo.set(id, result);
      return result;
    };
    const depth = (id: string): number => {
      let count = 0;
      for (let at = threads.get(id)?.parentId; at && count < 50; at = threads.get(at)?.parentId)
        count += 1;
      return count;
    };
    // A busy parent may still be reading its subagents.
    const subagents = [...threads.values()]
      .filter((t) => removable(t.id) && !(t.parentId && running.has(t.parentId)))
      .toSorted((a, b) => depth(b.id) - depth(a.id));
    const native = collectNativeSessionsForThreads(
      db,
      graph,
      subagents.map((t) => t.id),
    );

    const rows = db
      .prepare(
        `SELECT provider_thread_id, thread_id, owner_node_id, driver, provider, provider_instance_id,
           updated_at, payload_json
         FROM orchestration_v2_projection_provider_threads ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, string | null>>;
    const uses = new Map<string, number>();
    const add = (id: string | null) => id && uses.set(id, (uses.get(id) ?? 0) + 1);
    const nativeId = (row: Record<string, string | null>) =>
      extractNativeIdFromProviderThread(row.provider_thread_id!, row.payload_json ?? null);
    for (const row of rows) add(nativeId(row));
    for (const row of db
      .prepare("SELECT resume_cursor_json FROM provider_session_runtime")
      .all() as Array<{ resume_cursor_json: string | null }>)
      add(extractNativeIdFromCursor(row.resume_cursor_json));

    const newest = new Set<string>();
    const conversations: CleanupCandidate[] = [];
    for (const row of rows) {
      const thread = threads.get(row.thread_id ?? "");
      if (!thread || row.owner_node_id !== null) continue;
      const driver = normalizeDriver(row.driver ?? row.provider ?? row.provider_instance_id);
      // The newest conversation per provider stays: switching back to it resumes it.
      const slot = `${thread.id}:${row.provider_instance_id ?? driver}`;
      if (!newest.has(slot)) {
        newest.add(slot);
        continue;
      }
      const id = nativeId(row);
      if (
        id === null ||
        uses.get(id) !== 1 ||
        row.provider_thread_id === thread.activeProviderThreadId ||
        thread.pinned ||
        running.has(thread.id) ||
        !olderThan(row.updated_at!, CONVERSATION_DAYS)
      )
        continue;
      const ref = { driver, nativeId: id };
      const bytes = sizes(ref);
      // Already gone, or stored where its size and presence can't be read.
      if (bytes === 0) continue;
      conversations.push({
        id: row.provider_thread_id!,
        kind: "conversation",
        title: thread.title,
        parent: null,
        lastActiveAt: row.updated_at!,
        bytes,
        native: [ref],
      });
    }

    return [
      ...subagents.map((thread): CleanupCandidate => {
        const refs = native.get(thread.id) ?? [];
        return {
          id: thread.id,
          kind: "subagent",
          title: thread.title,
          parent: (thread.parentId && threads.get(thread.parentId)?.title) || null,
          lastActiveAt: lastActive(thread),
          bytes: refs.reduce((sum, ref) => sum + sizes(ref), 0),
          native: refs,
        };
      }),
      ...conversations,
    ];
  } finally {
    db.close();
  }
}

/** Deletes candidates that are still eligible now; `ids` limits it to the list the owner saw. */
export const runCleanup = Effect.fn("foreman.runCleanup")(function* (input: {
  readonly stateDir: string;
  readonly graph: T3NodeGraphStore;
  readonly orchestrator: OrchestratorV2Shape;
  readonly now: number;
  readonly ids?: readonly string[];
}) {
  const allowed = input.ids && new Set(input.ids);
  const eligible = previewCleanup(input.stateDir, input.graph, input.now).filter(
    (candidate) => !allowed || allowed.has(candidate.id),
  );
  const pruned = yield* pruneSettledThreads({
    stateDir: input.stateDir,
    store: input.graph,
    orchestrator: input.orchestrator,
    threadIds: eligible.filter((c) => c.kind === "subagent").map((c) => c.id),
    deleteProviderHistory: true,
  });
  const errors = [...pruned.errors];
  let conversations = 0;
  for (const candidate of eligible) {
    if (candidate.kind !== "conversation") continue;
    for (const ref of candidate.native) {
      const result = cleanupNativeProviderSession(input.stateDir, ref);
      if (result.error) errors.push(result.error);
      else if (result.filesDeleted + result.dbRowsDeleted > 0) conversations += 1;
    }
  }
  const deleted = new Set(pruned.deletedThreads);
  return {
    subagents: deleted.size,
    conversations,
    bytes: eligible
      .filter((c) => c.kind === "conversation" || deleted.has(c.id))
      .reduce((sum, c) => sum + c.bytes, 0),
    errors,
  };
});
