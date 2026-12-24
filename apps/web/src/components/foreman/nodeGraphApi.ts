import { broadcastNodeGraphUpdated } from "./nodesPopoutBridge";

export type NodeAnnotationColor = "slate" | "blue" | "violet" | "green" | "amber";

export type NodeEdgeReportMode = "on_assignment" | "always" | "off";

export type NodeGraphAssignmentStatus =
  | "active"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "blocked_frozen";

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
  readonly reportMode?: NodeEdgeReportMode | undefined;
  readonly createdAt: number;
  readonly createdBy: string;
}

export interface NodeJunction {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly owner: string | null;
  readonly label?: string | undefined;
  readonly rotation?: 0 | 90 | 180 | 270 | undefined;
  readonly targets?: readonly string[] | undefined;
}

export interface NodeAnnotation {
  readonly id: string;
  readonly kind: "frame" | "text";
  readonly text: string;
  readonly color: NodeAnnotationColor;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly members?: readonly string[] | undefined;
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
  readonly edges: readonly NodeEdge[];
  readonly junctions: readonly NodeJunction[];
  readonly annotations: readonly NodeAnnotation[];
  readonly frozen: Readonly<
    Record<string, { readonly frozenAt: number; readonly reason: string | null }>
  >;
  readonly legacyMeta: Readonly<Record<string, NodeLegacyMeta>>;
  readonly assignments?: readonly NodeGraphAssignment[] | undefined;
  readonly hapiDbAvailable: boolean;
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

export interface HapiImportResponse {
  readonly result: {
    readonly importedWorkspaces: number;
    readonly importedNodes: number;
    readonly importedEdges: number;
    readonly importedAnnotations: number;
    readonly importedJunctions: number;
    readonly importedFrozen: number;
    readonly importedScratchlist?: number;
    readonly importedScheduled?: number;
    readonly activeWorkspaceId: string;
  } | null;
  readonly migration?: {
    readonly projectsCreated: number;
    readonly projectsMatched: number;
    readonly threadsImported: number;
    readonly threadsAlreadyPresent: number;
    readonly threadsSkipped: number;
    readonly hapiDbFound: boolean;
  };
  readonly snapshot: NodeGraphSnapshot;
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(payload?.error || `Request failed (${response.status})`);
  }
  return payload;
}

/**
 * Load now, then every `interval` while the page is visible. The server answers with its last
 * reading and refreshes behind it, so look again shortly while a refresh is under way.
 */
export function pollJson<T extends { refreshing?: boolean }>(
  path: string,
  interval: number,
  onValue: (value: T) => void,
  onError: () => void,
) {
  let closed = false;
  let pending = false;
  let timer = 0;
  let recheck = 250;
  async function load() {
    if (pending) return;
    window.clearTimeout(timer);
    // The visibility listener starts it again.
    if (document.hidden) return;
    pending = true;
    let next = interval;
    try {
      const value = await requestJson<T>(path);
      if (closed) return;
      if (value.refreshing) next = recheck;
      recheck = value.refreshing ? Math.min(recheck * 2, 1000) : 250;
      onValue(value);
    } catch {
      if (!closed) onError();
    } finally {
      pending = false;
      if (!closed) timer = window.setTimeout(load, next);
    }
  }
  void load();
  document.addEventListener("visibilitychange", load);
  return () => {
    closed = true;
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", load);
  };
}

let cachedActiveGraphSnapshot: NodeGraphSnapshot | null = null;

function recordGraphSnapshot(
  snapshot: NodeGraphSnapshot,
  options?: { readonly broadcast?: boolean },
): NodeGraphSnapshot {
  if (snapshot.workspaceId === snapshot.activeWorkspaceId) {
    cachedActiveGraphSnapshot = snapshot;
  }
  if (options?.broadcast) {
    broadcastNodeGraphUpdated(snapshot.workspaceId);
  }
  return snapshot;
}

export function getCachedNodeGraphSnapshot(): NodeGraphSnapshot | null {
  return cachedActiveGraphSnapshot;
}

