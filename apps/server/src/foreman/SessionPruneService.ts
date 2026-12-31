import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CommandId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import type { T3NodeGraphStore } from "./NodeGraphStore.ts";

export type PruneScope = "off_graph_all" | "off_graph_active" | "on_graph";

export interface NativeSessionRef {
  readonly driver: string;
  readonly nativeId: string;
}

export interface PruneCandidate {
  readonly threadId: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly settledAt: string | null;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
  readonly onActiveGraph: boolean;
  readonly onAnyGraph: boolean;
  readonly workspaceNames: readonly string[];
  readonly nativeSessions: readonly NativeSessionRef[];
}

export const DEFAULT_OFF_GRAPH_INACTIVE_DAYS = 7;
export const AUTO_PRUNE_OFF_GRAPH_DAYS_KEY = "auto-prune-off-graph-days";
export const AUTO_PRUNE_OFF_GRAPH_LAST_KEY = "auto-prune-off-graph-last";

export interface InactiveOffGraphPrunePreviewResponse {
  readonly minInactiveDays: number;
  readonly cutoffAt: string;
  readonly totalOffGraph: number;
  readonly candidates: readonly PruneCandidate[];
}

export interface PrunePreviewResponse {
  readonly scope: PruneScope;
  readonly workspaceId: string;
  readonly counts: {
    readonly totalSettled: number;
    readonly offGraphAll: number;
    readonly offGraphActive: number;
    readonly onGraph: number;
  };
  readonly candidates: readonly PruneCandidate[];
}

export interface PruneExecutionResponse {
  readonly deletedThreads: readonly string[];
  readonly skippedThreads: readonly { readonly threadId: string; readonly reason: string }[];
  readonly providerFilesDeleted: number;
  readonly providerDbRowsDeleted: number;
  readonly attachmentFilesDeleted: number;
  readonly errors: readonly string[];
}

const SAFE_NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,128}$/;

function isSafeNativeId(id: string | null | undefined): id is string {
  if (!id) return false;
  if (id.startsWith("pending:") || id.includes("/") || id.includes("\\") || id.includes("..")) {
    return false;
  }
  return SAFE_NATIVE_ID_RE.test(id);
}

export function normalizeDriver(raw: string | null | undefined): string {
  const s = (raw ?? "").toLowerCase();
  if (s.includes("antigravity") || s.includes("agy") || s.includes("gemini")) return "antigravity";
  if (s.includes("claude")) return "claudeAgent";
  if (s.includes("codex") || s.includes("openai")) return "codex";
  if (s.includes("opencode")) return "opencode";
  return raw ?? "unknown";
}

export function extractNativeIdFromProviderThread(
  providerThreadId: string,
  payloadJson: string | null,
): string | null {
  if (payloadJson) {
    try {
      const p = JSON.parse(payloadJson) as {
        nativeThreadRef?: { id?: string; nativeId?: string } | null;
      };
      const id = p.nativeThreadRef?.nativeId ?? p.nativeThreadRef?.id;
      if (isSafeNativeId(id)) return id;
    } catch {
      // Ignore malformed JSON.
    }
  }
  const marker = ":native-thread:";
  const idx = providerThreadId.indexOf(marker);
  if (idx >= 0) {
    const tail = decodeURIComponent(providerThreadId.slice(idx + marker.length));
    if (isSafeNativeId(tail)) return tail;
  }
  return null;
}

export function extractNativeIdFromCursor(cursorJson: string | null): string | null {
  if (!cursorJson) return null;
  try {
    const parsed = JSON.parse(cursorJson) as Record<string, unknown>;
    for (const key of ["threadId", "sessionId", "conversationId", "nativeThreadId"]) {
      const v = parsed[key];
      if (typeof v === "string" && isSafeNativeId(v)) return v;
    }
  } catch {
    // Ignore malformed JSON.
  }
  return null;
}

