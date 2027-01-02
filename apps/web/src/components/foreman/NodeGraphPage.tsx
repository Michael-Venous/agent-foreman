import { AttentionStrip } from "./AttentionStrip";
import { placeOfCheck, useWantedCheck, wantCheck } from "./checkLink";
import { GoalsButton, TaskPause, useTaskLayout } from "./Goals";
import { goalAction, pickGoal, readGoalsNow, useGraphFrames, useLiveGoals } from "./goalsStore";
import { blocks, ownerNeeds, taskOfSession, unloadedSession } from "./goalStatus";
import { shortWait } from "./checkSummary";
import { CardHelpers, sortHelpers, type Helper } from "./CardHelpers";
import { SessionCardText } from "./SessionCardText";
import { folderPath, goalTree } from "./goalFolders";
import { tidyGraph } from "./tidyGraph";
import { GOAL_COLOR, layoutGoals } from "./goalMap";
import { GoalDots, GoalHint, GoalLines, GoalPanel, type GoalPanelState } from "./GoalMap";
import { SystemsButton } from "./Systems";
import { useNavigate } from "@tanstack/react-router";
import {
  ArchiveIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderIcon,
  GitBranchIcon,
  GridIcon,
  InfoIcon,
  LayoutGridIcon,
  Link2OffIcon,
  Maximize2Icon,
  MessageSquarePlusIcon,
  MinusIcon,
  NetworkIcon,
  PencilIcon,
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
  TargetIcon,
  UsersIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { activity } from "./sessionActivity";
import { useResources, devicesOf } from "./SessionOverview";

import { cn } from "~/lib/utils";
import { useProjects, useThreadShells } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useCloseAppModal } from "../sidebar/mainAppLocation";
import {
  isNodesPopoutWindow,
  NODES_POPOUT_NAME,
  openNodesPopoutUrl,
  openThreadInNewWindow,
  openThreadInOwnerWindow,
  subscribeNodeGraphUpdated,
  subscribeOwnerActiveThread,
} from "./nodesPopoutBridge";
import { ANNOTATION_HEX, GraphAnnotationLayer } from "./GraphAnnotations";
import { NewGraphSessionModal } from "./NewGraphSessionModal";
import {
  threadNodes,
  DEFAULT_NODE_GRID_SIZE,
  NODE_INSET,
  NODE_SIZE,
  fitFrames,
  fitNodeFrame,
  frameMemberIds,
  framePoints,
  placeInFrame,
  placeSelectionInFrames,
  translateFrame,
  type GraphPoint,
  type NodeAnnotation,
  type NodeAnnotationColor,
  type NodeJunction,
  type NodeVisualState,
} from "@t3tools/shared/nodeFrames";
import { resolveTouchDoubleTap, type TouchTapRecord } from "./touchDoubleTap";
import {
  nodeGraphApi,
  type NodeEdge,
  type NodeGraphSnapshot,
  type NodeLegacyMeta,
  type OffGraphArchivePreviewResponse,
  type OffGraphArchiveScope,
  type PrunePreviewResponse,
  type PruneScope,
} from "./nodeGraphApi";

const CARD_W = NODE_SIZE.width;
const CARD_H = NODE_SIZE.height;
const NODE_GRID_KEY = "foreman-node-grid-v1";
const NODE_VIEW_KEY_PREFIX = "foreman-node-view-v1:";

let cachedGraphSnapshot: NodeGraphSnapshot | null = null;
const lastViewportByWorkspace = new Map<string, ViewportState>();

function isValidViewport(value: unknown): value is ViewportState {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<ViewportState>;
  return (
    typeof v.x === "number" &&
    typeof v.y === "number" &&
    typeof v.scale === "number" &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.scale) &&
    v.scale >= 0.15 &&
    v.scale <= 2.5
  );
}

function readSavedViewport(workspaceId: string | null | undefined): ViewportState | null {
  if (!workspaceId) return null;
  const mem = lastViewportByWorkspace.get(workspaceId);
  if (mem) return mem;
  try {
    const raw = JSON.parse(localStorage.getItem(`${NODE_VIEW_KEY_PREFIX}${workspaceId}`) ?? "null");
    if (isValidViewport(raw)) {
      lastViewportByWorkspace.set(workspaceId, raw);
      return raw;
    }
  } catch {
    // Ignore storage read errors.
  }
  return null;
}

function writeSavedViewport(workspaceId: string, view: ViewportState): void {
  if (!isValidViewport(view)) return;
  lastViewportByWorkspace.set(workspaceId, view);
  try {
    localStorage.setItem(`${NODE_VIEW_KEY_PREFIX}${workspaceId}`, JSON.stringify(view));
  } catch {
    // Ignore storage write errors.
  }
}

interface NodeGridSettings {
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly allWires: boolean;
  readonly size: number;
}

const DEFAULT_GRID: NodeGridSettings = {
  enabled: true,
  visible: true,
  allWires: false,
  size: DEFAULT_NODE_GRID_SIZE,
};

function readNodeGrid(): NodeGridSettings {
  try {
    const raw = JSON.parse(
      localStorage.getItem(NODE_GRID_KEY) ?? "null",
    ) as Partial<NodeGridSettings> | null;
    if (
      raw &&
      typeof raw.enabled === "boolean" &&
      typeof raw.visible === "boolean" &&
      typeof raw.size === "number" &&
      Number.isFinite(raw.size)
    ) {
      return {
        enabled: raw.enabled,
        visible: raw.visible,
        allWires: raw.allWires === true,
        size: Math.max(4, Math.min(200, Math.round(raw.size))),
      };
    }
  } catch {
    // Ignore storage read errors.
  }
  return DEFAULT_GRID;
}

function snapPoint(point: GraphPoint, grid: NodeGridSettings): GraphPoint {
  const step = grid.enabled ? grid.size : 1;
  return {
    x: Math.round(point.x / step) * step,
    y: Math.round(point.y / step) * step,
  };
}

function clampZoom(scale: number): number {
  return Math.max(0.15, Math.min(2.5, scale));
}

const NEUTRAL_PROVIDER_BADGE_CLASS = "border-slate-600/60 bg-slate-800/70 text-slate-300";

function providerBadge(flavorOrInstance: string | null | undefined): {
  readonly label: string;
  readonly className: string;
} {
  const raw = (flavorOrInstance ?? "").toLowerCase();
  if (raw.includes("agy") || raw.includes("antigravity") || raw.includes("gemini")) {
    return { label: "AG", className: NEUTRAL_PROVIDER_BADGE_CLASS };
  }
  if (raw.includes("claude")) {
    return { label: "Claude", className: NEUTRAL_PROVIDER_BADGE_CLASS };
  }
  if (raw.includes("codex") || raw.includes("openai")) {
    return { label: "Codex", className: NEUTRAL_PROVIDER_BADGE_CLASS };
  }
  if (raw.includes("opencode")) {
    return { label: "OpenCode", className: NEUTRAL_PROVIDER_BADGE_CLASS };
  }
  return {
    label: raw ? raw.slice(0, 8) : "Agent",
    className: NEUTRAL_PROVIDER_BADGE_CLASS,
  };
}

type NodeStatusKind =
  | "frozen"
  | "needs_input"
  | "waiting"
  | "working"
  | "failed"
  | "idle"
  | "saved";

function formatCompactRelativeTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return `${Math.floor(diffDay / 30)}mo`;
}

const NEEDS_YOU = {
  kind: "needs_input",
  dotClass: "bg-amber-400",
  pingClass: "bg-amber-400/75",
  textClass: "text-amber-300",
  cardClass: "border-amber-400/75 bg-[#1b170e]/95 shadow-amber-500/10",
} as const;

function getShellStatus(
  shell: EnvironmentThreadShell | undefined,
  frozen: boolean,
): {
  readonly kind: NodeStatusKind;
  readonly label: string;
  readonly dotClass: string;
  readonly pingClass: string | null;
  readonly textClass: string;
  readonly cardClass: string;
} {
  if (frozen) {
    return {
      kind: "frozen",
      label: "Frozen",
      dotClass: "text-slate-100",
      pingClass: null,
      textClass: "text-slate-200",
      cardClass: "border-slate-300/45 border-dashed bg-[#141a24]/88 hover:border-slate-200/70",
    };
  }
  if (!shell) {
    return {
      kind: "saved",
      label: "Saved",
      dotClass: "border-[1.5px] border-zinc-400/75 bg-transparent",
      pingClass: null,
      textClass: "text-zinc-400",
      cardClass: "border-slate-700/70 bg-[#10141c]/92 hover:border-slate-500/90",
    };
  }
  const state = activity(shell);
  if (state.group === "Needs you") {
    return { ...NEEDS_YOU, label: state.label };
  }
  if (state.group === "Waiting")
    return {
      kind: "waiting",
      label: state.label,
      dotClass: "bg-orange-400",
      pingClass: null,
      textClass: "text-orange-300",
      cardClass: "border-orange-400/55 bg-[#211a12]/95",
    };
  if (state.group === "Working") {
    return {
      kind: "working",
      label: state.label,
      dotClass: "bg-violet-400",
      pingClass: "bg-violet-400/75",
      textClass: "text-violet-300",
      cardClass: "border-violet-400/75 bg-[#161326]/95 shadow-violet-500/15",
    };
  }
  if (state.label === "Failed" || state.label === "Usage limit") {
    return {
      kind: "failed",
      label: state.label,
      dotClass: "bg-rose-500",
      pingClass: null,
      textClass: "text-rose-400",
      cardClass: "border-rose-500/70 bg-[#1c1216]/95",
    };
  }
  return {
    kind: "idle",
    label: "Idle",
    dotClass: "bg-slate-400",
    pingClass: null,
    textClass: "text-slate-400",
    cardClass: "border-slate-700/80 bg-[#12161f]/95 hover:border-slate-500",
  };
}

/** A session's state in a few words. A quiet one says what its task waits for. */
function sessionState(
  status: ReturnType<typeof getShellStatus>,
  work: ReturnType<typeof taskOfSession>,
  unloaded: ReturnType<typeof unloadedSession>,
): { readonly label: string; readonly waits: string | null } {
  // A running turn or a frozen session says more than its paused task.
  if (work?.paused && !status.pingClass && status.kind !== "frozen")
    return { label: "Paused", waits: null };
  const waits =
    status.kind === "idle" || status.kind === "saved" ? (work?.task.wait ?? null) : null;
  return {
    label: waits
      ? shortWait(waits)
      : ((status.kind === "saved" ? unloaded?.label : null) ?? status.label),
    waits,
  };
}

function computeBezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dy = Math.max(40, Math.abs(y2 - y1) * 0.5);
  return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
}

interface ViewportState {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

interface SelectionRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type UndoEntry =
  | {
      readonly kind: "visual";
      readonly before: NodeVisualState;
      readonly after: NodeVisualState;
    }
  | {
      readonly kind: "remove-nodes";
      readonly workspaceId: string | undefined;
      readonly nodes: ReadonlyArray<{
        readonly nodeId: string;
        readonly x: number | null;
        readonly y: number | null;
      }>;
      readonly edges: ReadonlyArray<{ readonly owner: string; readonly child: string }>;
      readonly beforeVisual: NodeVisualState;
      readonly afterVisual: NodeVisualState;
    };

interface LinkPreview {
  readonly fixed: string;
  readonly to: GraphPoint;
  readonly target: string | null;
  readonly movingChild?: string;
}

type Gesture =
  | {
      readonly kind: "box";
      readonly pointer: number;
      readonly x: number;
      readonly y: number;
      readonly origin: GraphPoint;
      readonly before: readonly string[];
      readonly beforeDots: readonly string[];
      readonly beforeTexts: readonly string[];
      readonly mode: "replace" | "add" | "subtract";
      moved: boolean;
    }
  | {
      readonly kind: "pan";
      readonly pointer: number;
      readonly x: number;
      readonly y: number;
      readonly view: ViewportState;
      moved: boolean;
      touchTap?: {
        readonly downTime: number;
        maxMove: number;
      };
    }
  | {
      readonly kind: "pinch";
      readonly distance: number;
      readonly mid: GraphPoint;
      readonly rectLeft: number;
      readonly rectTop: number;
      readonly view: ViewportState;
    }
  | {
      readonly kind: "node";
      readonly pointer: number;
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly origin: GraphPoint;
      last: GraphPoint;
      moved: boolean;
      readonly frames: readonly NodeAnnotation[];
      readonly junctions: readonly NodeJunction[];
      readonly origins: Readonly<Record<string, GraphPoint>>;
      readonly positions: Readonly<Record<string, GraphPoint>>;
      readonly junctionIds: readonly string[];
    }
  | {
      readonly kind: "annotation";
      readonly editLabel: boolean;
      readonly pointer: number;
      readonly x: number;
      readonly y: number;
      readonly origin: NodeAnnotation;
      last: NodeAnnotation;
      moved: boolean;
      readonly resize: boolean;
      readonly members: Readonly<Record<string, GraphPoint>>;
      readonly frames: readonly NodeAnnotation[];
      readonly junctions: readonly NodeJunction[];
    }
  | {
      readonly kind: "junction-move";
      readonly pointer: number;
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly origin: GraphPoint;
      last: GraphPoint;
      moved: boolean;
      readonly frames: readonly NodeAnnotation[];
      readonly junctions: readonly NodeJunction[];
    }
  | {
      readonly kind: "link";
      readonly pointer: number;
      readonly from: string;
    }
  | {
      readonly kind: "goal-dot";
      readonly pointer: number;
      readonly goalId: string;
      readonly x: number;
      readonly y: number;
      readonly origin: GraphPoint;
      drag: GoalDrag | null;
    }
  | {
      readonly kind: "input";
      readonly pointer: number;
      readonly child: string;
      readonly edge: NodeEdge;
      readonly x: number;
      readonly y: number;
      moved: boolean;
    };

interface GoalDrag extends GraphPoint {
  readonly goalId: string;
  /** The card or the other goal it would be dropped on. */
  readonly over: { readonly kind: "card" | "goal"; readonly id: string } | null;
}

export function NodeGraphPage() {
  const navigate = useNavigate();
  const returnToChat = useCloseAppModal();
  const closeModal = useCallback(() => {
    if (window.name === "foreman-nodes" && window.opener) window.close();
    else returnToChat();
  }, [returnToChat]);
  const shells = useThreadShells();

  const resources = useResources();
  const deviceMap = new Map<string, string>();
  for (const device of devicesOf(resources)) {
    const id = device.holder?.contact;
    if (id) deviceMap.set(shells.find((s) => s.id === id)?.lineage.rootThreadId ?? id, device.id);
  }
  const projects = useProjects();

  const [snapshot, setSnapshotState] = useState<NodeGraphSnapshot | null>(
    () => cachedGraphSnapshot,
  );
  const setSnapshot = useCallback((next: NodeGraphSnapshot | null) => {
    if (next) cachedGraphSnapshot = next;
    setSnapshotState(next);
  }, []);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    () => cachedGraphSnapshot?.workspaceId ?? null,
  );
  const [loading, setLoading] = useState(() => cachedGraphSnapshot === null);
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [viewport, setViewportState] = useState<ViewportState>(
    () => readSavedViewport(cachedGraphSnapshot?.workspaceId) ?? { x: 80, y: 80, scale: 0.9 },
  );
  // The view on screen. Pan and zoom move it ahead of the state until they end, so a render must
  // never write the state back into it.
  const viewportRef = useRef(viewport);
  const setViewport = useCallback((next: ViewportState) => {
    viewportRef.current = next;
    setViewportState(next);
  }, []);

  const [grid, setGridState] = useState<NodeGridSettings>(readNodeGrid);
  const [gridMenuOpen, setGridMenuOpen] = useState(false);
  const [gridSizeDraft, setGridSizeDraft] = useState(String(grid.size));
  const gridRef = useRef(grid);
  gridRef.current = grid;

  const setGrid = useCallback((next: NodeGridSettings) => {
    const clean: NodeGridSettings = {
      enabled: next.enabled,
      visible: next.visible,
      allWires: next.allWires,
      size: Math.max(4, Math.min(200, Math.round(next.size) || DEFAULT_NODE_GRID_SIZE)),
    };
    setGridState(clean);
    setGridSizeDraft(String(clean.size));
    try {
      localStorage.setItem(NODE_GRID_KEY, JSON.stringify(clean));
    } catch {
      // Ignore storage write errors.
    }
  }, []);

  // Draft overlays while dragging (cleared when server snapshot echoes back)
  const [positionOverrides, setPositionOverrides] = useState<Record<string, GraphPoint>>({});
  const [annotationDrafts, setAnnotationDrafts] = useState<Record<string, NodeAnnotation>>({});
  const [junctionDrafts, setJunctionDrafts] = useState<Record<string, GraphPoint>>({});

  // Selection state (matching legacy NodeGraphView)
  const [selectedNodes, setSelectedNodes] = useState<string[]>([]);
  const [selectedTexts, setSelectedTexts] = useState<string[]>([]);
  const [selectedJunctions, setSelectedJunctions] = useState<string[]>([]);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [selectionRect, setSelectionRect] = useState<SelectionRect | null>(null);
  const boxSelectionRef = useRef(false);

