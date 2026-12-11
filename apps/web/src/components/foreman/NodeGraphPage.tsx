import { useNavigate } from "@tanstack/react-router";
import {
  BoxSelectIcon,
  DownloadIcon,
  GitBranchIcon,
  GridIcon,
  LayoutGridIcon,
  Link2OffIcon,
  Maximize2Icon,
  MinusIcon,
  MoreHorizontalIcon,
  NetworkIcon,
  PlusIcon,
  Redo2Icon,
  RefreshCwIcon,
  RotateCwIcon,
  SnowflakeIcon,
  SquareIcon,
  StickyNoteIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { createPortal } from "react-dom";
import { cn } from "~/lib/utils";
import { useProjects, useThreadShells } from "~/state/entities";
import { useCloseAppModal } from "../sidebar/mainAppLocation";
import {
  nodeGraphApi,
  type NodeAnnotation,
  type NodeAnnotationColor,
  type NodeGraphSnapshot,
  type NodeJunction,
  type NodeLegacyMeta,
} from "./nodeGraphApi";

const CARD_W = 216;
const CARD_H = 84;
const GRID_STEP = 20;

const ANNOTATION_COLORS: Record<
  NodeAnnotationColor,
  { readonly border: string; readonly bg: string; readonly header: string; readonly dot: string }
> = {
  slate: {
    border: "border-slate-500/40",
    bg: "bg-slate-500/8",
    header: "text-slate-300",
    dot: "bg-slate-400",
  },
  blue: {
    border: "border-blue-500/45",
    bg: "bg-blue-500/10",
    header: "text-blue-300",
    dot: "bg-blue-400",
  },
  violet: {
    border: "border-violet-500/45",
    bg: "bg-violet-500/10",
    header: "text-violet-300",
    dot: "bg-violet-400",
  },
  green: {
    border: "border-emerald-500/45",
    bg: "bg-emerald-500/10",
    header: "text-emerald-300",
    dot: "bg-emerald-400",
  },
  amber: {
    border: "border-amber-500/45",
    bg: "bg-amber-500/10",
    header: "text-amber-300",
    dot: "bg-amber-400",
  },
};

function snapValue(value: number, enabled: boolean): number {
  return enabled ? Math.round(value / GRID_STEP) * GRID_STEP : Math.round(value);
}

function providerBadge(flavorOrInstance: string | null | undefined): {
  readonly label: string;
  readonly className: string;
} {
  const raw = (flavorOrInstance ?? "").toLowerCase();
  if (raw.includes("agy") || raw.includes("antigravity") || raw.includes("gemini")) {
    return { label: "AG", className: "bg-sky-500/15 text-sky-400 border-sky-500/30" };
  }
  if (raw.includes("claude")) {
    return { label: "Claude", className: "bg-orange-500/15 text-orange-400 border-orange-500/30" };
  }
  if (raw.includes("codex") || raw.includes("openai")) {
    return { label: "Codex", className: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30" };
  }
  if (raw.includes("opencode")) {
    return { label: "OpenCode", className: "bg-violet-500/15 text-violet-400 border-violet-500/30" };
  }
  return { label: raw ? raw.slice(0, 8) : "Agent", className: "bg-muted text-muted-foreground border-border" };
}

function getShellStatus(
  shell: EnvironmentThreadShell | undefined,
  frozen: boolean,
): {
  readonly label: string;
  readonly dotClass: string;
  readonly pulse: boolean;
} {
  if (frozen) {
    return { label: "Frozen", dotClass: "bg-cyan-400", pulse: false };
  }
  if (!shell) {
    return { label: "Imported", dotClass: "bg-zinc-500", pulse: false };
  }
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) {
    return { label: "Needs input", dotClass: "bg-amber-400", pulse: true };
  }
  const runStatus = shell.latestRun?.status;
  if (runStatus === "running" || runStatus === "starting" || runStatus === "preparing") {
    return { label: "Working", dotClass: "bg-blue-400", pulse: true };
  }
  if ((shell.runningSubagentCount ?? 0) > 0 || shell.remoteWorking) {
    return { label: "Subagents", dotClass: "bg-blue-400", pulse: true };
  }
  if (runStatus === "failed") {
    return { label: "Failed", dotClass: "bg-red-500", pulse: false };
  }
  return { label: "Idle", dotClass: "bg-emerald-400", pulse: false };
}

function computeBezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dy = Math.max(48, Math.abs(y2 - y1) * 0.5);
  return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
}

interface ViewportState {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export function NodeGraphPage() {
  const navigate = useNavigate();
  const returnToChat = useCloseAppModal();
  const closeModal = useCallback(() => {
    if (window.name === "foreman-nodes" && window.opener) window.close();
    else returnToChat();
  }, [returnToChat]);
  const shells = useThreadShells();
  const projects = useProjects();