export function collectNativeSessionsForThreads(
  stateDb: DatabaseSync,
  store: T3NodeGraphStore,
  threadIds: readonly string[],
): Map<string, NativeSessionRef[]> {
  const result = new Map<string, NativeSessionRef[]>();
  const seenPerThread = new Map<string, Set<string>>();

  const addRef = (threadId: string, driverRaw: string | null | undefined, nativeId: string | null) => {
    if (!isSafeNativeId(nativeId)) return;
    const driver = normalizeDriver(driverRaw);
    const dedupeKey = `${driver}:${nativeId}`;
    let seen = seenPerThread.get(threadId);
    if (!seen) {
      seen = new Set();
      seenPerThread.set(threadId, seen);
    }
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    let list = result.get(threadId);
    if (!list) {
      list = [];
      result.set(threadId, list);
    }
    list.push({ driver, nativeId });
  };

  const ptStmt = stateDb.prepare(
    `SELECT provider_thread_id, driver, provider, provider_instance_id, payload_json
     FROM orchestration_v2_projection_provider_threads
     WHERE thread_id = ?`,
  );
  const rtStmt = stateDb.prepare(
    `SELECT provider_name, provider_instance_id, resume_cursor_json
     FROM provider_session_runtime
     WHERE thread_id = ?`,
  );

  for (const tid of threadIds) {
    try {
      const ptRows = ptStmt.all(tid) as Array<{
        provider_thread_id: string;
        driver: string | null;
        provider: string | null;
        provider_instance_id: string | null;
        payload_json: string | null;
      }>;
      for (const r of ptRows) {
        const nid = extractNativeIdFromProviderThread(r.provider_thread_id, r.payload_json);
        addRef(tid, r.driver ?? r.provider ?? r.provider_instance_id, nid);
      }
    } catch {
      // Table may not exist in an empty DB.
    }

    try {
      const rtRows = rtStmt.all(tid) as Array<{
        provider_name: string | null;
        provider_instance_id: string | null;
        resume_cursor_json: string | null;
      }>;
      for (const r of rtRows) {
        const nid = extractNativeIdFromCursor(r.resume_cursor_json);
        addRef(tid, r.provider_name ?? r.provider_instance_id, nid);
      }
    } catch {
      // Ignore if table unavailable.
    }

    const legacy = store.getLegacyMetaForThread(tid);
    if (legacy?.nativeSessionId) {
      addRef(tid, legacy.flavor, legacy.nativeSessionId);
    }
  }

  return result;
}

export function getActiveRunThreadIds(stateDb: DatabaseSync): Set<string> {
  const active = new Set<string>();
  try {
    const rows = stateDb
      .prepare(
        `SELECT DISTINCT thread_id
         FROM orchestration_v2_projection_runs
         WHERE status IN ('running', 'starting', 'preparing', 'queued', 'waiting')`,
      )
      .all() as Array<{ thread_id: string }>;
    for (const r of rows) active.add(r.thread_id);
  } catch {
    // Ignore if table empty.
  }
  return active;
}

export function previewPruneSettled(
  stateDir: string,
  store: T3NodeGraphStore,
  options?: {
    readonly scope?: PruneScope | undefined;
    readonly workspaceId?: string | null | undefined;
  },
): PrunePreviewResponse {
  const scope: PruneScope =
    options?.scope === "off_graph_active" || options?.scope === "on_graph"
      ? options.scope
      : "off_graph_all";

  const membership = store.getGraphMembershipMap();
  const targetWorkspaceId = options?.workspaceId || membership.activeWorkspaceId;

  const stateDbPath = join(stateDir, "statev2.sqlite");
  if (!existsSync(stateDbPath)) {
    return {
      scope,
      workspaceId: targetWorkspaceId,
      counts: { totalSettled: 0, offGraphAll: 0, offGraphActive: 0, onGraph: 0 },
      candidates: [],
    };
  }

  const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
  try {
    const activeRunThreads = getActiveRunThreadIds(stateDb);
    const rows = stateDb
      .prepare(
        `SELECT thread_id, title, provider_instance_id, archived_at, updated_at, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL
         ORDER BY updated_at DESC`,
      )
      .all() as Array<{
      thread_id: string;
      title: string;
      provider_instance_id: string | null;
      archived_at: string | null;
      updated_at: string;
      payload_json: string | null;
    }>;

    const settledRows: Array<{
      threadId: string;
      title: string;
      providerInstanceId: string;
      settledAt: string | null;
      archivedAt: string | null;
      updatedAt: string;
      onActiveGraph: boolean;
      onAnyGraph: boolean;
      workspaceNames: string[];
    }> = [];

    let offGraphAll = 0;
    let offGraphActive = 0;
    let onGraph = 0;

    for (const row of rows) {
      if (activeRunThreads.has(row.thread_id)) continue;
      let settledAt: string | null = null;
      let pinnedAt: string | null = null;
      if (row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as {
            settledAt?: string | null;
            pinnedAt?: string | null;
          };
          settledAt = typeof parsed.settledAt === "string" ? parsed.settledAt : null;
          pinnedAt = typeof parsed.pinnedAt === "string" ? parsed.pinnedAt : null;
        } catch {
          // Ignore malformed JSON.
        }
      }
      if (!settledAt && !row.archived_at) continue;
      if (pinnedAt) continue;

      const wsSet = membership.workspacesByThreadId.get(row.thread_id);
      const onAnyGraph = Boolean(wsSet && wsSet.size > 0);
      const onActiveGraph = Boolean(wsSet && wsSet.has(targetWorkspaceId));
      const workspaceNames = wsSet
        ? [...wsSet].map((id) => membership.workspaceNameById.get(id) ?? id)
        : [];

      if (!onAnyGraph) offGraphAll += 1;
      if (!onActiveGraph) offGraphActive += 1;
      if (onAnyGraph) onGraph += 1;

      const matches =
        scope === "off_graph_all"
          ? !onAnyGraph
          : scope === "off_graph_active"
            ? !onActiveGraph
            : onAnyGraph;

      if (matches) {
        settledRows.push({
          threadId: row.thread_id,
          title: row.title || row.thread_id.slice(0, 8),
          providerInstanceId: row.provider_instance_id ?? "unknown",
          settledAt,
          archivedAt: row.archived_at,
          updatedAt: row.updated_at,
          onActiveGraph,
          onAnyGraph,
          workspaceNames,
        });
      }
    }

    const nativeByThread = collectNativeSessionsForThreads(
      stateDb,
      store,
      settledRows.map((r) => r.threadId),
    );

    const candidates: PruneCandidate[] = settledRows.map((r) => ({
      ...r,
      nativeSessions: nativeByThread.get(r.threadId) ?? [],
    }));

    return {
      scope,
      workspaceId: targetWorkspaceId,
      counts: {
        totalSettled: settledRows.length === 0 ? offGraphAll + onGraph : offGraphAll + onGraph,
        offGraphAll,
        offGraphActive,
        onGraph,
      },
      candidates,
    };
  } finally {
    stateDb.close();
  }
}