export async function fetchNodeGraphSnapshotQuick(
  timeoutMs = 200,
): Promise<NodeGraphSnapshot | null> {
  if (typeof window === "undefined" || typeof fetch !== "function") {
    return cachedActiveGraphSnapshot;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fetchPromise = nodeGraphApi.get().catch(() => cachedActiveGraphSnapshot);
  const timeoutPromise = new Promise<NodeGraphSnapshot | null>((resolve) => {
    timer = setTimeout(() => resolve(cachedActiveGraphSnapshot), timeoutMs);
  });
  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function buildNodeGraphMenuState(
  threadId: string,
  snapshot: NodeGraphSnapshot | null,
): {
  readonly isOnActiveGraph: boolean;
  readonly activeWorkspaceId: string | null;
  readonly workspaces: ReadonlyArray<{ readonly id: string; readonly name: string }>;
} {
  if (!snapshot) {
    return { isOnActiveGraph: false, activeWorkspaceId: null, workspaces: [] };
  }
  return {
    isOnActiveGraph: snapshot.nodes.some((node) => node.nodeId === threadId),
    activeWorkspaceId: snapshot.activeWorkspaceId,
    workspaces: snapshot.workspaces.map((ws) => ({ id: ws.id, name: ws.name })),
  };
}

export const nodeGraphApi = {
  get(workspaceId?: string | null): Promise<NodeGraphSnapshot> {
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    return requestJson<NodeGraphSnapshot>(`/api/foreman/node-graph${query}`, { method: "GET" }).then(
      (snapshot) => recordGraphSnapshot(snapshot),
    );
  },
  addNode(nodeId: string, options?: { workspaceId?: string | null; x?: number; y?: number }) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/nodes", {
      method: "POST",
      body: JSON.stringify({ nodeId, ...options }),
    }).then((snapshot) => recordGraphSnapshot(snapshot, { broadcast: true }));
  },
  removeNodes(ids: readonly string[], workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/nodes/remove", {
      method: "POST",
      body: JSON.stringify({ ids, workspaceId }),
    }).then((snapshot) => recordGraphSnapshot(snapshot, { broadcast: true }));
  },
  setLayout(
    positions: Record<string, { x: number; y: number }>,
    workspaceId?: string | null,
  ) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/layout", {
      method: "POST",
      body: JSON.stringify({ positions, workspaceId }),
    });
  },
  applyVisualEdit(
    input: {
      readonly positions?: Readonly<Record<string, { readonly x: number; readonly y: number }>>;
      readonly annotations?: readonly NodeAnnotation[];
      readonly junctions?: readonly NodeJunction[];
    },
    workspaceId?: string | null,
  ) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/visual", {
      method: "POST",
      body: JSON.stringify({ ...input, workspaceId }),
    });
  },
  connectEdge(owner: string, child: string, workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/edges", {
      method: "POST",
      body: JSON.stringify({ owner, child, workspaceId }),
    });
  },
  disconnectEdge(child: string, workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/edges/remove", {
      method: "POST",
      body: JSON.stringify({ child, workspaceId }),
    }).then((snapshot) => recordGraphSnapshot(snapshot, { broadcast: true }));
  },
  setEdgeReportMode(
    child: string,
    reportMode: NodeEdgeReportMode,
    workspaceId?: string | null,
  ) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/edges/report-mode", {
      method: "POST",
      body: JSON.stringify({ child, reportMode, workspaceId }),
    }).then((snapshot) => recordGraphSnapshot(snapshot, { broadcast: true }));
  },
  cancelAssignment(input: {
    readonly assignmentId?: string;
    readonly batchId?: string;
    readonly childId?: string;
    readonly workspaceId?: string | null;
    readonly interrupt?: boolean;
    readonly reason?: string;
  }) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/assignments/cancel", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((snapshot) => recordGraphSnapshot(snapshot, { broadcast: true }));
  },
  upsertJunction(junction: NodeJunction, workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/junctions", {
      method: "POST",
      body: JSON.stringify({ junction, workspaceId }),
    });
  },
  deleteJunction(id: string, workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/junctions/delete", {
      method: "POST",
      body: JSON.stringify({ id, workspaceId }),
    });
  },
  upsertAnnotation(annotation: NodeAnnotation, workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/annotations", {
      method: "POST",
      body: JSON.stringify({ annotation, workspaceId }),
    });
  },
  deleteAnnotation(id: string, workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/annotations/delete", {
      method: "POST",
      body: JSON.stringify({ id, workspaceId }),
    });
  },
  createWorkspace(name: string, cloneFromWorkspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/workspaces", {
      method: "POST",
      body: JSON.stringify({ name, cloneFromWorkspaceId }),
    });
  },
  activateWorkspace(id: string) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/workspaces/activate", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  },
  renameWorkspace(id: string, name: string) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/workspaces/rename", {
      method: "POST",
      body: JSON.stringify({ id, name }),
    });
  },
  deleteWorkspace(id: string) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/workspaces/delete", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  },
  setFrozen(nodeId: string, frozen: boolean, reason?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/freeze", {
      method: "POST",
      body: JSON.stringify({ nodeId, frozen, reason }),
    });
  },
  stopNodes(nodeIds: readonly string[], reason?: string) {
    return requestJson<{ readonly stoppedIds: readonly string[]; readonly skippedIds: readonly string[] }>(
      "/api/foreman/node-graph/stop",
      {
        method: "POST",
        body: JSON.stringify({ nodeIds, reason }),
      },
    );
  },
  linkLegacyNode(nodeId: string, threadId: string) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/link", {
      method: "POST",
      body: JSON.stringify({ nodeId, threadId }),
    });
  },
  autoLayout(workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/auto-layout", {
      method: "POST",
      body: JSON.stringify({ workspaceId }),
    });
  },
  importHapi() {
    return requestJson<HapiImportResponse>("/api/foreman/node-graph/import-hapi", {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
  listScratchlist(threadId: string) {
    return requestJson<{ readonly items: readonly ScratchlistItem[] }>(
      `/api/foreman/scratchlist?threadId=${encodeURIComponent(threadId)}`,
      { method: "GET" },
    );
  },
  upsertScratchItem(threadId: string, text: string, id?: string | null) {
    return requestJson<{ readonly item: ScratchlistItem }>("/api/foreman/scratchlist", {
      method: "POST",
      body: JSON.stringify({ threadId, text, id }),
    });
  },
  deleteScratchItem(id: string) {
    return requestJson<{ readonly deleted: boolean }>("/api/foreman/scratchlist/delete", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  },
  listScheduledSends(threadId?: string | null) {
    const query = threadId ? `?threadId=${encodeURIComponent(threadId)}` : "";
    return requestJson<{ readonly items: readonly ScheduledSend[] }>(
      `/api/foreman/scheduled-sends${query}`,
      { method: "GET" },
    );
  },
  createScheduledSend(threadId: string, text: string, scheduledAt: number) {
    return requestJson<{ readonly item: ScheduledSend }>("/api/foreman/scheduled-sends", {
      method: "POST",
      body: JSON.stringify({ threadId, text, scheduledAt }),
    });
  },
  cancelScheduledSend(id: string) {
    return requestJson<{ readonly cancelled: boolean }>("/api/foreman/scheduled-sends/cancel", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  },
  previewPruneSettled(options?: {
    readonly scope?: PruneScope | undefined;
    readonly workspaceId?: string | null | undefined;
  }) {
    const params = new URLSearchParams();
    if (options?.scope) params.set("scope", options.scope);
    if (options?.workspaceId) params.set("workspaceId", options.workspaceId);
    const qs = params.toString();
    return requestJson<PrunePreviewResponse>(
      `/api/foreman/prune-settled/preview${qs ? `?${qs}` : ""}`,
      { method: "GET" },
    );
  },
  pruneSettled(input: {
    readonly threadIds: readonly string[];
    readonly deleteProviderHistory?: boolean;
    readonly workspaceId?: string | null;
  }) {
    return requestJson<PruneExecutionResponse & { readonly snapshot: NodeGraphSnapshot }>(
      "/api/foreman/prune-settled",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },
  previewArchiveOffGraph(options: {
    readonly scope?: OffGraphArchiveScope | undefined;
    readonly workspaceId?: string | null | undefined;
  }) {
    const params = new URLSearchParams();
    if (options.scope) params.set("scope", options.scope);
    if (options.workspaceId) params.set("workspaceId", options.workspaceId);
    const qs = params.toString();
    return requestJson<OffGraphArchivePreviewResponse>(
      `/api/foreman/archive-off-graph/preview${qs ? `?${qs}` : ""}`,
      { method: "GET" },
    );
  },
  archiveOffGraph(input: { readonly threadIds: readonly string[] }) {
    return requestJson<OffGraphArchiveExecutionResponse>("/api/foreman/archive-off-graph", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  clearArchived(input: { readonly deleteProviderHistory?: boolean } = {}) {
    return requestJson<PruneExecutionResponse & { readonly snapshot: NodeGraphSnapshot }>(
      "/api/foreman/archived/clear",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },
};

export type PruneScope = "off_graph_all" | "off_graph_active" | "on_graph";

export interface PruneNativeSessionRef {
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
  readonly nativeSessions: readonly PruneNativeSessionRef[];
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