  const [snapshot, setSnapshot] = useState<NodeGraphSnapshot | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [viewport, setViewport] = useState<ViewportState>({ x: 80, y: 80, scale: 0.9 });
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [localPositions, setLocalPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [openMenuNodeId, setOpenMenuNodeId] = useState<string | null>(null);
  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const [addSearch, setAddSearch] = useState("");
  const [editingAnnotation, setEditingAnnotation] = useState<NodeAnnotation | null>(null);
  const [selectedLegacyNode, setSelectedLegacyNode] = useState<NodeLegacyMeta | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [marquee, setMarquee] = useState<{
    readonly startX: number;
    readonly startY: number;
    readonly curX: number;
    readonly curY: number;
  } | null>(null);
  const [undoStack, setUndoStack] = useState<
    ReadonlyArray<Record<string, { x: number; y: number }>>
  >([]);
  const [redoStack, setRedoStack] = useState<
    ReadonlyArray<Record<string, { x: number; y: number }>>
  >([]);

  // Wiring drag state (output port -> target node)
  const [wiringFrom, setWiringFrom] = useState<{
    readonly ownerId: string;
    readonly detachChild?: string;
    readonly x: number;
    readonly y: number;
  } | null>(null);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const layoutSaveTimer = useRef<number | null>(null);
  const pendingPositions = useRef<Record<string, { x: number; y: number }>>({});
  const hasFittedInitial = useRef(false);

  const shellById = useMemo(() => {
    const map = new Map<string, EnvironmentThreadShell>();
    for (const s of shells) map.set(s.id, s);
    return map;
  }, [shells]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const loadSnapshot = useCallback(async (wsId?: string | null) => {
    try {
      setLoading(true);
      const data = await nodeGraphApi.get(wsId);
      setSnapshot(data);
      setSelectedWorkspaceId(data.workspaceId);
      setLocalPositions({});
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot(null);
  }, [loadSnapshot]);

  // Escape closes graph modal (unless a sub-popover is open)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (editingAnnotation) {
        setEditingAnnotation(null);
        return;
      }
      if (selectedLegacyNode) {
        setSelectedLegacyNode(null);
        return;
      }
      if (addPanelOpen) {
        setAddPanelOpen(false);
        return;
      }
      if (openMenuNodeId) {
        setOpenMenuNodeId(null);
        return;
      }
      closeModal();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [addPanelOpen, closeModal, editingAnnotation, openMenuNodeId, selectedLegacyNode]);

  // Compute resolved position for every node (falling back to tidy grid for unpositioned nodes)
  const resolvedPositions = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    if (!snapshot) return map;
    let fallbackIndex = 0;
    for (const node of snapshot.nodes) {
      const override = localPositions[node.nodeId];
      if (override) {
        map.set(node.nodeId, override);
        continue;
      }
      if (node.x !== null && node.y !== null) {
        map.set(node.nodeId, { x: node.x, y: node.y });
      } else {
        const col = fallbackIndex % 4;
        const row = Math.floor(fallbackIndex / 4);
        map.set(node.nodeId, { x: col * (CARD_W + 44), y: row * (CARD_H + 56) });
        fallbackIndex += 1;
      }
    }
    return map;
  }, [localPositions, snapshot]);

  const fitView = useCallback(() => {
    const container = canvasRef.current;
    if (!container || !snapshot) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const pos of resolvedPositions.values()) {
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + CARD_W);
      maxY = Math.max(maxY, pos.y + CARD_H);
    }
    for (const ann of snapshot.annotations) {
      minX = Math.min(minX, ann.x);
      minY = Math.min(minY, ann.y);
      maxX = Math.max(maxX, ann.x + ann.width);
      maxY = Math.max(maxY, ann.y + ann.height);
    }

    if (!Number.isFinite(minX)) {
      setViewport({ x: 80, y: 80, scale: 1 });
      return;
    }