export type OffGraphArchiveScope = "off_graph_all" | "off_graph_active";

export interface OffGraphArchiveCandidate {
  readonly threadId: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly updatedAt: string;
  readonly onActiveGraph: boolean;
  readonly onAnyGraph: boolean;
  readonly workspaceNames: readonly string[];
}

export interface OffGraphArchivePreviewResponse {
  readonly scope: OffGraphArchiveScope;
  readonly workspaceId: string;
  readonly counts: {
    readonly offGraphAll: number;
    readonly offGraphActive: number;
  };
  readonly candidates: readonly OffGraphArchiveCandidate[];
}

export interface OffGraphArchiveExecutionResponse {
  readonly archivedThreads: readonly string[];
  readonly skippedThreads: readonly { readonly threadId: string; readonly reason: string }[];
  readonly errors: readonly string[];
}

function parseThreadPayload(payloadJson: string | null): {
  readonly topLevel: boolean;
  readonly pinnedAt: string | null;
} {
  if (!payloadJson) return { topLevel: true, pinnedAt: null };
  try {
    const parsed = JSON.parse(payloadJson) as {
      pinnedAt?: string | null;
      lineage?: {
        parentThreadId?: string | null;
        relationshipToParent?: string | null;
        sideChat?: boolean;
      } | null;
    };
    const lineage = parsed.lineage;
    const topLevel =
      lineage == null ||
      (lineage.parentThreadId == null &&
        lineage.relationshipToParent == null &&
        lineage.sideChat !== true);
    return {
      topLevel,
      pinnedAt: typeof parsed.pinnedAt === "string" ? parsed.pinnedAt : null,
    };
  } catch {
    return { topLevel: true, pinnedAt: null };
  }
}