  const [contextMenu, setContextMenu] = useState<{
    readonly nodeId: string | null;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const [canvasAddMenu, setCanvasAddMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly point: GraphPoint;
    readonly fromTouch?: boolean;
    readonly openedAt?: number;
  } | null>(null);
  const [canvasAddQuery, setCanvasAddQuery] = useState("");
  const [newSessionPlacement, setNewSessionPlacement] = useState<{
    readonly point: GraphPoint;
  } | null>(null);
  const [renamingSession, setRenamingSession] = useState<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly initialTitle: string;
  } | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const updateThreadMetadataCmd = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const lastPointerTypeRef = useRef<string>("mouse");
  const lastCanvasTouchTapRef = useRef<TouchTapRecord | null>(null);
  const canvasAddMenuPointerDownRef = useRef(false);
  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const [addSearch, setAddSearch] = useState("");
  const [editingAnnotation, setEditingAnnotation] = useState<{
    readonly before: NodeAnnotation | null;
    readonly value: NodeAnnotation;
  } | null>(null);
  const [selectedLegacyNode, setSelectedLegacyNode] = useState<NodeLegacyMeta | null>(null);
  const [pruneOpen, setPruneOpen] = useState(false);
  const [pruneScope, setPruneScope] = useState<PruneScope>("off_graph_all");
  const [prunePreview, setPrunePreview] = useState<PrunePreviewResponse | null>(null);
  const [pruneLoading, setPruneLoading] = useState(false);
  const [pruneBusy, setPruneBusy] = useState(false);
  const [pruneSelectedIds, setPruneSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pruneDeleteProviderHistory, setPruneDeleteProviderHistory] = useState(true);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveScope, setArchiveScope] = useState<OffGraphArchiveScope>("off_graph_all");
  const [archivePreview, setArchivePreview] = useState<OffGraphArchivePreviewResponse | null>(null);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveSelectedIds, setArchiveSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [linkPreview, setLinkPreview] = useState<LinkPreview | null>(null);
  const hoveredNodeIdRef = useRef<string | null>(null);
  const { board: goalBoard, open: goalsOpen, tab, picked, graphOpened } = useLiveGoals();
  const [taskLayout] = useTaskLayout();
  const inDrawer = goalsOpen && tab === "goals" && taskLayout !== "queue";
  const { closedFolders } = graphOpened;
  const pickedGoal = inDrawer ? picked : graphOpened.picked;
  const selectGoal = useCallback(
    (id: string | null) =>
      pickGoal(id, inDrawer ? "tasks" : "graph", !inDrawer || taskLayout === "folders"),
    [inDrawer, taskLayout],
  );
  const goals = useMemo(() => goalBoard?.goals ?? [], [goalBoard]);
  /** A session being added to a goal, or a new goal for one. */
  const [goalForm, setGoalForm] = useState<GoalPanelState | null>(null);
  const [goalDrag, setGoalDrag] = useState<GoalDrag | null>(null);
  const [attentionOpen, setAttentionOpen] = useState(false);
  const [ownerActiveThreadId, setOwnerActiveThreadId] = useState<string | null>(null);
  const isPopout = isNodesPopoutWindow();

  useEffect(() => subscribeOwnerActiveThread(setOwnerActiveThreadId), []);

  const openThreadTarget = useCallback(
    (environmentId: string, threadId: string) => {
      setOwnerActiveThreadId(threadId);
      if (openThreadInOwnerWindow(environmentId, threadId)) return;
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId },
      });
    },
    [navigate],
  );

  const [undoStack, setUndoStack] = useState<ReadonlyArray<UndoEntry>>([]);
  const [redoStack, setRedoStack] = useState<ReadonlyArray<UndoEntry>>([]);
  const undoStackRef = useRef<ReadonlyArray<UndoEntry>>(undoStack);
  const redoStackRef = useRef<ReadonlyArray<UndoEntry>>(redoStack);
  undoStackRef.current = undoStack;
  redoStackRef.current = redoStack;

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const zoomLabelRef = useRef<HTMLSpanElement | null>(null);
  const viewportRafRef = useRef<number | null>(null);
  const wheelCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const annotationToolbarRef = useRef<HTMLDivElement | null>(null);
  const [toolbarSize, setToolbarSize] = useState({ width: 180, height: 40 });
  const pointersRef = useRef(new Map<number, GraphPoint>());
  const gestureRef = useRef<Gesture | null>(null);
  /** The graph as it was when the gesture began. Sessions may arrive before it ends. */
  const gestureBeforeRef = useRef<NodeVisualState | null>(null);
  const touchHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelTouchHold = useCallback(() => {
    if (touchHoldTimerRef.current !== null) {
      clearTimeout(touchHoldTimerRef.current);
      touchHoldTimerRef.current = null;
    }
  }, []);
  const viewportZoomingRef = useRef(false);
  const applyViewportDom = useCallback((v: ViewportState, isZoom: boolean) => {
    const world = worldRef.current;
    if (world) {
      world.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.scale})`;
    }
    // During pinch/wheel zoom, avoid mutating radial-gradient backgroundSize or CSS custom properties
    // (both force full-screen rasterization & style recalc on mobile). They sync once on gesture end.
    if (!isZoom) {
      const canvas = canvasRef.current;
      if (canvas && gridRef.current.visible) {
        canvas.style.backgroundPosition = `${v.x}px ${v.y}px`;
      }
    }
  }, []);
  const scheduleViewportDom = useCallback(
    (next: ViewportState, isZoom: boolean) => {
      viewportRef.current = next;
      viewportZoomingRef.current = isZoom;
      const wsId = initializedWorkspaceRef.current;
      if (wsId) lastViewportByWorkspace.set(wsId, next);
      if (viewportRafRef.current === null) {
        viewportRafRef.current = window.requestAnimationFrame(() => {
          viewportRafRef.current = null;
          applyViewportDom(viewportRef.current, viewportZoomingRef.current);
        });
      }
    },
    [applyViewportDom],
  );
  // A new gesture can move the map before the last one's view commits.
  useLayoutEffect(() => {
    if (viewportRef.current !== viewport) {
      applyViewportDom(viewportRef.current, viewportZoomingRef.current);
    }
  }, [applyViewportDom, viewport]);
  useEffect(
    () => () => {
      cancelTouchHold();
      if (viewportRafRef.current !== null) window.cancelAnimationFrame(viewportRafRef.current);
      if (wheelCommitTimerRef.current !== null) clearTimeout(wheelCommitTimerRef.current);
    },
    [cancelTouchHold],
  );
  const initializedWorkspaceRef = useRef<string | null>(
    cachedGraphSnapshot && readSavedViewport(cachedGraphSnapshot.workspaceId)
      ? cachedGraphSnapshot.workspaceId
      : null,
  );

  const shellById = useMemo(() => {
    const map = new Map<string, EnvironmentThreadShell>();
    for (const s of shells) map.set(s.id, s);
    return map;
  }, [shells]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.title);
    return map;
  }, [projects]);

  const projectWorkspaceById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.workspaceRoot);
    return map;
  }, [projects]);

  const defaultEnvironmentId = useMemo(
    () => shells[0]?.environmentId ?? projects[0]?.environmentId ?? null,
    [projects, shells],
  );

  const loadSnapshot = useCallback(async (wsId?: string | null) => {
    try {
      setLoading(true);
      const data = await nodeGraphApi.get(wsId);
      setSnapshot(data);
      setSelectedWorkspaceId(data.workspaceId);
      setPositionOverrides({});
      setAnnotationDrafts({});
      setJunctionDrafts({});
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

  useEffect(() => {
    return subscribeNodeGraphUpdated((updatedWorkspaceId) => {
      if (gestureRef.current) return;
      const targetWsId = selectedWorkspaceId ?? updatedWorkspaceId;
      if (selectedWorkspaceId && updatedWorkspaceId !== selectedWorkspaceId) return;
      void nodeGraphApi
        .get(targetWsId)
        .then((data) => {
          setSnapshot(data);
          setSelectedWorkspaceId(data.workspaceId);
          setError(null);
        })
        .catch(() => {
          // Keep current view on transient refresh errors.
        });
    });
  }, [selectedWorkspaceId]);

  // Periodic lightweight refresh while visible so active/delivered assignment wires animate live.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || gestureRef.current) return;
      void nodeGraphApi
        .get(selectedWorkspaceId)
        .then((data) => {
          setSnapshot(data);
        })
        .catch(() => {
          // Keep current snapshot on transient polling failures.
        });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [selectedWorkspaceId, setSnapshot]);

  // Compute resolved positions (base snapshot + live drag overrides)
  const positions = useMemo(() => {
    const out: Record<string, GraphPoint> = {};
    if (!snapshot) return out;
    const placedPoints: GraphPoint[] = [];
    const unplaced: string[] = [];
    for (const node of snapshot.nodes) {
      const override = positionOverrides[node.nodeId];
      if (override) {
        out[node.nodeId] = override;
        placedPoints.push(override);
        continue;
      }
      if (typeof node.x === "number" && typeof node.y === "number") {
        const pt = { x: node.x, y: node.y };
        out[node.nodeId] = pt;
        placedPoints.push(pt);
      } else {
        unplaced.push(node.nodeId);
      }
    }
    if (unplaced.length > 0) {
      const stepX = CARD_W + DEFAULT_NODE_GRID_SIZE * 2;
      const stepY = CARD_H + DEFAULT_NODE_GRID_SIZE * 2;
      let slot = 0;
      for (const nodeId of unplaced) {
        while (true) {
          const x = (slot % 4) * stepX;
          const y = Math.floor(slot / 4) * stepY;
          slot += 1;
          const overlaps = placedPoints.some(
            (p) => Math.abs(x - p.x) < CARD_W && Math.abs(y - p.y) < CARD_H,
          );
          if (!overlaps) {
            const pt = { x, y };
            out[nodeId] = pt;
            placedPoints.push(pt);
            break;
          }
        }
      }
    }
    return out;
  }, [positionOverrides, snapshot]);
  const positionsRef = useRef(positions);
  positionsRef.current = positions;

  const junctions = useMemo(
    () =>
      (snapshot?.junctions ?? []).map((j) =>
        junctionDrafts[j.id] ? { ...j, ...junctionDrafts[j.id] } : j,
      ),
    [junctionDrafts, snapshot],
  );
  const junctionsRef = useRef(junctions);
  junctionsRef.current = junctions;

  const annotations = useMemo(() => {
    const base = (snapshot?.annotations ?? []).map((a) => annotationDrafts[a.id] ?? a);
    if (Object.keys(annotationDrafts).length > 0 || base.length === 0) return base;
    try {
      return fitFrames(base, framePoints(positions, base, junctions));
    } catch {
      return base;
    }
  }, [annotationDrafts, junctions, positions, snapshot]);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;

  const edges = useMemo(() => snapshot?.edges ?? [], [snapshot]);
  const edgesRef = useRef(edges);
  edgesRef.current = edges;

  const nodeOfThread = useMemo(
    () =>
      threadNodes(
        new Set(snapshot?.nodes.map((n) => n.nodeId)),
        snapshot?.legacyMeta ?? {},
        snapshot?.helpers,
      ),
    [snapshot],
  );
  /** By card: the sessions listed on it, and its session's subagents that are at work. */
  const helpersByCard = useMemo(() => {
    const lists = new Map<string, Helper[]>();
    const add = (card: string, helper: Helper) =>
      lists.set(card, [...(lists.get(card) ?? []), helper]);
    const asked = new Set(
      goals
        .filter((goal) => goal.status !== "paused")
        .flatMap(ownerNeeds)
        .filter(blocks)
        .map((need) => need.task?.threadId),
    );
    for (const [id, card] of Object.entries(snapshot?.helpers ?? {})) {
      const shell = shellById.get(id);
      const status = getShellStatus(shell, Boolean(snapshot?.frozen[id]));
      const unloaded = unloadedSession(goals, id);
      const needs = status.kind === "needs_input" || asked.has(id);
      add(card, {
        id,
        title: shell?.title ?? unloaded?.title ?? "Session",
        label:
          needs && status.kind !== "needs_input"
            ? "Needs your answer"
            : sessionState(status, taskOfSession(goals, id), unloaded).label,
        tone: needs
          ? "needs"
          : status.kind === "failed" || status.kind === "working"
            ? status.kind
            : "quiet",
        session: true,
      });
    }
    const cards = new Set(snapshot?.nodes.map((n) => n.nodeId));
    for (const shell of shellById.values()) {
      if (shell.lineage?.relationshipToParent !== "subagent" || !shell.lineage.parentThreadId)
        continue;
      const card = nodeOfThread(shell.lineage.parentThreadId);
      const status = getShellStatus(shell, false);
      if (!cards.has(card) || (status.kind !== "working" && status.kind !== "needs_input"))
        continue;
      add(card, {
        id: shell.id,
        title: shell.title,
        label: status.label,
        tone: status.kind === "working" ? "working" : "needs",
        session: false,
      });
    }
    return new Map([...lists].map(([card, list]) => [card, sortHelpers(list)]));
  }, [goals, nodeOfThread, shellById, snapshot]);
  const threadOfNode = (nodeId: string) => snapshot?.legacyMeta[nodeId]?.threadId ?? nodeId;
  const managerId = goalBoard?.managerId ?? null;
  const managerNode = managerId ? nodeOfThread(managerId) : null;
  useGraphFrames(snapshot);
  const folders = useMemo(
    () => goalTree(goals, annotations, nodeOfThread),
    [annotations, goals, nodeOfThread],
  );
  const [inspectedThread, setInspectedThread] = useState<string | null>(null);
  const [previewGoal, setPreviewGoal] = useState<string | null>(null);
  // A hover traces the path without opening a panel or changing saved selection.
  const tracedGoal = goalDrag?.goalId ?? previewGoal ?? pickedGoal;
  const goalMap = useMemo(
    () =>
      layoutGoals({
        tree: folders,
        closed: closedFolders,
        picked: tracedGoal,
        managerId,
        positions,
        annotations,
        junctions,
        nodeOf: nodeOfThread,
        moving: goalDrag,
        allWires: grid.allWires,
      }),
    [
      annotations,
      closedFolders,
      folders,
      goalDrag,
      grid.allWires,
      junctions,
      managerId,
      nodeOfThread,
      tracedGoal,
      positions,
    ],
  );
  const goalDots = goalMap.dots;
  const trace = goalDots.find((dot) => dot.goal.id === tracedGoal);
  const bySession = useMemo(() => {
    const links = new Map<string, typeof goalDots>();
    for (const dot of goalDots) {
      for (const node of dot.sessions) links.set(node, [...(links.get(node) ?? []), dot]);
    }
    return links;
  }, [goalDots]);
  // The goals panel shows a picked goal itself when it is open.
  const goalPanel: GoalPanelState | null =
    goalForm ?? (pickedGoal && !inDrawer ? { goalId: pickedGoal } : null);
  const openDot = goalPanel?.goalId ? goalDots.find((d) => d.goal.id === goalPanel.goalId) : null;
  const goalPanelAt = openDot ?? (goalPanel?.goalId === null ? goalPanel.at : null);
  const goalPanelShown = Boolean(goalPanelAt);
  useEffect(() => setInspectedThread(null), [openDot?.goal.id]);
  const activeGoals = useMemo(
    () =>
      [pickedGoal, goalDrag?.goalId, goalDrag?.over?.kind === "goal" && goalDrag.over.id].filter(
        (id): id is string => Boolean(id),
      ),
    [goalDrag, pickedGoal],
  );
  const toggleGoal = useCallback(
    (goalId: string) => {
      setPreviewGoal(null);
      setGoalForm(null);
      selectGoal(goalId === pickedGoal ? null : goalId);
    },
    [pickedGoal, selectGoal],
  );
  const closeGoalPanel = useCallback(() => {
    setGoalForm(null);
    if (!inDrawer) selectGoal(null);
  }, [inDrawer, selectGoal]);
  // On a phone both are the sheet at the bottom.
  const openAttention = useCallback(
    (open: boolean) => {
      if (open && window.innerWidth < 640) closeGoalPanel();
      setAttentionOpen(open);
    },
    [closeGoalPanel],
  );
  useEffect(() => {
    if (goalPanelShown && window.innerWidth < 640) setAttentionOpen(false);
  }, [goalPanelShown]);
  // A notification's card. The board on screen can be older than the notification, so read it first,
  // and try again with the next one if that fails.
  const wantedCheck = useWantedCheck();
  const [linkedCheck, setLinkedCheck] = useState<string | null>(null);
  const forgetLinkedCheck = useCallback(() => setLinkedCheck(null), []);
  useEffect(() => {
    if (!wantedCheck) return;
    let gone = false;
    void readGoalsNow().then((board) => {
      if (gone || !board) return;
      const place = placeOfCheck(board.goals, wantedCheck);
      wantCheck(null);
      if (new URLSearchParams(window.location.search).has("check"))
        void navigate({ to: "/graph", search: {}, replace: true });
      if ("card" in place) {
        setLinkedCheck(place.card);
        openAttention(true);
      } else {
        setStatusNotice(place.notice);
        window.setTimeout(() => setStatusNotice(null), 6000);
      }
    });
    return () => void (gone = true);
  }, [wantedCheck, goalBoard, navigate, openAttention]);
  /** A goal's dot, or the closed folder it is in. */
  const goalPlace = useCallback(
    (goalId: string): GraphPoint | null => {
      const dot = goalMap.dots.find((d) => d.goal.id === goalId);
      if (dot) return dot;
      const above = folders ? folderPath(folders, goalId) : [];
      return (
        goalMap.folders.find((f) => !f.open && above.some((a) => a.id === f.folder.id)) ?? null
      );
    },
    [folders, goalMap],
  );
  const goalOnMap = useCallback((goalId: string) => goalPlace(goalId) !== null, [goalPlace]);
  const centerGoal = useCallback(
    (goalId: string) => {
      const at = goalPlace(goalId);
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!at || !rect) return;
      const { scale } = viewportRef.current;
      setAttentionOpen(false);
      setViewport({ x: rect.width / 2 - at.x * scale, y: rect.height / 2 - at.y * scale, scale });
    },
    [goalPlace, setViewport],
  );

  const ownerByChild = useMemo(() => {
    const map = new Map<string, NodeEdge>();
    for (const e of edges) map.set(e.child, e);
    return map;
  }, [edges]);

  const selectedAnnotation = useMemo(
    () => annotations.find((a) => a.id === selectedAnnotationId) ?? null,
    [annotations, selectedAnnotationId],
  );

  const selectedAnnotationHasParent = Boolean(
    selectedAnnotation &&
    annotations.some((a) =>
      a.members?.includes(`${selectedAnnotation.kind}:${selectedAnnotation.id}`),
    ),
  );

  useLayoutEffect(() => {
    const el = annotationToolbarRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setToolbarSize({ width: rect.width, height: rect.height });
    }
  }, [selectedAnnotation?.id, selectedAnnotationHasParent]);

  const annotationActionPoint = useMemo(() => {
    if (!selectedAnnotation) return undefined;
    const cw = canvasRef.current?.clientWidth || 900;
    const ch = canvasRef.current?.clientHeight || 600;
    return {
      left: Math.max(
        8,
        Math.min(
          viewport.x +
            (selectedAnnotation.x + selectedAnnotation.width / 2) * viewport.scale -
            toolbarSize.width / 2,
          cw - toolbarSize.width - 8,
        ),
      ),
      top: Math.max(
        8,
        Math.min(
          viewport.y + (selectedAnnotation.y + selectedAnnotation.height) * viewport.scale + 8,
          ch - toolbarSize.height - 8,
        ),
      ),
    };
  }, [selectedAnnotation, toolbarSize, viewport]);

  const toGraph = useCallback((clientX: number, clientY: number): GraphPoint => {
    const rect = canvasRef.current?.getBoundingClientRect();
    const v = viewportRef.current;
    return {
      x: (clientX - (rect?.left ?? 0) - v.x) / v.scale,
      y: (clientY - (rect?.top ?? 0) - v.y) / v.scale,
    };
  }, []);

  const captureVisualSnapshot = useCallback((): NodeVisualState => {
    return {
      positions: { ...positionsRef.current },
      annotations: snapshot?.annotations ?? [],
      junctions: snapshot?.junctions ?? [],
    };
  }, [snapshot]);

  const pushUndoEntry = useCallback((entry: UndoEntry) => {
    setUndoStack((prev) => [...prev.slice(-29), entry]);
    setRedoStack([]);
  }, []);

  const pushUndo = useCallback(
    (before: NodeVisualState, after: NodeVisualState) => {
      pushUndoEntry({ kind: "visual", before, after });
    },
    [pushUndoEntry],
  );

  const commitVisual = useCallback(
    async (
      before: NodeVisualState,
      after: {
        readonly positions?: Readonly<Record<string, GraphPoint>>;
        readonly annotations?: readonly NodeAnnotation[];
        readonly junctions?: readonly NodeJunction[];
      },
    ) => {
      pushUndo(before, {
        positions: { ...before.positions, ...after.positions },
        annotations: after.annotations ?? before.annotations,
        junctions: after.junctions ?? before.junctions,
      });
      try {
        const next = await nodeGraphApi.applyVisualEdit(before, after, selectedWorkspaceId);
        setSnapshot(next);
        setError(null);
        return next;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [pushUndo, selectedWorkspaceId],
  );

  const removeNodesWithUndo = useCallback(
    async (
      nodeIds: readonly string[],
      options?: {
        readonly junctionIds?: readonly string[];
        readonly textIds?: readonly string[];
      },
    ) => {
      const removeIds = [...new Set(nodeIds)];
      const junctionIds = [...new Set(options?.junctionIds ?? [])];
      const textIds = [...new Set(options?.textIds ?? [])];
      if (removeIds.length === 0 && junctionIds.length === 0 && textIds.length === 0) return;

      const beforeVisual = captureVisualSnapshot();
      const wsId = selectedWorkspaceId;
      const removeSet = new Set(removeIds);
      const savedNodes = removeIds.map((id) => {
        const pos = positionsRef.current[id];
        const snapNode = snapshot?.nodes.find((n) => n.nodeId === id);
        return {
          nodeId: id,
          x: pos?.x ?? snapNode?.x ?? null,
          y: pos?.y ?? snapNode?.y ?? null,
        };
      });
      const savedEdges = (snapshot?.edges ?? [])
        .filter((e) => removeSet.has(e.owner) || removeSet.has(e.child))
        .map((e) => ({ owner: e.owner, child: e.child }));

      try {
        let latest: NodeGraphSnapshot | null = null;
        if (removeIds.length > 0) {
          latest = await nodeGraphApi.removeNodes(removeIds, wsId);
        }
        for (const jid of junctionIds) {
          latest = await nodeGraphApi.deleteJunction(jid, wsId);
        }
        const junctionSet = new Set(junctionIds);
        const textSet = new Set(textIds);
        const nextPositions: Record<string, GraphPoint> = {};
        for (const [id, p] of Object.entries(beforeVisual.positions)) {
          if (!removeSet.has(id)) nextPositions[id] = p;
        }
        const nextJunctions = beforeVisual.junctions.filter((j) => !junctionSet.has(j.id));
        const strippedAnnotations = beforeVisual.annotations
          .filter((a) => !textSet.has(a.id))
          .map((a) =>
            a.kind === "frame" && a.members
              ? {
                  ...a,
                  members: a.members.filter((m) => {
                    if (removeSet.has(m)) return false;
                    if (m.startsWith("junction:") && junctionSet.has(m.slice(9))) return false;
                    if (m.startsWith("text:") && textSet.has(m.slice(5))) return false;
                    return true;
                  }),
                }
              : a,
          );
        const fittedAnnotations = fitFrames(
          strippedAnnotations,
          framePoints(nextPositions, strippedAnnotations, nextJunctions),
        );
        const annotationsChanged =
          textIds.length > 0 ||
          JSON.stringify(fittedAnnotations) !== JSON.stringify(beforeVisual.annotations);
        if (annotationsChanged) {
          latest = await nodeGraphApi.applyVisualEdit(
            beforeVisual,
            { annotations: fittedAnnotations },
            wsId,
          );
        }
        if (latest) {
          setSnapshot(latest);
          setPositionOverrides({});
          setAnnotationDrafts({});
          setJunctionDrafts({});
          setError(null);
        }
        const afterVisual: NodeVisualState = {
          positions: nextPositions,
          annotations: fittedAnnotations,
          junctions: nextJunctions,
        };
        if (savedNodes.length > 0) {
          pushUndoEntry({
            kind: "remove-nodes",
            workspaceId: wsId,
            nodes: savedNodes,
            edges: savedEdges,
            beforeVisual,
            afterVisual,
          });
        } else {
          pushUndo(beforeVisual, afterVisual);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [captureVisualSnapshot, pushUndo, pushUndoEntry, selectedWorkspaceId, snapshot],
  );

  const handleUndo = useCallback(() => {
    const prev = undoStackRef.current;
    if (prev.length === 0) return;
    const entry = prev[prev.length - 1]!;
    setUndoStack(prev.slice(0, -1));

    if (entry.kind === "visual") {
      setRedoStack((r) => [...r.slice(-29), entry]);
      void nodeGraphApi
        .applyVisualEdit(entry.after, entry.before, selectedWorkspaceId)
        .then((next) => {
          setSnapshot(next);
          setPositionOverrides({});
          setAnnotationDrafts({});
          setJunctionDrafts({});
        })
        .catch((err) => setError(err instanceof Error ? err.message : String(err)));
      return;
    }

    // Restore removed session node(s), their positions, edges, and frame memberships.
    setRedoStack((r) => [...r.slice(-29), entry]);
    void (async () => {
      try {
        const wsId = entry.workspaceId ?? selectedWorkspaceId;
        let latest: NodeGraphSnapshot | null = null;
        for (const node of entry.nodes) {
          latest = await nodeGraphApi.addNode(node.nodeId, {
            workspaceId: wsId,
            ...(node.x !== null ? { x: node.x } : {}),
            ...(node.y !== null ? { y: node.y } : {}),
          });
        }
        for (const edge of entry.edges) {
          try {
            latest = await nodeGraphApi.connectEdge(edge.owner, edge.child, wsId);
          } catch {
            // Skip edge if peer node is no longer present.
          }
        }
        latest = await nodeGraphApi.applyVisualEdit(entry.afterVisual, entry.beforeVisual, wsId);
        if (latest) {
          setSnapshot(latest);
          setPositionOverrides({});
          setAnnotationDrafts({});
          setJunctionDrafts({});
          setError(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [selectedWorkspaceId]);

  const handleRedo = useCallback(() => {
    const prev = redoStackRef.current;
    if (prev.length === 0) return;
    const entry = prev[prev.length - 1]!;
    setRedoStack(prev.slice(0, -1));

    if (entry.kind === "visual") {
      setUndoStack((u) => [...u.slice(-29), entry]);
      void nodeGraphApi
        .applyVisualEdit(entry.before, entry.after, selectedWorkspaceId)
        .then((next) => {
          setSnapshot(next);
          setPositionOverrides({});
          setAnnotationDrafts({});
          setJunctionDrafts({});
        })
        .catch((err) => setError(err instanceof Error ? err.message : String(err)));
      return;
    }

    setUndoStack((u) => [...u.slice(-29), entry]);
    void (async () => {
      try {
        const wsId = entry.workspaceId ?? selectedWorkspaceId;
        const ids = entry.nodes.map((n) => n.nodeId);
        let latest = await nodeGraphApi.removeNodes(ids, wsId);
        latest = await nodeGraphApi.applyVisualEdit(entry.beforeVisual, entry.afterVisual, wsId);
        setSnapshot(latest);
        setPositionOverrides({});
        setAnnotationDrafts({});
        setJunctionDrafts({});
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [selectedWorkspaceId]);

  // Fit all content into viewport
  const fitView = useCallback(() => {
    if (!snapshot || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const node of snapshot.nodes) {
      const p = positionsRef.current[node.nodeId];
      if (!p) continue;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + CARD_W);
      maxY = Math.max(maxY, p.y + CARD_H);
    }
    for (const ann of annotationsRef.current) {
      minX = Math.min(minX, ann.x);
      minY = Math.min(minY, ann.y);
      maxX = Math.max(maxX, ann.x + ann.width);
      maxY = Math.max(maxY, ann.y + ann.height);
    }
    for (const j of junctionsRef.current) {
      minX = Math.min(minX, j.x - 16);
      minY = Math.min(minY, j.y - 16);
      maxX = Math.max(maxX, j.x + 16);
      maxY = Math.max(maxY, j.y + 16);
    }
    if (!Number.isFinite(minX)) {
      setViewport({ x: 80, y: 80, scale: 1 });
      return;
    }

    const pad = 64;
    const contentW = Math.max(200, maxX - minX);
    const contentH = Math.max(150, maxY - minY);
    const scale = Math.max(
      0.2,
      Math.min(
        1.15,
        Math.min((rect.width - pad * 2) / contentW, (rect.height - pad * 2) / contentH),
      ),
    );
    const x = (rect.width - contentW * scale) / 2 - minX * scale;
    const y = (rect.height - contentH * scale) / 2 - minY * scale;
    setViewport({ x, y, scale });
  }, [setViewport, snapshot]);

  // Restore saved pan/zoom per workspace; only auto-fit if no saved view exists yet.
  useLayoutEffect(() => {
    const wsId = snapshot?.workspaceId;
    if (!wsId || initializedWorkspaceRef.current === wsId) return;
    initializedWorkspaceRef.current = wsId;
    const saved = readSavedViewport(wsId);
    if (saved) {
      setViewport(saved);
      return;
    }
    const timer = window.setTimeout(() => fitView(), 30);
    return () => window.clearTimeout(timer);
  }, [fitView, setViewport, snapshot]);

  // Persist pan/zoom continuously so closing & reopening Nodes (esp. on mobile) restores the exact view.
  useEffect(() => {
    const wsId = snapshot?.workspaceId;
    if (!wsId || initializedWorkspaceRef.current !== wsId) return;
    lastViewportByWorkspace.set(wsId, viewportRef.current);
    const timer = window.setTimeout(() => {
      writeSavedViewport(wsId, viewportRef.current);
    }, 100);
    return () => window.clearTimeout(timer);
  }, [snapshot?.workspaceId, viewport]);

  // Flush the latest viewport on unmount so quick closes never drop the last pan/zoom.
  useEffect(() => {
    return () => {
      const wsId = initializedWorkspaceRef.current;
      if (wsId) writeSavedViewport(wsId, viewportRef.current);
    };
  }, []);

  const loadPrunePreview = useCallback(
    async (scope: PruneScope, wsId?: string | null) => {
      setPruneLoading(true);
      try {
        const preview = await nodeGraphApi.previewPruneSettled({
          scope,
          workspaceId: wsId ?? selectedWorkspaceId,
        });
        setPrunePreview(preview);
        setPruneSelectedIds(new Set(preview.candidates.map((c) => c.threadId)));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setPruneLoading(false);
      }
    },
    [selectedWorkspaceId],
  );

  const openPruneDialog = useCallback(() => {
    setPruneOpen(true);
    setAddPanelOpen(false);
    setContextMenu(null);
    setGridMenuOpen(false);
    void loadPrunePreview(pruneScope, selectedWorkspaceId);
  }, [loadPrunePreview, pruneScope, selectedWorkspaceId]);

  const loadArchivePreview = useCallback(
    async (scope: OffGraphArchiveScope, wsId?: string | null) => {
      setArchiveLoading(true);
      try {
        const preview = await nodeGraphApi.previewArchiveOffGraph({
          scope,
          workspaceId: wsId ?? selectedWorkspaceId,
        });
        setArchivePreview(preview);
        setArchiveSelectedIds(new Set(preview.candidates.map((candidate) => candidate.threadId)));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setArchiveLoading(false);
      }
    },
    [selectedWorkspaceId],
  );

  const openArchiveDialog = useCallback(() => {
    setArchiveOpen(true);
    setAddPanelOpen(false);
    setContextMenu(null);
    setGridMenuOpen(false);
    void loadArchivePreview(archiveScope, selectedWorkspaceId);
  }, [archiveScope, loadArchivePreview, selectedWorkspaceId]);

  const handleRunArchive = async () => {
    const ids = [...archiveSelectedIds];
    if (ids.length === 0) return;
    setArchiveBusy(true);
    try {
      const res = await nodeGraphApi.archiveOffGraph({ threadIds: ids });
      const summaryParts = [
        `Archived ${res.archivedThreads.length} off-graph session${res.archivedThreads.length === 1 ? "" : "s"}`,
      ];
      if (res.skippedThreads.length > 0) {
        summaryParts.push(`skipped ${res.skippedThreads.length}`);
      }
      setStatusNotice(summaryParts.join(" · "));
      window.setTimeout(() => setStatusNotice(null), 6000);
      if (res.errors.length > 0) {
        setError(res.errors.slice(0, 3).join("; "));
      }
      await loadArchivePreview(archiveScope, selectedWorkspaceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleRunPrune = async () => {
    const ids = [...pruneSelectedIds];
    if (ids.length === 0) return;
    setPruneBusy(true);
    try {
      const res = await nodeGraphApi.pruneSettled({
        threadIds: ids,
        deleteProviderHistory: pruneDeleteProviderHistory,
        workspaceId: selectedWorkspaceId,
      });
      setSnapshot(res.snapshot);
      const summaryParts = [
        `Pruned ${res.deletedThreads.length} settled session${res.deletedThreads.length === 1 ? "" : "s"}`,
      ];
      if (pruneDeleteProviderHistory) {
        summaryParts.push(
          `cleaned ${res.providerFilesDeleted} provider file${res.providerFilesDeleted === 1 ? "" : "s"} & ${res.providerDbRowsDeleted} DB row${res.providerDbRowsDeleted === 1 ? "" : "s"}`,
        );
      }
      if (res.skippedThreads.length > 0) {
        summaryParts.push(`skipped ${res.skippedThreads.length}`);
      }
      setStatusNotice(summaryParts.join(" · "));
      window.setTimeout(() => setStatusNotice(null), 6000);
      if (res.errors.length > 0) {
        setError(res.errors.slice(0, 3).join("; "));
      }
      await loadPrunePreview(pruneScope, selectedWorkspaceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPruneBusy(false);
    }
  };

  // Keyboard shortcuts: Delete removes selected/hovered node, Escape closes modals/canvas, Ctrl+Z / Ctrl+Shift+Z undo/redo
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[data-graph-ui][open]")) return;
      const target = event.target as HTMLElement | null;
      const isInput = Boolean(
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable),
      );
      if (!isInput && (event.ctrlKey || event.metaKey)) {
        const k = event.key.toLowerCase();
        if (k === "z" || k === "y") {
          event.preventDefault();
          if (k === "y" || event.shiftKey) handleRedo();
          else handleUndo();
          return;
        }
      }
      if (
        !isInput &&
        !editingAnnotation &&
        !selectedLegacyNode &&
        !pruneOpen &&
        !newSessionPlacement &&
        !renamingSession &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key.toLowerCase() === "a"
      ) {
        event.preventDefault();
        const rect = canvasRef.current?.getBoundingClientRect();
        if (rect) {
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          setContextMenu(null);
          setGridMenuOpen(false);
          setCanvasAddQuery("");
          setCanvasAddMenu({
            x: Math.max(12, Math.min(rect.width - 276, rect.width / 2 - 132)),
            y: Math.max(12, Math.min(rect.height - 340, rect.height / 2 - 120)),
            point: toGraph(cx, cy),
          });
        }
        return;
      }
      if (
        !isInput &&
        !editingAnnotation &&
        !selectedLegacyNode &&
        !pruneOpen &&
        !newSessionPlacement &&
        !renamingSession &&
        !addPanelOpen &&
        !canvasAddMenu &&
        event.key === "F2" &&
        selectedNodes.length === 1
      ) {
        const targetId = selectedNodes[0]!;
        const liveShell = shellById.get(targetId);
        const legacy = snapshot?.legacyMeta[targetId];
        const envId = liveShell?.environmentId ?? defaultEnvironmentId;
        const tid = liveShell?.id ?? (legacy?.threadId as ThreadId | undefined);
        if (envId && tid) {
          event.preventDefault();
          const currentTitle = liveShell?.title ?? legacy?.title ?? "";
          setRenameDraft(currentTitle);
          setRenameError(null);
          setRenamingSession({ environmentId: envId, threadId: tid, initialTitle: currentTitle });
          return;
        }
      }
      if (
        !isInput &&
        !editingAnnotation &&
        !selectedLegacyNode &&
        !pruneOpen &&
        !newSessionPlacement &&
        !renamingSession &&
        !addPanelOpen &&
        !canvasAddMenu &&
        (event.key === "Delete" || event.key === "Backspace")
      ) {
        const removeNodeIds =
          selectedNodes.length > 0
            ? [...selectedNodes]
            : contextMenu?.nodeId
              ? [contextMenu.nodeId]
              : event.key === "Delete" && hoveredNodeIdRef.current
                ? [hoveredNodeIdRef.current]
                : [];
        const removeJunctionIds = [...selectedJunctions];
        const removeTextIds = [...selectedTexts];

        if (removeNodeIds.length > 0 || removeJunctionIds.length > 0 || removeTextIds.length > 0) {
          event.preventDefault();
          setContextMenu(null);
          setSelectedNodes([]);
          setSelectedJunctions([]);
          setSelectedTexts([]);
          if (hoveredNodeIdRef.current && removeNodeIds.includes(hoveredNodeIdRef.current)) {
            hoveredNodeIdRef.current = null;
          }
          void removeNodesWithUndo(removeNodeIds, {
            junctionIds: removeJunctionIds,
            textIds: removeTextIds,
          });
          return;
        }
        if (selectedAnnotation) {
          event.preventDefault();
          void handleDeleteAnnotation(selectedAnnotation);
          return;
        }
      }
      if (event.key !== "Escape") return;
      if (renamingSession) {
        if (!renameBusy) setRenamingSession(null);
        return;
      }
      if (newSessionPlacement) {
        setNewSessionPlacement(null);
        return;
      }
      if (pruneOpen) {
        setPruneOpen(false);
        return;
      }
      if (editingAnnotation) {
        setEditingAnnotation(null);
        return;
      }
      if (selectedLegacyNode) {
        setSelectedLegacyNode(null);
        return;
      }
      if (goalPanelShown) {
        closeGoalPanel();
        return;
      }
      if (attentionOpen) {
        setAttentionOpen(false);
        return;
      }
      if (canvasAddMenu) {
        setCanvasAddMenu(null);
        return;
      }
      if (gridMenuOpen) {
        setGridMenuOpen(false);
        return;
      }
      if (addPanelOpen) {
        setAddPanelOpen(false);
        return;
      }
      if (contextMenu) {
        setContextMenu(null);
        return;
      }
      if (selectedAnnotationId || selectedNodes.length > 0) {
        setSelectedAnnotationId(null);
        setSelectedNodes([]);
        setSelectedTexts([]);
        setSelectedJunctions([]);
        return;
      }
      closeModal();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    addPanelOpen,
    attentionOpen,
    closeGoalPanel,
    goalPanelShown,
    canvasAddMenu,
    captureVisualSnapshot,
    closeModal,
    commitVisual,
    contextMenu,
    editingAnnotation,
    gridMenuOpen,
    handleRedo,
    handleUndo,
    newSessionPlacement,
    pruneOpen,
    renameBusy,
    renamingSession,
    defaultEnvironmentId,
    shellById,
    snapshot,
    selectedAnnotation,
    selectedAnnotationId,
    selectedJunctions,
    selectedLegacyNode,
    selectedNodes,
    selectedTexts,
    selectedWorkspaceId,
    removeNodesWithUndo,
    setSnapshot,
    toGraph,
  ]);

  // Port lookup helpers for wire dragging & input-end rewiring/detaching
  const portPoint = useCallback((id: string, direction: "input" | "output"): GraphPoint | null => {
    const j = junctionsRef.current.find((item) => item.id === id);
    if (j) return { x: j.x, y: j.y };
    const p = positionsRef.current[id];
    if (!p) return null;
    return direction === "input"
      ? { x: p.x + CARD_W / 2, y: p.y + NODE_INSET }
      : { x: p.x + CARD_W / 2, y: p.y + CARD_H - NODE_INSET };
  }, []);

  const nodeAtPoint = useCallback((point: GraphPoint): string | null => {
    const entries = Object.entries(positionsRef.current).reverse();
    for (const [id, p] of entries) {
      if (point.x >= p.x && point.x <= p.x + CARD_W && point.y >= p.y && point.y <= p.y + CARD_H) {
        return id;
      }
    }
    return null;
  }, []);

  const portAt = useCallback(
    (point: GraphPoint, direction: "input" | "output"): string | null => {
      const k = viewportRef.current.scale;
      const radius = Math.max(20, 14 / k);
      for (const [id] of Object.entries(positionsRef.current).reverse()) {
        const pp = portPoint(id, direction);
        if (pp && Math.hypot(point.x - pp.x, point.y - pp.y) <= radius) return id;
      }
      // Also accept dropping directly onto a node card body for connecting
      const card = nodeAtPoint(point);
      return card;
    },
    [nodeAtPoint, portPoint],
  );

  // Move selection helper (nodes + texts + junctions -> atomic frame recalculation)
  const buildMovedSelection = (
    g: Extract<Gesture, { kind: "node" }>,
    moved: Record<string, GraphPoint>,
  ) => {
    const realPositions: Record<string, GraphPoint> = Object.fromEntries(
      Object.entries(moved).filter(
        ([id]) => !id.startsWith("junction:") && !id.startsWith("text:"),
      ),
    );
    const updatedAnnotations = g.frames.map((a) =>
      a.kind === "text" && moved[`text:${a.id}`] ? { ...a, ...moved[`text:${a.id}`] } : a,
    );
    const updatedJunctions = g.junctions.map((j) =>
      moved[`junction:${j.id}`] ? { ...j, ...moved[`junction:${j.id}`] } : j,
    );
    const allPoints = framePoints(
      { ...g.positions, ...realPositions },
      updatedAnnotations,
      updatedJunctions,
    );
    const ids = Object.keys(moved);
    const fittedAnnotations =
      ids.length > 1
        ? placeSelectionInFrames(updatedAnnotations, ids, allPoints, g.id)
        : placeInFrame(updatedAnnotations, g.id, allPoints);
    return {
      positions: realPositions,
      annotations: fittedAnnotations,
      junctions: updatedJunctions,
    };
  };

  // Unified canvas pointer gesture handlers (exact legacy NodeGraphView behavior)
  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (!event.currentTarget.contains(target)) return;
    lastPointerTypeRef.current = event.pointerType || "mouse";
    if (
      target.closest("[data-graph-ui]") ||
      (event.button === 0 && target.closest("[data-goal-folder]"))
    ) {
      lastCanvasTouchTapRef.current = null;
      return;
    }
    if (event.button !== 0 && event.button !== 1) return;

    gestureBeforeRef.current = captureVisualSnapshot();
    const hadOpenOverlay = Boolean(contextMenu || canvasAddMenu || gridMenuOpen);
    setContextMenu(null);
    setCanvasAddMenu(null);
    setGridMenuOpen(false);
    const goalDotId = target.closest("[data-goal-dot]")?.getAttribute("data-goal-dot") ?? null;
    // An unfinished form stays open; reading a goal ends with a click beside it.
    if (
      !goalDotId &&
      goalPanelShown &&
      !document.querySelector("[data-goal-panel] :is(form, textarea)")
    )
      closeGoalPanel();
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    // 2-finger pinch zoom on touch
    if (pointersRef.current.size >= 2) {
      lastCanvasTouchTapRef.current = null;
      cancelTouchHold();
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) {
        const prev = gestureRef.current;
        if (prev && prev.kind !== "pan" && prev.kind !== "pinch") {
          setPositionOverrides({});
          setAnnotationDrafts({});
          setJunctionDrafts({});
          setSelectionRect(null);
          setLinkPreview(null);
          setGoalDrag(null);
        }
        const rect = canvasRef.current?.getBoundingClientRect();
        gestureRef.current = {
          kind: "pinch",
          distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          rectLeft: rect?.left ?? 0,
          rectTop: rect?.top ?? 0,
          view: viewportRef.current,
        };
      }
      return;
    }

    // Middle-click anywhere (even on nodes/frames/junctions) pans the canvas!
    if (event.button === 1) {
      event.preventDefault();
      gestureRef.current = {
        kind: "pan",
        pointer: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        view: viewportRef.current,
        moved: false,
      };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }

    const goalDot = goalDotId ? goalDots.find((d) => d.goal.id === goalDotId) : undefined;
    if (goalDot) {
      event.preventDefault();
      lastCanvasTouchTapRef.current = null;
      gestureRef.current = {
        kind: "goal-dot",
        pointer: event.pointerId,
        goalId: goalDot.goal.id,
        x: event.clientX,
        y: event.clientY,
        origin: { x: goalDot.x, y: goalDot.y },
        drag: null,
      };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }

    // Detect what was clicked using legacy data-* attributes
    const annotationEl = target.closest("[data-annotation-move], [data-annotation-resize]");
    const annotationId =
      annotationEl?.getAttribute("data-annotation-move") ??
      annotationEl?.getAttribute("data-annotation-resize") ??
      null;
    const annotation = annotationId
      ? (annotationsRef.current.find((a) => a.id === annotationId) ?? null)
      : null;

    if (!annotation) {
      setSelectedAnnotationId(
        target.closest("[data-annotation-select]")?.getAttribute("data-annotation-select") ?? null,
      );
    }

    const inputHandle =
      target.closest("[data-input-handle]")?.getAttribute("data-input-handle") ?? null;
    const linkHandle =
      target.closest("[data-link-handle]")?.getAttribute("data-link-handle") ?? null;
    const nodeId = target.closest("[data-node-id]")?.getAttribute("data-node-id") ?? null;
    const dotId = target.closest("[data-junction-id]")?.getAttribute("data-junction-id") ?? null;

    const dotGroup = Boolean(dotId && boxSelectionRef.current && selectedJunctions.includes(dotId));
    const textGroup = Boolean(
      annotation?.kind === "text" &&
      !annotationEl?.hasAttribute("data-annotation-resize") &&
      boxSelectionRef.current &&
      selectedTexts.includes(annotation.id),
    );

    if (
      (annotation && !textGroup) ||
      linkHandle ||
      inputHandle ||
      (!dotGroup && !textGroup && (!nodeId || !selectedNodes.includes(nodeId)))
    ) {
      boxSelectionRef.current = false;
    }

    if (!boxSelectionRef.current && (annotation || nodeId || dotId)) {
      setSelectedTexts(annotation?.kind === "text" ? [annotation.id] : []);
    }
    if (!annotation && !nodeId && !dotId && !(event.shiftKey || event.ctrlKey || event.metaKey)) {
      setSelectedTexts([]);
      setSelectedJunctions([]);
    }
    if (
      !nodeId &&
      !dotGroup &&
      !textGroup &&
      (annotation ||
        dotId ||
        linkHandle ||
        inputHandle ||
        event.pointerType === "touch" ||
        !(event.shiftKey || event.ctrlKey || event.metaKey))
    ) {
      setSelectedNodes([]);
    }

    const groupDots = boxSelectionRef.current ? selectedJunctions : [];
    const textOrigins: Record<string, GraphPoint> = Object.fromEntries(
      annotationsRef.current
        .filter((a) => boxSelectionRef.current && a.kind === "text" && selectedTexts.includes(a.id))
        .map((a) => [`text:${a.id}`, { x: a.x, y: a.y }]),
    );
    const dotOrigins: Record<string, GraphPoint> = Object.fromEntries(
      junctionsRef.current
        .filter((j) => groupDots.includes(j.id))
        .map((j) => [`junction:${j.id}`, { x: j.x, y: j.y }]),
    );

    const wire = inputHandle ? edgesRef.current.find((e) => e.child === inputHandle) : undefined;
    if (inputHandle && wire) {
      gestureRef.current = {
        kind: "input",
        pointer: event.pointerId,
        child: inputHandle,
        edge: wire,
        x: event.clientX,
        y: event.clientY,
        moved: false,
      };
    } else if (linkHandle) {
      gestureRef.current = { kind: "link", pointer: event.pointerId, from: linkHandle };
      setLinkPreview({
        fixed: linkHandle,
        to: toGraph(event.clientX, event.clientY),
        target: null,
      });
    } else if (dotId) {
      const dot = junctionsRef.current.find((j) => j.id === dotId);
      if (dot) {
        if (!dotGroup) setSelectedJunctions([dotId]);
        if (dotGroup) {
          gestureRef.current = {
            kind: "node",
            pointer: event.pointerId,
            id: `junction:${dotId}`,
            x: event.clientX,
            y: event.clientY,
            origin: { x: dot.x, y: dot.y },
            last: { x: dot.x, y: dot.y },
            moved: false,
            frames: snapshot?.annotations ?? [],
            junctions: snapshot?.junctions ?? [],
            positions: { ...positionsRef.current },
            origins: {
              ...Object.fromEntries(
                selectedNodes
                  .filter((id) => positionsRef.current[id])
                  .map((id) => [id, positionsRef.current[id]!]),
              ),
              ...dotOrigins,
              ...textOrigins,
            },
            junctionIds: groupDots,
          };
        } else {
          gestureRef.current = {
            kind: "junction-move",
            pointer: event.pointerId,
            id: dotId,
            x: event.clientX,
            y: event.clientY,
            origin: { x: dot.x, y: dot.y },
            last: { x: dot.x, y: dot.y },
            moved: false,
            frames: snapshot?.annotations ?? [],
            junctions: snapshot?.junctions ?? [],
          };
        }
      }
    } else if (annotation && textGroup) {
      gestureRef.current = {
        kind: "node",
        pointer: event.pointerId,
        id: `text:${annotation.id}`,
        x: event.clientX,
        y: event.clientY,
        origin: { x: annotation.x, y: annotation.y },
        last: { x: annotation.x, y: annotation.y },
        moved: false,
        frames: snapshot?.annotations ?? [],
        junctions: snapshot?.junctions ?? [],
        positions: { ...positionsRef.current },
        origins: {
          ...Object.fromEntries(
            selectedNodes
              .filter((id) => positionsRef.current[id])
              .map((id) => [id, positionsRef.current[id]!]),
          ),
          ...dotOrigins,
          ...textOrigins,
        },
        junctionIds: groupDots,
      };
    } else if (annotation) {
      setSelectedAnnotationId(annotation.id);
      const allPts = framePoints(
        positionsRef.current,
        annotationsRef.current,
        junctionsRef.current,
      );
      const memberPositions: Record<string, GraphPoint> = Object.fromEntries(
        frameMemberIds(annotation, annotationsRef.current).flatMap((id) =>
          allPts[id] ? [[id, { x: allPts[id]!.x, y: allPts[id]!.y }]] : [],
        ),
      );
      gestureRef.current = {
        kind: "annotation",
        editLabel: Boolean(target.closest("[data-annotation-label]")),
        pointer: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        origin: annotation,
        last: annotation,
        moved: false,
        resize: Boolean(annotationEl?.hasAttribute("data-annotation-resize")),
        members: memberPositions,
        frames: snapshot?.annotations ?? [],
        junctions: snapshot?.junctions ?? [],
      };
    } else if (nodeId && positionsRef.current[nodeId]) {
      const movingIds = selectedNodes.includes(nodeId) ? selectedNodes : [nodeId];
      if (!selectedNodes.includes(nodeId)) setSelectedNodes([nodeId]);
      gestureRef.current = {
        kind: "node",
        pointer: event.pointerId,
        id: nodeId,
        x: event.clientX,
        y: event.clientY,
        origin: positionsRef.current[nodeId]!,
        last: positionsRef.current[nodeId]!,
        moved: false,
        frames: snapshot?.annotations ?? [],
        junctions: snapshot?.junctions ?? [],
        positions: { ...positionsRef.current },
        origins: {
          ...Object.fromEntries(
            movingIds
              .filter((id) => positionsRef.current[id])
              .map((id) => [id, positionsRef.current[id]!]),
          ),
          ...dotOrigins,
          ...textOrigins,
        },
        junctionIds: groupDots,
      };
      if (event.pointerType === "touch") {
        const ptr = event.pointerId;
        const cx = event.clientX;
        const cy = event.clientY;
        const heldNodeId = nodeId;
        cancelTouchHold();
        touchHoldTimerRef.current = setTimeout(() => {
          touchHoldTimerRef.current = null;
          const cur = gestureRef.current;
          if (
            cur?.kind !== "node" ||
            cur.pointer !== ptr ||
            cur.moved ||
            pointersRef.current.size !== 1
          ) {
            return;
          }
          gestureRef.current = null;
          openNodeContextMenu(heldNodeId, cx, cy);
        }, 480);
      }
    } else {
      // Empty canvas (including frame interior!): mouse left-drag box selects, touch 1-finger pans (hold to box-select)!
      const isMouse = !event.pointerType || event.pointerType === "mouse";
      if (isMouse) {
        gestureRef.current = {
          kind: "box",
          pointer: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          origin: toGraph(event.clientX, event.clientY),
          before: selectedNodes,
          beforeDots: selectedJunctions,
          beforeTexts: selectedTexts,
          mode: event.ctrlKey || event.metaKey ? "subtract" : event.shiftKey ? "add" : "replace",
          moved: false,
        };
      } else {
        const ptr = event.pointerId;
        const cx = event.clientX;
        const cy = event.clientY;
        const prevSelectedNodes = selectedNodes;
        const prevSelectedDots = selectedJunctions;
        const prevSelectedTexts = selectedTexts;
        const canTouchDoubleTap =
          event.pointerType === "touch" &&
          !hadOpenOverlay &&
          !target.closest(
            "[data-graph-ui], [data-node-id], [data-junction-id], [data-annotation-move], [data-annotation-resize], [data-annotation-label], button, input, select, textarea",
          );
        gestureRef.current = {
          kind: "pan",
          pointer: ptr,
          x: cx,
          y: cy,
          view: viewportRef.current,
          moved: false,
          ...(canTouchDoubleTap ? { touchTap: { downTime: performance.now(), maxMove: 0 } } : {}),
        };
        cancelTouchHold();
        touchHoldTimerRef.current = setTimeout(() => {
          touchHoldTimerRef.current = null;
          const cur = gestureRef.current;
          if (
            cur?.kind !== "pan" ||
            cur.pointer !== ptr ||
            cur.moved ||
            pointersRef.current.size !== 1
          ) {
            return;
          }
          lastCanvasTouchTapRef.current = null;
          const origin = toGraph(cx, cy);
          gestureRef.current = {
            kind: "box",
            pointer: ptr,
            x: cx,
            y: cy,
            origin,
            before: prevSelectedNodes,
            beforeDots: prevSelectedDots,
            beforeTexts: prevSelectedTexts,
            mode: "replace",
            moved: false,
          };
          setSelectionRect({ x: origin.x, y: origin.y, width: 0, height: 0 });
        }, 500);
      }
    }

    if (gestureRef.current?.kind !== "pan" || !gestureRef.current.touchTap) {
      lastCanvasTouchTapRef.current = null;
    }

    if (event.pointerType !== "touch") {
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
  };

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    const g = gestureRef.current;
    if (!g) return;

    if (g.kind === "pinch") {
      const [a, b] = [...pointersRef.current.values()];
      if (!a || !b) return;
      const nextScale = clampZoom((g.view.scale * Math.hypot(a.x - b.x, a.y - b.y)) / g.distance);
      const midX = (a.x + b.x) / 2 - g.rectLeft;
      const midY = (a.y + b.y) / 2 - g.rectTop;
      const startX = g.mid.x - g.rectLeft;
      const startY = g.mid.y - g.rectTop;
      scheduleViewportDom(
        {
          scale: nextScale,
          x: midX - ((startX - g.view.x) * nextScale) / g.view.scale,
          y: midY - ((startY - g.view.y) * nextScale) / g.view.scale,
        },
        true,
      );
      return;
    }

    if (g.pointer !== event.pointerId) return;

    if (
      (g.kind === "pan" || g.kind === "node") &&
      Math.hypot(event.clientX - g.x, event.clientY - g.y) >= 6
    ) {
      cancelTouchHold();
    }

    if (g.kind === "pan") {
      const dist = Math.hypot(event.clientX - g.x, event.clientY - g.y);
      if (g.touchTap && dist > g.touchTap.maxMove) g.touchTap.maxMove = dist;
      if (!g.moved && dist >= 4) g.moved = true;
      scheduleViewportDom(
        {
          ...g.view,
          x: g.view.x + event.clientX - g.x,
          y: g.view.y + event.clientY - g.y,
        },
        false,
      );
      return;
    }

    if (g.kind === "box") {
      if (!g.moved && Math.hypot(event.clientX - g.x, event.clientY - g.y) < 5) return;
      if (!g.moved) setSelectedAnnotationId(null);
      g.moved = true;
      const end = toGraph(event.clientX, event.clientY);
      const rect: SelectionRect = {
        x: Math.min(g.origin.x, end.x),
        y: Math.min(g.origin.y, end.y),
        width: Math.abs(end.x - g.origin.x),
        height: Math.abs(end.y - g.origin.y),
      };
      setSelectionRect(rect);

      const hits = Object.keys(positionsRef.current).filter((id) => {
        const p = positionsRef.current[id]!;
        return (
          p.x <= rect.x + rect.width &&
          p.x + CARD_W >= rect.x &&
          p.y <= rect.y + rect.height &&
          p.y + CARD_H >= rect.y
        );
      });
      const texts = annotationsRef.current
        .filter(
          (a) =>
            a.kind === "text" &&
            a.x <= rect.x + rect.width &&
            a.x + a.width >= rect.x &&
            a.y <= rect.y + rect.height &&
            a.y + a.height >= rect.y,
        )
        .map((a) => a.id);
      const dots = junctionsRef.current
        .filter(
          (j) =>
            j.x + 8 >= rect.x &&
            j.x - 8 <= rect.x + rect.width &&
            j.y + 8 >= rect.y &&
            j.y - 8 <= rect.y + rect.height,
        )
        .map((j) => j.id);

      boxSelectionRef.current = true;
      setSelectedNodes(
        g.mode === "replace"
          ? hits
          : g.mode === "add"
            ? [...new Set([...g.before, ...hits])]
            : g.before.filter((id) => !hits.includes(id)),
      );
      setSelectedTexts(
        g.mode === "replace"
          ? texts
          : g.mode === "add"
            ? [...new Set([...g.beforeTexts, ...texts])]
            : g.beforeTexts.filter((id) => !texts.includes(id)),
      );
      setSelectedJunctions(
        g.mode === "replace"
          ? dots
          : g.mode === "add"
            ? [...new Set([...g.beforeDots, ...dots])]
            : g.beforeDots.filter((id) => !dots.includes(id)),
      );
      return;
    }

    if (g.kind === "goal-dot") {
      if (!g.drag && Math.hypot(event.clientX - g.x, event.clientY - g.y) < 6) return;
      const k = viewportRef.current.scale;
      const at = {
        x: g.origin.x + (event.clientX - g.x) / k,
        y: g.origin.y + (event.clientY - g.y) / k,
      };
      const other = goalDots.find(
        (d) => d.goal.id !== g.goalId && Math.hypot(d.x - at.x, d.y - at.y) <= Math.max(16, 18 / k),
      );
      const hit = other ? null : nodeAtPoint(at);
      const known = goalDots.find((d) => d.goal.id === g.goalId)?.sessions ?? [];
      g.drag = {
        goalId: g.goalId,
        ...at,
        over: other
          ? { kind: "goal", id: other.goal.id }
          : hit && hit !== managerNode && !known.includes(hit)
            ? { kind: "card", id: hit }
            : null,
      };
      setGoalDrag(g.drag);
      return;
    }

    if (g.kind === "link") {
      const to = toGraph(event.clientX, event.clientY);
      const hit = portAt(to, "input");
      setLinkPreview({
        fixed: g.from,
        to,
        target: hit && hit !== g.from ? hit : null,
      });
      return;
    }

    if (g.kind === "input") {
      if (!g.moved && Math.hypot(event.clientX - g.x, event.clientY - g.y) < 6) return;
      g.moved = true;
      const to = toGraph(event.clientX, event.clientY);
      const hit = portAt(to, "input");
      setLinkPreview({
        fixed: g.edge.owner,
        movingChild: g.child,
        to,
        target: hit && hit !== g.edge.owner ? hit : null,
      });
      return;
    }

    if (g.kind === "junction-move") {
      const dx = event.clientX - g.x;
      const dy = event.clientY - g.y;
      if (!g.moved && Math.hypot(dx, dy) < 6) return;
      const k = viewportRef.current.scale;
      const nextLast = snapPoint(
        { x: g.origin.x + dx / k, y: g.origin.y + dy / k },
        gridRef.current,
      );
      if (g.moved && nextLast.x === g.last.x && nextLast.y === g.last.y) return;
      g.moved = true;
      g.last = nextLast;
      setJunctionDrafts((old) => ({ ...old, [g.id]: g.last }));
      try {
        const nextJunctions = g.junctions.map((j) =>
          j.id === g.id ? { ...j, x: g.last.x, y: g.last.y } : j,
        );
        const fitted = placeInFrame(
          g.frames,
          `junction:${g.id}`,
          framePoints(positionsRef.current, g.frames, nextJunctions),
        );
        setAnnotationDrafts(Object.fromEntries(fitted.map((a) => [a.id, a])));
      } catch {
        // Report bounds error on drop.
      }
      return;
    }

    if (g.kind === "annotation") {
      const k = viewportRef.current.scale;
      const dx = (event.clientX - g.x) / k;
      const dy = (event.clientY - g.y) / k;
      if (!g.moved && Math.hypot(event.clientX - g.x, event.clientY - g.y) < 6) return;
      const snappedDelta = snapPoint({ x: dx, y: dy }, gridRef.current);
      const nextAnn: NodeAnnotation = g.resize
        ? {
            ...g.origin,
            width: Math.max(180, Math.min(8000, Math.round(g.origin.width + snappedDelta.x))),
            height: Math.max(100, Math.min(8000, Math.round(g.origin.height + snappedDelta.y))),
          }
        : {
            ...g.origin,
            x: g.origin.x + snappedDelta.x,
            y: g.origin.y + snappedDelta.y,
          };
      if (
        g.moved &&
        nextAnn.x === g.last.x &&
        nextAnn.y === g.last.y &&
        nextAnn.width === g.last.width &&
        nextAnn.height === g.last.height
      ) {
        return;
      }
      g.moved = true;
      g.last = nextAnn;
      setAnnotationDrafts((old) => ({ ...old, [g.origin.id]: g.last }));
      try {
        if (g.origin.kind === "frame" && !g.resize) {
          const visual = translateFrame(
            g.origin,
            g.frames,
            { ...positionsRef.current, ...g.members },
            g.junctions,
            { x: g.last.x - g.origin.x, y: g.last.y - g.origin.y },
            toGraph(event.clientX, event.clientY),
          );
          setPositionOverrides((old) => ({ ...old, ...visual.positions }));
          setAnnotationDrafts(Object.fromEntries(visual.annotations.map((a) => [a.id, a])));
          setJunctionDrafts(
            Object.fromEntries(visual.junctions.map((j) => [j.id, { x: j.x, y: j.y }])),
          );
        } else if (g.origin.kind === "text") {
          const changed = g.frames.map((a) => (a.id === g.last.id ? g.last : a));
          const fitted = placeInFrame(
            changed,
            `text:${g.last.id}`,
            framePoints(positionsRef.current, changed, g.junctions),
          );
          setAnnotationDrafts(Object.fromEntries(fitted.map((a) => [a.id, a])));
        }
      } catch {
        // Final drop reports bounds errors.
      }
      return;
    }

    // Node (or box-selected group) drag with live frame fitting!
    const dx = event.clientX - g.x;
    const dy = event.clientY - g.y;
    if (!g.moved && Math.hypot(dx, dy) < 6) return;
    const k = viewportRef.current.scale;
    const nextLast = snapPoint({ x: g.origin.x + dx / k, y: g.origin.y + dy / k }, gridRef.current);
    if (g.moved && nextLast.x === g.last.x && nextLast.y === g.last.y) return;
    g.moved = true;
    g.last = nextLast;
    const deltaX = nextLast.x - g.origin.x;
    const deltaY = nextLast.y - g.origin.y;
    const moved: Record<string, GraphPoint> = Object.fromEntries(
      Object.entries(g.origins).map(([id, p]) => [id, { x: p.x + deltaX, y: p.y + deltaY }]),
    );
    const realMoved = Object.fromEntries(
      Object.entries(moved).filter(
        ([id]) => !id.startsWith("junction:") && !id.startsWith("text:"),
      ),
    );
    setPositionOverrides((old) => ({ ...old, ...realMoved }));
    try {
      const visual = buildMovedSelection(g, moved);
      if (g.junctionIds.length > 0) {
        setJunctionDrafts(
          Object.fromEntries(
            visual.junctions
              .filter((j) => g.junctionIds.includes(j.id))
              .map((j) => [j.id, { x: j.x, y: j.y }]),
          ),
        );
      }
      setAnnotationDrafts(
        Object.fromEntries(
          visual.annotations.filter((a, i) => a !== g.frames[i]).map((a) => [a.id, a]),
        ),
      );
    } catch {
      // Final drop reports bounds errors.
    }
  };

  const handleCanvasPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    cancelTouchHold();
    pointersRef.current.delete(event.pointerId);
    const g = gestureRef.current;
    if (event.pointerType !== "touch" && event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!g) return;
    if (g.kind === "pinch") {
      if (pointersRef.current.size < 2) {
        gestureRef.current = null;
        setViewport(viewportRef.current);
      }
      return;
    }
    if (g.pointer !== event.pointerId) return;
    gestureRef.current = null;
    const cancelled = event.type === "pointercancel";

    if (g.kind === "box") {
      setSelectionRect(null);
      if (cancelled) {
        setSelectedNodes([...g.before]);
        setSelectedJunctions([...g.beforeDots]);
        setSelectedTexts([...g.beforeTexts]);
      }
      return;
    }

    if (g.kind === "pan") {
      if (g.moved) setViewport(viewportRef.current);
      if (g.touchTap) {
        if (cancelled || pointersRef.current.size > 0) {
          lastCanvasTouchTapRef.current = null;
        } else {
          const result = resolveTouchDoubleTap(lastCanvasTouchTapRef.current, {
            x: event.clientX,
            y: event.clientY,
            downTime: g.touchTap.downTime,
            upTime: performance.now(),
            maxMove: g.touchTap.maxMove,
          });
          lastCanvasTouchTapRef.current = result.next;
          if (result.triggered) {
            openCanvasAddMenu(event.clientX, event.clientY, { fromTouch: true });
          }
        }
      }
      return;
    }

    if (g.kind === "junction-move") {
      const clear = () => {
        setJunctionDrafts({});
        setAnnotationDrafts({});
      };
      if (g.moved && !cancelled) {
        const before = gestureBeforeRef.current!;
        const nextJunctions = g.junctions.map((j) =>
          j.id === g.id ? { ...j, x: g.last.x, y: g.last.y } : j,
        );
        try {
          const fitted = placeInFrame(
            g.frames,
            `junction:${g.id}`,
            framePoints(positionsRef.current, g.frames, nextJunctions),
          );
          void commitVisual(before, {
            annotations: fitted,
            junctions: nextJunctions,
          }).finally(clear);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
          clear();
        }
      } else {
        clear();
      }
      return;
    }

    if (g.kind === "annotation") {
      const clear = () => {
        setAnnotationDrafts({});
        setJunctionDrafts({});
        setPositionOverrides((old) =>
          Object.fromEntries(Object.entries(old).filter(([id]) => !(id in g.members))),
        );
      };
      if (g.moved && !cancelled) {
        const before = gestureBeforeRef.current!;
        try {
          if (g.origin.kind === "frame" && !g.resize) {
            const visual = translateFrame(
              g.origin,
              g.frames,
              { ...positionsRef.current, ...g.members },
              g.junctions,
              { x: g.last.x - g.origin.x, y: g.last.y - g.origin.y },
              toGraph(event.clientX, event.clientY),
            );
            void commitVisual(before, visual).finally(clear);
          } else {
            const changed = g.frames.map((a) => (a.id === g.last.id ? g.last : a));
            const fitted =
              g.origin.kind === "text"
                ? placeInFrame(
                    changed,
                    `text:${g.last.id}`,
                    framePoints(positionsRef.current, changed, g.junctions),
                  )
                : fitFrames(changed, framePoints(positionsRef.current, changed, g.junctions));
            void commitVisual(before, { annotations: fitted }).finally(clear);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not fit frame");
          clear();
        }
      } else {
        clear();
        if (!cancelled && g.editLabel) {
          setEditingAnnotation({ before: g.origin, value: g.origin });
        }
      }
      return;
    }

    if (g.kind === "node") {
      const clear = () => {
        setAnnotationDrafts({});
        setJunctionDrafts({});
        setPositionOverrides((old) =>
          Object.fromEntries(Object.entries(old).filter(([id]) => !(id in g.origins))),
        );
      };
      if (cancelled) {
        clear();
        return;
      }
      if (g.moved) {
        if (g.last.x === g.origin.x && g.last.y === g.origin.y) {
          clear();
          return;
        }
        const deltaX = g.last.x - g.origin.x;
        const deltaY = g.last.y - g.origin.y;
        const moved: Record<string, GraphPoint> = Object.fromEntries(
          Object.entries(g.origins).map(([id, p]) => [id, { x: p.x + deltaX, y: p.y + deltaY }]),
        );
        const before = gestureBeforeRef.current!;
        try {
          const visual = buildMovedSelection(g, moved);
          void commitVisual(before, {
            positions: visual.positions,
            annotations: visual.annotations,
            ...(g.junctionIds.length > 0 ? { junctions: visual.junctions } : {}),
          }).finally(clear);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not fit frame");
          clear();
        }
        return;
      }

      // Click without moving -> select text or open chat thread!
      clear();
      if (g.id.startsWith("text:")) {
        setSelectedAnnotationId(g.id.slice(5));
        return;
      }
      if (g.id.startsWith("junction:")) return;
      if (event.shiftKey) return;
      const legacy = snapshot?.legacyMeta[g.id];
      const linkedId = legacy?.threadId ?? g.id;
      const liveShell = shellById.get(linkedId) ?? shellById.get(g.id);
      if (liveShell) {
        openThreadTarget(liveShell.environmentId, liveShell.id);
      } else if (legacy?.threadId && defaultEnvironmentId) {
        openThreadTarget(defaultEnvironmentId, legacy.threadId);
      } else if (legacy) {
        setSelectedLegacyNode(legacy);
      }
      return;
    }

    if (g.kind === "goal-dot") {
      const { drag } = g;
      if (cancelled || !drag) {
        setGoalDrag(null);
        if (!cancelled) toggleGoal(g.goalId);
        return;
      }
      if (drag.over?.kind === "card") {
        setGoalDrag(null);
        selectGoal(g.goalId);
        setGoalForm({
          goalId: g.goalId,
          session: threadOfNode(drag.over.id),
        });
        return;
      }
      const target = goals.find((goal) => goal.id === drag.over?.id);
      const anchor = goalDots.find((d) => d.goal.id === g.goalId)?.anchor;
      const from = anchor ? positionsRef.current[anchor] : undefined;
      const change = target
        ? { goalId: target.id, after: [...new Set([...target.after, g.goalId])] }
        : nodeAtPoint(drag) || !from
          ? null
          : {
              goalId: g.goalId,
              place: { dx: Math.round(drag.x - from.x), dy: Math.round(drag.y - from.y) },
            };
      if (!change) {
        setGoalDrag(null);
        return;
      }
      void goalAction({ action: "save_goal", ...change })
        .then(() => {
          if (target) selectGoal(target.id);
        })
        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
        .finally(() => setGoalDrag(null));
      return;
    }

    if (g.kind === "link") {
      setLinkPreview(null);
      if (cancelled) return;
      const at = toGraph(event.clientX, event.clientY);
      const target = portAt(at, "input");
      if (target && target !== g.from)
        setGoalForm({ goalId: null, session: threadOfNode(target), at });
      return;
    }

    if (g.kind === "input") {
      setLinkPreview(null);
      if (cancelled || !g.moved) return;
      const pt = toGraph(event.clientX, event.clientY);
      {
        // Picked up an existing wire's input end: drop on another node to rewire, or empty space to unlink!
        const hit = portAt(pt, "input");
        if (hit && hit !== g.edge.owner && hit !== g.child) {
          void nodeGraphApi
            .disconnectEdge(g.child, selectedWorkspaceId)
            .then(() => nodeGraphApi.connectEdge(g.edge.owner, hit, selectedWorkspaceId))
            .then((next) => setSnapshot(next))
            .catch((err) => setError(err instanceof Error ? err.message : String(err)));
        } else if (!hit) {
          void nodeGraphApi
            .disconnectEdge(g.child, selectedWorkspaceId)
            .then((next) => setSnapshot(next))
            .catch((err) => setError(err instanceof Error ? err.message : String(err)));
        }
      }
    }
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if ((event.target as Element | null)?.closest("[data-graph-ui]")) return;
    event.preventDefault();
    if (gestureRef.current?.kind === "box" || gestureRef.current?.kind === "node") return;
    const container = canvasRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const cx = event.clientX - rect.left;
    const cy = event.clientY - rect.top;
    const zoomFactor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015));
    const prev = viewportRef.current;
    const nextScale = clampZoom(prev.scale * zoomFactor);
    const worldX = (cx - prev.x) / prev.scale;
    const worldY = (cy - prev.y) / prev.scale;
    scheduleViewportDom(
      {
        scale: nextScale,
        x: cx - worldX * nextScale,
        y: cy - worldY * nextScale,
      },
      true,
    );
    if (wheelCommitTimerRef.current !== null) clearTimeout(wheelCommitTimerRef.current);
    wheelCommitTimerRef.current = setTimeout(() => {
      wheelCommitTimerRef.current = null;
      setViewport(viewportRef.current);
    }, 120);
  };

  const zoomTo = (next: (scale: number) => number) =>
    setViewport({ ...viewportRef.current, scale: next(viewportRef.current.scale) });

  const handleAdjustAnnotation = (nextAnn: NodeAnnotation) => {
    const beforeAnn = annotationsRef.current.find((a) => a.id === nextAnn.id);
    if (!beforeAnn) return;
    const before = captureVisualSnapshot();
    const members = beforeAnn.kind === "frame" ? frameMemberIds(beforeAnn, before.annotations) : [];
    try {
      if (
        members.length > 0 &&
        nextAnn.width === beforeAnn.width &&
        nextAnn.height === beforeAnn.height
      ) {
        const delta = snapPoint(
          { x: nextAnn.x - beforeAnn.x, y: nextAnn.y - beforeAnn.y },
          gridRef.current,
        );
        const visual = translateFrame(
          beforeAnn,
          before.annotations,
          framePoints(before.positions, before.annotations, before.junctions),
          before.junctions,
          delta,
        );
        void commitVisual(before, visual);
      } else {
        const snapped = snapPoint({ x: nextAnn.x, y: nextAnn.y }, gridRef.current);
        const updated = before.annotations.map((a) =>
          a.id === nextAnn.id ? { ...nextAnn, ...snapped } : a,
        );
        const fitted = fitFrames(updated, framePoints(before.positions, updated, before.junctions));
        void commitVisual(before, { annotations: fitted });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not adjust frame");
    }
  };

  // The map covers the page, so a list on a card opens inside the map to be above it.
  const [popups, setPopups] = useState<HTMLElement | null>(null);
  const nodeTitle = (nodeId: string) =>
    shellById.get(threadOfNode(nodeId))?.title ??
    snapshot?.legacyMeta[nodeId]?.title ??
    unloadedSession(goals, threadOfNode(nodeId))?.title ??
    "session";
  const goalTitle = (goalId: string) => goals.find((g) => g.id === goalId)?.title ?? "goal";
  const goalHint = goalDrag?.over
    ? {
        at: goalDrag,
        text:
          goalDrag.over.kind === "card"
            ? `Add ${nodeTitle(goalDrag.over.id)} to “${goalTitle(goalDrag.goalId)}”`
            : `Start “${goalTitle(goalDrag.over.id)}” after “${goalTitle(goalDrag.goalId)}”`,
      }
    : linkPreview?.target && !linkPreview.movingChild
      ? { at: linkPreview.to, text: `New goal for ${nodeTitle(linkPreview.target)}` }
      : null;

  const openNodeContextMenu = useCallback(
    (nodeId: string | null, clientX: number, clientY: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const cw = rect?.width ?? window.innerWidth;
      const ch = rect?.height ?? window.innerHeight;
      const menuW = 216;
      const menuH = 260;
      const rawX = clientX - (rect?.left ?? 0);
      const rawY = clientY - (rect?.top ?? 0);
      const x = Math.max(8, Math.min(rawX, cw - menuW - 8));
      const y = Math.max(8, Math.min(rawY, ch - menuH - 8));
      setContextMenu({ nodeId, x, y });
    },
    [],
  );

  const handleRemoveFromFrame = (memberId: string) => {
    const before = captureVisualSnapshot();
    try {
      const nextAnnotations = placeInFrame(
        before.annotations,
        memberId,
        framePoints(before.positions, before.annotations, before.junctions),
        true,
      );
      void commitVisual(before, { annotations: nextAnnotations }).then(() => {
        setContextMenu(null);
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove from frame");
    }
  };

  const handleRemoveManyFromFrames = (memberIds: readonly string[]) => {
    if (memberIds.length === 0) return;
    const before = captureVisualSnapshot();
    const removeSet = new Set(memberIds);
    try {
      const stripped = before.annotations.map((a) => {
        if (a.kind !== "frame" || !a.members?.length) return a;
        const remaining = a.members.filter((m) => !removeSet.has(m));
        return remaining.length === a.members.length ? a : { ...a, members: remaining };
      });
      const fitted = fitFrames(stripped, framePoints(before.positions, stripped, before.junctions));
      void commitVisual(before, { annotations: fitted }).then(() => {
        setContextMenu(null);
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove selection from frame");
    }
  };

  const handleSaveAnnotationEditor = async (
    value: NodeAnnotation,
    beforeAnn: NodeAnnotation | null,
  ) => {
    const before = captureVisualSnapshot();
    const base = before.annotations.filter((a) => a.id !== value.id);
    let nextList = [...base, value];
    try {
      nextList = placeInFrame(
        nextList,
        `${value.kind}:${value.id}`,
        framePoints(before.positions, nextList, before.junctions),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not fit frame");
      return;
    }
    const saved = await commitVisual(before, { annotations: nextList });
    if (saved) {
      setEditingAnnotation(null);
      setSelectedAnnotationId(value.id);
      if (!beforeAnn && value.kind === "frame") {
        setSelectedNodes([]);
        setSelectedTexts([]);
        setSelectedJunctions([]);
      }
    }
  };

  const handleDeleteAnnotation = async (ann: NodeAnnotation) => {
    const before = captureVisualSnapshot();
    const without = before.annotations
      .filter((a) => a.id !== ann.id)
      .map((a) =>
        a.kind === "frame" && a.members
          ? { ...a, members: a.members.filter((m) => m !== `${ann.kind}:${ann.id}`) }
          : a,
      );
    const fitted = fitFrames(without, framePoints(before.positions, without, before.junctions));
    const saved = await commitVisual(before, { annotations: fitted });
    if (saved) {
      setSelectedAnnotationId(null);
      setEditingAnnotation(null);
    }
  };

  const handleImportHapi = async () => {
    try {
      setStatusNotice("Migrating workspaces, chats & scratchlist from ~/.hapi/hapi.db…");
      const res = await nodeGraphApi.importHapi();
      setSnapshot(res.snapshot);
      setSelectedWorkspaceId(res.snapshot.workspaceId);
      setPositionOverrides({});
      initializedWorkspaceRef.current = null;
      const g = res.result;
      const m = res.migration;
      setStatusNotice(
        `Synced ${g?.importedWorkspaces ?? 0} workspaces, ${g?.importedNodes ?? 0} nodes` +
          (m
            ? `, ${m.threadsImported} threads imported (${m.threadsAlreadyPresent} already live)`
            : "") +
          ".",
      );
      window.setTimeout(() => setStatusNotice(null), 6000);
    } catch (err) {
      setStatusNotice(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAutoLayout = async () => {
    const before = captureVisualSnapshot();
    try {
      // The server's tree layout is for free-standing sessions. It knows nothing about
      // the space taken by notes and nested frames.
      const next = before.annotations.length
        ? await nodeGraphApi.applyVisualEdit(
            before,
            tidyGraph(before, managerNode, new Set(folders.folders.map((f) => f.id))),
            selectedWorkspaceId,
          )
        : await nodeGraphApi.autoLayout(selectedWorkspaceId);
      pushUndo(before, {
        positions: Object.fromEntries(
          next.nodes.flatMap(({ nodeId, x, y }) =>
            x === null || y === null ? [] : [[nodeId, { x, y }]],
          ),
        ),
        annotations: next.annotations,
        junctions: next.junctions,
      });
      setSnapshot(next);
      setPositionOverrides({});
      window.setTimeout(() => fitView(), 50);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const centerWorldPos = useCallback((): GraphPoint => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 100, y: 100 };
    return snapPoint(
      {
        x: (rect.width / 2 - viewport.x) / viewport.scale - CARD_W / 2,
        y: (rect.height / 2 - viewport.y) / viewport.scale - CARD_H / 2,
      },
      gridRef.current,
    );
  }, [viewport]);

  const openCanvasAddMenu = useCallback(
    (clientX: number, clientY: number, options?: { fromTouch?: boolean }) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const rawX = rect ? clientX - rect.left : clientX;
      const rawY = rect ? clientY - rect.top : clientY;
      const maxX = rect ? Math.max(12, rect.width - 276) : rawX;
      const maxY = rect ? Math.max(12, rect.height - 340) : rawY;
      canvasAddMenuPointerDownRef.current = false;
      setContextMenu(null);
      setGridMenuOpen(false);
      setAddPanelOpen(false);
      setCanvasAddQuery("");
      setCanvasAddMenu({
        x: Math.max(12, Math.min(maxX, rawX)),
        y: Math.max(12, Math.min(maxY, rawY)),
        point: toGraph(clientX, clientY),
        fromTouch: options?.fromTouch ?? false,
        openedAt: performance.now(),
      });
    },
    [toGraph],
  );

  const placeSessionAt = useCallback(
    async (nodeId: string, point: GraphPoint) => {
      const snapped = snapPoint(
        { x: point.x - CARD_W / 2, y: point.y - CARD_H / 2 },
        gridRef.current,
      );
      try {
        let next = await nodeGraphApi.addNode(nodeId, {
          workspaceId: selectedWorkspaceId,
          x: snapped.x,
          y: snapped.y,
        });
        // If dropped inside an existing frame, automatically include & fit the frame!
        const nextPositions: Record<string, GraphPoint> = {
          ...positionsRef.current,
          [nodeId]: snapped,
        };
        const fitted = placeInFrame(
          next.annotations,
          nodeId,
          framePoints(nextPositions, next.annotations, next.junctions),
        );
        if (JSON.stringify(fitted) !== JSON.stringify(next.annotations)) {
          next = await nodeGraphApi.applyVisualEdit(
            { positions: nextPositions, annotations: next.annotations, junctions: next.junctions },
            { annotations: fitted },
            selectedWorkspaceId,
          );
        }
        setSnapshot(next);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [selectedWorkspaceId],
  );

  const handleAddAnnotation = (kind: "frame" | "text", atPoint?: GraphPoint) => {
    const pos = atPoint
      ? snapPoint(
          {
            x: atPoint.x - (kind === "frame" ? 240 : 140),
            y: atPoint.y - (kind === "frame" ? 160 : 90),
          },
          gridRef.current,
        )
      : centerWorldPos();
    const memberIds: string[] =
      kind === "frame" && !atPoint
        ? [
            ...selectedNodes,
            ...selectedTexts.map((id) => `text:${id}`),
            ...selectedJunctions.map((id) => `junction:${id}`),
          ]
        : [];
    const base: NodeAnnotation = {
      id: crypto.randomUUID(),
      kind,
      text: kind === "frame" ? "Frame" : "",
      color: kind === "frame" ? "blue" : "amber",
      x: pos.x,
      y: pos.y,
      width: kind === "frame" ? 480 : 280,
      height: kind === "frame" ? 320 : 180,
      ...(kind === "frame" ? { members: memberIds } : {}),
    };
    const next =
      kind === "frame" && memberIds.length > 0
        ? fitNodeFrame(
            base,
            framePoints(positionsRef.current, annotationsRef.current, junctionsRef.current),
          )
        : base;
    setAddPanelOpen(false);
    setCanvasAddMenu(null);
    setEditingAnnotation({ before: null, value: next });
  };

  const handleAddJunction = (atPoint?: GraphPoint) => {
    const pos = atPoint
      ? snapPoint(atPoint, gridRef.current)
      : (() => {
          const c = centerWorldPos();
          return { x: c.x + CARD_W / 2, y: c.y + CARD_H / 2 };
        })();
    const next: NodeJunction = {
      id: `j-${crypto.randomUUID()}`,
      x: pos.x,
      y: pos.y,
      owner: null,
      rotation: 0,
      targets: [],
    };
    setAddPanelOpen(false);
    setCanvasAddMenu(null);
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
    if (!addPanelOpen && !canvasAddMenu) return [];
    const query = (canvasAddMenu ? canvasAddQuery : addSearch).trim().toLowerCase();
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
  }, [
    addPanelOpen,
    addSearch,
    canvasAddMenu,
    canvasAddQuery,
    existingNodeIds,
    projectNameById,
    shells,
  ]);

  const activeWorkspace = snapshot?.workspaces.find((w) => w.id === snapshot.workspaceId) ?? null;

  return createPortal(
    <div
      ref={setPopups}
      onClick={!isPopout ? closeModal : undefined}
      className={cn(
        "fixed inset-0 z-[200]",
        goalsOpen && "sm:right-[26rem]",
        isPopout
          ? "flex flex-col bg-background text-foreground"
          : "flex items-center justify-center bg-black/70 p-2 pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:p-5",
      )}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={cn(
          "relative flex h-full w-full flex-col overflow-hidden bg-background text-foreground",
          !isPopout && "rounded-2xl border border-border/90 shadow-2xl",
        )}
      >
        {/* Interactive Infinite Canvas (edge-to-edge, HAPI-style floating controls overlaid) */}
        <div
          ref={canvasRef}
          tabIndex={0}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
          onWheel={handleWheel}
          onDoubleClick={(e) => {
            if (lastPointerTypeRef.current === "touch") return;
            const target = e.target as Element;
            if (
              target.closest(
                "[data-graph-ui], [data-node-id], [data-junction-id], [data-annotation-move], [data-annotation-resize], [data-annotation-label], button, input, select, textarea",
              )
            ) {
              return;
            }
            e.preventDefault();
            openCanvasAddMenu(e.clientX, e.clientY);
          }}
          onContextMenu={(e) => {
            const target = e.target as Element;
            if (target.closest("[data-graph-ui]")) return;
            e.preventDefault();
            if (selectedNodes.length + selectedTexts.length + selectedJunctions.length > 0) {
              openNodeContextMenu(null, e.clientX, e.clientY);
              return;
            }
            if (
              target.closest(
                "[data-node-id], [data-junction-id], [data-annotation-move], [data-annotation-resize]",
              )
            ) {
              return;
            }
            openCanvasAddMenu(e.clientX, e.clientY);
          }}
          className="relative min-h-0 flex-1 overflow-hidden touch-none select-none bg-[#0a0d12] outline-none"
          style={
            grid.visible
              ? {
                  backgroundImage:
                    "radial-gradient(circle, rgba(148,163,184,0.12) 1px, transparent 1px)",
                  backgroundSize: `${grid.size * viewport.scale}px ${grid.size * viewport.scale}px`,
                  backgroundPosition: `${viewport.x}px ${viewport.y}px`,
                }
              : undefined
          }
        >
          {/* Top-left floating workspace pill (HAPI-style) */}
          <div
            data-graph-ui
            className="pointer-events-none absolute top-2.5 left-2.5 z-30 flex items-center gap-1.5 sm:top-3 sm:left-3"
          >
            <div className="pointer-events-auto flex items-center gap-0.5 rounded-xl border border-border/80 bg-popover/90 p-1 shadow-lg backdrop-blur-md">
              {snapshot ? (
                <div className="relative flex items-center">
                  <select
                    aria-label="Workspace"
                    value={snapshot.workspaceId}
                    onChange={(e) => {
                      const id = e.target.value;
                      const prevWsId = initializedWorkspaceRef.current;
                      if (prevWsId) writeSavedViewport(prevWsId, viewportRef.current);
                      initializedWorkspaceRef.current = null;
                      void nodeGraphApi
                        .activateWorkspace(id)
                        .then((next) => {
                          setSnapshot(next);
                          setSelectedWorkspaceId(next.workspaceId);
                          setPositionOverrides({});
                          setAnnotationDrafts({});
                          setJunctionDrafts({});
                        })
                        .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                    }}
                    className="h-8 max-w-[min(148px,calc(100vw-232px))] cursor-pointer appearance-none truncate rounded-lg bg-transparent py-0 pr-7 pl-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/70 focus:outline-none sm:max-w-[200px]"
                  >
                    {snapshot.workspaces.map((ws) => (
                      <option
                        key={ws.id}
                        value={ws.id}
                        className="bg-popover text-popover-foreground"
                      >
                        {ws.name}
                        {ws.id === snapshot.activeWorkspaceId ? " (active)" : ""}
                      </option>
                    ))}
                  </select>
                  <ChevronDownIcon className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
                </div>
              ) : (
                <div className="flex h-8 items-center gap-1.5 px-2.5 text-xs font-medium text-muted-foreground">
                  <NetworkIcon className="size-3.5 text-primary" />
                  <span>Nodes</span>
                </div>
              )}

              {snapshot ? (
                <button
                  type="button"
                  title="Save copy as new workspace"
                  aria-label="Save copy as new workspace"
                  onClick={() => {
                    const name = window.prompt(
                      "New workspace name:",
                      `${activeWorkspace?.name ?? "Workspace"} copy`,
                    );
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
                  className="hidden h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:flex"
                >
                  <PlusIcon className="size-3.5" />
                </button>
              ) : null}

              {snapshot ? (
                <span
                  title={`${snapshot.nodes.length} nodes in workspace`}
                  className="hidden border-l border-border/60 px-2 text-[11px] tabular-nums text-muted-foreground md:inline-block"
                >
                  {snapshot.nodes.length}
                </span>
              ) : null}
            </div>

            {selectedNodes.length > 1 ? (
              <button
                type="button"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  openNodeContextMenu(null, rect.left, rect.bottom + 6);
                }}
                title="Open actions for selected nodes"
                className="pointer-events-auto flex h-9 items-center max-sm:absolute max-sm:top-12 max-sm:left-0 rounded-xl border border-amber-500/40 bg-amber-500/15 px-2.5 text-xs font-medium text-amber-300 shadow-lg backdrop-blur-md hover:bg-amber-500/25"
              >
                {selectedNodes.length} sel
              </button>
            ) : null}
          </div>

          {/* Top-right floating action pill (HAPI-style) */}
          <div
            data-graph-ui
            className="pointer-events-none absolute top-2.5 right-2.5 z-30 flex items-center gap-1.5 sm:top-3 sm:right-3"
          >
            <div className="pointer-events-auto flex items-center gap-0.5 rounded-xl border border-border/80 bg-popover/90 p-1 shadow-lg backdrop-blur-md">
              <button
                type="button"
                onClick={() => setAddPanelOpen((v) => !v)}
                title="Add nodes, frames, notes, or junctions"
                className={cn(
                  "flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors sm:px-2.5",
                  addPanelOpen ? "bg-primary/20 text-primary" : "text-primary hover:bg-primary/15",
                )}
              >
                <PlusIcon className="size-3.5" />
                <span>Add</span>
              </button>

              {/* Grid settings button & popover (Snap, Show, Cell Size) */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setGridMenuOpen((v) => !v)}
                  aria-label="Grid settings"
                  aria-pressed={grid.enabled}
                  title={`Grid (${grid.size}px, snap ${grid.enabled ? "on" : "off"})`}
                  className={cn(
                    "flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
                    grid.enabled
                      ? "bg-primary/12 text-primary hover:bg-primary/20"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <GridIcon className="size-4" />
                </button>
                {gridMenuOpen ? (
                  <div
                    data-graph-ui
                    className="absolute top-11 right-0 z-50 w-56 space-y-2 rounded-xl border border-border bg-popover/98 p-3 text-xs text-popover-foreground shadow-2xl backdrop-blur"
                  >
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={grid.enabled}
                        onChange={(e) => setGrid({ ...grid, enabled: e.target.checked })}
                      />
                      <span>Snap to grid</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={grid.visible}
                        onChange={(e) => setGrid({ ...grid, visible: e.target.checked })}
                      />
                      <span>Show grid</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={grid.allWires}
                        onChange={(e) => setGrid({ ...grid, allWires: e.target.checked })}
                      />
                      <span>Show all goal wires</span>
                    </label>
                    <label className="flex items-center justify-between gap-2">
                      <span>Grid size</span>
                      <input
                        type="number"
                        min={4}
                        max={200}
                        value={gridSizeDraft}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setGridSizeDraft(raw);
                          const n = Number(raw);
                          if (raw && n >= 4 && n <= 200) setGrid({ ...grid, size: n });
                        }}
                        onBlur={() => {
                          const n = Math.max(
                            4,
                            Math.min(200, Number(gridSizeDraft) || DEFAULT_NODE_GRID_SIZE),
                          );
                          setGrid({ ...grid, size: n });
                        }}
                        className="w-16 rounded border border-border bg-background px-2 py-1 text-xs"
                      />
                    </label>
                  </div>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => void handleAutoLayout()}
                title="Tidy nodes and frames · Undo with Ctrl+Z"
                aria-label="Auto-arrange nodes"
                className="hidden h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:flex"
              >
                <LayoutGridIcon className="size-4" />
              </button>

              {snapshot?.hapiDbAvailable ? (
                <button
                  type="button"
                  onClick={() => void handleImportHapi()}
                  title="Sync workspaces, frames, and node positions from ~/.hapi/hapi.db"
                  aria-label="Sync HAPI"
                  className="hidden h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:flex"
                >
                  <DownloadIcon className="size-4" />
                </button>
              ) : null}

              <button
                type="button"
                onClick={openArchiveDialog}
                title="Archive sessions not on the Node Graph"
                aria-label="Archive off-graph sessions"
                className="hidden h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:flex"
              >
                <ArchiveIcon className="size-4" />
              </button>

              <button
                type="button"
                onClick={openPruneDialog}
                title="Prune settled sessions (cleans T3 Code + provider chats)"
                aria-label="Prune settled sessions"
                className="hidden h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:flex"
              >
                <Trash2Icon className="size-4" />
              </button>

              <button
                type="button"
                onClick={() => void loadSnapshot(selectedWorkspaceId)}
                title="Refresh graph"
                aria-label="Refresh graph"
                className="hidden h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:flex"
              >
                <RefreshCwIcon className={cn("size-4", loading && "animate-spin")} />
              </button>

              {!isPopout ? (
                <button
                  type="button"
                  onClick={() => {
                    const graph = window.open(
                      openNodesPopoutUrl(),
                      NODES_POPOUT_NAME,
                      "popup,width=1280,height=800",
                    );
                    if (graph) {
                      graph.focus();
                      closeModal();
                    }
                  }}
                  title="Open Node Graph in new window"
                  aria-label="Pop out Node Graph"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ExternalLinkIcon className="size-4" />
                </button>
              ) : null}

              <span className="mx-0.5 h-4 w-px bg-border/70" />

              <button
                type="button"
                onClick={() => {
                  if (isPopout) {
                    window.close();
                    if (!window.closed) closeModal();
                  } else {
                    closeModal();
                  }
                }}
                title="Close Node Graph"
                aria-label="Close Node Graph"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <XIcon className="size-4" />
              </button>
            </div>
          </div>

          {/* Floating banners, one below the other so none covers another. */}
          <div
            data-graph-ui
            className="pointer-events-none absolute inset-x-3 top-14 bottom-3 z-30 flex flex-col items-center gap-1.5 has-[[aria-expanded=true]]:z-40"
          >
            {error ? (
              <div className="pointer-events-auto flex max-w-md shrink-0 items-center gap-3 rounded-xl border border-red-500/40 bg-[#1a1114]/95 px-3 py-1.5 text-xs text-red-400 shadow-lg backdrop-blur-md">
                <span>{error}</span>
                <button type="button" onClick={() => setError(null)} className="shrink-0 underline">
                  Dismiss
                </button>
              </div>
            ) : null}
            {statusNotice ? (
              <div
                role="status"
                className="pointer-events-auto max-w-md shrink-0 rounded-xl border border-primary/35 bg-popover/95 px-3 py-1.5 text-xs text-primary shadow-lg backdrop-blur-md"
              >
                {statusNotice}
              </div>
            ) : null}
            <AttentionStrip
              goals={goals}
              devices={devicesOf(resources)}
              readAt={resources?.at}
              open={attentionOpen}
              onOpenChange={openAttention}
              linked={linkedCheck}
              onLinkShown={forgetLinkedCheck}
              onMap={goalOnMap}
              onCenter={centerGoal}
            />
          </div>
          <div
            ref={worldRef}
            style={
              {
                transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
                transformOrigin: "0 0",
                willChange: "transform",
                "--port-scale": Math.max(1, 0.85 / viewport.scale),
              } as CSSProperties
            }
            className="absolute top-0 left-0 origin-top-left"
          >
            {/* SVG Edges & Live Wiring Layer */}
            <svg
              width={1}
              height={1}
              className="pointer-events-none absolute top-0 left-0 overflow-visible"
              style={{ zIndex: 1 }}
            >
              <style>{`@keyframes foremanWireFlow { from { stroke-dashoffset: 28; } to { stroke-dashoffset: 0; } }`}</style>
              {edges.map((edge) => {
                if (linkPreview?.movingChild === edge.child) return null;
                const from = positions[edge.owner];
                const to = positions[edge.child];
                if (!from || !to) return null;
                const d = computeBezierPath(
                  from.x + CARD_W / 2,
                  from.y + CARD_H - NODE_INSET,
                  to.x + CARD_W / 2,
                  to.y + NODE_INSET,
                );
                const edgeAssignments = (snapshot?.assignments ?? []).filter(
                  (a) => a.ownerId === edge.owner && a.childId === edge.child,
                );
                const isAssignedActive = edgeAssignments.some((a) => a.status === "active");
                const isRecentlyDelivered =
                  !isAssignedActive &&
                  edgeAssignments.some(
                    (a) => a.deliveredAt !== null && Date.now() - a.deliveredAt <= 12_000,
                  );
                const reportMode = edge.reportMode ?? "on_assignment";
                if (isAssignedActive) {
                  return (
                    <g key={`${edge.owner}->${edge.child}`}>
                      <path d={d} fill="none" stroke="rgba(52, 211, 153, 0.25)" strokeWidth={6} />
                      <path
                        d={d}
                        fill="none"
                        stroke="#34d399"
                        strokeWidth={2.5}
                        strokeDasharray="8 6"
                        style={{ animation: "foremanWireFlow 0.9s linear infinite" }}
                      />
                    </g>
                  );
                }
                if (isRecentlyDelivered) {
                  return (
                    <g key={`${edge.owner}->${edge.child}`}>
                      <path d={d} fill="none" stroke="rgba(74, 222, 128, 0.3)" strokeWidth={6} />
                      <path d={d} fill="none" stroke="#4ade80" strokeWidth={2.5} />
                    </g>
                  );
                }
                return (
                  <path
                    key={`${edge.owner}->${edge.child}`}
                    d={d}
                    fill="none"
                    stroke="rgba(148, 163, 184, 0.5)"
                    strokeWidth={1.5}
                    strokeDasharray={reportMode === "off" ? "4 4" : undefined}
                  />
                );
              })}
              <GoalLines lines={goalMap.lines} />
              {linkPreview
                ? (() => {
                    const start = portPoint(linkPreview.fixed, "output");
                    if (!start) return null;
                    const end = linkPreview.target
                      ? (portPoint(linkPreview.target, "input") ?? linkPreview.to)
                      : linkPreview.to;
                    const d = computeBezierPath(start.x, start.y, end.x, end.y);
                    return (
                      <path
                        d={d}
                        fill="none"
                        stroke={linkPreview.target ? "#60a5fa" : "#93c5fd"}
                        strokeWidth={2}
                        strokeDasharray={linkPreview.target ? undefined : "6 4"}
                      />
                    );
                  })()
                : null}
            </svg>

            {/* Legacy Frames & Text Notes Layer (interior passes pointers through!) */}
            <GraphAnnotationLayer
              annotations={annotations}
              selected={selectedAnnotationId}
              selectedTexts={selectedTexts}
              zoom={viewport.scale}
              onSelect={(id) => setSelectedAnnotationId(id)}
              onAdjust={handleAdjustAnnotation}
            />

            {/* Junctions */}
            {junctions.map((j) => {
              const isSelected = selectedJunctions.includes(j.id);
              return (
                <div
                  key={j.id}
                  data-junction-id={j.id}
                  style={{ left: j.x - 10, top: j.y - 10, zIndex: 3 }}
                  className={cn(
                    "group absolute flex size-5 cursor-move items-center justify-center rounded-full border-2 bg-[#0a0d12] shadow",
                    isSelected ? "border-amber-400 ring-2 ring-amber-400/40" : "border-blue-400",
                  )}
                  title={j.label ? `Junction: ${j.label}` : "Junction (drag to move)"}
                >
                  <span className="size-2 rounded-full bg-blue-400" />
                  {j.label ? (
                    <span className="pointer-events-none absolute -top-6 whitespace-nowrap rounded bg-slate-900/90 px-1.5 py-0.5 text-[10px] text-slate-300">
                      {j.label}
                    </span>
                  ) : null}
                  <div
                    data-graph-ui
                    className="absolute -bottom-7 hidden items-center gap-0.5 rounded bg-slate-900/95 px-1 py-0.5 text-[10px] text-slate-300 shadow group-hover:flex"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const nextRot = (((j.rotation ?? 0) + 90) % 360) as 0 | 90 | 180 | 270;
                        void nodeGraphApi
                          .upsertJunction({ ...j, rotation: nextRot }, selectedWorkspaceId)
                          .then((next) => setSnapshot(next));
                      }}
                      className="p-0.5 hover:text-white"
                      title="Rotate junction"
                    >
                      <RotateCwIcon className="size-3" />
                    </button>
                    <button
                      type="button"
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
              );
            })}

            {/* Box Selection Rectangle */}
            {selectionRect ? (
              <div
                style={{
                  left: selectionRect.x,
                  top: selectionRect.y,
                  width: selectionRect.width,
                  height: selectionRect.height,
                  zIndex: 30,
                }}
                className="pointer-events-none absolute rounded border border-amber-400/80 bg-amber-400/10"
              />
            ) : null}

            {/* Thread / Session Cards, just inside their 200x80 (10x4) grid cells */}
            {(snapshot?.nodes ?? []).map((node) => {
              const pos = positions[node.nodeId] ?? { x: 0, y: 0 };
              const legacy = snapshot?.legacyMeta[node.nodeId];
              const liveShell =
                shellById.get(legacy?.threadId ?? node.nodeId) ?? shellById.get(node.nodeId);
              const isFrozen = Boolean(snapshot?.frozen[node.nodeId]);
              const isSelected = selectedNodes.includes(node.nodeId);
              const isOwnerActive =
                isPopout &&
                ownerActiveThreadId !== null &&
                (liveShell?.id === ownerActiveThreadId || node.nodeId === ownerActiveThreadId);
              const isLinkTarget =
                linkPreview?.target === node.nodeId ||
                (goalDrag?.over?.kind === "card" && goalDrag.over.id === node.nodeId);
              const helpers = helpersByCard.get(node.nodeId) ?? [];
              const own = getShellStatus(liveShell, isFrozen);
              // A helper has no card of its own to turn amber, so its lead's card does.
              const status =
                helpers[0]?.tone === "needs" && own.kind !== "needs_input" && !isFrozen
                  ? { ...own, ...NEEDS_YOU, label: "Helper asks" }
                  : own;
              const badge = providerBadge(liveShell?.providerInstanceId ?? legacy?.flavor);
              const unloaded = liveShell
                ? null
                : unloadedSession(goals, legacy?.threadId ?? node.nodeId);
              const title =
                liveShell?.title ?? legacy?.title ?? unloaded?.title ?? node.nodeId.slice(0, 8);
              const recency =
                (liveShell && deviceMap.get(liveShell.id)) ||
                formatCompactRelativeTime(liveShell?.updatedAt ?? liveShell?.createdAt);
              const hasOwner = ownerByChild.has(node.nodeId);
              const activeAssignmentForNode = (snapshot?.assignments ?? []).find(
                (a) => a.childId === node.nodeId && a.status === "active",
              );
              const work = taskOfSession(goals, threadOfNode(node.nodeId));
              const links = bySession.get(node.nodeId) ?? [];
              const related =
                inspectedThread && openDot
                  ? nodeOfThread(inspectedThread) === node.nodeId
                  : trace?.sessions.includes(node.nodeId);
              const primary = links.find((dot) => dot.goal.id === work?.goal.id) ?? links[0];
              const { label, waits } = sessionState(status, work, unloaded);
              // The list next to it has the number of subagents.
              const nodeLabel = helpers.length ? label.replace(/ · \d+ sub$/, "") : label;

              return (
                <div
                  key={node.nodeId}
                  data-node-id={node.nodeId}
                  data-traced-goal={related ? tracedGoal : undefined}
                  style={{
                    left: pos.x + NODE_INSET,
                    top: pos.y + NODE_INSET,
                    width: CARD_W - NODE_INSET * 2,
                    height: CARD_H - NODE_INSET * 2,
                    zIndex: 2,
                    contain: "layout style",
                    ...(trace && related && !isSelected && !isOwnerActive && !isLinkTarget
                      ? { outline: `2px solid ${GOAL_COLOR[trace.tone]}`, outlineOffset: 1 }
                      : {}),
                  }}
                  onPointerEnter={(event) => {
                    hoveredNodeIdRef.current = node.nodeId;
                    if (primary && event.pointerType === "mouse" && !event.buttons && !pickedGoal)
                      setPreviewGoal(primary.goal.id);
                  }}
                  onPointerLeave={() => {
                    setPreviewGoal(null);
                    if (hoveredNodeIdRef.current === node.nodeId) hoveredNodeIdRef.current = null;
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openNodeContextMenu(node.nodeId, e.clientX, e.clientY);
                  }}
                  className={cn(
                    "group absolute flex cursor-pointer flex-col justify-between gap-[2px] rounded-[10px] border px-[10px] py-[6px] shadow-xs",
                    status.cardClass,
                    isLinkTarget
                      ? "border-blue-400 ring-2 ring-blue-400"
                      : isSelected
                        ? "border-[#ed9b4b] ring-1 ring-[#ed9b4b]/50"
                        : isOwnerActive
                          ? "border-primary ring-2 ring-primary/45"
                          : null,
                  )}
                >
                  {/* Only for wires drawn by hand earlier: drag to rewire or unlink. */}
                  {hasOwner ? (
                    <button
                      type="button"
                      data-input-handle={node.nodeId}
                      aria-label={`Input for ${title}`}
                      title="Input port · drag connected wire to another node to rewire, or to empty space to unlink"
                      style={{ scale: "var(--port-scale, 1)" } as CSSProperties}
                      className="absolute -top-3.5 left-1/2 flex size-7 -translate-x-1/2 cursor-crosshair items-center justify-center rounded-full"
                    >
                      <span
                        className={cn(
                          "size-3.5 rounded-full border-2 border-[#12161f] transition-transform group-hover:scale-110",
                          linkPreview
                            ? "scale-125 bg-blue-400"
                            : hasOwner
                              ? "bg-blue-400"
                              : "bg-slate-600 group-hover:bg-slate-400",
                        )}
                      />
                    </button>
                  ) : null}

                  <SessionCardText
                    title={title}
                    detail={links.length ? undefined : unloaded?.goal}
                    compact={links.length > 0}
                    className={status.kind === "frozen" ? "text-slate-300" : "text-slate-100"}
                  />

                  {links.length > 0 ? (
                    <div className="flex h-[14px] shrink-0 items-center gap-[6px]">
                      {links.map((dot) => {
                        const tasks = dot.goal.tasks.filter(
                          (t) =>
                            t.status !== "cancelled" &&
                            t.threadId &&
                            nodeOfThread(t.threadId) === node.nodeId,
                        );
                        const description = [
                          dot.goal.title,
                          ...tasks.filter((t) => t.status !== "done").map((t) => t.title),
                        ].join("\n");
                        return (
                          <button
                            key={dot.goal.id}
                            type="button"
                            data-graph-ui
                            data-session-goal={dot.goal.id}
                            title={description}
                            aria-label={`Goal: ${dot.goal.title}`}
                            aria-expanded={pickedGoal === dot.goal.id}
                            onPointerEnter={(event) => {
                              if (event.pointerType === "mouse" && !event.buttons)
                                setPreviewGoal(dot.goal.id);
                            }}
                            onFocus={() => setPreviewGoal(dot.goal.id)}
                            onBlur={() => setPreviewGoal(null)}
                            onClick={(event) => {
                              event.stopPropagation();
                              setPreviewGoal(null);
                              toggleGoal(dot.goal.id);
                            }}
                            style={{ color: GOAL_COLOR[dot.tone] }}
                            className="flex min-w-0 items-center gap-[4px] rounded-sm text-left text-[11px] leading-[14px] font-medium hover:underline focus-visible:ring-1"
                          >
                            <TargetIcon className="size-[11px] shrink-0" />
                            <span className="truncate">{dot.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {/* Footer */}
                  <div className="flex h-[18px] shrink-0 items-center justify-between gap-[4px]">
                    <div className="flex min-w-0 items-center gap-[5px] text-[11.5px] leading-none">
                      {status.kind === "frozen" ? (
                        <SnowflakeIcon
                          className="size-3 shrink-0 text-slate-100"
                          aria-label={status.label}
                        />
                      ) : (
                        <span
                          className="relative flex size-[7px] shrink-0 items-center justify-center"
                          title={nodeLabel}
                        >
                          {status.pingClass ? (
                            <span
                              className={cn(
                                "absolute inline-flex size-full rounded-full motion-safe:animate-ping opacity-50",
                                status.pingClass,
                              )}
                            />
                          ) : null}
                          <span
                            className={cn(
                              "relative inline-flex size-full rounded-full",
                              status.dotClass,
                            )}
                          />
                        </span>
                      )}
                      <span
                        className={cn("truncate font-medium", status.textClass)}
                        title={waits ?? nodeLabel}
                      >
                        {nodeLabel}
                      </span>
                      {/* The pause button and the helpers need the room, and the state matters more. */}
                      {recency && !work && !helpers.length ? (
                        <>
                          <span className="shrink-0 text-slate-600">·</span>
                          <span className="shrink-0 tabular-nums text-[11px] text-slate-400">
                            {recency}
                          </span>
                        </>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-[5px]">
                      <CardHelpers
                        container={popups}
                        helpers={helpers}
                        onOpen={(id) => {
                          const env = shellById.get(id)?.environmentId ?? defaultEnvironmentId;
                          if (env) openThreadTarget(env, id);
                        }}
                        onShowCard={(id) =>
                          void nodeGraphApi
                            .addNode(id, { workspaceId: selectedWorkspaceId })
                            .then((next) => setSnapshot(next))
                            .catch((err) =>
                              setError(err instanceof Error ? err.message : String(err)),
                            )
                        }
                      />
                      {work && (work.paused || work.task.status !== "waiting") ? (
                        <TaskPause goal={work.goal} task={work.task} onCard />
                      ) : null}
                      {activeAssignmentForNode ? (
                        <span
                          title={`Active manager assignment (${activeAssignmentForNode.id})`}
                          className="text-[10px] font-medium text-emerald-300"
                        >
                          Assigned
                        </span>
                      ) : null}
                      <span className="text-[11px] leading-none font-medium text-slate-400">
                        {badge.label}
                      </span>
                    </div>
                  </div>

                  {/* The manager's port gives a session a goal. All other lines are automatic. */}
                  {node.nodeId === managerNode ? (
                    <button
                      type="button"
                      data-link-handle={node.nodeId}
                      aria-label={`Output for ${title}`}
                      title="Drag onto a session to give it a goal"
                      style={{ scale: "var(--port-scale, 1)" } as CSSProperties}
                      className="absolute -bottom-3.5 left-1/2 flex size-7 -translate-x-1/2 cursor-crosshair items-center justify-center rounded-full"
                    >
                      <span className="size-3.5 rounded-full border-2 border-[#12161f] bg-slate-500 transition-transform hover:scale-125 hover:bg-blue-400" />
                    </button>
                  ) : null}
                </div>
              );
            })}

            <GoalDots
              map={goalMap}
              tree={folders}
              goals={goals}
              names={viewport.scale >= 0.45}
              active={activeGoals}
              preview={previewGoal}
              onPreview={setPreviewGoal}
              onToggle={toggleGoal}
            />
            {goalHint ? <GoalHint {...goalHint} scale={viewport.scale} /> : null}
          </div>

          {goalPanel && goalPanelAt ? (
            <GoalPanel
              key={goalPanel.goalId ?? `new:${goalPanel.session}`}
              panel={goalPanel}
              sessionMap={{
                name: (id) => nodeTitle(nodeOfThread(id)),
                highlight: setInspectedThread,
              }}
              goal={openDot?.goal ?? null}
              goals={goals}
              tone={openDot?.tone ?? "draft"}
              label={openDot?.label ?? "Draft"}
              at={{
                x: viewport.x + goalPanelAt.x * viewport.scale,
                y: viewport.y + goalPanelAt.y * viewport.scale,
              }}
              canvas={{
                width: canvasRef.current?.clientWidth || 900,
                height: canvasRef.current?.clientHeight || 600,
              }}
              onClose={closeGoalPanel}
            />
          ) : null}

          {/* Floating Context Menu (top-level overlay above all nodes/frames, supports multi-select!) */}
          {contextMenu
            ? (() => {
                const targetId = contextMenu.nodeId;
                const isMulti =
                  (targetId === null &&
                    selectedNodes.length + selectedTexts.length + selectedJunctions.length > 0) ||
                  (targetId !== null &&
                    selectedNodes.includes(targetId) &&
                    selectedNodes.length + selectedTexts.length + selectedJunctions.length > 1);
                const selectionMemberIds = [
                  ...selectedNodes,
                  ...selectedTexts.map((id) => `text:${id}`),
                  ...selectedJunctions.map((id) => `junction:${id}`),
                ];
                const selectionInFrameIds = selectionMemberIds.filter((id) =>
                  annotations.some((a) => a.members?.includes(id)),
                );
                const anySelectedUnfrozen = selectedNodes.some((id) => !snapshot?.frozen[id]);

                const legacy = targetId ? snapshot?.legacyMeta[targetId] : undefined;
                const liveShell = targetId
                  ? (shellById.get(legacy?.threadId ?? targetId) ?? shellById.get(targetId))
                  : undefined;
                const isFrozen = targetId ? Boolean(snapshot?.frozen[targetId]) : false;
                const hasOwner = targetId ? ownerByChild.has(targetId) : false;
                const targetEdge = targetId
                  ? (edges.find((e) => e.child === targetId) ?? null)
                  : null;
                const targetActiveAssignment = targetId
                  ? ((snapshot?.assignments ?? []).find(
                      (a) => a.childId === targetId && a.status === "active",
                    ) ?? null)
                  : null;
                const leadId = (() => {
                  if (!targetId || hasOwner || Object.values(snapshot?.helpers ?? {}).includes(targetId))
                    return null;
                  const task = goals
                    .flatMap((goal) => goal.tasks)
                    .find((t) => t.temporary && t.under && t.threadId === threadOfNode(targetId));
                  const lead = task?.under ? nodeOfThread(task.under) : null;
                  return lead !== targetId && snapshot?.nodes.some((n) => n.nodeId === lead)
                    ? lead
                    : null;
                })();
                const inFrame = targetId
                  ? annotations.some((a) => a.members?.includes(targetId))
                  : false;

                return (
                  <div
                    data-graph-ui
                    style={{ left: contextMenu.x, top: contextMenu.y }}
                    className="absolute z-[60] w-52 rounded-xl border border-border bg-popover/98 p-1 text-xs text-popover-foreground shadow-2xl backdrop-blur"
                  >
                    {isMulti ? (
                      <>
                        <div className="px-2 py-1 text-[11px] font-semibold text-muted-foreground">
                          {selectionMemberIds.length} selected
                        </div>
                        {selectionInFrameIds.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => handleRemoveManyFromFrames(selectionInFrameIds)}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                          >
                            <SquareIcon className="size-3.5 text-slate-400" />
                            <span>Remove {selectionInFrameIds.length} from frame</span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            handleAddAnnotation("frame");
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                        >
                          <SquareIcon className="size-3.5 text-blue-400" />
                          <span>Wrap {selectionMemberIds.length} in frame</span>
                        </button>
                        {selectedNodes.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => {
                              const ids = [...selectedNodes];
                              setContextMenu(null);
                              void nodeGraphApi
                                .stopNodes(ids, "Stopped from Node Graph")
                                .then((res) => {
                                  if (res.stoppedIds.length > 0) {
                                    setStatusNotice(`Stopped ${res.stoppedIds.length} session(s)`);
                                  }
                                })
                                .catch((err) =>
                                  setError(err instanceof Error ? err.message : String(err)),
                                );
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-rose-400 hover:bg-rose-500/10"
                          >
                            <SquareIcon className="size-3.5 fill-current" />
                            <span>Stop {selectedNodes.length} sessions</span>
                          </button>
                        ) : null}
                        {selectedNodes.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => {
                              const freezeNext = anySelectedUnfrozen;
                              const ids = [...selectedNodes];
                              setContextMenu(null);
                              void Promise.all(
                                ids.map((id) =>
                                  nodeGraphApi.setFrozen(
                                    id,
                                    freezeNext,
                                    freezeNext ? "Manual freeze" : null,
                                  ),
                                ),
                              )
                                .then((results) => {
                                  const last = results.at(-1);
                                  if (last) setSnapshot(last);
                                })
                                .catch((err) =>
                                  setError(err instanceof Error ? err.message : String(err)),
                                );
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                          >
                            <SnowflakeIcon className="size-3.5 text-slate-200" />
                            <span>
                              {anySelectedUnfrozen
                                ? `Freeze ${selectedNodes.length} nodes`
                                : `Unfreeze ${selectedNodes.length} nodes`}
                            </span>
                          </button>
                        ) : null}
                        {selectedNodes.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => {
                              const ids = [...selectedNodes];
                              setContextMenu(null);
                              setSelectedNodes([]);
                              void removeNodesWithUndo(ids);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-red-400 hover:bg-red-500/10"
                          >
                            <Trash2Icon className="size-3.5" />
                            <span>Remove {selectedNodes.length} from graph</span>
                          </button>
                        ) : null}
                        {liveShell ? (
                          <>
                            <div className="my-1 border-t border-border/60" />
                            <button
                              type="button"
                              onClick={() => {
                                setContextMenu(null);
                                openThreadTarget(liveShell.environmentId, liveShell.id);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                            >
                              Open chat ({liveShell.title.slice(0, 18)})
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setContextMenu(null);
                                openThreadInNewWindow(liveShell.environmentId, liveShell.id);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                            >
                              <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
                              <span>Open in new window</span>
                            </button>
                          </>
                        ) : null}
                      </>
                    ) : targetId ? (
                      <>
                        {(() => {
                          const targetDir =
                            liveShell?.worktreePath ??
                            (liveShell
                              ? projectWorkspaceById.get(liveShell.projectId)
                              : undefined) ??
                            legacy?.path ??
                            null;
                          if (!targetDir) return null;
                          return (
                            <button
                              type="button"
                              title={`${targetDir} (click to copy)`}
                              onClick={() => {
                                void navigator.clipboard?.writeText(targetDir).catch(() => {});
                                setStatusNotice(`Copied directory: ${targetDir}`);
                                setContextMenu(null);
                              }}
                              className="mb-1 flex w-full items-center gap-1.5 rounded-lg border border-border/50 bg-muted/40 px-2 py-1 text-left font-mono text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              <FolderIcon className="size-3 shrink-0" />
                              <span className="min-w-0 flex-1 truncate" dir="rtl">
                                {targetDir}
                              </span>
                              <CopyIcon className="size-2.5 shrink-0 opacity-60" />
                            </button>
                          );
                        })()}

                        {liveShell ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setContextMenu(null);
                                openThreadTarget(liveShell.environmentId, liveShell.id);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                            >
                              Open chat
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setContextMenu(null);
                                openThreadInNewWindow(liveShell.environmentId, liveShell.id);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                            >
                              <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
                              <span>Open in new window</span>
                            </button>
                          </>
                        ) : legacy?.threadId && defaultEnvironmentId ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setContextMenu(null);
                                openThreadTarget(defaultEnvironmentId, legacy.threadId!);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                            >
                              Open chat
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setContextMenu(null);
                                openThreadInNewWindow(defaultEnvironmentId, legacy.threadId!);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                            >
                              <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
                              <span>Open in new window</span>
                            </button>
                          </>
                        ) : null}

                        {liveShell || (legacy?.threadId && defaultEnvironmentId) ? (
                          <button
                            type="button"
                            onClick={() => {
                              setContextMenu(null);
                              const envId = liveShell?.environmentId ?? defaultEnvironmentId!;
                              const tid = liveShell?.id ?? (legacy!.threadId as ThreadId);
                              const currentTitle = liveShell?.title ?? legacy?.title ?? "";
                              setRenameDraft(currentTitle);
                              setRenameError(null);
                              setRenamingSession({
                                environmentId: envId,
                                threadId: tid,
                                initialTitle: currentTitle,
                              });
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                          >
                            <PencilIcon className="size-3.5 text-muted-foreground" />
                            <span>Rename</span>
                          </button>
                        ) : null}

                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            const infoPath =
                              liveShell?.worktreePath ??
                              (liveShell
                                ? projectWorkspaceById.get(liveShell.projectId)
                                : undefined) ??
                              legacy?.path ??
                              null;
                            setSelectedLegacyNode({
                              nodeId: targetId,
                              flavor: liveShell?.providerInstanceId ?? legacy?.flavor ?? "agent",
                              title: liveShell?.title ?? legacy?.title ?? targetId.slice(0, 8),
                              path: infoPath,
                              nativeSessionId:
                                liveShell?.activeProviderThreadId ??
                                legacy?.nativeSessionId ??
                                null,
                              model: liveShell?.modelSelection?.model ?? legacy?.model ?? null,
                              threadId: liveShell?.id ?? legacy?.threadId ?? null,
                            });
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                        >
                          <InfoIcon className="size-3.5 text-muted-foreground" />
                          <span>Session info</span>
                        </button>

                        {liveShell || legacy?.threadId ? (
                          <button
                            type="button"
                            onClick={() => {
                              const stopId = liveShell?.id ?? legacy?.threadId ?? targetId;
                              setContextMenu(null);
                              void nodeGraphApi
                                .stopNodes([stopId], "Stopped from Node Graph")
                                .then(() => setStatusNotice("Stop requested"))
                                .catch((err) =>
                                  setError(err instanceof Error ? err.message : String(err)),
                                );
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-rose-400 hover:bg-rose-500/10"
                          >
                            <SquareIcon className="size-3.5 fill-current" />
                            <span>Stop</span>
                          </button>
                        ) : null}

                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            void nodeGraphApi
                              .setFrozen(targetId, !isFrozen, isFrozen ? null : "Manual freeze")
                              .then((next) => {
                                setSnapshot(next);
                                if (!isFrozen) setStatusNotice("Session frozen and stopped");
                              })
                              .catch((err) =>
                                setError(err instanceof Error ? err.message : String(err)),
                              );
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                        >
                          <SnowflakeIcon className="size-3.5 text-slate-200" />
                          <span>{isFrozen ? "Unfreeze" : "Freeze & stop"}</span>
                        </button>

                        {inFrame ? (
                          <button
                            type="button"
                            onClick={() => handleRemoveFromFrame(targetId)}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                          >
                            <SquareIcon className="size-3.5 text-slate-400" />
                            <span>Remove from frame</span>
                          </button>
                        ) : null}

                        {leadId ? (
                          <button
                            type="button"
                            onClick={() => {
                              setContextMenu(null);
                              void nodeGraphApi
                                .foldNode(targetId, leadId, selectedWorkspaceId)
                                .then((next) => setSnapshot(next))
                                .catch((err) =>
                                  setError(err instanceof Error ? err.message : String(err)),
                                );
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                          >
                            <UsersIcon className="size-3.5 text-muted-foreground" />
                            <span className="truncate">List on {nodeTitle(leadId)}</span>
                          </button>
                        ) : null}

                        {hasOwner && targetEdge ? (
                          <div className="my-1 rounded-lg border border-border/50 bg-muted/30 px-2 py-1.5">
                            <div className="mb-1 text-[10px] font-medium text-muted-foreground">
                              Report to manager
                            </div>
                            <div className="grid grid-cols-3 gap-1">
                              {(
                                [
                                  { id: "on_assignment", label: "Assigned" },
                                  { id: "always", label: "Always" },
                                  { id: "off", label: "Off" },
                                ] as const
                              ).map((opt) => {
                                const active =
                                  (targetEdge.reportMode ?? "on_assignment") === opt.id;
                                return (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    onClick={() => {
                                      setContextMenu(null);
                                      void nodeGraphApi
                                        .setEdgeReportMode(targetId, opt.id, selectedWorkspaceId)
                                        .then((next) => {
                                          setSnapshot(next);
                                          setStatusNotice(`Reporting set to ${opt.label}`);
                                        })
                                        .catch((err) =>
                                          setError(
                                            err instanceof Error ? err.message : String(err),
                                          ),
                                        );
                                    }}
                                    className={cn(
                                      "rounded px-1.5 py-1 text-[10.5px] font-medium transition-colors",
                                      active
                                        ? "bg-primary text-primary-foreground"
                                        : "bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground",
                                    )}
                                  >
                                    {opt.label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ) : null}

                        {targetActiveAssignment ? (
                          <button
                            type="button"
                            onClick={() => {
                              setContextMenu(null);
                              void nodeGraphApi
                                .cancelAssignment({
                                  assignmentId: targetActiveAssignment.id,
                                  workspaceId: selectedWorkspaceId,
                                  interrupt: true,
                                })
                                .then((next) => {
                                  setSnapshot(next);
                                  setStatusNotice("Assignment cancelled");
                                })
                                .catch((err) =>
                                  setError(err instanceof Error ? err.message : String(err)),
                                );
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-amber-400 hover:bg-amber-500/10"
                          >
                            <XIcon className="size-3.5" />
                            <span>Cancel assignment</span>
                          </button>
                        ) : null}

                        {hasOwner ? (
                          <button
                            type="button"
                            onClick={() => {
                              setContextMenu(null);
                              void nodeGraphApi
                                .disconnectEdge(targetId, selectedWorkspaceId)
                                .then((next) => setSnapshot(next));
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent"
                          >
                            <Link2OffIcon className="size-3.5" />
                            <span>Detach from parent</span>
                          </button>
                        ) : null}

                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null);
                            void removeNodesWithUndo([targetId]);
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-red-400 hover:bg-red-500/10"
                        >
                          <Trash2Icon className="size-3.5" />
                          <span>Remove from graph</span>
                        </button>
                      </>
                    ) : null}
                  </div>
                );
              })()
            : null}

          {/* Anchored Frame / Text Box Action Toolbar (exact legacy HAPI placement below selected annotation!) */}
          {selectedAnnotation && !contextMenu && annotationActionPoint ? (
            <div
              ref={annotationToolbarRef}
              data-graph-ui
              style={annotationActionPoint}
              className="absolute z-30 flex w-max items-center gap-1 rounded-xl border border-border bg-popover/95 p-1 text-xs shadow-xl backdrop-blur"
            >
              <button
                type="button"
                onClick={() =>
                  setEditingAnnotation({ before: selectedAnnotation, value: selectedAnnotation })
                }
                className="rounded-lg px-2.5 py-1.5 font-medium hover:bg-accent"
              >
                Edit
              </button>
              {selectedAnnotationHasParent ? (
                <button
                  type="button"
                  onClick={() =>
                    handleRemoveFromFrame(`${selectedAnnotation.kind}:${selectedAnnotation.id}`)
                  }
                  className="rounded-lg px-2.5 py-1.5 hover:bg-accent"
                >
                  Remove from frame
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => void handleDeleteAnnotation(selectedAnnotation)}
                className="rounded-lg px-2.5 py-1.5 text-red-400 hover:bg-red-500/10"
              >
                Delete
              </button>
            </div>
          ) : null}

          {/* Empty state */}
          {snapshot && snapshot.nodes.length === 0 && !loading ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
              <div
                data-graph-ui
                className="pointer-events-auto max-w-sm rounded-xl border border-border bg-background/90 p-5 text-center shadow-xl backdrop-blur"
              >
                <NetworkIcon className="mx-auto mb-2 size-7 text-primary" />
                <h2 className="text-sm font-semibold">This workspace has no nodes yet</h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  Add existing threads to the canvas or create frames and notes to organize agents.
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAddPanelOpen(true)}
                    className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                  >
                    Add Thread
                  </button>
                  {snapshot.hapiDbAvailable ? (
                    <button
                      type="button"
                      onClick={() => void handleImportHapi()}
                      className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent"
                    >
                      Sync from HAPI
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {/* Anchored Double-Click / Double-Tap / Right-Click Quick Add Menu (HAPI-style) */}
          {canvasAddMenu ? (
            <div
              data-graph-ui
              style={{ left: canvasAddMenu.x, top: canvasAddMenu.y }}
              onPointerDownCapture={() => {
                canvasAddMenuPointerDownRef.current = true;
              }}
              onKeyDownCapture={() => {
                canvasAddMenuPointerDownRef.current = true;
              }}
              onClickCapture={(event) => {
                if (
                  canvasAddMenu.fromTouch &&
                  !canvasAddMenuPointerDownRef.current &&
                  performance.now() - (canvasAddMenu.openedAt ?? 0) < 500
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setCanvasAddMenu(null);
                  return;
                }
                const buttons = Array.from(
                  event.currentTarget.querySelectorAll<HTMLButtonElement>(
                    "[data-canvas-add-option]",
                  ),
                );
                const idx = buttons.indexOf(event.target as HTMLButtonElement);
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (buttons.length === 0) return;
                  const next =
                    idx < 0
                      ? event.key === "ArrowDown"
                        ? 0
                        : buttons.length - 1
                      : (idx + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) %
                        buttons.length;
                  buttons[next]?.focus();
                } else if (
                  event.key === "Enter" &&
                  event.target instanceof HTMLInputElement &&
                  buttons[0]
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  buttons[0].click();
                }
              }}
              className="absolute z-[65] flex max-h-[min(360px,calc(100%-24px))] w-64 flex-col overflow-hidden rounded-xl border border-border bg-popover/98 p-1.5 text-xs text-popover-foreground shadow-2xl backdrop-blur"
            >
              <div className="px-2 py-1 text-[11px] font-semibold text-muted-foreground">
                Add to canvas
              </div>
              <input
                autoFocus={!canvasAddMenu.fromTouch}
                type="search"
                value={canvasAddQuery}
                onChange={(e) => setCanvasAddQuery(e.target.value)}
                placeholder="Search sessions or actions…"
                className="mx-1 mb-1.5 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-xs focus:border-primary focus:outline-none"
              />
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain">
                {(() => {
                  const q = canvasAddQuery.trim().toLowerCase();
                  const actions = [
                    {
                      id: "new-session",
                      label: "New session…",
                      keywords: "new create chat session thread",
                      icon: <MessageSquarePlusIcon className="size-3.5 text-primary" />,
                      emphasis: true,
                      run: () => {
                        const pt = canvasAddMenu.point;
                        setCanvasAddMenu(null);
                        setNewSessionPlacement({ point: pt });
                      },
                    },
                    {
                      id: "frame",
                      label: "Frame",
                      keywords: "frame group box",
                      icon: <SquareIcon className="size-3.5 text-blue-400" />,
                      emphasis: false,
                      run: () => handleAddAnnotation("frame", canvasAddMenu.point),
                    },
                    {
                      id: "note",
                      label: "Text box / note",
                      keywords: "text box note label sticky",
                      icon: <StickyNoteIcon className="size-3.5 text-amber-400" />,
                      emphasis: false,
                      run: () => handleAddAnnotation("text", canvasAddMenu.point),
                    },
                    {
                      id: "junction",
                      label: "Branch junction",
                      keywords: "branch junction dot reroute",
                      icon: <GitBranchIcon className="size-3.5 text-emerald-400" />,
                      emphasis: false,
                      run: () => handleAddJunction(canvasAddMenu.point),
                    },
                  ].filter(
                    (a) => !q || a.label.toLowerCase().includes(q) || a.keywords.includes(q),
                  );

                  return (
                    <>
                      {actions.map((action) => (
                        <button
                          key={action.id}
                          type="button"
                          data-canvas-add-option
                          onClick={action.run}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent focus:bg-accent focus:outline-none",
                            action.emphasis && "font-medium text-foreground",
                          )}
                        >
                          {action.icon}
                          <span>{action.label}</span>
                        </button>
                      ))}
                      {availableThreadsToAdd.length > 0 ? (
                        <>
                          {actions.length > 0 ? (
                            <div className="my-1 border-t border-border/60" />
                          ) : null}
                          <div className="px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">
                            Existing sessions
                          </div>
                          {availableThreadsToAdd.slice(0, 15).map((shell) => {
                            const badge = providerBadge(shell.providerInstanceId);
                            return (
                              <button
                                key={shell.id}
                                type="button"
                                data-canvas-add-option
                                onClick={() => {
                                  const pt = canvasAddMenu.point;
                                  setCanvasAddMenu(null);
                                  void placeSessionAt(shell.id, pt);
                                }}
                                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent focus:bg-accent focus:outline-none"
                              >
                                <span className="min-w-0 truncate">{shell.title}</span>
                                <span
                                  className={cn(
                                    "shrink-0 rounded border px-1.5 py-[1px] text-[9.5px]",
                                    badge.className,
                                  )}
                                >
                                  {badge.label}
                                </span>
                              </button>
                            );
                          })}
                        </>
                      ) : actions.length === 0 ? (
                        <p className="px-2 py-3 text-center text-[11px] text-muted-foreground">
                          No matching actions or sessions
                        </p>
                      ) : null}
                    </>
                  );
                })()}
              </div>
            </div>
          ) : null}

          {/* Rename Session Dialog */}
          {renamingSession ? (
            <div
              data-graph-ui
              onClick={() => {
                if (!renameBusy) setRenamingSession(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!renameBusy) setRenamingSession(null);
                }
              }}
              className="absolute inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
            >
              <form
                onClick={(e) => e.stopPropagation()}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (renameBusy) return;
                  const trimmed = renameDraft.trim();
                  if (!trimmed) {
                    setRenameError("Session name cannot be empty.");
                    return;
                  }
                  if (trimmed === renamingSession.initialTitle) {
                    setRenamingSession(null);
                    return;
                  }
                  setRenameBusy(true);
                  setRenameError(null);
                  void updateThreadMetadataCmd({
                    environmentId: renamingSession.environmentId,
                    input: { threadId: renamingSession.threadId, title: trimmed },
                  })
                    .then((res) => {
                      if (res._tag === "Failure") {
                        if (!isAtomCommandInterrupted(res)) {
                          const cause = squashAtomCommandFailure(res);
                          setRenameError(
                            cause instanceof Error
                              ? cause.message
                              : String(cause ?? "Failed to rename session."),
                          );
                        }
                        setRenameBusy(false);
                        return;
                      }
                      setRenameBusy(false);
                      setRenamingSession(null);
                    })
                    .catch((err) => {
                      setRenameError(err instanceof Error ? err.message : String(err));
                      setRenameBusy(false);
                    });
                }}
                className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-popover p-4 text-xs text-popover-foreground shadow-2xl"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <PencilIcon className="size-3.5 text-primary" />
                    <h3 className="text-sm font-semibold">Rename Session</h3>
                  </div>
                  <button
                    type="button"
                    disabled={renameBusy}
                    onClick={() => setRenamingSession(null)}
                    aria-label="Close rename dialog"
                    className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                  >
                    <XIcon className="size-4" />
                  </button>
                </div>
                <input
                  autoFocus
                  type="text"
                  maxLength={120}
                  value={renameDraft}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  placeholder="Session name"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                />
                {renameError ? (
                  <p className="rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-400">
                    {renameError}
                  </p>
                ) : null}
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={renameBusy}
                    onClick={() => setRenamingSession(null)}
                    className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={renameBusy || renameDraft.trim().length === 0}
                    className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-40"
                  >
                    {renameBusy ? "Saving…" : "Save"}
                  </button>
                </div>
              </form>
            </div>
          ) : null}

          {/* New Session Dialog (spawned from double-click, right-click, Shift+A, or Add drawer) */}
          {newSessionPlacement
            ? (() => {
                const ownerShell = ownerActiveThreadId ? shellById.get(ownerActiveThreadId) : null;
                return (
                  <NewGraphSessionModal
                    defaultEnvironmentId={ownerShell?.environmentId ?? defaultEnvironmentId}
                    defaultProjectId={ownerShell?.projectId ?? null}
                    defaultProviderInstanceId={ownerShell?.providerInstanceId ?? null}
                    defaultModel={ownerShell?.modelSelection?.model ?? null}
                    onClose={() => setNewSessionPlacement(null)}
                    onCreated={({ environmentId, threadId, openInChat }) => {
                      const pt = newSessionPlacement.point;
                      setNewSessionPlacement(null);
                      void placeSessionAt(threadId, pt).then(() => {
                        if (openInChat) {
                          openThreadTarget(environmentId, threadId);
                        }
                      });
                    }}
                  />
                );
              })()
            : null}

          {/* Add Drawer */}
          {addPanelOpen ? (
            <div
              data-graph-ui
              className="absolute top-14 right-2.5 left-2.5 z-40 flex max-h-[calc(100%-68px)] flex-col overflow-hidden rounded-xl border border-border bg-popover/98 shadow-2xl backdrop-blur sm:top-14 sm:right-3 sm:left-auto sm:w-72"
            >
              <div className="flex items-center justify-between border-b border-border px-3 py-2">
                <span className="text-xs font-semibold">Add to Canvas</span>
                <button
                  type="button"
                  onClick={() => setAddPanelOpen(false)}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>

              <div className="border-b border-border p-2">
                <button
                  type="button"
                  onClick={() => {
                    setAddPanelOpen(false);
                    const c = centerWorldPos();
                    setNewSessionPlacement({ point: { x: c.x + CARD_W / 2, y: c.y + CARD_H / 2 } });
                  }}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:opacity-90"
                >
                  <MessageSquarePlusIcon className="size-3.5" />
                  <span>New Session…</span>
                </button>
              </div>

              <div className="grid grid-cols-3 gap-1.5 border-b border-border p-2">
                <button
                  type="button"
                  onClick={() => handleAddAnnotation("frame")}
                  className="flex flex-col items-center gap-1 rounded-lg border border-border/70 p-2 text-[11px] hover:bg-accent"
                >
                  <SquareIcon className="size-4 text-blue-400" />
                  <span>Frame</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleAddAnnotation("text")}
                  className="flex flex-col items-center gap-1 rounded-lg border border-border/70 p-2 text-[11px] hover:bg-accent"
                >
                  <StickyNoteIcon className="size-4 text-amber-400" />
                  <span>Note</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleAddJunction()}
                  className="flex flex-col items-center gap-1 rounded-lg border border-border/70 p-2 text-[11px] hover:bg-accent"
                >
                  <GitBranchIcon className="size-4 text-emerald-400" />
                  <span>Junction</span>
                </button>
              </div>

              <div className="p-2">
                <input
                  type="text"
                  value={addSearch}
                  onChange={(e) => setAddSearch(e.target.value)}
                  placeholder="Search threads to add…"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs focus:border-primary focus:outline-none"
                />
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                {availableThreadsToAdd.length === 0 ? (
                  <p className="px-2 py-4 text-center text-xs text-muted-foreground">
                    {shells.length === 0
                      ? "No threads loaded yet."
                      : "All matching threads are already on this workspace."}
                  </p>
                ) : (
                  <div className="space-y-1">
                    {availableThreadsToAdd.map((shell) => {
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
                              .then((next) => setSnapshot(next))
                              .catch((err) =>
                                setError(err instanceof Error ? err.message : String(err)),
                              );
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-accent"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium">{shell.title}</div>
                            <div className="truncate text-[10px] text-muted-foreground">
                              {projectNameById.get(shell.projectId) ?? shell.modelSelection?.model}
                            </div>
                          </div>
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
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {/* Edit Annotation Dialog */}
          {editingAnnotation ? (
            <div
              data-graph-ui
              onClick={() => setEditingAnnotation(null)}
              className="absolute inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
            >
              <form
                onClick={(e) => e.stopPropagation()}
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveAnnotationEditor(
                    editingAnnotation.value,
                    editingAnnotation.before,
                  );
                }}
                className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-popover p-4 shadow-2xl"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold">
                    {editingAnnotation.value.kind === "frame" ? "Edit Frame" : "Edit Text Box"}
                  </h3>
                  <button
                    type="button"
                    onClick={() => setEditingAnnotation(null)}
                    className="rounded p-1 text-muted-foreground hover:bg-accent"
                  >
                    <XIcon className="size-4" />
                  </button>
                </div>
                {editingAnnotation.value.kind === "frame" ? (
                  <input
                    autoFocus
                    type="text"
                    maxLength={120}
                    value={editingAnnotation.value.text}
                    onChange={(e) =>
                      setEditingAnnotation({
                        ...editingAnnotation,
                        value: { ...editingAnnotation.value, text: e.target.value },
                      })
                    }
                    placeholder="Frame title…"
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs focus:border-primary focus:outline-none"
                  />
                ) : (
                  <textarea
                    autoFocus
                    rows={5}
                    maxLength={10000}
                    value={editingAnnotation.value.text}
                    onChange={(e) =>
                      setEditingAnnotation({
                        ...editingAnnotation,
                        value: { ...editingAnnotation.value, text: e.target.value },
                      })
                    }
                    placeholder="Note text…"
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs focus:border-primary focus:outline-none"
                  />
                )}
                <div className="flex items-center gap-2">
                  {(Object.keys(ANNOTATION_HEX) as NodeAnnotationColor[]).map((color) => (
                    <button
                      key={color}
                      type="button"
                      aria-label={color}
                      onClick={() =>
                        setEditingAnnotation({
                          ...editingAnnotation,
                          value: { ...editingAnnotation.value, color },
                        })
                      }
                      className={cn(
                        "flex size-7 items-center justify-center rounded-full border-2",
                        editingAnnotation.value.color === color
                          ? "border-white scale-110"
                          : "border-transparent opacity-75 hover:opacity-100",
                      )}
                    >
                      <span
                        className="size-5 rounded-full"
                        style={{ backgroundColor: ANNOTATION_HEX[color] }}
                      />
                    </button>
                  ))}
                </div>
                <div className="flex justify-end gap-2">
                  {editingAnnotation.before ? (
                    <button
                      type="button"
                      onClick={() => void handleDeleteAnnotation(editingAnnotation.before!)}
                      className="mr-auto rounded-md border border-red-500/40 px-2.5 py-1 text-xs text-red-400 hover:bg-red-500/10"
                    >
                      Delete
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setEditingAnnotation(null)}
                    className="rounded-md border border-border px-3 py-1 text-xs hover:bg-accent"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
                  >
                    Save
                  </button>
                </div>
              </form>
            </div>
          ) : null}

          {/* Legacy unlinked node inspector modal */}
          {selectedLegacyNode ? (
            <div
              data-graph-ui
              onClick={() => setSelectedLegacyNode(null)}
              className="absolute inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-md space-y-3 rounded-xl border border-border bg-popover p-4 shadow-2xl"
              >
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold">{selectedLegacyNode.title}</h3>
                    <p className="text-xs text-muted-foreground">
                      Session info ({selectedLegacyNode.flavor})
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedLegacyNode(null)}
                    className="rounded p-1 text-muted-foreground hover:bg-accent"
                  >
                    <XIcon className="size-4" />
                  </button>
                </div>
                <div className="space-y-1.5 rounded-lg bg-muted/50 p-2.5 font-mono text-[11px] text-muted-foreground">
                  {selectedLegacyNode.path ? (
                    <div className="flex items-start justify-between gap-2">
                      <span className="break-all">Directory: {selectedLegacyNode.path}</span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard
                            ?.writeText(selectedLegacyNode.path!)
                            .catch(() => {});
                          setStatusNotice(`Copied directory: ${selectedLegacyNode.path}`);
                        }}
                        className="shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground"
                        title="Copy directory path"
                      >
                        <CopyIcon className="size-3.5" />
                      </button>
                    </div>
                  ) : null}
                  {selectedLegacyNode.model ? <div>Model: {selectedLegacyNode.model}</div> : null}
                  {selectedLegacyNode.nativeSessionId ? (
                    <div className="truncate">Native ID: {selectedLegacyNode.nativeSessionId}</div>
                  ) : null}
                </div>
                <div className="flex justify-end">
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

          {/* Archive Off-Graph Sessions Modal */}
          {archiveOpen ? (
            <div
              data-graph-ui
              onClick={() => {
                if (!archiveBusy) setArchiveOpen(false);
              }}
              className="absolute inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="flex max-h-[min(85vh,640px)] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl"
              >
                <div className="flex items-center justify-between border-b border-border px-4 py-3">
                  <div>
                    <h3 className="text-sm font-semibold">Archive Off-Graph Sessions</h3>
                    <p className="text-[11px] text-muted-foreground">
                      Archive active top-level sessions that are not on the Node Graph. Running,
                      queued, pinned, side-chat and subagent sessions stay active.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={archiveBusy}
                    onClick={() => setArchiveOpen(false)}
                    className="rounded p-1 text-muted-foreground hover:bg-accent"
                  >
                    <XIcon className="size-4" />
                  </button>
                </div>

                <div className="space-y-2.5 border-b border-border/70 px-4 py-2.5 text-xs">
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        [
                          "off_graph_all",
                          `Off all graphs (${archivePreview?.counts.offGraphAll ?? "…"})`,
                        ],
                        [
                          "off_graph_active",
                          `Off this workspace (${archivePreview?.counts.offGraphActive ?? "…"})`,
                        ],
                      ] as const
                    ).map(([scopeKey, label]) => (
                      <button
                        key={scopeKey}
                        type="button"
                        disabled={archiveBusy}
                        onClick={() => {
                          setArchiveScope(scopeKey);
                          void loadArchivePreview(scopeKey, selectedWorkspaceId);
                        }}
                        className={cn(
                          "rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors",
                          archiveScope === scopeKey
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>
                      {archiveSelectedIds.size} of {archivePreview?.candidates.length ?? 0} selected
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={archiveBusy || !archivePreview?.candidates.length}
                        onClick={() =>
                          setArchiveSelectedIds(
                            new Set((archivePreview?.candidates ?? []).map((c) => c.threadId)),
                          )
                        }
                        className="underline hover:text-foreground disabled:opacity-40"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        disabled={archiveBusy || archiveSelectedIds.size === 0}
                        onClick={() => setArchiveSelectedIds(new Set())}
                        className="underline hover:text-foreground disabled:opacity-40"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
                  {archiveLoading ? (
                    <div className="py-8 text-center text-xs text-muted-foreground">
                      Scanning active sessions…
                    </div>
                  ) : !archivePreview || archivePreview.candidates.length === 0 ? (
                    <div className="py-8 text-center text-xs text-muted-foreground">
                      No active sessions match this filter.
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {archivePreview.candidates.map((cand) => {
                        const checked = archiveSelectedIds.has(cand.threadId);
                        const badge = providerBadge(cand.providerInstanceId);
                        const rel = formatCompactRelativeTime(cand.updatedAt);
                        return (
                          <label
                            key={cand.threadId}
                            className={cn(
                              "flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-xs transition-colors",
                              checked
                                ? "border-amber-500/40 bg-amber-500/5"
                                : "border-border/50 bg-muted/20 hover:bg-muted/40",
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={archiveBusy}
                              onChange={(e) => {
                                setArchiveSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(cand.threadId);
                                  else next.delete(cand.threadId);
                                  return next;
                                });
                              }}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-foreground">
                                {cand.title}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                                {rel ? <span>updated {rel} ago</span> : null}
                                {cand.workspaceNames.length > 0 ? (
                                  <span className="text-amber-400">
                                    · on {cand.workspaceNames.join(", ")}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <span
                              className={cn(
                                "shrink-0 rounded border px-1.5 py-0.5 text-[10px]",
                                badge.className,
                              )}
                            >
                              {badge.label}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
                  <button
                    type="button"
                    disabled={archiveBusy}
                    onClick={() => setArchiveOpen(false)}
                    className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={archiveBusy || archiveSelectedIds.size === 0}
                    onClick={() => void handleRunArchive()}
                    className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-40"
                  >
                    <ArchiveIcon className="size-3.5" />
                    <span>
                      {archiveBusy
                        ? "Archiving…"
                        : `Archive ${archiveSelectedIds.size} session${archiveSelectedIds.size === 1 ? "" : "s"}`}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {/* Prune Settled Sessions Modal */}
          {pruneOpen ? (
            <div
              data-graph-ui
              onClick={() => {
                if (!pruneBusy) setPruneOpen(false);
              }}
              className="absolute inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="flex max-h-[min(85vh,640px)] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl"
              >
                <div className="flex items-center justify-between border-b border-border px-4 py-3">
                  <div>
                    <h3 className="text-sm font-semibold">Prune Settled Sessions</h3>
                    <p className="text-[11px] text-muted-foreground">
                      Clean up finished sessions based on Node Graph membership. Active, queued, and
                      pinned threads are always protected.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={pruneBusy}
                    onClick={() => setPruneOpen(false)}
                    className="rounded p-1 text-muted-foreground hover:bg-accent"
                  >
                    <XIcon className="size-4" />
                  </button>
                </div>

                <div className="space-y-2.5 border-b border-border/70 px-4 py-2.5 text-xs">
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        [
                          "off_graph_all",
                          `Off all graphs (${prunePreview?.counts.offGraphAll ?? "…"})`,
                        ],
                        [
                          "off_graph_active",
                          `Off this workspace (${prunePreview?.counts.offGraphActive ?? "…"})`,
                        ],
                        ["on_graph", `On graph (${prunePreview?.counts.onGraph ?? "…"})`],
                      ] as const
                    ).map(([scopeKey, label]) => (
                      <button
                        key={scopeKey}
                        type="button"
                        disabled={pruneBusy}
                        onClick={() => {
                          setPruneScope(scopeKey);
                          void loadPrunePreview(scopeKey, selectedWorkspaceId);
                        }}
                        className={cn(
                          "rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors",
                          pruneScope === scopeKey
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 text-[11px]">
                    <input
                      type="checkbox"
                      checked={pruneDeleteProviderHistory}
                      disabled={pruneBusy}
                      onChange={(e) => setPruneDeleteProviderHistory(e.target.checked)}
                    />
                    <span>
                      Also delete native provider chats (Antigravity, Codex, Claude, OpenCode)
                    </span>
                  </label>

                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>
                      {pruneSelectedIds.size} of {prunePreview?.candidates.length ?? 0} selected
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={pruneBusy || !prunePreview?.candidates.length}
                        onClick={() =>
                          setPruneSelectedIds(
                            new Set((prunePreview?.candidates ?? []).map((c) => c.threadId)),
                          )
                        }
                        className="underline hover:text-foreground disabled:opacity-40"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        disabled={pruneBusy || pruneSelectedIds.size === 0}
                        onClick={() => setPruneSelectedIds(new Set())}
                        className="underline hover:text-foreground disabled:opacity-40"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
                  {pruneLoading ? (
                    <div className="py-8 text-center text-xs text-muted-foreground">
                      Scanning settled sessions…
                    </div>
                  ) : !prunePreview || prunePreview.candidates.length === 0 ? (
                    <div className="py-8 text-center text-xs text-muted-foreground">
                      No settled sessions match this filter.
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {prunePreview.candidates.map((cand) => {
                        const checked = pruneSelectedIds.has(cand.threadId);
                        const badge = providerBadge(cand.providerInstanceId);
                        const rel = formatCompactRelativeTime(cand.settledAt ?? cand.updatedAt);
                        return (
                          <label
                            key={cand.threadId}
                            className={cn(
                              "flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-xs transition-colors",
                              checked
                                ? "border-red-500/40 bg-red-500/5"
                                : "border-border/50 bg-muted/20 hover:bg-muted/40",
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={pruneBusy}
                              onChange={(e) => {
                                setPruneSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(cand.threadId);
                                  else next.delete(cand.threadId);
                                  return next;
                                });
                              }}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-foreground">
                                {cand.title}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                                {rel ? <span>settled {rel} ago</span> : null}
                                {cand.nativeSessions.length > 0 ? (
                                  <span>
                                    · {cand.nativeSessions.length} provider chat
                                    {cand.nativeSessions.length === 1 ? "" : "s"}
                                  </span>
                                ) : null}
                                {cand.workspaceNames.length > 0 ? (
                                  <span className="text-amber-400">
                                    · on {cand.workspaceNames.join(", ")}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <span
                              className={cn(
                                "shrink-0 rounded border px-1.5 py-0.5 text-[10px]",
                                badge.className,
                              )}
                            >
                              {badge.label}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
                  <button
                    type="button"
                    disabled={pruneBusy}
                    onClick={() => setPruneOpen(false)}
                    className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={pruneBusy || pruneSelectedIds.size === 0}
                    onClick={() => void handleRunPrune()}
                    className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-40"
                  >
                    <Trash2Icon className="size-3.5" />
                    <span>
                      {pruneBusy
                        ? "Pruning…"
                        : `Prune ${pruneSelectedIds.size} settled session${pruneSelectedIds.size === 1 ? "" : "s"}`}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {/* Floating bottom-left zoom / fit / undo toolbar (HAPI-style) */}
          <div
            data-graph-ui
            className="absolute bottom-2.5 left-2.5 z-20 flex items-center gap-0.5 rounded-xl border border-border/80 bg-popover/90 p-1 shadow-lg backdrop-blur-md sm:bottom-3 sm:left-3"
          >
            {/* Desktop: − | % | + | Fit | Undo | Redo | ? */}
            <div className="hidden items-center gap-0.5 sm:flex">
              <button
                type="button"
                aria-label="Zoom out"
                title="Zoom out"
                onClick={() => zoomTo((scale) => clampZoom(scale * 0.85))}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <MinusIcon className="size-4" />
              </button>
              <button
                type="button"
                title="Reset zoom to 100%"
                onClick={() => zoomTo(() => 1)}
                className="h-8 min-w-11 rounded-lg px-1.5 text-center text-[11px] font-medium tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span ref={zoomLabelRef}>{Math.round(viewport.scale * 100)}%</span>
              </button>
              <button
                type="button"
                aria-label="Zoom in"
                title="Zoom in"
                onClick={() => zoomTo((scale) => clampZoom(scale * 1.15))}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <PlusIcon className="size-4" />
              </button>
              <button
                type="button"
                onClick={fitView}
                aria-label="Fit graph to view"
                title="Fit all nodes in view"
                className="flex h-8 items-center justify-center rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                Fit
              </button>

              <span className="mx-0.5 h-4 w-px bg-border/70" />

              <button
                type="button"
                onClick={handleUndo}
                disabled={undoStack.length === 0}
                aria-label="Undo graph edit"
                title="Undo (Ctrl+Z)"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
              >
                <Undo2Icon className="size-4" />
              </button>
              <button
                type="button"
                onClick={handleRedo}
                disabled={redoStack.length === 0}
                aria-label="Redo graph edit"
                title="Redo (Ctrl+Shift+Z)"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
              >
                <Redo2Icon className="size-4" />
              </button>

              <span
                title="Drag empty space to box-select · Middle-drag to pan · Delete removes selected/hovered node · Drag frame border to move group · Drag input to empty space to unlink"
                className="flex h-8 w-7 cursor-help items-center justify-center rounded-lg text-muted-foreground/60 transition-colors hover:text-muted-foreground"
              >
                <InfoIcon className="size-3.5" />
              </span>
            </div>

            <GoalsButton />
            <SystemsButton />
            {/* Mobile: Fit | Auto-layout | Undo | Redo | Prune | Refresh */}
            <div className="flex items-center gap-0.5 sm:hidden">
              <button
                type="button"
                onClick={fitView}
                aria-label="Fit all nodes in view"
                className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Maximize2Icon className="size-4" />
              </button>
              <button
                type="button"
                onClick={() => void handleAutoLayout()}
                aria-label="Auto-arrange nodes"
                className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <LayoutGridIcon className="size-4" />
              </button>
              <button
                type="button"
                onClick={handleUndo}
                disabled={undoStack.length === 0}
                aria-label="Undo"
                className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
              >
                <Undo2Icon className="size-4" />
              </button>
              <button
                type="button"
                onClick={handleRedo}
                disabled={redoStack.length === 0}
                aria-label="Redo"
                className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
              >
                <Redo2Icon className="size-4" />
              </button>
              <button
                type="button"
                onClick={openArchiveDialog}
                aria-label="Archive off-graph sessions"
                className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <ArchiveIcon className="size-4" />
              </button>
              <button
                type="button"
                onClick={openPruneDialog}
                aria-label="Prune settled sessions"
                className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Trash2Icon className="size-4" />
              </button>
              <button
                type="button"
                onClick={() => void loadSnapshot(selectedWorkspaceId)}
                aria-label="Refresh graph"
                className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <RefreshCwIcon className={cn("size-4", loading && "animate-spin")} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