    const pad = 64;
    const contentW = Math.max(200, maxX - minX);
    const contentH = Math.max(200, maxY - minY);
    const scale = Math.max(
      0.2,
      Math.min(1.1, Math.min((rect.width - pad * 2) / contentW, (rect.height - pad * 2) / contentH)),
    );
    const x = (rect.width - contentW * scale) / 2 - minX * scale;
    const y = (rect.height - contentH * scale) / 2 - minY * scale;
    setViewport({ x, y, scale });
  }, [resolvedPositions, snapshot]);

  useEffect(() => {
    if (snapshot && !hasFittedInitial.current) {
      hasFittedInitial.current = true;
      requestAnimationFrame(() => fitView());
    }
  }, [fitView, snapshot]);

  const scheduleLayoutSave = useCallback(
    (updates: Record<string, { x: number; y: number }>) => {
      Object.assign(pendingPositions.current, updates);
      if (layoutSaveTimer.current !== null) {
        window.clearTimeout(layoutSaveTimer.current);
      }
      layoutSaveTimer.current = window.setTimeout(() => {
        const batch = { ...pendingPositions.current };
        pendingPositions.current = {};
        layoutSaveTimer.current = null;
        if (Object.keys(batch).length === 0) return;
        void nodeGraphApi
          .setLayout(batch, selectedWorkspaceId)
          .then((next) => setSnapshot(next))
          .catch((err) => setError(err instanceof Error ? err.message : String(err)));
      }, 300);
    },
    [selectedWorkspaceId],
  );

  // Canvas pan + pinch zoom
  const panState = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ active: false, startX: 0, startY: 0, originX: 0, originY: 0 });

  const pinchState = useRef<{
    active: boolean;
    dist: number;
    scale: number;
    midX: number;
    midY: number;
    originX: number;
    originY: number;
  }>({ active: false, dist: 0, scale: 1, midX: 0, midY: 0, originX: 0, originY: 0 });

  const handleCanvasPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 1 && event.target !== event.currentTarget && !(event.target as HTMLElement).dataset.graphBackdrop) {
      return;
    }
    setOpenMenuNodeId(null);
    if (event.button === 2) return;
    if (event.button === 1) { event.preventDefault(); event.stopPropagation(); }
    if (event.button === 0 && event.pointerType !== "touch" && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const wx = (event.clientX - rect.left - viewport.x) / viewport.scale;
      const wy = (event.clientY - rect.top - viewport.y) / viewport.scale;
      setMarquee({ startX: wx, startY: wy, curX: wx, curY: wy });
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }

    panState.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewport.x,
      originY: viewport.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleCanvasPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (marquee && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const wx = (event.clientX - rect.left - viewport.x) / viewport.scale;
      const wy = (event.clientY - rect.top - viewport.y) / viewport.scale;
      setMarquee((prev) => (prev ? { ...prev, curX: wx, curY: wy } : null));
      return;
    }
    if (wiringFrom && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      setWiringFrom({
        ...wiringFrom,
        x: (event.clientX - rect.left - viewport.x) / viewport.scale,
        y: (event.clientY - rect.top - viewport.y) / viewport.scale,
      });
      return;
    }
    if (!panState.current.active) return;
    setViewport((prev) => ({
      ...prev,
      x: panState.current.originX + (event.clientX - panState.current.startX),
      y: panState.current.originY + (event.clientY - panState.current.startY),
    }));
  };

  const handleCanvasPointerUp = () => {
    if (marquee) {
      const minX = Math.min(marquee.startX, marquee.curX);
      const maxX = Math.max(marquee.startX, marquee.curX);
      const minY = Math.min(marquee.startY, marquee.curY);
      const maxY = Math.max(marquee.startY, marquee.curY);
      const picked = new Set<string>();
      for (const [id, pos] of resolvedPositions) {
        if (pos.x + CARD_W >= minX && pos.x <= maxX && pos.y + CARD_H >= minY && pos.y <= maxY) {
          picked.add(id);
        }
      }
      setSelectedNodeIds(picked);
      setMarquee(null);
      return;
    }
    panState.current.active = false;
    if (wiringFrom?.detachChild) {
      void nodeGraphApi.disconnectEdge(wiringFrom.detachChild, selectedWorkspaceId).then(setSnapshot).catch(e => setError(String(e)));
    }
    setWiringFrom(null);
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const container = canvasRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const cx = event.clientX - rect.left;
    const cy = event.clientY - rect.top;
    const zoomFactor = event.deltaY < 0 ? 1.09 : 0.91;
    setViewport((prev) => {
      const nextScale = Math.max(0.15, Math.min(2.2, prev.scale * zoomFactor));
      const worldX = (cx - prev.x) / prev.scale;
      const worldY = (cy - prev.y) / prev.scale;
      return {
        scale: nextScale,
        x: cx - worldX * nextScale,
        y: cy - worldY * nextScale,
      };
    });
  };

  const handleTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length === 2) {
      const t0 = event.touches[0]!;
      const t1 = event.touches[1]!;
      panState.current.active = false;
      pinchState.current = {
        active: true,
        dist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY),
        scale: viewport.scale,
        midX: (t0.clientX + t1.clientX) / 2,
        midY: (t0.clientY + t1.clientY) / 2,
        originX: viewport.x,
        originY: viewport.y,
      };
    }
  };

  const handleTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    if (pinchState.current.active && event.touches.length === 2 && canvasRef.current) {
      const t0 = event.touches[0]!;
      const t1 = event.touches[1]!;
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const rect = canvasRef.current.getBoundingClientRect();
      const midX = (t0.clientX + t1.clientX) / 2 - rect.left;
      const midY = (t0.clientY + t1.clientY) / 2 - rect.top;
      const nextScale = Math.max(
        0.15,
        Math.min(2.2, pinchState.current.scale * (dist / Math.max(1, pinchState.current.dist))),
      );
      const startMidX = pinchState.current.midX - rect.left;
      const startMidY = pinchState.current.midY - rect.top;
      const worldX = (startMidX - pinchState.current.originX) / pinchState.current.scale;
      const worldY = (startMidY - pinchState.current.originY) / pinchState.current.scale;
      setViewport({
        scale: nextScale,
        x: midX - worldX * nextScale,
        y: midY - worldY * nextScale,
      });
    }
  };

  const handleTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length < 2) pinchState.current.active = false;
  };

  const startDragNode = (nodeId: string, event: React.PointerEvent) => {
    event.stopPropagation();
    const dragIds =
      selectedNodeIds.has(nodeId) && selectedNodeIds.size > 1
        ? [...selectedNodeIds]
        : [nodeId];
    const startPositions = new Map<string, { x: number; y: number }>();
    for (const id of dragIds) {
      startPositions.set(id, resolvedPositions.get(id) ?? { x: 0, y: 0 });
    }
    const beforeSnapshot = captureCurrentPositions();
    const startX = event.clientX;
    const startY = event.clientY;
    let moved = false;

    const onMove = (moveEvent: PointerEvent) => {
      const dx = (moveEvent.clientX - startX) / viewport.scale;
      const dy = (moveEvent.clientY - startY) / viewport.scale;
      if (!moved && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 4) return;
      if (!moved) {
        moved = true;
        pushUndoSnapshot(beforeSnapshot);
      }
      const updates: Record<string, { x: number; y: number }> = {};
      for (const [id, origin] of startPositions) {
        updates[id] = {
          x: snapValue(origin.x + dx, snapEnabled),
          y: snapValue(origin.y + dy, snapEnabled),
        };
      }
      setLocalPositions((prev) => ({ ...prev, ...updates }));
      scheduleLayoutSave(updates);
    };

    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (!moved) {
        if (upEvent.shiftKey) {
          setSelectedNodeIds((prev) => {
            const next = new Set(prev);
            if (next.has(nodeId)) next.delete(nodeId);
            else next.add(nodeId);
            return next;
          });
          return;
        }
        // Click -> open thread (or inspect legacy node)
        const legacy = snapshot?.legacyMeta[nodeId];
        const linkedId = legacy?.threadId ?? nodeId;
        const liveShell = shellById.get(linkedId) ?? shellById.get(nodeId);
        if (liveShell) {
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: liveShell.environmentId, threadId: liveShell.id },
          });
        } else if (legacy) {
          setSelectedLegacyNode(legacy);
        }
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startDragAnnotation = (ann: NodeAnnotation, event: React.PointerEvent) => {
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    const memberStarts = new Map<string, { x: number; y: number }>();
    if (ann.kind === "frame") {
      for (const [m, p] of resolvedPositions) {
        if (p.x >= ann.x && p.y >= ann.y && p.x + CARD_W <= ann.x + ann.width && p.y + CARD_H <= ann.y + ann.height) memberStarts.set(m, p);
      }
    }
    let lastAnn = ann;
    const onMove = (moveEvent: PointerEvent) => {
      const dx = (moveEvent.clientX - startX) / viewport.scale;
      const dy = (moveEvent.clientY - startY) / viewport.scale;
      const nx = snapValue(ann.x + dx, snapEnabled);
      const ny = snapValue(ann.y + dy, snapEnabled);
      const deltaX = nx - ann.x;
      const deltaY = ny - ann.y;
      lastAnn = { ...ann, x: nx, y: ny };
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              annotations: prev.annotations.map((item) => (item.id === ann.id ? lastAnn : item)),
            }
          : prev,
      );
      if (memberStarts.size > 0) {
        const updates: Record<string, { x: number; y: number }> = {};
        for (const [id, p] of memberStarts) {
          updates[id] = { x: p.x + deltaX, y: p.y + deltaY };
        }
        setLocalPositions((prev) => ({ ...prev, ...updates }));
        scheduleLayoutSave(updates);
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (lastAnn.x !== ann.x || lastAnn.y !== ann.y) {
        void nodeGraphApi
          .upsertAnnotation(lastAnn, selectedWorkspaceId)
          .then((next) => setSnapshot(next))
          .catch((err) => setError(err instanceof Error ? err.message : String(err)));
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startResizeAnnotation = (ann: NodeAnnotation, event: React.PointerEvent) => {
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    let lastAnn = ann;
    const onMove = (moveEvent: PointerEvent) => {
      const dw = (moveEvent.clientX - startX) / viewport.scale;
      const dh = (moveEvent.clientY - startY) / viewport.scale;
      lastAnn = {
        ...ann,
        width: Math.max(160, snapValue(ann.width + dw, snapEnabled)),
        height: Math.max(96, snapValue(ann.height + dh, snapEnabled)),
      };
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              annotations: prev.annotations.map((item) => (item.id === ann.id ? lastAnn : item)),
            }
          : prev,
      );
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      void nodeGraphApi
        .upsertAnnotation(lastAnn, selectedWorkspaceId)
        .then((next) => setSnapshot(next))
        .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startDragJunction = (j: NodeJunction, event: React.PointerEvent) => {
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    let last = j;
    const onMove = (moveEvent: PointerEvent) => {
      const dx = (moveEvent.clientX - startX) / viewport.scale;
      const dy = (moveEvent.clientY - startY) / viewport.scale;
      last = {
        ...j,
        x: snapValue(j.x + dx, snapEnabled),
        y: snapValue(j.y + dy, snapEnabled),
      };
      setSnapshot((prev) =>
        prev
          ? { ...prev, junctions: prev.junctions.map((item) => (item.id === j.id ? last : item)) }
          : prev,
      );
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (last.x !== j.x || last.y !== j.y) {
        void nodeGraphApi
          .upsertJunction(last, selectedWorkspaceId)
          .then((next) => setSnapshot(next))
          .catch((err) => setError(err instanceof Error ? err.message : String(err)));
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleDropWireOnNode = (targetNodeId: string) => {
    if (!wiringFrom || wiringFrom.detachChild || wiringFrom.ownerId === targetNodeId) {
      setWiringFrom(null);
      return;
    }
    const owner = wiringFrom.ownerId;
    setWiringFrom(null);
    void nodeGraphApi
      .connectEdge(owner, targetNodeId, selectedWorkspaceId)
      .then((next) => setSnapshot(next))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  const handleImportHapi = async () => {
    try {
      setStatusNotice("Migrating workspaces, chats & scratchlist from ~/.hapi/hapi.db…");
      const res = await nodeGraphApi.importHapi();
      setSnapshot(res.snapshot);
      setSelectedWorkspaceId(res.snapshot.workspaceId);
      setLocalPositions({});
      hasFittedInitial.current = false;
      const g = res.result;
      const m = res.migration;
      setStatusNotice(
        `Synced ${g?.importedWorkspaces ?? 0} workspaces, ${g?.importedNodes ?? 0} nodes` +
          (m ? `, ${m.threadsImported} threads imported (${m.threadsAlreadyPresent} already live)` : "") +
          ".",
      );
      window.setTimeout(() => setStatusNotice(null), 6000);
    } catch (err) {
      setStatusNotice(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const captureCurrentPositions = useCallback((): Record<string, { x: number; y: number }> => {
    const out: Record<string, { x: number; y: number }> = {};
    for (const [id, pos] of resolvedPositions) {
      out[id] = { x: pos.x, y: pos.y };
    }
    return out;
  }, [resolvedPositions]);

  const pushUndoSnapshot = useCallback(
    (positions: Record<string, { x: number; y: number }>) => {
      setUndoStack((prev) => [...prev.slice(-24), positions]);
      setRedoStack([]);
    },
    [],
  );

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1]!;
      const current = captureCurrentPositions();
      setRedoStack((r) => [...r.slice(-24), current]);
      setLocalPositions(target);
      void nodeGraphApi
        .setLayout(target, selectedWorkspaceId)
        .then((next) => setSnapshot(next))
        .catch(() => {});
      return prev.slice(0, -1);
    });
  }, [captureCurrentPositions, selectedWorkspaceId]);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1]!;
      const current = captureCurrentPositions();
      setUndoStack((u) => [...u.slice(-24), current]);
      setLocalPositions(target);
      void nodeGraphApi
        .setLayout(target, selectedWorkspaceId)
        .then((next) => setSnapshot(next))
        .catch(() => {});
      return prev.slice(0, -1);
    });
  }, [captureCurrentPositions, selectedWorkspaceId]);

  const handleAutoLayout = async () => {
    pushUndoSnapshot(captureCurrentPositions());
    try {
      const next = await nodeGraphApi.autoLayout(selectedWorkspaceId);
      setSnapshot(next);
      setLocalPositions({});
      window.setTimeout(() => fitView(), 50);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Keyboard shortcuts: Ctrl+Z / Ctrl+Shift+Z for layout undo/redo
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z") return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      event.preventDefault();
      if (event.shiftKey) handleRedo();
      else handleUndo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleRedo, handleUndo]);

  const centerWorldPos = useCallback(() => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 100, y: 100 };
    return {
      x: snapValue((rect.width / 2 - viewport.x) / viewport.scale - CARD_W / 2, snapEnabled),
      y: snapValue((rect.height / 2 - viewport.y) / viewport.scale - CARD_H / 2, snapEnabled),
    };
  }, [snapEnabled, viewport]);

  const handleAddAnnotation = (kind: "frame" | "text") => {
    const pos = centerWorldPos();
    const members = kind === "frame" ? [...selectedNodeIds].flatMap(id => {
      const point = resolvedPositions.get(id);
      return point ? [{id, ...point}] : [];
    }) : [];
    const left = members.length ? Math.min(...members.map(p => p.x)) - 20 : pos.x;
    const top = members.length ? Math.min(...members.map(p => p.y)) - 44 : pos.y;
    const next: NodeAnnotation = {
      id: crypto.randomUUID(),
      kind,
      text: kind === "frame" ? "Group" : "Note",
      color: kind === "frame" ? "blue" : "amber",
      x: left,
      y: top,
      width: members.length ? Math.max(...members.map(p => p.x)) + CARD_W + 20 - left : kind === "frame" ? 360 : 240,
      height: members.length ? Math.max(...members.map(p => p.y)) + CARD_H + 20 - top : kind === "frame" ? 240 : 120,
      ...(kind === "frame" ? { members: members.map(p => p.id) } : {}),
    };
    setAddPanelOpen(false);
    void nodeGraphApi
      .upsertAnnotation(next, selectedWorkspaceId)
      .then((s) => {
        setSnapshot(s);
        setEditingAnnotation(next);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  const handleAddJunction = () => {
    const pos = centerWorldPos();
    const next: NodeJunction = {
      id: crypto.randomUUID(),
      x: pos.x + CARD_W / 2,
      y: pos.y + CARD_H / 2,
      owner: null,
      rotation: 0,
      targets: [],
    };
    setAddPanelOpen(false);
    void nodeGraphApi
      .upsertJunction(next, selectedWorkspaceId)
      .then((s) => setSnapshot(s))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  const existingNodeIds = useMemo(
    () => new Set(snapshot?.nodes.map((n) => n.nodeId) ?? []),
    [snapshot],
  );

  const availableThreadsToAdd = useMemo(() => {
    const query = addSearch.trim().toLowerCase();
    return shells
      .filter((s) => s.archivedAt === null && !existingNodeIds.has(s.id))
      .filter((s) => {
        if (!query) return true;
        const proj = projectNameById.get(s.projectId) ?? "";
        return (
          s.title.toLowerCase().includes(query) ||
          proj.toLowerCase().includes(query) ||
          s.providerInstanceId.toLowerCase().includes(query)
        );
      })
      .slice(0, 40);
  }, [addSearch, existingNodeIds, projectNameById, shells]);

  const ownerByChild = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of snapshot?.edges ?? []) map.set(e.child, e.owner);
    return map;
  }, [snapshot]);

  const activeWorkspace = snapshot?.workspaces.find((w) => w.id === snapshot.workspaceId) ?? null;

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex flex-col bg-background text-foreground"
      role="dialog"
      aria-label="Node Graph"
    >
      {/* Top Bar */}
      <header className="flex min-h-13 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-background/95 px-3 py-1.5 backdrop-blur">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-sm">
            <NetworkIcon className="size-4 text-primary" />
            <span>Nodes</span>
          </div>

          {snapshot ? (
            <div className="flex items-center gap-1">
              <select
                aria-label="Workspace"
                value={snapshot.workspaceId}
                onChange={(e) => {
                  const id = e.target.value;
                  hasFittedInitial.current = false;
                  void nodeGraphApi
                    .activateWorkspace(id)
                    .then((next) => {
                      setSnapshot(next);
                      setSelectedWorkspaceId(next.workspaceId);
                      setLocalPositions({});
                    })
                    .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                }}
                className="h-8 rounded-md border border-border bg-muted/40 px-2 text-xs font-medium text-foreground focus:outline-none"
              >
                {snapshot.workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                    {ws.id === snapshot.activeWorkspaceId ? " (active)" : ""}
                  </option>
                ))}
              </select>
              <button
                type="button"
                title="Save copy as new workspace"
                onClick={() => {
                  const name = window.prompt("New workspace name:", `${activeWorkspace?.name ?? "Workspace"} copy`);
                  if (!name?.trim()) return;
                  void nodeGraphApi
                    .createWorkspace(name.trim(), snapshot.workspaceId)
                    .then((next) => nodeGraphApi.activateWorkspace(next.workspaceId))
                    .then((next) => {
                      setSnapshot(next);
                      setSelectedWorkspaceId(next.workspaceId);
                    })
                    .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                }}
                className="inline-flex h-8 items-center rounded-md border border-border/70 px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <PlusIcon className="size-3.5" />
              </button>
            </div>
          ) : null}

          <span className="hidden text-xs text-muted-foreground sm:inline">
            {snapshot ? `${snapshot.nodes.length} nodes` : ""}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAddPanelOpen((v) => !v)}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2.5 text-xs font-medium text-foreground hover:bg-primary/25"
          >
            <PlusIcon className="size-3.5" />
            <span>Add</span>
          </button>

          <button
            type="button"
            onClick={() => setSnapEnabled((v) => !v)}
            title={snapEnabled ? "Grid snap on" : "Grid snap off"}
            className={cn(
              "inline-flex h-8 items-center gap-1 rounded-md border px-2 text-xs",
              snapEnabled
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border/70 text-muted-foreground hover:bg-accent",
            )}
          >
            <GridIcon className="size-3.5" />
          </button>

          <div className="hidden items-center rounded-md border border-border/70 sm:inline-flex">
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() =>
                setViewport((p) => ({ ...p, scale: Math.max(0.15, p.scale * 0.85) }))
              }
              className="flex h-8 w-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MinusIcon className="size-3.5" />
            </button>
            <span className="min-w-10 text-center text-[11px] tabular-nums text-muted-foreground">
              {Math.round(viewport.scale * 100)}%
            </span>
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() =>
                setViewport((p) => ({ ...p, scale: Math.min(2.2, p.scale * 1.15) }))
              }
              className="flex h-8 w-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <PlusIcon className="size-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={fitView}
            title="Fit all nodes in view"
            className="inline-flex h-8 items-center rounded-md border border-border/70 px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Maximize2Icon className="size-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void handleAutoLayout()}
            title="Auto-arrange nodes (hierarchy + grid)"
            className="inline-flex h-8 items-center rounded-md border border-border/70 px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <LayoutGridIcon className="size-3.5" />
          </button>

          <div className="hidden items-center rounded-md border border-border/70 sm:inline-flex">
            <button
              type="button"
              onClick={handleUndo}
              disabled={undoStack.length === 0}
              title="Undo layout (Ctrl+Z)"
              className="flex h-8 w-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              <Undo2Icon className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={redoStack.length === 0}
              title="Redo layout (Ctrl+Shift+Z)"
              className="flex h-8 w-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              <Redo2Icon className="size-3.5" />
            </button>
          </div>

          {snapshot?.hapiDbAvailable ? (
            <button
              type="button"
              onClick={() => void handleImportHapi()}
              title="Import workspaces, frames, and node positions from ~/.hapi/hapi.db"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-border/70 px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <DownloadIcon className="size-3.5" />
              <span className="hidden md:inline">Sync HAPI</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void loadSnapshot(selectedWorkspaceId)}
            title="Refresh graph"
            className="inline-flex h-8 items-center rounded-md border border-border/70 px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          </button>

          <button
            type="button"
            onClick={closeModal}
            aria-label="Close Node Graph"
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2.5 text-xs font-medium hover:bg-accent"
          >
            <XIcon className="size-3.5" />
            <span className="hidden sm:inline">Chat</span>
          </button>
        </div>
      </header>

      {error ? (
        <div className="flex items-center justify-between border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-400">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="underline">
            Dismiss
          </button>
        </div>
      ) : null}

      {statusNotice ? (
        <div className="border-b border-blue-500/30 bg-blue-500/10 px-3 py-1.5 text-xs text-blue-300">
          {statusNotice}
        </div>
      ) : null}

      {/* Main Canvas */}
      <div
        ref={canvasRef}
        data-graph-backdrop="true"
        onPointerDownCapture={(e) => { if (e.button === 1) handleCanvasPointerDown(e); }}
        onPointerDown={handleCanvasPointerDown}
        onPointerCancel={() => { panState.current.active = false; setMarquee(null); setWiringFrom(null); }}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerUp}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className="relative min-h-0 flex-1 overflow-hidden touch-none select-none bg-[#0a0d12]"
        style={{
          backgroundImage:
            "radial-gradient(circle, rgba(148,163,184,0.18) 1px, transparent 1px)",
          backgroundSize: `${GRID_STEP * viewport.scale}px ${GRID_STEP * viewport.scale}px`,
          backgroundPosition: `${viewport.x}px ${viewport.y}px`,
        }}
      >
        <div
          data-graph-backdrop="true" className="absolute top-0 left-0 origin-top-left"
          style={{
            transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
          }}
        >
          {/* SVG Edges Layer */}
          <svg
            className="pointer-events-none absolute top-0 left-0 overflow-visible"
            width={1}
            height={1}
          >
            <defs>
              <marker
                id="foreman-edge-arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="rgba(96, 165, 250, 0.75)" />
              </marker>
            </defs>

            {(snapshot?.edges ?? []).map((edge) => {
              const from = resolvedPositions.get(edge.owner);
              const to = resolvedPositions.get(edge.child);
              if (!from || !to || wiringFrom?.detachChild === edge.child) return null;
              const path = computeBezierPath(
                from.x + CARD_W / 2,
                from.y + CARD_H,
                to.x + CARD_W / 2,
                to.y,
              );
              return (
                <path
                  key={`${edge.owner}->${edge.child}`}
                  d={path}
                  fill="none"
                  stroke="rgba(96, 165, 250, 0.65)"
                  strokeWidth={2}
                  markerEnd="url(#foreman-edge-arrow)"
                />
              );
            })}

            {wiringFrom ? (() => {
              const from = resolvedPositions.get(wiringFrom.ownerId);
              if (!from) return null;
              return (
                <path
                  d={computeBezierPath(
                    from.x + CARD_W / 2,
                    from.y + CARD_H,
                    wiringFrom.x,
                    wiringFrom.y,
                  )}
                  fill="none"
                  stroke="rgba(96, 165, 250, 0.95)"
                  strokeWidth={2.5}
                  strokeDasharray="6 4"
                />
              );
            })() : null}
          </svg>

          {/* Annotations (Frames first, then Text Boxes) */}
          {(snapshot?.annotations ?? []).map((ann) => {
            const palette = ANNOTATION_COLORS[ann.color] ?? ANNOTATION_COLORS.slate;
            return (
              <div
                key={ann.id}
                style={{
                  left: ann.x,
                  top: ann.y,
                  width: ann.width,
                  height: ann.height,
                }}
                className={cn(
                  "absolute rounded-xl border",
                  palette.border,
                  palette.bg,
                  ann.kind === "frame" ? "pointer-events-none" : "pointer-events-auto shadow-md",
                )}
              >
                <div
                  onPointerDown={(e) => startDragAnnotation(ann, e)}
                  className={cn(
                    "pointer-events-auto flex cursor-grab items-center justify-between gap-2 rounded-t-xl px-2.5 py-1.5 text-xs font-semibold active:cursor-grabbing",
                    palette.header,
                  )}
                >
                  <span className="truncate">{ann.text || (ann.kind === "frame" ? "Frame" : "Note")}</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => setEditingAnnotation(ann)}
                      className="rounded px-1 py-0.5 text-[10px] hover:bg-white/10"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => {
                        void nodeGraphApi
                          .deleteAnnotation(ann.id, selectedWorkspaceId)
                          .then((next) => setSnapshot(next));
                      }}
                      className="rounded p-0.5 hover:bg-white/10"
                      aria-label="Delete annotation"
                    >
                      <Trash2Icon className="size-3" />
                    </button>
                  </div>
                </div>
                {ann.kind === "text" ? (
                  <div className="px-2.5 pb-2 text-xs whitespace-pre-wrap text-foreground/85">
                    {ann.text}
                  </div>
                ) : null}
                <div
                  onPointerDown={(e) => startResizeAnnotation(ann, e)}
                  className="pointer-events-auto absolute right-1 bottom-1 size-3.5 cursor-nwse-resize rounded-sm border-r-2 border-b-2 border-white/30"
                />
              </div>
            );
          })}

          {/* Branch Junctions */}
          {(snapshot?.junctions ?? []).map((j) => (
            <div
              key={j.id}
              style={{ left: j.x - 16, top: j.y - 16 }}
              onPointerDown={(e) => startDragJunction(j, e)}
              className="group absolute flex size-8 cursor-grab items-center justify-center rounded-full border border-blue-400/60 bg-slate-900 text-blue-300 shadow active:cursor-grabbing"
              title={j.label || "Branch junction"}
            >
              <GitBranchIcon
                className="size-3.5"
                style={{ transform: `rotate(${j.rotation ?? 0}deg)` }}
              />
              {j.label ? (
                <span className="pointer-events-none absolute top-9 whitespace-nowrap rounded bg-slate-900/90 px-1.5 py-0.5 text-[10px] text-slate-300">
                  {j.label}
                </span>
              ) : null}
              <div className="absolute -top-6 hidden items-center gap-0.5 rounded bg-slate-900/95 px-1 py-0.5 shadow group-hover:flex">
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    const nextRot = (((j.rotation ?? 0) + 90) % 360) as 0 | 90 | 180 | 270;
                    void nodeGraphApi
                      .upsertJunction({ ...j, rotation: nextRot }, selectedWorkspaceId)
                      .then((next) => setSnapshot(next));
                  }}
                  className="p-0.5 hover:text-white"
                  title="Rotate 90°"
                >
                  <RotateCwIcon className="size-3" />
                </button>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    void nodeGraphApi
                      .deleteJunction(j.id, selectedWorkspaceId)
                      .then((next) => setSnapshot(next));
                  }}
                  className="p-0.5 hover:text-red-400"
                  title="Delete junction"
                >
                  <Trash2Icon className="size-3" />
                </button>
              </div>
            </div>
          ))}

          {/* Marquee selection rectangle (Shift + drag on canvas) */}
          {marquee ? (
            <div
              style={{
                left: Math.min(marquee.startX, marquee.curX),
                top: Math.min(marquee.startY, marquee.curY),
                width: Math.abs(marquee.curX - marquee.startX),
                height: Math.abs(marquee.curY - marquee.startY),
              }}
              className="pointer-events-none absolute z-30 rounded border border-blue-400/80 bg-blue-500/15"
            />
          ) : null}

          {/* Thread / Session Nodes */}
          {(snapshot?.nodes ?? []).map((node) => {
            const pos = resolvedPositions.get(node.nodeId) ?? { x: 0, y: 0 };
            const legacy = snapshot?.legacyMeta[node.nodeId];
            const liveShell = shellById.get(legacy?.threadId ?? node.nodeId) ?? shellById.get(node.nodeId);
            const isFrozen = Boolean(snapshot?.frozen[node.nodeId]);
            const isSelected = selectedNodeIds.has(node.nodeId);
            const status = getShellStatus(liveShell, isFrozen);
            const badge = providerBadge(liveShell?.providerInstanceId ?? legacy?.flavor);
            const title = liveShell?.title ?? legacy?.title ?? node.nodeId.slice(0, 8);
            const subtitle = liveShell
              ? (projectNameById.get(liveShell.projectId) ?? liveShell.modelSelection?.model ?? "")
              : (legacy?.path?.split("/").pop() ?? legacy?.model ?? "Migrating chat…");
            const hasOwner = ownerByChild.has(node.nodeId);

            return (
              <div
                key={node.nodeId}
                style={{ left: pos.x, top: pos.y, width: CARD_W, height: CARD_H }}
                onPointerDown={(e) => startDragNode(node.nodeId, e)}
                onPointerUp={(e) => {
                  if (wiringFrom) { e.stopPropagation(); handleDropWireOnNode(node.nodeId); }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setOpenMenuNodeId((cur) => (cur === node.nodeId ? null : node.nodeId));
                }}
                className={cn(
                  "group absolute flex cursor-pointer flex-col justify-between rounded-xl border bg-[#12161f]/95 p-2.5 shadow-lg transition-colors",
                  isSelected && "ring-2 ring-blue-400/90",
                  isFrozen
                    ? "border-cyan-500/60"
                    : status.pulse
                      ? "border-blue-500/60 shadow-blue-500/10"
                      : "border-slate-700/80 hover:border-slate-500",
                )}
              >
                {/* Top input port */}
                <div
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    const ownerId = ownerByChild.get(node.nodeId);
                    if (ownerId && e.button === 0) setWiringFrom({ownerId, detachChild: node.nodeId, x: pos.x + CARD_W / 2, y: pos.y});
                  }}
                  onPointerUp={(e) => {
                    e.stopPropagation();
                    handleDropWireOnNode(node.nodeId);
                  }}
                  className={cn(
                    "absolute -top-2 left-1/2 size-3.5 -translate-x-1/2 rounded-full border-2 border-[#12161f] transition-transform",
                    wiringFrom ? "scale-125 bg-blue-400" : hasOwner ? "bg-blue-400/80" : "bg-slate-600 group-hover:bg-slate-400",
                  )}
                  title="Input port · drag onto empty canvas to detach"
                />

                <div className="flex items-start justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        status.dotClass,
                        status.pulse && "animate-pulse",
                      )}
                      title={status.label}
                    />
                    <span className="truncate text-xs font-semibold text-slate-100">{title}</span>
                  </div>
                  <button
                    type="button"
                    aria-label="Node actions"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMenuNodeId((cur) => (cur === node.nodeId ? null : node.nodeId));
                    }}
                    className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                  >
                    <MoreHorizontalIcon className="size-3.5" />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate text-[11px] text-slate-400">{subtitle}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    {isFrozen ? <SnowflakeIcon className="size-3 text-cyan-400" /> : null}
                    <span
                      className={cn(
                        "rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
                        badge.className,
                      )}
                    >
                      {badge.label}
                    </span>
                  </div>
                </div>

                {/* Bottom output port (drag to wire) */}
                <div
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setWiringFrom({
                      ownerId: node.nodeId,
                      x: pos.x + CARD_W / 2,
                      y: pos.y + CARD_H,
                    });
                  }}
                  className="absolute -bottom-2 left-1/2 size-3.5 -translate-x-1/2 cursor-crosshair rounded-full border-2 border-[#12161f] bg-slate-500 transition-transform hover:scale-125 hover:bg-blue-400"
                  title="Drag to connect child node"
                />

                {/* Inline context menu */}
                {openMenuNodeId === node.nodeId ? (
                  <div
                    onPointerDown={(e) => e.stopPropagation()}
                    className="absolute top-8 right-1 z-30 w-44 rounded-lg border border-border bg-popover p-1 text-xs text-popover-foreground shadow-xl"
                  >
                    {liveShell ? (
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuNodeId(null);
                          void navigate({
                            to: "/$environmentId/$threadId",
                            params: { environmentId: liveShell.environmentId, threadId: liveShell.id },
                          });
                        }}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"
                      >
                        Open chat
                      </button>
                    ) : legacy ? (
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuNodeId(null);
                          setSelectedLegacyNode(legacy);
                        }}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"
                      >
                        Inspect HAPI session
                      </button>
                    ) : null}

                    {hasOwner ? (
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuNodeId(null);
                          void nodeGraphApi
                            .disconnectEdge(node.nodeId, selectedWorkspaceId)
                            .then((next) => setSnapshot(next));
                        }}
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"
                      >
                        <Link2OffIcon className="size-3.5" />
                        Detach owner
                      </button>
                    ) : null}

                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenuNodeId(null);
                        void nodeGraphApi
                          .setFrozen(node.nodeId, !isFrozen)
                          .then((next) => setSnapshot(next));
                      }}
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"
                    >
                      <SnowflakeIcon className="size-3.5 text-cyan-400" />
                      {isFrozen ? "Unfreeze" : "Freeze"}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenuNodeId(null);
                        void nodeGraphApi
                          .removeNodes([node.nodeId], selectedWorkspaceId)
                          .then((next) => setSnapshot(next));
                      }}
                      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-red-400 hover:bg-red-500/10"
                    >
                      <Trash2Icon className="size-3.5" />
                      Remove from graph
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {/* Empty state */}
        {snapshot && snapshot.nodes.length === 0 && snapshot.annotations.length === 0 ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <div className="pointer-events-auto max-w-sm rounded-xl border border-border bg-background/90 p-5 text-center shadow-xl backdrop-blur">
              <NetworkIcon className="mx-auto mb-2 size-8 text-primary" />
              <p className="text-sm font-semibold">This Node Graph workspace is empty</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Add active chats, organize them with frames, wire parent-child edges, or sync your existing HAPI workspaces.
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setAddPanelOpen(true)}
                  className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                >
                  Add nodes
                </button>
                {snapshot.hapiDbAvailable ? (
                  <button
                    type="button"
                    onClick={() => void handleImportHapi()}
                    className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent"
                  >
                    Import from HAPI
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {/* Add Popover */}
        {addPanelOpen ? (
          <div className="absolute top-3 right-3 z-30 flex max-h-[75vh] w-80 max-w-[calc(100vw-1.5rem)] flex-col rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-2xl">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold">Add to Graph</span>
              <button
                type="button"
                onClick={() => setAddPanelOpen(false)}
                className="rounded p-1 hover:bg-accent"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
            <div className="mb-3 grid grid-cols-3 gap-1.5">
              <button
                type="button"
                onClick={() => handleAddAnnotation("frame")}
                className="flex flex-col items-center gap-1 rounded-lg border border-border/70 p-2 text-[11px] hover:bg-accent"
              >
                <SquareIcon className="size-4 text-blue-400" />
                Frame
              </button>
              <button
                type="button"
                onClick={() => handleAddAnnotation("text")}
                className="flex flex-col items-center gap-1 rounded-lg border border-border/70 p-2 text-[11px] hover:bg-accent"
              >
                <StickyNoteIcon className="size-4 text-amber-400" />
                Text box
              </button>
              <button
                type="button"
                onClick={handleAddJunction}
                className="flex flex-col items-center gap-1 rounded-lg border border-border/70 p-2 text-[11px] hover:bg-accent"
              >
                <GitBranchIcon className="size-4 text-emerald-400" />
                Junction
              </button>
            </div>

            <input
              type="text"
              value={addSearch}
              onChange={(e) => setAddSearch(e.target.value)}
              placeholder="Search chats to place…"
              className="mb-2 h-8 rounded-md border border-border bg-background px-2.5 text-xs focus:outline-none"
            />
            <div className="flex-1 space-y-1 overflow-y-auto">
              {availableThreadsToAdd.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  No additional chats available.
                </p>
              ) : (
                availableThreadsToAdd.map((shell) => {
                  const badge = providerBadge(shell.providerInstanceId);
                  return (
                    <button
                      key={shell.id}
                      type="button"
                      onClick={() => {
                        const pos = centerWorldPos();
                        void nodeGraphApi
                          .addNode(shell.id, {
                            workspaceId: selectedWorkspaceId,
                            x: pos.x,
                            y: pos.y,
                          })
                          .then((next) => setSnapshot(next));
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"
                    >
                      <span className="truncate">{shell.title}</span>
                      <span
                        className={cn(
                          "shrink-0 rounded border px-1.5 py-0.5 text-[10px]",
                          badge.className,
                        )}
                      >
                        {badge.label}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : null}

        {/* Edit Annotation Dialog */}
        {editingAnnotation ? (
          <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/50 p-4">
            <div className="w-full max-w-sm rounded-xl border border-border bg-popover p-4 shadow-2xl">
              <h3 className="text-sm font-semibold">
                Edit {editingAnnotation.kind === "frame" ? "Frame" : "Text Box"}
              </h3>
              <textarea
                rows={editingAnnotation.kind === "frame" ? 2 : 4}
                value={editingAnnotation.text}
                onChange={(e) =>
                  setEditingAnnotation({ ...editingAnnotation, text: e.target.value })
                }
                className="mt-2 w-full rounded-md border border-border bg-background p-2 text-xs focus:outline-none"
              />
              <div className="mt-3 flex items-center gap-2">
                {(["slate", "blue", "violet", "green", "amber"] as const).map((color) => (
                  <button
                    key={color}
                    type="button"
                    onClick={() => setEditingAnnotation({ ...editingAnnotation, color })}
                    className={cn(
                      "size-6 rounded-full border-2",
                      ANNOTATION_COLORS[color].dot,
                      editingAnnotation.color === color ? "border-white scale-110" : "border-transparent opacity-70",
                    )}
                    aria-label={color}
                  />
                ))}
              </div>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingAnnotation(null)}
                  className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const saved = editingAnnotation;
                    setEditingAnnotation(null);
                    void nodeGraphApi
                      .upsertAnnotation(saved, selectedWorkspaceId)
                      .then((next) => setSnapshot(next));
                  }}
                  className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Legacy Imported HAPI Node Info Dialog */}
        {selectedLegacyNode ? (
          <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/50 p-4">
            <div className="w-full max-w-md rounded-xl border border-border bg-popover p-4 shadow-2xl">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">{selectedLegacyNode.title}</h3>
                  <p className="text-xs text-muted-foreground">
                    Imported from HAPI ({selectedLegacyNode.flavor})
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedLegacyNode(null)}
                  className="rounded p-1 hover:bg-accent"
                >
                  <XIcon className="size-4" />
                </button>
              </div>
              <dl className="mt-3 space-y-1.5 rounded-lg border border-border/60 bg-muted/30 p-3 text-xs">
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Directory</dt>
                  <dd className="truncate font-mono">{selectedLegacyNode.path ?? "—"}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Native Session</dt>
                  <dd className="truncate font-mono">{selectedLegacyNode.nativeSessionId ?? "—"}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Model</dt>
                  <dd className="truncate font-mono">{selectedLegacyNode.model ?? "—"}</dd>
                </div>
              </dl>
              <p className="mt-3 text-xs text-muted-foreground">
                Link this imported node to a live Foreman v2 thread once opened, or start a fresh thread in this folder.
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedLegacyNode(null)}
                  className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Bottom hint pill */}
        <div className="pointer-events-none absolute bottom-3 left-3 hidden items-center gap-2 rounded-lg border border-border/60 bg-background/80 px-2.5 py-1 text-[11px] text-muted-foreground backdrop-blur sm:flex">
          <BoxSelectIcon className="size-3" />
          <span>Drag to select · Middle-drag to pan · Scroll to zoom · Drag input to empty space to unlink</span>
        </div>
      </div>
    </div>, document.body,
  );
}