export function previewArchiveOffGraph(
  stateDir: string,
  store: T3NodeGraphStore,
  options?: {
    readonly scope?: OffGraphArchiveScope | undefined;
    readonly workspaceId?: string | null | undefined;
  },
): OffGraphArchivePreviewResponse {
  const scope: OffGraphArchiveScope =
    options?.scope === "off_graph_active" ? "off_graph_active" : "off_graph_all";
  const membership = store.getGraphMembershipMap();
  const targetWorkspaceId = options?.workspaceId || membership.activeWorkspaceId;
  const stateDbPath = join(stateDir, "statev2.sqlite");
  if (!existsSync(stateDbPath)) {
    return {
      scope,
      workspaceId: targetWorkspaceId,
      counts: { offGraphAll: 0, offGraphActive: 0 },
      candidates: [],
    };
  }

  const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
  try {
    const activeRunThreads = getActiveRunThreadIds(stateDb);
    const rows = stateDb
      .prepare(
        `SELECT thread_id, title, provider_instance_id, updated_at, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NULL
         ORDER BY updated_at DESC`,
      )
      .all() as Array<{
      thread_id: string;
      title: string | null;
      provider_instance_id: string | null;
      updated_at: string;
      payload_json: string | null;
    }>;

    let offGraphAll = 0;
    let offGraphActive = 0;
    const candidates: OffGraphArchiveCandidate[] = [];
    for (const row of rows) {
      if (activeRunThreads.has(row.thread_id)) continue;
      const meta = parseThreadPayload(row.payload_json);
      if (!meta.topLevel || meta.pinnedAt !== null) continue;
      const wsSet = membership.workspacesByThreadId.get(row.thread_id);
      const onAnyGraph = Boolean(wsSet && wsSet.size > 0);
      const onActiveGraph = Boolean(wsSet && wsSet.has(targetWorkspaceId));
      if (!onAnyGraph) offGraphAll += 1;
      if (!onActiveGraph) offGraphActive += 1;
      const matches = scope === "off_graph_all" ? !onAnyGraph : !onActiveGraph;
      if (!matches) continue;
      candidates.push({
        threadId: row.thread_id,
        title: row.title || row.thread_id.slice(0, 8),
        providerInstanceId: row.provider_instance_id ?? "unknown",
        updatedAt: row.updated_at,
        onActiveGraph,
        onAnyGraph,
        workspaceNames: wsSet
          ? [...wsSet].map((id) => membership.workspaceNameById.get(id) ?? id)
          : [],
      });
    }
    return {
      scope,
      workspaceId: targetWorkspaceId,
      counts: { offGraphAll, offGraphActive },
      candidates,
    };
  } finally {
    stateDb.close();
  }
}

