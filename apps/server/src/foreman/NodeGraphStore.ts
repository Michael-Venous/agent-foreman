import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  NodeAnnotation,
  NodeAnnotationColor,
  NodeJunction,
  NodeVisualState,
} from "@t3tools/shared/nodeFrames";
import {
  mergeEdit,
  placeNode,
  type PlaceHints,
  removeFromFrames,
} from "./NodePlacement.ts";

const ANNOTATION_COLORS: readonly NodeAnnotationColor[] = [
  "slate",
  "blue",
  "violet",
  "green",
  "amber",
];

export type NodeEdgeReportMode = "on_assignment" | "always" | "off";

export type NodeGraphAssignmentStatus =
  | "active"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "blocked_frozen";

export type NodeGraphBatchStatus = "active" | "delivered" | "cancelled";

export interface NodeGraphBatch {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly ownerRunId: string | null;
  readonly barrier: boolean;
  readonly status: NodeGraphBatchStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface NodeGraphAssignment {
  readonly id: string;
  readonly batchId: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly childId: string;
  readonly childRunId: string | null;
  readonly prompt: string;
  readonly title: string | null;
  readonly status: NodeGraphAssignmentStatus;
  readonly resultSummary: string | null;
  readonly error: string | null;
  readonly deliveredAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function isNodeEdgeReportMode(value: unknown): value is NodeEdgeReportMode {
  return value === "on_assignment" || value === "always" || value === "off";
}

function normalizeReportMode(value: unknown): NodeEdgeReportMode {
  return isNodeEdgeReportMode(value) ? value : "on_assignment";
}

export interface NodeWorkspace {
  readonly id: string;
  readonly name: string;
  readonly kind: "default" | "preset";
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface NodeMember {
  readonly nodeId: string;
  readonly x: number | null;
  readonly y: number | null;
  readonly addedAt: number;
}

export interface NodeEdge {
  readonly owner: string;
  readonly child: string;
  readonly via?: string | undefined;
  readonly reportMode: NodeEdgeReportMode;
  readonly createdAt: number;
  readonly createdBy: string;
}

export interface NodeLegacyMeta {
  readonly nodeId: string;
  readonly flavor: string;
  readonly title: string;
  readonly path: string | null;
  readonly nativeSessionId: string | null;
  readonly model: string | null;
  readonly threadId: string | null;
}

export interface NodeGraphSnapshot {
  readonly activeWorkspaceId: string;
  readonly workspaceId: string;
  readonly workspaces: readonly NodeWorkspace[];
  readonly nodes: readonly NodeMember[];
  /** Sessions without a card of their own, each with the card of the session it helps. */
  readonly helpers: Readonly<Record<string, string>>;
  readonly edges: readonly NodeEdge[];
  readonly junctions: readonly NodeJunction[];
  readonly annotations: readonly NodeAnnotation[];
  readonly frozen: Readonly<Record<string, { readonly frozenAt: number; readonly reason: string | null }>>;
  readonly legacyMeta: Readonly<Record<string, NodeLegacyMeta>>;
  readonly assignments: readonly NodeGraphAssignment[];
  readonly hapiDbAvailable: boolean;
}

export interface HapiImportResult {
  readonly importedWorkspaces: number;
  readonly importedNodes: number;
  readonly importedEdges: number;
  readonly importedAnnotations: number;
  readonly importedJunctions: number;
  readonly importedFrozen: number;
  readonly importedScratchlist: number;
  readonly importedScheduled: number;
  readonly activeWorkspaceId: string;
}

export interface ScratchlistItem {
  readonly id: string;
  readonly threadId: string;
  readonly text: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type ScheduledSendStatus =
  | "pending"
  | "sending"
  | "sent"
  | "cancelled"
  | "blocked_frozen"
  | "failed";

export interface ScheduledSend {
  readonly id: string;
  readonly threadId: string;
  readonly text: string;
  readonly scheduledAt: number;
  readonly status: ScheduledSendStatus;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const DEFAULT_HAPI_DB_PATH = join(homedir(), ".hapi", "hapi.db");

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class T3NodeGraphStore {
  private readonly db: DatabaseSync;
  private readonly defaultHapiDbPath: string;

  /** The folder that also has the sessions this graph is about. */
  readonly stateDir: string;

  constructor(dbPath: string, defaultHapiDbPath = DEFAULT_HAPI_DB_PATH) {
    this.stateDir = dirname(dbPath);
    mkdirSync(this.stateDir, { recursive: true });
    this.defaultHapiDbPath = defaultHapiDbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS node_workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'preset',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS node_graph_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_workspace_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS node_members (
        workspace_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        x REAL,
        y REAL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, node_id),
        FOREIGN KEY (workspace_id) REFERENCES node_workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS node_edges (
        workspace_id TEXT NOT NULL,
        child_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        report_mode TEXT NOT NULL DEFAULT 'on_assignment',
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'user',
        PRIMARY KEY (workspace_id, child_id),
        FOREIGN KEY (workspace_id) REFERENCES node_workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS node_graph_batches (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_run_id TEXT,
        barrier INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_node_graph_batches_owner
        ON node_graph_batches (owner_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS node_graph_assignments (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        child_id TEXT NOT NULL,
        child_run_id TEXT,
        prompt TEXT NOT NULL,
        title TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        result_summary TEXT,
        error TEXT,
        delivered_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (batch_id) REFERENCES node_graph_batches(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_node_graph_assignments_child
        ON node_graph_assignments (child_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_node_graph_assignments_batch
        ON node_graph_assignments (batch_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_node_graph_assignments_owner
        ON node_graph_assignments (owner_id, workspace_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS node_junctions (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id),
        FOREIGN KEY (workspace_id) REFERENCES node_workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS node_edge_routes (
        workspace_id TEXT NOT NULL,
        child_id TEXT NOT NULL,
        junction_id TEXT NOT NULL,
        PRIMARY KEY (workspace_id, child_id),
        FOREIGN KEY (workspace_id) REFERENCES node_workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS node_annotations (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id),
        FOREIGN KEY (workspace_id) REFERENCES node_workspaces(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS node_freeze (
        node_id TEXT PRIMARY KEY,
        frozen_at INTEGER NOT NULL,
        reason TEXT
      );

      CREATE TABLE IF NOT EXISTS node_legacy_meta (
        node_id TEXT PRIMARY KEY,
        flavor TEXT NOT NULL,
        title TEXT NOT NULL,
        path TEXT,
        native_session_id TEXT,
        model TEXT,
        thread_id TEXT
      );

      CREATE TABLE IF NOT EXISTS foreman_scratchlist (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_foreman_scratchlist_thread
        ON foreman_scratchlist (thread_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS foreman_scheduled_sends (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        text TEXT NOT NULL,
        scheduled_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_foreman_scheduled_sends_due
        ON foreman_scheduled_sends (status, scheduled_at);

      CREATE TABLE IF NOT EXISTS foreman_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    this.ensureEdgeReportModeColumn();
    this.ensureLeadColumn();
    this.ensureDefaultWorkspace();
    this.autoImportHapiIfEmpty();
  }

  private ensureEdgeReportModeColumn(): void {
    const cols = this.db.prepare("PRAGMA table_info(node_edges)").all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === "report_mode")) {
      this.db.exec(
        "ALTER TABLE node_edges ADD COLUMN report_mode TEXT NOT NULL DEFAULT 'on_assignment'",
      );
    }
  }

  /** An older server ignores the column and shows every session as a card again. */
  private ensureLeadColumn(): void {
    const cols = this.db.prepare("PRAGMA table_info(node_members)").all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === "lead_id"))
      this.db.exec("ALTER TABLE node_members ADD COLUMN lead_id TEXT");
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM foreman_meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO foreman_meta (key, value) VALUES (?, ?)")
      .run(key, value);
  }

  getFrozen(nodeId: string): { readonly frozenAt: number; readonly reason: string | null } | null {
    const row = this.db
      .prepare("SELECT frozen_at, reason FROM node_freeze WHERE node_id = ?")
      .get(nodeId) as { frozen_at: number; reason: string | null } | undefined;
    return row ? { frozenAt: row.frozen_at, reason: row.reason } : null;
  }

  getParent(childId: string, workspaceId?: string | null): string | null {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const row = this.db
      .prepare("SELECT owner_id FROM node_edges WHERE workspace_id = ? AND child_id = ?")
      .get(wsId, childId) as { owner_id: string } | undefined;
    return row?.owner_id ?? null;
  }

  getEdgeForChild(childId: string, workspaceId?: string | null): NodeEdge | null {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const row = this.db
      .prepare(
        `SELECT e.owner_id, e.child_id, e.report_mode, e.created_at, e.created_by, r.junction_id
         FROM node_edges e
         LEFT JOIN node_edge_routes r ON r.workspace_id = e.workspace_id AND r.child_id = e.child_id
         WHERE e.workspace_id = ? AND e.child_id = ?`,
      )
      .get(wsId, childId) as
      | {
          owner_id: string;
          child_id: string;
          report_mode: string;
          created_at: number;
          created_by: string;
          junction_id: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      owner: row.owner_id,
      child: row.child_id,
      ...(row.junction_id ? { via: row.junction_id } : {}),
      reportMode: normalizeReportMode(row.report_mode),
      createdAt: row.created_at,
      createdBy: row.created_by,
    };
  }

  getChildren(ownerId: string, workspaceId?: string | null): readonly NodeEdge[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const rows = this.db
      .prepare(
        `SELECT e.owner_id, e.child_id, e.report_mode, e.created_at, e.created_by, r.junction_id
         FROM node_edges e
         LEFT JOIN node_edge_routes r ON r.workspace_id = e.workspace_id AND r.child_id = e.child_id
         WHERE e.workspace_id = ? AND e.owner_id = ?
         ORDER BY e.created_at ASC`,
      )
      .all(wsId, ownerId) as Array<{
      owner_id: string;
      child_id: string;
      report_mode: string;
      created_at: number;
      created_by: string;
      junction_id: string | null;
    }>;
    return rows.map((row) => ({
      owner: row.owner_id,
      child: row.child_id,
      ...(row.junction_id ? { via: row.junction_id } : {}),
      reportMode: normalizeReportMode(row.report_mode),
      createdAt: row.created_at,
      createdBy: row.created_by,
    }));
  }

  setEdgeReportMode(
    childId: string,
    reportMode: NodeEdgeReportMode,
    workspaceId?: string | null,
  ): NodeGraphSnapshot {
    if (!isNodeEdgeReportMode(reportMode)) {
      throw new Error(`Invalid report mode: ${String(reportMode)}`);
    }
    const ws = this.resolveWorkspaceId(workspaceId);
    const info = this.db
      .prepare("UPDATE node_edges SET report_mode = ? WHERE workspace_id = ? AND child_id = ?")
      .run(reportMode, ws, childId);
    if (Number(info.changes) === 0) {
      throw new Error(`No parent edge found for child ${childId}`);
    }
    this.touchWorkspace(ws);
    return this.getSnapshot(ws);
  }

  private mapBatchRow(row: {
    id: string;
    workspace_id: string;
    owner_id: string;
    owner_run_id: string | null;
    barrier: number;
    status: string;
    created_at: number;
    updated_at: number;
  }): NodeGraphBatch {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      ownerId: row.owner_id,
      ownerRunId: row.owner_run_id,
      barrier: row.barrier !== 0,
      status:
        row.status === "delivered" || row.status === "cancelled" ? row.status : "active",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapAssignmentRow(row: {
    id: string;
    batch_id: string;
    workspace_id: string;
    owner_id: string;
    child_id: string;
    child_run_id: string | null;
    prompt: string;
    title: string | null;
    status: string;
    result_summary: string | null;
    error: string | null;
    delivered_at: number | null;
    created_at: number;
    updated_at: number;
  }): NodeGraphAssignment {
    const validStatus: NodeGraphAssignmentStatus =
      row.status === "completed" ||
      row.status === "failed" ||
      row.status === "cancelled" ||
      row.status === "interrupted" ||
      row.status === "blocked_frozen"
        ? row.status
        : "active";
    return {
      id: row.id,
      batchId: row.batch_id,
      workspaceId: row.workspace_id,
      ownerId: row.owner_id,
      childId: row.child_id,
      childRunId: row.child_run_id,
      prompt: row.prompt,
      title: row.title,
      status: validStatus,
      resultSummary: row.result_summary,
      error: row.error,
      deliveredAt: row.delivered_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public createBatch(input: {
    readonly id?: string;
    readonly workspaceId?: string | null;
    readonly ownerId: string;
    readonly ownerRunId?: string | null;
    readonly barrier: boolean;
  }): NodeGraphBatch {
    const ws = this.resolveWorkspaceId(input.workspaceId);
    const id = input.id?.trim() || `ngb_${randomUUID()}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO node_graph_batches (id, workspace_id, owner_id, owner_run_id, barrier, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(id, ws, input.ownerId, input.ownerRunId ?? null, input.barrier ? 1 : 0, now, now);
    return {
      id,
      workspaceId: ws,
      ownerId: input.ownerId,
      ownerRunId: input.ownerRunId ?? null,
      barrier: input.barrier,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
  }

  public createAssignment(input: {
    readonly id?: string;
    readonly batchId: string;
    readonly workspaceId?: string | null;
    readonly ownerId: string;
    readonly childId: string;
    readonly childRunId?: string | null;
    readonly prompt: string;
    readonly title?: string | null;
    readonly status?: NodeGraphAssignmentStatus;
    readonly error?: string | null;
  }): NodeGraphAssignment {
    const ws = this.resolveWorkspaceId(input.workspaceId);
    const id = input.id?.trim() || `nga_${randomUUID()}`;
    const now = Date.now();
    const status = input.status ?? "active";
    this.db
      .prepare(
        `INSERT INTO node_graph_assignments
         (id, batch_id, workspace_id, owner_id, child_id, child_run_id, prompt, title, status, result_summary, error, delivered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        input.batchId,
        ws,
        input.ownerId,
        input.childId,
        input.childRunId ?? null,
        input.prompt,
        input.title ?? null,
        status,
        input.error ?? null,
        now,
        now,
      );
    return {
      id,
      batchId: input.batchId,
      workspaceId: ws,
      ownerId: input.ownerId,
      childId: input.childId,
      childRunId: input.childRunId ?? null,
      prompt: input.prompt,
      title: input.title ?? null,
      status,
      resultSummary: null,
      error: input.error ?? null,
      deliveredAt: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  public updateAssignmentRun(assignmentId: string, childRunId: string): void {
    this.db
      .prepare("UPDATE node_graph_assignments SET child_run_id = ?, updated_at = ? WHERE id = ?")
      .run(childRunId, Date.now(), assignmentId);
  }

  public recordAssignmentTerminal(
    assignmentId: string,
    status: Exclude<NodeGraphAssignmentStatus, "active">,
    resultSummary: string | null,
    error: string | null = null,
  ): NodeGraphAssignment | null {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE node_graph_assignments
         SET status = ?, result_summary = COALESCE(?, result_summary), error = COALESCE(?, error), updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(status, resultSummary, error, now, assignmentId);
    return this.getAssignment(assignmentId);
  }

  public markAssignmentsDelivered(
    assignmentIds: readonly string[],
    batchId?: string | null,
    markBatchDelivered = false,
  ): void {
    const now = Date.now();
    const stmt = this.db.prepare(
      "UPDATE node_graph_assignments SET delivered_at = COALESCE(delivered_at, ?), updated_at = ? WHERE id = ?",
    );
    for (const id of assignmentIds) {
      stmt.run(now, now, id);
    }
    if (markBatchDelivered && batchId) {
      this.db
        .prepare(
          "UPDATE node_graph_batches SET status = 'delivered', updated_at = ? WHERE id = ? AND status = 'active'",
        )
        .run(now, batchId);
    }
  }

  public cancelAssignment(assignmentId: string, reason: string | null = null): NodeGraphAssignment | null {
    const now = Date.now();
    const existing = this.getAssignment(assignmentId);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE node_graph_assignments
         SET status = 'cancelled', error = COALESCE(?, error), delivered_at = COALESCE(delivered_at, ?), updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(reason, now, now, assignmentId);
    this.syncBatchStatusIfEmpty(existing.batchId, now);
    return this.getAssignment(assignmentId);
  }

  public cancelBatch(batchId: string, reason: string | null = null): readonly NodeGraphAssignment[] {
    const now = Date.now();
    const before = this.getBatchWithAssignments(batchId);
    if (!before) return [];
    const active = before.assignments.filter((a) => a.status === "active");
    this.db
      .prepare(
        `UPDATE node_graph_assignments
         SET status = 'cancelled', error = COALESCE(?, error), delivered_at = COALESCE(delivered_at, ?), updated_at = ?
         WHERE batch_id = ? AND status = 'active'`,
      )
      .run(reason, now, now, batchId);
    this.db
      .prepare(
        "UPDATE node_graph_batches SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'active'",
      )
      .run(now, batchId);
    return active.map((a) => ({
      ...a,
      status: "cancelled" as const,
      error: reason ?? a.error,
      deliveredAt: a.deliveredAt ?? now,
      updatedAt: now,
    }));
  }

  public cancelActiveAssignmentsForChild(
    childId: string,
    reason: string | null = null,
    workspaceId?: string | null,
  ): readonly NodeGraphAssignment[] {
    const now = Date.now();
    const rows = (
      workspaceId
        ? this.db
            .prepare(
              `SELECT * FROM node_graph_assignments WHERE workspace_id = ? AND child_id = ? AND status = 'active'`,
            )
            .all(this.resolveWorkspaceId(workspaceId), childId)
        : this.db
            .prepare(`SELECT * FROM node_graph_assignments WHERE child_id = ? AND status = 'active'`)
            .all(childId)
    ) as Array<Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0]>;
    if (rows.length === 0) return [];
    const mapped = rows.map((r) => this.mapAssignmentRow(r));
    const stmt = this.db.prepare(
      `UPDATE node_graph_assignments
       SET status = 'cancelled', error = COALESCE(?, error), delivered_at = COALESCE(delivered_at, ?), updated_at = ?
       WHERE id = ? AND status = 'active'`,
    );
    const touchedBatches = new Set<string>();
    for (const item of mapped) {
      stmt.run(reason, now, now, item.id);
      touchedBatches.add(item.batchId);
    }
    for (const batchId of touchedBatches) {
      this.syncBatchStatusIfEmpty(batchId, now);
    }
    return mapped.map((item) => ({
      ...item,
      status: "cancelled" as const,
      error: reason ?? item.error,
      deliveredAt: item.deliveredAt ?? now,
      updatedAt: now,
    }));
  }

  private syncBatchStatusIfEmpty(batchId: string, now = Date.now()): void {
    const remaining = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM node_graph_assignments
         WHERE batch_id = ? AND (status = 'active' OR delivered_at IS NULL)`,
      )
      .get(batchId) as { c: number };
    if (remaining.c === 0) {
      this.db
        .prepare(
          "UPDATE node_graph_batches SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'active'",
        )
        .run(now, batchId);
    }
  }

  public getAssignment(assignmentId: string): NodeGraphAssignment | null {
    const row = this.db
      .prepare("SELECT * FROM node_graph_assignments WHERE id = ?")
      .get(assignmentId) as Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0] | undefined;
    return row ? this.mapAssignmentRow(row) : null;
  }

  public getAssignmentForChildRun(
    childId: string,
    childRunId: string | null,
  ): NodeGraphAssignment | null {
    if (childRunId) {
      const exact = this.db
        .prepare(
          `SELECT * FROM node_graph_assignments
           WHERE child_id = ? AND child_run_id = ? AND status = 'active'
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(childId, childRunId) as
        | Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0]
        | undefined;
      if (exact) return this.mapAssignmentRow(exact);
    }
    const fallback = this.db
      .prepare(
        `SELECT * FROM node_graph_assignments
         WHERE child_id = ? AND child_run_id IS NULL AND status = 'active'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(childId) as Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0] | undefined;
    return fallback ? this.mapAssignmentRow(fallback) : null;
  }

  public getActiveAssignmentForChild(
    childId: string,
    ownerId?: string | null,
  ): NodeGraphAssignment | null {
    const row = (
      ownerId
        ? this.db
            .prepare(
              `SELECT * FROM node_graph_assignments
               WHERE child_id = ? AND owner_id = ? AND status = 'active'
               ORDER BY created_at DESC LIMIT 1`,
            )
            .get(childId, ownerId)
        : this.db
            .prepare(
              `SELECT * FROM node_graph_assignments
               WHERE child_id = ? AND status = 'active'
               ORDER BY created_at DESC LIMIT 1`,
            )
            .get(childId)
    ) as Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0] | undefined;
    return row ? this.mapAssignmentRow(row) : null;
  }

  public getBatchWithAssignments(
    batchId: string,
  ): { readonly batch: NodeGraphBatch; readonly assignments: readonly NodeGraphAssignment[] } | null {
    const batchRow = this.db
      .prepare("SELECT * FROM node_graph_batches WHERE id = ?")
      .get(batchId) as Parameters<T3NodeGraphStore["mapBatchRow"]>[0] | undefined;
    if (!batchRow) return null;
    const assignmentRows = this.db
      .prepare("SELECT * FROM node_graph_assignments WHERE batch_id = ? ORDER BY created_at ASC")
      .all(batchId) as Array<Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0]>;
    return {
      batch: this.mapBatchRow(batchRow),
      assignments: assignmentRows.map((r) => this.mapAssignmentRow(r)),
    };
  }

  public listActiveAssignments(workspaceId?: string | null): readonly NodeGraphAssignment[] {
    const ws = this.resolveWorkspaceId(workspaceId);
    const rows = this.db
      .prepare(
        `SELECT * FROM node_graph_assignments
         WHERE workspace_id = ? AND status = 'active'
         ORDER BY created_at ASC`,
      )
      .all(ws) as Array<Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0]>;
    return rows.map((r) => this.mapAssignmentRow(r));
  }

  public listRecentVisibleAssignments(
    workspaceId?: string | null,
    recentWindowMs = 15_000,
  ): readonly NodeGraphAssignment[] {
    const ws = this.resolveWorkspaceId(workspaceId);
    const cutoff = Date.now() - recentWindowMs;
    const rows = this.db
      .prepare(
        `SELECT * FROM node_graph_assignments
         WHERE workspace_id = ?
           AND (status = 'active' OR (delivered_at IS NOT NULL AND delivered_at >= ?))
         ORDER BY updated_at DESC`,
      )
      .all(ws, cutoff) as Array<Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0]>;
    return rows.map((r) => this.mapAssignmentRow(r));
  }

  public listUnsettledAssignments(): readonly NodeGraphAssignment[] {
    const rows = this.db
      .prepare(
        `SELECT a.* FROM node_graph_assignments a
         JOIN node_graph_batches b ON b.id = a.batch_id
         WHERE b.status = 'active'
           AND (a.status = 'active' OR (a.delivered_at IS NULL AND a.status IN ('completed', 'failed', 'cancelled', 'interrupted')))
         ORDER BY a.created_at ASC`,
      )
      .all() as Array<Parameters<T3NodeGraphStore["mapAssignmentRow"]>[0]>;
    return rows.map((r) => this.mapAssignmentRow(r));
  }

  getSubtree(ownerId: string, workspaceId?: string | null): readonly string[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const edges = this.db
      .prepare("SELECT owner_id, child_id FROM node_edges WHERE workspace_id = ?")
      .all(wsId) as Array<{ owner_id: string; child_id: string }>;
    const byOwner = new Map<string, string[]>();
    for (const e of edges) {
      const list = byOwner.get(e.owner_id) ?? [];
      list.push(e.child_id);
      byOwner.set(e.owner_id, list);
    }
    const visited = new Set<string>();
    const queue = [...(byOwner.get(ownerId) ?? [])];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur) || cur === ownerId) continue;
      visited.add(cur);
      for (const next of byOwner.get(cur) ?? []) {
        if (!visited.has(next)) queue.push(next);
      }
    }
    return [...visited];
  }

  autoLayout(workspaceId?: string | null): NodeGraphSnapshot {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const snap = this.getSnapshot(wsId);
    const childrenByOwner = new Map<string, string[]>();
    const hasParent = new Set<string>();
    for (const e of snap.edges) {
      const arr = childrenByOwner.get(e.owner) ?? [];
      arr.push(e.child);
      childrenByOwner.set(e.owner, arr);
      hasParent.add(e.child);
    }
    const roots = snap.nodes
      .map((n) => n.nodeId)
      .filter((id) => !hasParent.has(id));
    const positions: Record<string, { x: number; y: number }> = {};
    const COL_X = 320;
    const ROW_Y = 170;
    const placed = new Set<string>();

    // Lay out hierarchical trees first on the left/top, then unconnected nodes in a clean grid.
    const treeRoots = roots.filter((r) => (childrenByOwner.get(r)?.length ?? 0) > 0);
    const soloNodes = roots.filter((r) => (childrenByOwner.get(r)?.length ?? 0) === 0);

    let nextTreeCol = 0;
    const layoutSubtree = (nodeId: string, depth: number): number => {
      if (placed.has(nodeId)) return nextTreeCol;
      placed.add(nodeId);
      const kids = (childrenByOwner.get(nodeId) ?? []).filter((k) => !placed.has(k));
      if (kids.length === 0) {
        const col = nextTreeCol++;
        positions[nodeId] = { x: 80 + col * COL_X, y: 80 + depth * ROW_Y };
        return col;
      }
      const kidCols = kids.map((k) => layoutSubtree(k, depth + 1));
      const mid = (Math.min(...kidCols) + Math.max(...kidCols)) / 2;
      positions[nodeId] = { x: 80 + Math.round(mid * COL_X), y: 80 + depth * ROW_Y };
      return mid;
    };

    for (const root of treeRoots) {
      layoutSubtree(root, 0);
      nextTreeCol += 0.5;
    }

    const baseRow = treeRoots.length > 0 ? 3 : 0;
    const gridCols = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, soloNodes.length))));
    soloNodes.forEach((nodeId, idx) => {
      if (placed.has(nodeId)) return;
      placed.add(nodeId);
      const col = idx % gridCols;
      const row = baseRow + Math.floor(idx / gridCols);
      positions[nodeId] = { x: 80 + col * COL_X, y: 80 + row * ROW_Y };
    });

    // Place any cycle leftovers safely
    let extra = 0;
    for (const n of snap.nodes) {
      if (!placed.has(n.nodeId)) {
        positions[n.nodeId] = { x: 80 + (extra % gridCols) * COL_X, y: 80 + (baseRow + 4 + Math.floor(extra / gridCols)) * ROW_Y };
        extra++;
      }
    }

    return this.setLayout(positions, wsId);
  }

  listScratchlist(threadId: string): readonly ScratchlistItem[] {
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, text, created_at, updated_at
         FROM foreman_scratchlist
         WHERE thread_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(threadId) as Array<{
      id: string;
      thread_id: string;
      text: string;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      threadId: r.thread_id,
      text: r.text,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  upsertScratchItem(threadId: string, text: string, id?: string | null): ScratchlistItem {
    const trimmedThread = threadId.trim();
    const trimmedText = text.trim();
    if (!trimmedThread) throw new Error("threadId is required");
    if (!trimmedText) throw new Error("text is required");
    const now = Date.now();
    const entryId = id && id.trim() ? id.trim() : randomUUID();
    const existing = this.db
      .prepare("SELECT created_at FROM foreman_scratchlist WHERE id = ?")
      .get(entryId) as { created_at: number } | undefined;
    const createdAt = existing?.created_at ?? now;
    this.db
      .prepare(
        `INSERT INTO foreman_scratchlist (id, thread_id, text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
      )
      .run(entryId, trimmedThread, trimmedText, createdAt, now);
    return { id: entryId, threadId: trimmedThread, text: trimmedText, createdAt, updatedAt: now };
  }

  deleteScratchItem(id: string): { readonly deleted: boolean } {
    const info = this.db.prepare("DELETE FROM foreman_scratchlist WHERE id = ?").run(id);
    return { deleted: Number(info.changes) > 0 };
  }

  listScheduledSends(threadId?: string | null): readonly ScheduledSend[] {
    const rows = (
      threadId && threadId.trim()
        ? this.db
            .prepare(
              `SELECT id, thread_id, text, scheduled_at, status, error, created_at, updated_at
               FROM foreman_scheduled_sends
               WHERE thread_id = ?
               ORDER BY scheduled_at ASC`,
            )
            .all(threadId.trim())
        : this.db
            .prepare(
              `SELECT id, thread_id, text, scheduled_at, status, error, created_at, updated_at
               FROM foreman_scheduled_sends
               WHERE status = 'pending'
               ORDER BY scheduled_at ASC`,
            )
            .all()
    ) as Array<{
      id: string;
      thread_id: string;
      text: string;
      scheduled_at: number;
      status: ScheduledSendStatus;
      error: string | null;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      threadId: r.thread_id,
      text: r.text,
      scheduledAt: r.scheduled_at,
      status: r.status,
      error: r.error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  createScheduledSend(threadId: string, text: string, scheduledAt: number): ScheduledSend {
    const trimmedThread = threadId.trim();
    const trimmedText = text.trim();
    if (!trimmedThread) throw new Error("threadId is required");
    if (!trimmedText) throw new Error("text is required");
    if (!Number.isFinite(scheduledAt) || scheduledAt <= 0) {
      throw new Error("scheduledAt must be a positive epoch timestamp (ms)");
    }
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO foreman_scheduled_sends (id, thread_id, text, scheduled_at, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      )
      .run(id, trimmedThread, trimmedText, Math.round(scheduledAt), now, now);
    return {
      id,
      threadId: trimmedThread,
      text: trimmedText,
      scheduledAt: Math.round(scheduledAt),
      status: "pending",
      error: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  cancelScheduledSend(id: string): { readonly cancelled: boolean } {
    const info = this.db
      .prepare(
        `UPDATE foreman_scheduled_sends
         SET status = 'cancelled', updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(Date.now(), id);
    return { cancelled: Number(info.changes) > 0 };
  }

  claimDueScheduledSends(now = Date.now()): readonly ScheduledSend[] {
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, text, scheduled_at, status, error, created_at, updated_at
         FROM foreman_scheduled_sends
         WHERE status = 'pending' AND scheduled_at <= ?
         ORDER BY scheduled_at ASC
         LIMIT 20`,
      )
      .all(now) as Array<{
      id: string;
      thread_id: string;
      text: string;
      scheduled_at: number;
      status: ScheduledSendStatus;
      error: string | null;
      created_at: number;
      updated_at: number;
    }>;
    const markSending = this.db.prepare(
      "UPDATE foreman_scheduled_sends SET status = 'sending', updated_at = ? WHERE id = ?",
    );
    for (const r of rows) {
      markSending.run(now, r.id);
    }
    return rows.map((r) => ({
      id: r.id,
      threadId: r.thread_id,
      text: r.text,
      scheduledAt: r.scheduled_at,
      status: "sending" as const,
      error: r.error,
      createdAt: r.created_at,
      updatedAt: now,
    }));
  }

  markScheduledSend(id: string, status: ScheduledSendStatus, error: string | null = null): void {
    this.db
      .prepare(
        "UPDATE foreman_scheduled_sends SET status = ?, error = ?, updated_at = ? WHERE id = ?",
      )
      .run(status, error, Date.now(), id);
  }

  private ensureDefaultWorkspace(): string {
    const existing = this.db
      .prepare("SELECT active_workspace_id FROM node_graph_state WHERE id = 1")
      .get() as { active_workspace_id: string } | undefined;
    if (existing?.active_workspace_id) {
      const ws = this.db
        .prepare("SELECT id FROM node_workspaces WHERE id = ?")
        .get(existing.active_workspace_id) as { id: string } | undefined;
      if (ws) return ws.id;
    }

    const first = this.db
      .prepare("SELECT id FROM node_workspaces ORDER BY CASE WHEN kind = 'default' THEN 0 ELSE 1 END, created_at ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (first?.id) {
      this.db
        .prepare("INSERT OR REPLACE INTO node_graph_state (id, active_workspace_id) VALUES (1, ?)")
        .run(first.id);
      return first.id;
    }

    const now = Date.now();
    const id = "default";
    this.db
      .prepare(
        "INSERT INTO node_workspaces (id, name, kind, created_at, updated_at) VALUES (?, ?, 'default', ?, ?)",
      )
      .run(id, "Default", now, now);
    this.db
      .prepare("INSERT OR REPLACE INTO node_graph_state (id, active_workspace_id) VALUES (1, ?)")
      .run(id);
    return id;
  }

  private autoImportHapiIfEmpty(): void {
    const memberCount = (
      this.db.prepare("SELECT COUNT(*) AS c FROM node_members").get() as { c: number }
    ).c;
    const workspaceCount = (
      this.db.prepare("SELECT COUNT(*) AS c FROM node_workspaces").get() as { c: number }
    ).c;
    if (memberCount === 0 && workspaceCount <= 1 && existsSync(this.defaultHapiDbPath)) {
      try {
        this.importFromHapiDb(this.defaultHapiDbPath);
      } catch {
        // Non-fatal: user can trigger manual import later.
      }
    }
  }

  public close(): void {
    this.db.close();
    for (const [path, cached] of storeCache) if (cached === this) storeCache.delete(path);
  }

  public resolveWorkspaceId(requested?: string | null): string {
    const active = this.ensureDefaultWorkspace();
    if (!requested) return active;
    const row = this.db
      .prepare("SELECT id FROM node_workspaces WHERE id = ?")
      .get(requested) as { id: string } | undefined;
    return row ? row.id : active;
  }

  public getSnapshot(requestedWorkspaceId?: string | null): NodeGraphSnapshot {
    const activeWorkspaceId = this.ensureDefaultWorkspace();
    const workspaceId = this.resolveWorkspaceId(requestedWorkspaceId);

    const workspaces = (
      this.db
        .prepare(
          "SELECT id, name, kind, created_at, updated_at FROM node_workspaces ORDER BY CASE WHEN kind = 'default' THEN 0 ELSE 1 END, created_at ASC",
        )
        .all() as Array<{
        id: string;
        name: string;
        kind: string;
        created_at: number;
        updated_at: number;
      }>
    ).map((w) => ({
      id: w.id,
      name: w.name,
      kind: (w.kind === "default" ? "default" : "preset") as "default" | "preset",
      createdAt: w.created_at,
      updatedAt: w.updated_at,
    }));

    const members = (
      this.db
        .prepare(
          "SELECT node_id, x, y, added_at, lead_id FROM node_members WHERE workspace_id = ? ORDER BY added_at ASC",
        )
        .all(workspaceId) as Array<{
        node_id: string;
        x: number | null;
        y: number | null;
        added_at: number;
        lead_id: string | null;
      }>
    );
    // Without its lead's card, a helper would be nowhere, so it shows as a card.
    const cards = new Set(members.filter((m) => m.lead_id === null).map((m) => m.node_id));
    const helps = (m: (typeof members)[number]) => m.lead_id !== null && cards.has(m.lead_id);
    const helpers = Object.fromEntries(
      members.filter(helps).map((m) => [m.node_id, m.lead_id!]),
    );
    const nodes = members.filter((m) => !helps(m)).map((n) => ({
      nodeId: n.node_id,
      x: typeof n.x === "number" && Number.isFinite(n.x) ? n.x : null,
      y: typeof n.y === "number" && Number.isFinite(n.y) ? n.y : null,
      addedAt: n.added_at,
    }));

    const routeRows = this.db
      .prepare("SELECT child_id, junction_id FROM node_edge_routes WHERE workspace_id = ?")
      .all(workspaceId) as Array<{ child_id: string; junction_id: string }>;
    const routeByChild = new Map(routeRows.map((r) => [r.child_id, r.junction_id]));

    const edges = (
      this.db
        .prepare(
          "SELECT owner_id, child_id, report_mode, created_at, created_by FROM node_edges WHERE workspace_id = ? ORDER BY created_at ASC",
        )
        .all(workspaceId) as Array<{
        owner_id: string;
        child_id: string;
        report_mode: string;
        created_at: number;
        created_by: string;
      }>
    ).map((e) => ({
      owner: e.owner_id,
      child: e.child_id,
      ...(routeByChild.has(e.child_id) ? { via: routeByChild.get(e.child_id) } : {}),
      reportMode: normalizeReportMode(e.report_mode),
      createdAt: e.created_at,
      createdBy: e.created_by,
    }));

    const junctions = (
      this.db
        .prepare("SELECT id, data_json FROM node_junctions WHERE workspace_id = ?")
        .all(workspaceId) as Array<{ id: string; data_json: string }>
    )
      .map((row) => safeJsonParse<NodeJunction | null>(row.data_json, null))
      .filter((item): item is NodeJunction => item !== null && typeof item.id === "string");

    const annotations = (
      this.db
        .prepare("SELECT id, data_json FROM node_annotations WHERE workspace_id = ?")
        .all(workspaceId) as Array<{ id: string; data_json: string }>
    )
      .map((row) => safeJsonParse<NodeAnnotation | null>(row.data_json, null))
      .filter((item): item is NodeAnnotation => item !== null && typeof item.id === "string");

    const frozen: Record<string, { readonly frozenAt: number; readonly reason: string | null }> = {};
    for (const row of this.db
      .prepare("SELECT node_id, frozen_at, reason FROM node_freeze")
      .all() as Array<{ node_id: string; frozen_at: number; reason: string | null }>) {
      frozen[row.node_id] = { frozenAt: row.frozen_at, reason: row.reason };
    }

    const legacyMeta: Record<string, NodeLegacyMeta> = {};
    for (const row of this.db
      .prepare(
        "SELECT node_id, flavor, title, path, native_session_id, model, thread_id FROM node_legacy_meta",
      )
      .all() as Array<{
      node_id: string;
      flavor: string;
      title: string;
      path: string | null;
      native_session_id: string | null;
      model: string | null;
      thread_id: string | null;
    }>) {
      legacyMeta[row.node_id] = {
        nodeId: row.node_id,
        flavor: row.flavor,
        title: row.title,
        path: row.path,
        nativeSessionId: row.native_session_id,
        model: row.model,
        threadId: row.thread_id,
      };
    }

    return {
      activeWorkspaceId,
      workspaceId,
      workspaces,
      nodes,
      helpers,
      edges,
      junctions,
      annotations,
      frozen,
      legacyMeta,
      assignments: this.listRecentVisibleAssignments(workspaceId),
      hapiDbAvailable: existsSync(this.defaultHapiDbPath),
    };
  }

  /** Runs several writes as one. */
  private atomic(write: () => void): void {
    this.db.exec("BEGIN");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private placedGraph(workspaceId: string): NodeVisualState {
    const { nodes, annotations, junctions } = this.getSnapshot(workspaceId);
    const positions = Object.fromEntries(
      nodes.flatMap(({ nodeId, x, y }) => (x === null || y === null ? [] : [[nodeId, { x, y }]])),
    );
    return { positions, annotations, junctions };
  }

  private writeFrames(
    workspaceId: string,
    before: readonly NodeAnnotation[],
    after: readonly NodeAnnotation[],
  ): void {
    const old = new Map(before.map((a) => [a.id, JSON.stringify(a)]));
    for (const a of after)
      if (old.get(a.id) !== JSON.stringify(a)) this.writeAnnotation(workspaceId, a);
  }

  /**
   * Adds a session. Without a position it goes where it belongs: every way to create a session
   * ends here, and a node that has a place keeps it. With a `lead` on this graph it is listed on
   * that card instead, until someone asks for a `card`.
   */
  public addNode(
    nodeId: string,
    options?: PlaceHints & {
      readonly workspaceId?: string | null;
      readonly x?: number | null;
      readonly y?: number | null;
      readonly card?: boolean;
    },
  ): NodeGraphSnapshot {
    const workspaceId = this.resolveWorkspaceId(options?.workspaceId);
    const { nodes, helpers } = this.getSnapshot(workspaceId);
    const helped = helpers[nodeId];
    if (helped !== undefined && !options?.card) return this.getSnapshot(workspaceId);
    const lead = options?.lead && (helpers[options.lead] ?? options.lead);
    if (
      lead &&
      helped === undefined &&
      lead !== nodeId &&
      nodes.some((n) => n.nodeId === lead) &&
      !nodes.some((n) => n.nodeId === nodeId)
    ) {
      this.db
        .prepare(
          `INSERT INTO node_members (workspace_id, node_id, added_at, lead_id) VALUES (?, ?, ?, ?)
           ON CONFLICT(workspace_id, node_id) DO UPDATE SET lead_id = excluded.lead_id`,
        )
        .run(workspaceId, nodeId, Date.now(), lead);
      this.touchWorkspace(workspaceId);
      return this.getSnapshot(workspaceId);
    }
    this.atomic(() => {
      if (helped !== undefined)
        this.db
          .prepare(
            "UPDATE node_members SET lead_id = NULL, x = NULL, y = NULL WHERE workspace_id = ? AND node_id = ?",
          )
          .run(workspaceId, nodeId);
      const graph = this.placedGraph(workspaceId);
      const [x, y] = [options?.x, options?.y];
      const given = Number.isFinite(x) && Number.isFinite(y) ? { x: x!, y: y! } : null;
      const place =
        given || graph.positions[nodeId]
          ? null
          : placeNode(graph, nodeId, helped === undefined ? options : { near: [helped] });
      const at = given ?? place?.at ?? null;
      this.db
        .prepare(
          `INSERT INTO node_members (workspace_id, node_id, x, y, added_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, node_id) DO UPDATE SET
             x = COALESCE(excluded.x, node_members.x),
             y = COALESCE(excluded.y, node_members.y)`,
        )
        .run(workspaceId, nodeId, at?.x ?? null, at?.y ?? null, Date.now());
      if (place) this.writeFrames(workspaceId, graph.annotations, place.annotations);
      this.touchWorkspace(workspaceId);
    });
    return this.getSnapshot(workspaceId);
  }

  /** Takes a card off the map and lists its session on the card of the one it helps. */
  public foldNode(
    nodeId: string,
    lead: string,
    workspaceId?: string | null,
  ): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    const { nodes, helpers, edges } = this.getSnapshot(ws);
    const card = (id: string) => nodes.some((n) => n.nodeId === id);
    if (!card(nodeId) || !card(lead) || nodeId === lead)
      throw new Error("Choose two different sessions that have a card on this map.");
    if (Object.values(helpers).includes(nodeId))
      throw new Error("This session has helpers of its own, so it keeps its card.");
    if (edges.some((e) => e.owner === nodeId || e.child === nodeId))
      throw new Error("This session has a wire, so it keeps its card.");
    this.atomic(() => {
      const graph = this.placedGraph(ws);
      this.db
        .prepare("UPDATE node_members SET lead_id = ? WHERE workspace_id = ? AND node_id = ?")
        .run(lead, ws, nodeId);
      this.writeFrames(ws, graph.annotations, removeFromFrames(graph, [nodeId]));
      this.touchWorkspace(ws);
    });
    return this.getSnapshot(ws);
  }

  public removeNodes(nodeIds: readonly string[], workspaceId?: string | null): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    const removeMember = this.db.prepare(
      "DELETE FROM node_members WHERE workspace_id = ? AND node_id = ?",
    );
    const removeEdges = this.db.prepare(
      "DELETE FROM node_edges WHERE workspace_id = ? AND (child_id = ? OR owner_id = ?)",
    );
    const removeRoute = this.db.prepare(
      "DELETE FROM node_edge_routes WHERE workspace_id = ? AND child_id = ?",
    );
    // Helpers that stay get a card before their lead's card goes.
    for (const [helper, lead] of Object.entries(this.getSnapshot(ws).helpers))
      if (nodeIds.includes(lead) && !nodeIds.includes(helper))
        this.addNode(helper, { workspaceId: ws, card: true });
    for (const id of nodeIds) {
      if (!id) continue;
      removeMember.run(ws, id);
      removeEdges.run(ws, id, id);
      removeRoute.run(ws, id);
      this.cancelActiveAssignmentsForChild(id, "Node removed from graph", ws);
    }
    const graph = this.placedGraph(ws);
    this.writeFrames(ws, graph.annotations, removeFromFrames(graph, nodeIds));
    this.touchWorkspace(ws);
    return this.getSnapshot(ws);
  }

  public setLayout(
    positions: Readonly<Record<string, { readonly x: number; readonly y: number }>>,
    workspaceId?: string | null,
  ): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO node_members (workspace_id, node_id, x, y, added_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, node_id) DO UPDATE SET x = excluded.x, y = excluded.y`,
    );
    for (const [nodeId, pos] of Object.entries(positions)) {
      if (
        !nodeId ||
        !pos ||
        typeof pos.x !== "number" ||
        typeof pos.y !== "number" ||
        !Number.isFinite(pos.x) ||
        !Number.isFinite(pos.y)
      ) {
        continue;
      }
      stmt.run(ws, nodeId, pos.x, pos.y, now);
    }
    this.touchWorkspace(ws, now);
    return this.getSnapshot(ws);
  }

  public connectEdge(
    owner: string,
    child: string,
    options?: {
      readonly workspaceId?: string | null;
      readonly via?: string | null;
      readonly reportMode?: NodeEdgeReportMode | null;
      readonly createdBy?: string;
    },
  ): NodeGraphSnapshot {
    if (!owner || !child || owner === child) {
      throw new Error("Cannot connect a node to itself");
    }
    const ws = this.resolveWorkspaceId(options?.workspaceId);
    // Cycle check: walk ancestors of `owner`; if `child` is an ancestor, reject.
    const edgeRows = this.db
      .prepare("SELECT child_id, owner_id FROM node_edges WHERE workspace_id = ?")
      .all(ws) as Array<{ child_id: string; owner_id: string }>;
    const parentOf = new Map(edgeRows.map((r) => [r.child_id, r.owner_id]));
    let cursor: string | undefined = owner;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      if (cursor === child) {
        throw new Error("Connection would create a cycle");
      }
      seen.add(cursor);
      cursor = parentOf.get(cursor);
    }

    const now = Date.now();
    this.addNode(owner, { workspaceId: ws, near: [child] });
    this.addNode(child, { workspaceId: ws, near: [owner] });
    const reportMode = normalizeReportMode(options?.reportMode);
    this.db
      .prepare(
        `INSERT INTO node_edges (workspace_id, child_id, owner_id, report_mode, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, child_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           report_mode = COALESCE(?, node_edges.report_mode),
           created_at = excluded.created_at,
           created_by = excluded.created_by`,
      )
      .run(
        ws,
        child,
        owner,
        reportMode,
        now,
        options?.createdBy ?? "user",
        options?.reportMode ? reportMode : null,
      );

    if (options?.via) {
      this.db
        .prepare(
          `INSERT INTO node_edge_routes (workspace_id, child_id, junction_id)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, child_id) DO UPDATE SET junction_id = excluded.junction_id`,
        )
        .run(ws, child, options.via);
    } else {
      this.db
        .prepare("DELETE FROM node_edge_routes WHERE workspace_id = ? AND child_id = ?")
        .run(ws, child);
    }

    this.touchWorkspace(ws, now);
    return this.getSnapshot(ws);
  }

  public disconnectEdge(child: string, workspaceId?: string | null): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    this.db.prepare("DELETE FROM node_edges WHERE workspace_id = ? AND child_id = ?").run(ws, child);
    this.db
      .prepare("DELETE FROM node_edge_routes WHERE workspace_id = ? AND child_id = ?")
      .run(ws, child);
    this.cancelActiveAssignmentsForChild(child, "Edge disconnected", ws);
    this.touchWorkspace(ws);
    return this.getSnapshot(ws);
  }

  private writeJunction(ws: string, j: NodeJunction): void {
    const clean: NodeJunction = {
      id: j.id,
      x: Number.isFinite(j.x) ? Math.round(j.x) : 0,
      y: Number.isFinite(j.y) ? Math.round(j.y) : 0,
      owner: typeof j.owner === "string" && j.owner.trim() ? j.owner.trim() : null,
      ...(typeof j.label === "string" ? { label: j.label.slice(0, 120) } : {}),
      ...(j.rotation === 0 || j.rotation === 90 || j.rotation === 180 || j.rotation === 270
        ? { rotation: j.rotation }
        : {}),
      ...(Array.isArray(j.targets)
        ? { targets: j.targets.filter((t): t is string => typeof t === "string") }
        : {}),
    };
    this.db
      .prepare(
        `INSERT INTO node_junctions (workspace_id, id, data_json)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id, id) DO UPDATE SET data_json = excluded.data_json`,
      )
      .run(ws, j.id, JSON.stringify(clean));
  }

  public upsertJunction(junction: NodeJunction, workspaceId?: string | null): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    this.writeJunction(ws, { ...junction, id: junction.id?.trim() || randomUUID() });
    this.touchWorkspace(ws);
    return this.getSnapshot(ws);
  }

  public deleteJunction(id: string, workspaceId?: string | null): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    this.db.prepare("DELETE FROM node_junctions WHERE workspace_id = ? AND id = ?").run(ws, id);
    this.db
      .prepare("DELETE FROM node_edge_routes WHERE workspace_id = ? AND junction_id = ?")
      .run(ws, id);
    this.touchWorkspace(ws);
    return this.getSnapshot(ws);
  }

  private writeAnnotation(ws: string, a: NodeAnnotation): void {
    const size = (value: number, least: number, usual: number) =>
      Math.max(least, Math.min(8000, Number.isFinite(value) ? Math.round(value) : usual));
    const clean: NodeAnnotation = {
      id: a.id,
      kind: a.kind === "frame" ? "frame" : "text",
      text: String(a.text ?? "").slice(0, 10_000),
      color: ANNOTATION_COLORS.includes(a.color) ? a.color : "slate",
      x: Number.isFinite(a.x) ? Math.round(a.x) : 0,
      y: Number.isFinite(a.y) ? Math.round(a.y) : 0,
      width: size(a.width, 140, 280),
      height: size(a.height, 80, 180),
      ...(a.kind === "frame" && Array.isArray(a.members)
        ? { members: [...new Set(a.members)] }
        : {}),
    };
    this.db
      .prepare(
        `INSERT INTO node_annotations (workspace_id, id, data_json)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id, id) DO UPDATE SET data_json = excluded.data_json`,
      )
      .run(ws, a.id, JSON.stringify(clean));
  }

  public upsertAnnotation(
    annotation: NodeAnnotation,
    workspaceId?: string | null,
  ): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    this.writeAnnotation(ws, { ...annotation, id: annotation.id?.trim() || randomUUID() });
    this.touchWorkspace(ws);
    return this.getSnapshot(ws);
  }

  public deleteAnnotation(id: string, workspaceId?: string | null): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    this.db.prepare("DELETE FROM node_annotations WHERE workspace_id = ? AND id = ?").run(ws, id);
    this.touchWorkspace(ws);
    return this.getSnapshot(ws);
  }

  /**
   * Saves an edit of the page: moved nodes, the whole list of frames and notes, and junctions.
   * `base` is the graph the page showed when the edit began, so that only the edit's own changes
   * are made. A page from before an update sends none, and its lists replace what is here.
   */
  public applyVisualEdit(
    input: Partial<NodeVisualState> & { readonly base?: NodeVisualState },
    workspaceId?: string | null,
  ): NodeGraphSnapshot {
    const ws = this.resolveWorkspaceId(workspaceId);
    this.atomic(() => {
      let edit: Partial<NodeVisualState> = input;
      if (input.base) {
        const here = new Set(this.getSnapshot(ws).nodes.map((n) => n.nodeId));
        const positions = Object.fromEntries(
          Object.entries(input.positions ?? {}).filter(([id]) => here.has(id)),
        );
        edit = mergeEdit(this.placedGraph(ws), input.base, { ...input, positions });
      }
      const move = this.db.prepare(
        "UPDATE node_members SET x = ?, y = ? WHERE workspace_id = ? AND node_id = ?",
      );
      for (const [nodeId, point] of Object.entries(edit.positions ?? {}))
        if (point && Number.isFinite(point.x) && Number.isFinite(point.y))
          move.run(Math.round(point.x), Math.round(point.y), ws, nodeId);
      if (edit.annotations) {
        this.db.prepare("DELETE FROM node_annotations WHERE workspace_id = ?").run(ws);
        for (const a of edit.annotations)
          this.writeAnnotation(ws, { ...a, id: a.id?.trim() || randomUUID() });
      }
      for (const j of edit.junctions ?? [])
        if (typeof j?.id === "string" && j.id.trim())
          this.writeJunction(ws, { ...j, id: j.id.trim() });
      this.touchWorkspace(ws);
    });
    return this.getSnapshot(ws);
  }

  public createWorkspace(name: string, cloneFromWorkspaceId?: string | null): NodeGraphSnapshot {
    const cleanName = name.trim().slice(0, 80);
    if (!cleanName) throw new Error("Workspace name cannot be empty");
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO node_workspaces (id, name, kind, created_at, updated_at) VALUES (?, ?, 'preset', ?, ?)",
      )
      .run(id, cleanName, now, now);

    if (cloneFromWorkspaceId) {
      const source = this.resolveWorkspaceId(cloneFromWorkspaceId);
      for (const row of this.db
        .prepare("SELECT node_id, x, y, added_at, lead_id FROM node_members WHERE workspace_id = ?")
        .all(source) as Array<{ node_id: string; x: number | null; y: number | null; added_at: number; lead_id: string | null }>) {
        this.db
          .prepare("INSERT INTO node_members (workspace_id, node_id, x, y, added_at, lead_id) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, row.node_id, row.x, row.y, row.added_at, row.lead_id);
      }
      for (const row of this.db
        .prepare("SELECT child_id, owner_id, created_at, created_by FROM node_edges WHERE workspace_id = ?")
        .all(source) as Array<{ child_id: string; owner_id: string; created_at: number; created_by: string }>) {
        this.db
          .prepare("INSERT INTO node_edges (workspace_id, child_id, owner_id, created_at, created_by) VALUES (?, ?, ?, ?, ?)")
          .run(id, row.child_id, row.owner_id, row.created_at, row.created_by);
      }
      for (const row of this.db
        .prepare("SELECT id, data_json FROM node_junctions WHERE workspace_id = ?")
        .all(source) as Array<{ id: string; data_json: string }>) {
        this.db
          .prepare("INSERT INTO node_junctions (workspace_id, id, data_json) VALUES (?, ?, ?)")
          .run(id, row.id, row.data_json);
      }
      for (const row of this.db
        .prepare("SELECT child_id, junction_id FROM node_edge_routes WHERE workspace_id = ?")
        .all(source) as Array<{ child_id: string; junction_id: string }>) {
        this.db
          .prepare("INSERT INTO node_edge_routes (workspace_id, child_id, junction_id) VALUES (?, ?, ?)")
          .run(id, row.child_id, row.junction_id);
      }
      for (const row of this.db
        .prepare("SELECT id, data_json FROM node_annotations WHERE workspace_id = ?")
        .all(source) as Array<{ id: string; data_json: string }>) {
        this.db
          .prepare("INSERT INTO node_annotations (workspace_id, id, data_json) VALUES (?, ?, ?)")
          .run(id, row.id, row.data_json);
      }
    }
    return this.getSnapshot(id);
  }

  public activateWorkspace(id: string): NodeGraphSnapshot {
    const row = this.db
      .prepare("SELECT id FROM node_workspaces WHERE id = ?")
      .get(id) as { id: string } | undefined;
    if (!row) throw new Error("Workspace not found");
    this.db
      .prepare("INSERT OR REPLACE INTO node_graph_state (id, active_workspace_id) VALUES (1, ?)")
      .run(id);
    return this.getSnapshot(id);
  }

  public renameWorkspace(id: string, name: string): NodeGraphSnapshot {
    const cleanName = name.trim().slice(0, 80);
    if (!cleanName) throw new Error("Workspace name cannot be empty");
    this.db
      .prepare("UPDATE node_workspaces SET name = ?, updated_at = ? WHERE id = ?")
      .run(cleanName, Date.now(), id);
    return this.getSnapshot(id);
  }

  public deleteWorkspace(id: string): NodeGraphSnapshot {
    const active = this.ensureDefaultWorkspace();
    if (id === active) throw new Error("Cannot delete the active workspace");
    const row = this.db
      .prepare("SELECT kind FROM node_workspaces WHERE id = ?")
      .get(id) as { kind: string } | undefined;
    if (!row) throw new Error("Workspace not found");
    if (row.kind === "default") throw new Error("Cannot delete the default workspace");
    this.db.prepare("DELETE FROM node_workspaces WHERE id = ?").run(id);
    return this.getSnapshot(active);
  }

  public setFrozen(nodeId: string, frozen: boolean, reason?: string | null): NodeGraphSnapshot {
    if (frozen) {
      this.db
        .prepare(
          `INSERT INTO node_freeze (node_id, frozen_at, reason)
           VALUES (?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET frozen_at = excluded.frozen_at, reason = excluded.reason`,
        )
        .run(nodeId, Date.now(), reason ?? null);
    } else {
      this.db.prepare("DELETE FROM node_freeze WHERE node_id = ?").run(nodeId);
    }
    return this.getSnapshot();
  }

  public linkLegacyNode(nodeId: string, threadId: string): NodeGraphSnapshot {
    this.db
      .prepare("UPDATE node_legacy_meta SET thread_id = ? WHERE node_id = ?")
      .run(threadId, nodeId);
    return this.getSnapshot();
  }

  /**
   * Read-only import of workspaces, node positions, frames, text boxes, junctions,
   * ownership edges, freeze states, and session metadata from legacy `~/.hapi/hapi.db`.
   */
  public importFromHapiDb(hapiDbPath = this.defaultHapiDbPath): HapiImportResult {
    if (!existsSync(hapiDbPath)) {
      throw new Error(`HAPI database not found at ${hapiDbPath}`);
    }
    const src = new DatabaseSync(hapiDbPath, { open: true, readOnly: true });
    try {
      const srcWorkspaces = src
        .prepare("SELECT id, name, kind, created_at, updated_at FROM node_workspaces")
        .all() as Array<{
        id: string;
        name: string;
        kind: string;
        created_at: number;
        updated_at: number;
      }>;
      const srcState = src
        .prepare("SELECT active_workspace_id FROM node_graph_state LIMIT 1")
        .get() as { active_workspace_id: string } | undefined;
      const srcMembers = src
        .prepare("SELECT workspace_id, session_id, x, y, added_at FROM node_members")
        .all() as Array<{
        workspace_id: string;
        session_id: string;
        x: number | null;
        y: number | null;
        added_at: number;
      }>;
      const srcEdges = src
        .prepare("SELECT workspace_id, child_id, owner_id, created_at, created_by FROM node_edges")
        .all() as Array<{
        workspace_id: string;
        child_id: string;
        owner_id: string;
        created_at: number;
        created_by: string;
      }>;
      const srcJunctions = src
        .prepare("SELECT workspace_id, id, data FROM node_junctions")
        .all() as Array<{ workspace_id: string; id: string; data: string }>;
      const srcEdgeRoutes = src
        .prepare("SELECT workspace_id, child_id, junction_id FROM node_edge_routes")
        .all() as Array<{ workspace_id: string; child_id: string; junction_id: string }>;
      const srcAnnotations = src
        .prepare("SELECT workspace_id, id, data FROM node_annotations")
        .all() as Array<{ workspace_id: string; id: string; data: string }>;

      const sessionById = new Map<
        string,
        {
          flavor: string;
          title: string;
          path: string | null;
          nativeSessionId: string | null;
          model: string | null;
        }
      >();
      for (const row of src
        .prepare("SELECT id, metadata FROM sessions")
        .all() as Array<{ id: string; metadata: string | null }>) {
        const meta = safeJsonParse<Record<string, unknown>>(row.metadata, {});
        const flavor = typeof meta.flavor === "string" ? meta.flavor : "unknown";
        const summaryObj =
          meta.summary && typeof meta.summary === "object"
            ? (meta.summary as Record<string, unknown>)
            : null;
        const title =
          (typeof meta.name === "string" && meta.name.trim()) ||
          (typeof summaryObj?.text === "string" && summaryObj.text.trim()) ||
          (typeof meta.path === "string" ? meta.path.split("/").pop() || row.id.slice(0, 8) : row.id.slice(0, 8));
        const nativeSessionId =
          (typeof meta.agySessionId === "string" && meta.agySessionId) ||
          (typeof meta.codexSessionId === "string" && meta.codexSessionId) ||
          (typeof meta.claudeSessionId === "string" && meta.claudeSessionId) ||
          (typeof meta.opencodeSessionId === "string" && meta.opencodeSessionId) ||
          null;
        sessionById.set(row.id, {
          flavor,
          title,
          path: typeof meta.path === "string" ? meta.path : null,
          nativeSessionId,
          model: typeof meta.model === "string" ? meta.model : null,
        });
      }

      const srcFrozen: Array<{ session_id: string; paused_at: number }> = [];
      try {
        for (const row of src
          .prepare("SELECT session_id, paused_at, kind FROM manual_pauses WHERE kind = 'freeze'")
          .all() as Array<{ session_id: string; paused_at: number; kind: string }>) {
          srcFrozen.push({ session_id: row.session_id, paused_at: row.paused_at });
        }
      } catch {
        // manual_pauses table may not exist in older DBs.
      }

      const srcScratchlist: Array<{
        entry_id: string;
        session_id: string;
        text: string;
        created_at: number;
        updated_at: number;
      }> = [];
      try {
        for (const row of src
          .prepare("SELECT entry_id, session_id, text, created_at, updated_at FROM session_scratchlist")
          .all() as Array<{
          entry_id: string;
          session_id: string;
          text: string;
          created_at: number;
          updated_at: number;
        }>) {
          if (row.text && row.text.trim()) srcScratchlist.push(row);
        }
      } catch {
        // session_scratchlist may not exist.
      }

      const srcScheduled: Array<{
        id: string;
        session_id: string;
        text: string;
        scheduled_at: number;
        created_at: number;
      }> = [];
      try {
        const nowMs = Date.now();
        for (const row of src
          .prepare(
            `SELECT id, session_id, content, scheduled_at, created_at
             FROM messages
             WHERE scheduled_at IS NOT NULL AND scheduled_at > ? AND (delivery_state IS NULL OR delivery_state = 'scheduled')`,
          )
          .all(nowMs) as Array<{
          id: string;
          session_id: string;
          content: string;
          scheduled_at: number;
          created_at: number;
        }>) {
          const parsed = safeJsonParse<{ content?: { text?: string } }>(row.content, {});
          const text = typeof parsed.content?.text === "string" ? parsed.content.text.trim() : "";
          if (text) {
            srcScheduled.push({
              id: row.id,
              session_id: row.session_id,
              text,
              scheduled_at: row.scheduled_at,
              created_at: row.created_at,
            });
          }
        }
      } catch {
        // messages table may not have scheduled_at.
      }

      this.db.exec("BEGIN");
      try {
        // Drop empty placeholder default workspace when real HAPI workspaces exist
        if (srcWorkspaces.length > 0) {
          const emptyDefault = this.db
            .prepare(
              `SELECT w.id FROM node_workspaces w
               LEFT JOIN node_members m ON m.workspace_id = w.id
               WHERE w.id = 'default'
               GROUP BY w.id HAVING COUNT(m.node_id) = 0`,
            )
            .get() as { id: string } | undefined;
          if (emptyDefault) {
            this.db.prepare("DELETE FROM node_workspaces WHERE id = 'default'").run();
          }
        }

        const upsertWs = this.db.prepare(
          `INSERT INTO node_workspaces (id, name, kind, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
        );
        for (const ws of srcWorkspaces) {
          upsertWs.run(ws.id, ws.name, ws.kind === "default" ? "default" : "preset", ws.created_at, ws.updated_at);
        }

        const upsertMember = this.db.prepare(
          `INSERT INTO node_members (workspace_id, node_id, x, y, added_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, node_id) DO UPDATE SET x = excluded.x, y = excluded.y`,
        );
        const upsertLegacy = this.db.prepare(
          `INSERT INTO node_legacy_meta (node_id, flavor, title, path, native_session_id, model, thread_id)
           VALUES (?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(node_id) DO UPDATE SET
             flavor = excluded.flavor,
             title = excluded.title,
             path = excluded.path,
             native_session_id = excluded.native_session_id,
             model = excluded.model`,
        );
        for (const m of srcMembers) {
          upsertMember.run(m.workspace_id, m.session_id, m.x, m.y, m.added_at);
          const info = sessionById.get(m.session_id);
          if (info) {
            upsertLegacy.run(
              m.session_id,
              info.flavor,
              info.title,
              info.path,
              info.nativeSessionId,
              info.model,
            );
          }
        }

        const upsertEdge = this.db.prepare(
          `INSERT INTO node_edges (workspace_id, child_id, owner_id, created_at, created_by)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, child_id) DO UPDATE SET owner_id = excluded.owner_id`,
        );
        for (const e of srcEdges) {
          upsertEdge.run(e.workspace_id, e.child_id, e.owner_id, e.created_at, e.created_by);
        }

        const upsertJunction = this.db.prepare(
          `INSERT INTO node_junctions (workspace_id, id, data_json)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, id) DO UPDATE SET data_json = excluded.data_json`,
        );
        for (const j of srcJunctions) {
          upsertJunction.run(j.workspace_id, j.id, j.data);
        }

        const upsertRoute = this.db.prepare(
          `INSERT INTO node_edge_routes (workspace_id, child_id, junction_id)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, child_id) DO UPDATE SET junction_id = excluded.junction_id`,
        );
        for (const r of srcEdgeRoutes) {
          upsertRoute.run(r.workspace_id, r.child_id, r.junction_id);
        }

        const upsertAnnotation = this.db.prepare(
          `INSERT INTO node_annotations (workspace_id, id, data_json)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, id) DO UPDATE SET data_json = excluded.data_json`,
        );
        for (const a of srcAnnotations) {
          upsertAnnotation.run(a.workspace_id, a.id, a.data);
        }

        const upsertFrozen = this.db.prepare(
          `INSERT INTO node_freeze (node_id, frozen_at, reason)
           VALUES (?, ?, 'Imported from HAPI')
           ON CONFLICT(node_id) DO NOTHING`,
        );
        for (const f of srcFrozen) {
          upsertFrozen.run(f.session_id, f.paused_at);
        }

        const upsertScratch = this.db.prepare(
          `INSERT INTO foreman_scratchlist (id, thread_id, text, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        );
        for (const item of srcScratchlist) {
          upsertScratch.run(item.entry_id, item.session_id, item.text, item.created_at, item.updated_at);
        }

        const upsertScheduled = this.db.prepare(
          `INSERT INTO foreman_scheduled_sends (id, thread_id, text, scheduled_at, status, error, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        );
        for (const sched of srcScheduled) {
          upsertScheduled.run(
            sched.id,
            sched.session_id,
            sched.text,
            sched.scheduled_at,
            sched.created_at,
            sched.created_at,
          );
        }

        const activeId = srcState?.active_workspace_id ?? srcWorkspaces[0]?.id ?? this.ensureDefaultWorkspace();
        this.db
          .prepare("INSERT OR REPLACE INTO node_graph_state (id, active_workspace_id) VALUES (1, ?)")
          .run(activeId);

        this.db.exec("COMMIT");
        return {
          importedWorkspaces: srcWorkspaces.length,
          importedNodes: srcMembers.length,
          importedEdges: srcEdges.length,
          importedAnnotations: srcAnnotations.length,
          importedJunctions: srcJunctions.length,
          importedFrozen: srcFrozen.length,
          importedScratchlist: srcScratchlist.length,
          importedScheduled: srcScheduled.length,
          activeWorkspaceId: activeId,
        };
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      src.close();
    }
  }

  public getGraphMembershipMap(): {
    readonly activeWorkspaceId: string;
    readonly workspaceNameById: ReadonlyMap<string, string>;
    readonly workspacesByThreadId: ReadonlyMap<string, ReadonlySet<string>>;
  } {
    const activeWorkspaceId = this.ensureDefaultWorkspace();
    const workspaces = this.db
      .prepare("SELECT id, name FROM node_workspaces")
      .all() as Array<{ id: string; name: string }>;
    const workspaceNameById = new Map(workspaces.map((w) => [w.id, w.name]));

    const legacyLinkRows = this.db
      .prepare("SELECT node_id, thread_id FROM node_legacy_meta WHERE thread_id IS NOT NULL")
      .all() as Array<{ node_id: string; thread_id: string }>;
    const linkedThreadByNodeId = new Map(legacyLinkRows.map((r) => [r.node_id, r.thread_id]));

    const memberRows = this.db
      .prepare("SELECT workspace_id, node_id FROM node_members")
      .all() as Array<{ workspace_id: string; node_id: string }>;

    const workspacesByThreadId = new Map<string, Set<string>>();
    const add = (id: string, wsId: string) => {
      let set = workspacesByThreadId.get(id);
      if (!set) {
        set = new Set();
        workspacesByThreadId.set(id, set);
      }
      set.add(wsId);
    };

    for (const row of memberRows) {
      add(row.node_id, row.workspace_id);
      const linked = linkedThreadByNodeId.get(row.node_id);
      if (linked) add(linked, row.workspace_id);
    }

    return { activeWorkspaceId, workspaceNameById, workspacesByThreadId };
  }

  public getLegacyMetaForThread(threadId: string): NodeLegacyMeta | null {
    const row = this.db
      .prepare(
        `SELECT node_id, flavor, title, path, native_session_id, model, thread_id
         FROM node_legacy_meta
         WHERE thread_id = ? OR node_id = ?
         LIMIT 1`,
      )
      .get(threadId, threadId) as
      | {
          node_id: string;
          flavor: string;
          title: string;
          path: string | null;
          native_session_id: string | null;
          model: string | null;
          thread_id: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      nodeId: row.node_id,
      flavor: row.flavor,
      title: row.title,
      path: row.path,
      nativeSessionId: row.native_session_id,
      model: row.model,
      threadId: row.thread_id,
    };
  }

  public cleanupDeletedThreads(threadIds: readonly string[]): void {
    const cleanIds = [...new Set(threadIds.filter(Boolean))];
    if (cleanIds.length === 0) return;

    // Also include any legacy node_ids linked to these threadIds.
    const nodeIds = new Set(cleanIds);
    const findLegacy = this.db.prepare(
      "SELECT node_id FROM node_legacy_meta WHERE thread_id = ? OR node_id = ?",
    );
    for (const id of cleanIds) {
      const rows = findLegacy.all(id, id) as Array<{ node_id: string }>;
      for (const r of rows) nodeIds.add(r.node_id);
    }

    const delMember = this.db.prepare("DELETE FROM node_members WHERE node_id = ?");
    const delEdges = this.db.prepare("DELETE FROM node_edges WHERE child_id = ? OR owner_id = ?");
    const delRoute = this.db.prepare("DELETE FROM node_edge_routes WHERE child_id = ?");
    const delFreeze = this.db.prepare("DELETE FROM node_freeze WHERE node_id = ?");
    const delLegacy = this.db.prepare(
      "DELETE FROM node_legacy_meta WHERE node_id = ? OR thread_id = ?",
    );
    const delScratch = this.db.prepare("DELETE FROM foreman_scratchlist WHERE thread_id = ?");
    const delSched = this.db.prepare("DELETE FROM foreman_scheduled_sends WHERE thread_id = ?");

    this.db.exec("BEGIN");
    try {
      for (const id of nodeIds) {
        delMember.run(id);
        delEdges.run(id, id);
        delRoute.run(id);
        delFreeze.run(id);
        delLegacy.run(id, id);
        delScratch.run(id);
        delSched.run(id);
      }

      // Frame membership lives in the annotation payload. Use the same
      // placement logic as removeNodes so nested frames keep their layout.
      for (const { id } of this.getSnapshot().workspaces) {
        const graph = this.placedGraph(id);
        if (!graph.annotations.some((a) => a.members?.some((m) => nodeIds.has(m)))) continue;
        this.writeFrames(id, graph.annotations, removeFromFrames(graph, [...nodeIds]));
        this.touchWorkspace(id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private touchWorkspace(workspaceId: string, now = Date.now()): void {
    this.db
      .prepare("UPDATE node_workspaces SET updated_at = ? WHERE id = ?")
      .run(now, workspaceId);
  }
}

const storeCache = new Map<string, T3NodeGraphStore>();

export function getNodeGraphStoreForStateDir(stateDir: string): T3NodeGraphStore {
  const dbPath = join(stateDir, "foreman-node-graph.sqlite");
  let store = storeCache.get(dbPath);
  if (!store) {
    store = new T3NodeGraphStore(dbPath);
    storeCache.set(dbPath, store);
  }
  return store;
}

export function getPrimaryNodeGraphStore(): T3NodeGraphStore | null {
  for (const store of storeCache.values()) {
    return store;
  }
  return null;
}

export function isThreadFrozenAnywhere(
  threadId: string,
): { readonly frozenAt: number; readonly reason: string | null } | null {
  for (const store of storeCache.values()) {
    const frozen = store.getFrozen(threadId);
    if (frozen !== null) return frozen;
  }
  return null;
}
