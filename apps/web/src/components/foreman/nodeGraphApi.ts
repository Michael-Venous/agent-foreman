export type NodeAnnotationColor = "slate" | "blue" | "violet" | "green" | "amber";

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
  readonly hapiDbAvailable: boolean;
}

export interface HapiImportResponse {
  readonly result: {
    readonly importedWorkspaces: number;
    readonly importedNodes: number;
    readonly importedEdges: number;
    readonly importedAnnotations: number;
    readonly importedJunctions: number;
    readonly importedFrozen: number;
    readonly activeWorkspaceId: string;
  };
  readonly snapshot: NodeGraphSnapshot;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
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

export const nodeGraphApi = {
  get(workspaceId?: string | null): Promise<NodeGraphSnapshot> {
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    return requestJson(`/api/foreman/node-graph${query}`, { method: "GET" });
  },
  addNode(nodeId: string, options?: { workspaceId?: string | null; x?: number; y?: number }) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/nodes", {
      method: "POST",
      body: JSON.stringify({ nodeId, ...options }),
    });
  },
  removeNodes(ids: readonly string[], workspaceId?: string | null) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/nodes/remove", {
      method: "POST",
      body: JSON.stringify({ ids, workspaceId }),
    });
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
    });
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
  linkLegacyNode(nodeId: string, threadId: string) {
    return requestJson<NodeGraphSnapshot>("/api/foreman/node-graph/link", {
      method: "POST",
      body: JSON.stringify({ nodeId, threadId }),
    });
  },
  importHapi() {
    return requestJson<HapiImportResponse>("/api/foreman/node-graph/import-hapi", {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
};