export const archiveOffGraphThreads = Effect.fn("foreman.archiveOffGraphThreads")(function* (input: {
  readonly stateDir: string;
  readonly orchestrator: OrchestratorV2Shape;
  readonly threadIds: readonly string[];
}) {
  const cleanIds = [
    ...new Set(input.threadIds.filter((id) => typeof id === "string" && id.trim().length > 0)),
  ];
  const archivedThreads: string[] = [];
  const skippedThreads: Array<{ readonly threadId: string; readonly reason: string }> = [];
  const errors: string[] = [];
  if (cleanIds.length === 0) return { archivedThreads, skippedThreads, errors };

  const stateDbPath = join(input.stateDir, "statev2.sqlite");
  let activeRunThreads = new Set<string>();
  const rows = new Map<
    string,
    { readonly archivedAt: string | null; readonly deletedAt: string | null; readonly payloadJson: string | null }
  >();
  if (existsSync(stateDbPath)) {
    const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
    try {
      activeRunThreads = getActiveRunThreadIds(stateDb);
      const stmt = stateDb.prepare(
        `SELECT archived_at, deleted_at, payload_json
         FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
      );
      for (const threadId of cleanIds) {
        const row = stmt.get(threadId) as
          | { archived_at: string | null; deleted_at: string | null; payload_json: string | null }
          | undefined;
        if (row !== undefined) {
          rows.set(threadId, {
            archivedAt: row.archived_at,
            deletedAt: row.deleted_at,
            payloadJson: row.payload_json,
          });
        }
      }
    } finally {
      stateDb.close();
    }
  }

  for (const threadId of cleanIds) {
    const row = rows.get(threadId);
    if (row === undefined) {
      skippedThreads.push({ threadId, reason: "Thread not found" });
      continue;
    }
    if (row.deletedAt !== null) {
      skippedThreads.push({ threadId, reason: "Thread is deleted" });
      continue;
    }
    if (row.archivedAt !== null) {
      skippedThreads.push({ threadId, reason: "Already archived" });
      continue;
    }
    if (activeRunThreads.has(threadId)) {
      skippedThreads.push({ threadId, reason: "Session is currently running or queued" });
      continue;
    }
    const meta = parseThreadPayload(row.payloadJson);
    if (!meta.topLevel) {
      skippedThreads.push({ threadId, reason: "Not a top-level session" });
      continue;
    }
    if (meta.pinnedAt !== null) {
      skippedThreads.push({ threadId, reason: "Thread is pinned" });
      continue;
    }
    const result = yield* input.orchestrator
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`foreman-archive-off-graph:${randomUUID()}`),
        threadId: ThreadId.make(threadId),
      })
      .pipe(
        Effect.as({ ok: true as const }),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
      );
    if (result.ok) archivedThreads.push(threadId);
    else {
      skippedThreads.push({ threadId, reason: result.error });
      errors.push(`Archive ${threadId}: ${result.error}`);
    }
  }

  return { archivedThreads, skippedThreads, errors };
});

/**
 * Previews all non-deleted sessions that are NOT on any Node Graph workspace (and not
 * descendants/ancestors of an on-graph, pinned, running, or recently active session)
 * and have been inactive for at least `minInactiveDays` (default 7).
 * Ordered descendants-first so deleting never races a parent/child relationship.
 */
export function previewPruneInactiveOffGraph(
  stateDir: string,
  store: T3NodeGraphStore,
  options?: {
    readonly minInactiveDays?: number | undefined;
    readonly nowMs?: number | undefined;
  },
): InactiveOffGraphPrunePreviewResponse {
  const minInactiveDays =
    typeof options?.minInactiveDays === "number" &&
    Number.isFinite(options.minInactiveDays) &&
    options.minInactiveDays >= 1
      ? Math.floor(options.minInactiveDays)
      : DEFAULT_OFF_GRAPH_INACTIVE_DAYS;
  // eslint-disable-next-line no-restricted-syntax -- Matches SQLite ISO wall-clock timestamps.
  const nowMs = options?.nowMs ?? Date.now();
  const cutoffMs = nowMs - minInactiveDays * 86_400_000;
  const cutoffAt = new Date(cutoffMs).toISOString();

  const stateDbPath = join(stateDir, "statev2.sqlite");
  if (!existsSync(stateDbPath)) {
    return { minInactiveDays, cutoffAt, totalOffGraph: 0, candidates: [] };
  }

  const membership = store.getGraphMembershipMap();
  const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
  try {
    const activeRunThreads = getActiveRunThreadIds(stateDb);
    const lastRunByThread = new Map<string, string>();
    try {
      const runRows = stateDb
        .prepare(
          `SELECT thread_id, MAX(requested_at) AS last_run
           FROM orchestration_v2_projection_runs
           GROUP BY thread_id`,
        )
        .all() as Array<{ thread_id: string; last_run: string | null }>;
      for (const r of runRows) {
        if (r.last_run) lastRunByThread.set(r.thread_id, r.last_run);
      }
    } catch {
      // Optional column in minimal test schemas.
    }

    const rows = stateDb
      .prepare(
        `SELECT thread_id, title, provider_instance_id, archived_at, updated_at, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL
         ORDER BY updated_at ASC`,
      )
      .all() as Array<{
      thread_id: string;
      title: string | null;
      provider_instance_id: string | null;
      archived_at: string | null;
      updated_at: string;
      payload_json: string | null;
    }>;

    const parentOf = new Map<string, string | null>();
    const childrenOf = new Map<string, string[]>();
    const pinnedSet = new Set<string>();
    const settledAtByThread = new Map<string, string | null>();

    for (const row of rows) {
      let parent: string | null = null;
      let settledAt: string | null = null;
      let pinnedAt: string | null = null;
      if (row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as {
            settledAt?: string | null;
            pinnedAt?: string | null;
            lineage?: { parentThreadId?: string | null } | null;
          };
          parent = typeof parsed.lineage?.parentThreadId === "string"
            ? parsed.lineage.parentThreadId
            : null;
          settledAt = typeof parsed.settledAt === "string" ? parsed.settledAt : null;
          pinnedAt = typeof parsed.pinnedAt === "string" ? parsed.pinnedAt : null;
        } catch {
          // Ignore malformed JSON.
        }
      }
      parentOf.set(row.thread_id, parent);
      if (parent) {
        let list = childrenOf.get(parent);
        if (!list) {
          list = [];
          childrenOf.set(parent, list);
        }
        list.push(row.thread_id);
      }
      if (pinnedAt) pinnedSet.add(row.thread_id);
      settledAtByThread.set(row.thread_id, settledAt);
    }

    const protectWithFamily = (seed: Iterable<string>, target: Set<string>) => {
      const queue = [...seed];
      while (queue.length > 0) {
        const id = queue.pop()!;
        if (target.has(id)) continue;
        target.add(id);
        const parent = parentOf.get(id);
        if (parent && !target.has(parent)) queue.push(parent);
        for (const child of childrenOf.get(id) ?? []) {
          if (!target.has(child)) queue.push(child);
        }
      }
    };

    const onAnyGraphSet = new Set<string>();
    for (const [tid, wsSet] of membership.workspacesByThreadId.entries()) {
      if (wsSet.size > 0) onAnyGraphSet.add(tid);
    }
    const graphProtected = new Set<string>();
    protectWithFamily(onAnyGraphSet, graphProtected);

    const protectedThreads = new Set<string>(graphProtected);
    protectWithFamily(activeRunThreads, protectedThreads);
    protectWithFamily(pinnedSet, protectedThreads);

    // Protect any recently active thread AND its ancestors so an active child keeps its parent.
    for (const row of rows) {
      const lastRun = lastRunByThread.get(row.thread_id);
      const lastIso = lastRun && lastRun > row.updated_at ? lastRun : row.updated_at;
      const lastMs = Date.parse(lastIso);
      if (!Number.isFinite(lastMs) || lastMs >= cutoffMs) {
        let cur: string | null = row.thread_id;
        while (cur && !protectedThreads.has(cur)) {
          protectedThreads.add(cur);
          cur = parentOf.get(cur) ?? null;
        }
      }
    }

    let totalOffGraph = 0;
    const eligibleRows: typeof rows = [];
    for (const row of rows) {
      if (!graphProtected.has(row.thread_id)) totalOffGraph += 1;
      if (!protectedThreads.has(row.thread_id)) eligibleRows.push(row);
    }

    const eligibleSet = new Set(eligibleRows.map((r) => r.thread_id));
    const depthOf = new Map<string, number>();
    const depth = (id: string, seen = new Set<string>()): number => {
      const cached = depthOf.get(id);
      if (cached !== undefined) return cached;
      if (seen.has(id)) return 0;
      seen.add(id);
      const parent = parentOf.get(id);
      const value = parent && eligibleSet.has(parent) ? depth(parent, seen) + 1 : 0;
      depthOf.set(id, value);
      return value;
    };

    const ordered = eligibleRows.toSorted(
      (a, b) => depth(b.thread_id) - depth(a.thread_id) || a.updated_at.localeCompare(b.updated_at),
    );

    const nativeByThread = collectNativeSessionsForThreads(
      stateDb,
      store,
      ordered.map((r) => r.thread_id),
    );

    return {
      minInactiveDays,
      cutoffAt,
      totalOffGraph,
      candidates: ordered.map((row) => ({
        threadId: row.thread_id,
        title: row.title || row.thread_id.slice(0, 8),
        providerInstanceId: row.provider_instance_id ?? "unknown",
        settledAt: settledAtByThread.get(row.thread_id) ?? null,
        archivedAt: row.archived_at,
        updatedAt: row.updated_at,
        onActiveGraph: false,
        onAnyGraph: false,
        workspaceNames: [],
        nativeSessions: nativeByThread.get(row.thread_id) ?? [],
      })),
    };
  } finally {
    stateDb.close();
  }
}

/** Archived threads ordered descendants-first, so a parent deletion never races a child row. */
export function listArchivedThreadIds(stateDir: string): readonly string[] {
  const stateDbPath = join(stateDir, "statev2.sqlite");
  if (!existsSync(stateDbPath)) return [];
  const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
  try {
    const rows = stateDb
      .prepare(
        `SELECT thread_id, payload_json FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NOT NULL
         ORDER BY updated_at DESC`,
      )
      .all() as Array<{ thread_id: string; payload_json: string | null }>;
    const archived = new Set(rows.map((row) => row.thread_id));
    const depthOf = new Map<string, number>();
    const parentOf = new Map<string, string | null>();
    for (const row of rows) {
      let parent: string | null = null;
      if (row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as {
            lineage?: { parentThreadId?: string | null } | null;
          };
          parent = parsed.lineage?.parentThreadId ?? null;
        } catch {}
      }
      parentOf.set(row.thread_id, parent);
    }
    const depth = (id: string): number => {
      const cached = depthOf.get(id);
      if (cached !== undefined) return cached;
      const parent = parentOf.get(id);
      const value = parent !== null && archived.has(parent) ? depth(parent) + 1 : 0;
      depthOf.set(id, value);
      return value;
    };
    return rows
      .map((row) => ({ id: row.thread_id, depth: depth(row.thread_id) }))
      .toSorted((left, right) => right.depth - left.depth)
      .map((row) => row.id);
  } finally {
    stateDb.close();
  }
}

function removePathSafe(targetPath: string): boolean {
  try {
    if (!existsSync(targetPath)) return false;
    rmSync(targetPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function walkMatchingFiles(
  rootDir: string,
  predicate: (name: string, fullPath: string) => boolean,
  maxDepth = 5,
): string[] {
  const found: string[] = [];
  if (!existsSync(rootDir)) return found;
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (predicate(entry.name, full)) {
        found.push(full);
        continue;
      }
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      }
    }
  };
  visit(rootDir, 0);
  return found;
}

export function cleanupNativeProviderSession(
  stateDir: string,
  ref: NativeSessionRef,
): { readonly filesDeleted: number; readonly dbRowsDeleted: number; readonly error?: string } {
  const { driver, nativeId } = ref;
  if (!isSafeNativeId(nativeId)) {
    return { filesDeleted: 0, dbRowsDeleted: 0 };
  }

  const home = homedir();
  let filesDeleted = 0;
  let dbRowsDeleted = 0;

  try {
    if (driver === "claudeAgent") {
      const projectsDir = join(home, ".claude", "projects");
      if (existsSync(projectsDir)) {
        for (const projEntry of readdirSync(projectsDir, { withFileTypes: true })) {
          if (!projEntry.isDirectory() && !projEntry.isSymbolicLink()) continue;
          const projPath = join(projectsDir, projEntry.name);
          if (removePathSafe(join(projPath, `${nativeId}.jsonl`))) filesDeleted += 1;
          if (removePathSafe(join(projPath, nativeId))) filesDeleted += 1;
        }
      }
      const sessionMeta = join(home, ".claude", "sessions", `${nativeId}.json`);
      if (removePathSafe(sessionMeta)) filesDeleted += 1;
      return { filesDeleted, dbRowsDeleted };
    }

    if (driver === "antigravity") {
      const roots = [join(home, ".gemini", "antigravity-cli")];
      // Also check provider-local antigravity-acp dirs if any are non-symlinked.
      const agProvidersRoot = join(stateDir, "providers", "antigravity");
      if (existsSync(agProvidersRoot)) {
        for (const entry of readdirSync(agProvidersRoot, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            roots.push(join(agProvidersRoot, entry.name, "antigravity-acp"));
          }
        }
      }
      for (const root of roots) {
        // Current Antigravity CLI uses one SQLite database per conversation.
        // Match only this exact ID, leaving the shared summaries database alone.
        for (const suffix of [".pb", ".db", ".db-wal", ".db-shm", ".db-journal"]) {
          const path = join(root, "conversations", nativeId + suffix);
          if (existsSync(path) && statSync(path).isFile() && removePathSafe(path)) {
            filesDeleted += 1;
          }
        }
        if (removePathSafe(join(root, "brain", nativeId))) filesDeleted += 1;
        if (removePathSafe(join(root, "annotations", `${nativeId}.pbtxt`))) filesDeleted += 1;
      }
      return { filesDeleted, dbRowsDeleted };
    }

    if (driver === "codex") {
      if (nativeId.length >= 16) {
        for (const sub of ["sessions", "archived_sessions"]) {
          const matches = walkMatchingFiles(
            join(home, ".codex", sub),
            (name) => name.endsWith(".jsonl") && name.includes(nativeId),
            4,
          );
          for (const file of matches) {
            if (removePathSafe(file)) filesDeleted += 1;
          }
        }
      }

      const stateSqlite = join(home, ".codex", "state_5.sqlite");
      if (existsSync(stateSqlite)) {
        const db = new DatabaseSync(stateSqlite);
        try {
          db.exec("PRAGMA busy_timeout = 3000;");
          for (const [table, col] of [
            ["thread_dynamic_tools", "thread_id"],
            ["thread_spawn_edges", "parent_thread_id"],
            ["thread_spawn_edges", "child_thread_id"],
            ["threads", "id"],
          ] as const) {
            try {
              const info = db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(nativeId);
              dbRowsDeleted += Number(info.changes ?? 0);
            } catch {
              // Column/table schema may vary across Codex versions.
            }
          }
        } finally {
          db.close();
        }
      }

      const histSqlite = join(home, ".codex", "thread_history_1.sqlite");
      if (existsSync(histSqlite)) {
        const db = new DatabaseSync(histSqlite);
        try {
          db.exec("PRAGMA busy_timeout = 3000;");
          for (const table of [
            "thread_items",
            "thread_turns",
            "thread_realtime_items",
            "thread_history_projection_state",
          ]) {
            try {
              const info = db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(nativeId);
              dbRowsDeleted += Number(info.changes ?? 0);
            } catch {
              // Ignore missing tables.
            }
          }
        } finally {
          db.close();
        }
      }
      return { filesDeleted, dbRowsDeleted };
    }

    if (driver === "opencode") {
      const ocDbPath = join(home, ".local", "share", "opencode", "opencode.db");
      if (existsSync(ocDbPath)) {
        const db = new DatabaseSync(ocDbPath);
        try {
          db.exec("PRAGMA busy_timeout = 3000;");
          for (const [table, col] of [
            ["part", "session_id"],
            ["message", "session_id"],
            ["todo", "session_id"],
            ["session_share", "session_id"],
            ["session_part", "session_id"],
            ["session_message", "session_id"],
            ["session_inbox", "session_id"],
            ["session", "id"],
          ] as const) {
            try {
              const info = db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(nativeId);
              dbRowsDeleted += Number(info.changes ?? 0);
            } catch {
              // Ignore optional tables.
            }
          }
        } finally {
          db.close();
        }
      }
      return { filesDeleted, dbRowsDeleted };
    }

    return { filesDeleted, dbRowsDeleted };
  } catch (err) {
    return {
      filesDeleted,
      dbRowsDeleted,
      error: `${driver}:${nativeId}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function cleanupThreadAttachments(stateDir: string, threadId: string): number {
  const attachDir = join(stateDir, "attachments");
  if (!existsSync(attachDir)) return 0;
  let count = 0;
  const prefix = `${threadId}-`;
  try {
    for (const name of readdirSync(attachDir)) {
      if (!name.startsWith(prefix)) continue;
      const full = join(attachDir, name);
      try {
        if (statSync(full).isFile()) {
          rmSync(full, { force: true });
          count += 1;
        }
      } catch {
        // Ignore individual file unlink failures.
      }
    }
  } catch {
    // Ignore directory read errors.
  }
  return count;
}

export const pruneSettledThreads = Effect.fn("foreman.pruneSettledThreads")(function* (input: {
  readonly stateDir: string;
  readonly store: T3NodeGraphStore;
  readonly orchestrator: OrchestratorV2Shape;
  readonly threadIds: readonly string[];
  readonly deleteProviderHistory: boolean;
}): Effect.fn.Return<PruneExecutionResponse> {
  const cleanIds = [...new Set(input.threadIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  const deletedThreads: string[] = [];
  const skippedThreads: Array<{ readonly threadId: string; readonly reason: string }> = [];
  const errors: string[] = [];
  let providerFilesDeleted = 0;
  let providerDbRowsDeleted = 0;
  let attachmentFilesDeleted = 0;

  if (cleanIds.length === 0) {
    return {
      deletedThreads,
      skippedThreads,
      providerFilesDeleted,
      providerDbRowsDeleted,
      attachmentFilesDeleted,
      errors,
    };
  }

  // Snapshot active runs & native session references BEFORE dispatching thread.delete.
  const stateDbPath = join(input.stateDir, "statev2.sqlite");
  let activeRunThreads = new Set<string>();
  let nativeByThread = new Map<string, NativeSessionRef[]>();

  if (existsSync(stateDbPath)) {
    const stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
    try {
      activeRunThreads = getActiveRunThreadIds(stateDb);
      nativeByThread = collectNativeSessionsForThreads(stateDb, input.store, cleanIds);
    } finally {
      stateDb.close();
    }
  }

  for (const tid of cleanIds) {
    if (activeRunThreads.has(tid)) {
      skippedThreads.push({ threadId: tid, reason: "Session is currently running or queued" });
      continue;
    }

    const deleteResult = yield* input.orchestrator
      .dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`foreman-prune:${randomUUID()}`),
        threadId: ThreadId.make(tid),
      })
      .pipe(
        Effect.as({ ok: true as const }),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
      );

    if (!deleteResult.ok) {
      errors.push(`Delete ${tid}: ${deleteResult.error}`);
      skippedThreads.push({ threadId: tid, reason: deleteResult.error });
      continue;
    }

    deletedThreads.push(tid);
    attachmentFilesDeleted += cleanupThreadAttachments(input.stateDir, tid);

    if (input.deleteProviderHistory) {
      const refs = nativeByThread.get(tid) ?? [];
      for (const ref of refs) {
        const res = cleanupNativeProviderSession(input.stateDir, ref);
        providerFilesDeleted += res.filesDeleted;
        providerDbRowsDeleted += res.dbRowsDeleted;
        if (res.error) errors.push(res.error);
      }
    }
  }

  if (deletedThreads.length > 0) {
    try {
      input.store.cleanupDeletedThreads(deletedThreads);
    } catch (err) {
      errors.push(`Graph cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    deletedThreads,
    skippedThreads,
    providerFilesDeleted,
    providerDbRowsDeleted,
    attachmentFilesDeleted,
    errors,
  };
});
