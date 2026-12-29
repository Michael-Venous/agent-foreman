import { useEffect, useSyncExternalStore } from "react";

import { folderPath, goalTree, type GoalTree } from "./goalFolders";
import { threadNodes } from "@t3tools/shared/nodeFrames";
import { nodeGraphApi, requestJson, type NodeGraphSnapshot } from "./nodeGraphApi";

export type GoalStatus = "draft" | "active" | "paused" | "review" | "done";
export type GoalTaskStatus =
  | "waiting"
  | "preparing"
  | "working"
  | "gate"
  | "stuck"
  | "done"
  | "cancelled";

/** Something the owner said about a task, or the manager's own pause. */
export interface OwnerWord {
  readonly kind: "pause" | "before" | "go" | "decision";
  readonly words: string;
  readonly at: number;
  readonly by: "owner" | "manager";
  /** The chat it was said in, or null for a button. */
  readonly thread: string | null;
}

export interface GoalTask {
  readonly id: string;
  readonly kind: "work" | "check";
  readonly title: string;
  /** The heading it is shown under in its goal. Older servers omit this. */
  readonly phase?: string | null;
  readonly brief: string;
  readonly threadId: string | null;
  readonly temporary: boolean;
  readonly after: readonly string[];
  readonly ownerGate: boolean;
  /** Devices it can use, best first. Null when nobody said. */
  readonly devices?: readonly string[] | null;
  /** It needs all of them at once, not any one. */
  readonly allDevices?: boolean;
  /** It may use them while they belong to another task. */
  readonly shared?: boolean;
  /** Takes much of the main PC's memory. */
  readonly heavy?: boolean;
  /** The devices that are its alone now. */
  readonly has?: readonly string[];
  readonly held?: string | null;
  readonly status: GoalTaskStatus;
  readonly wait: string | null;
  readonly summary: string | null;
  readonly files: readonly string[];
  /** The commit or version of its result, and where that is installed. */
  readonly build?: string | null;
  /** How it is judged, when the manager said so. */
  readonly judge?: {
    readonly measure: string;
    readonly reference?: string;
    readonly now?: string;
    readonly target?: string;
    readonly minimum?: string;
    readonly hours?: number;
    readonly fallback?: string;
  } | null;
  /** Its best measured round, or the final number and what that reaches. */
  readonly standing?: string | null;
  readonly startedAt: number | null;
  /** This task rests while the others of its goal go on. */
  readonly pause?: OwnerWord | null;
  /** Steps that wait for the owner, and what they decided in chat. Oldest first. */
  readonly words?: readonly OwnerWord[];
}

export interface GoalDecision {
  readonly question: string;
  readonly recommend: "yes" | "no";
  readonly yesMeans: string;
  readonly noMeans: string;
  readonly reason: string;
}

export interface GoalItem {
  readonly id: string;
  readonly taskId: string | null;
  readonly kind: "question" | "look" | "idea" | "extra" | "finding" | "leftover" | "review";
  readonly text: string;
  readonly files: readonly string[];
  readonly forManager: boolean;
  /** The task whose result answers this question. */
  readonly fixId: string | null;
  /** The picture or clip to compare a look with. */
  readonly reference?: string | null;
  /** One sentence on what its first picture or clip shows. */
  readonly caption?: string | null;
  readonly build?: string | null;
  /** The next task waits for the owner until then. */
  readonly holdUntil?: number | null;
  /** Agreed parts that can't be made as agreed. Nothing replaces them until the owner answers. */
  readonly parts?: readonly string[] | null;
  /** How much of the goal the question keeps back. */
  readonly holdScope?: "goal" | "task";
  /** The choice in fixed fields. Without it, the card reads the text. */
  readonly decision?: GoalDecision | null;
  readonly status: "open" | "closed";
  readonly answer: string | null;
  readonly createdAt: number;
}

export interface Goal {
  readonly managerReview?: boolean;
  readonly id: string;
  readonly title: string;
  readonly result: string;
  readonly doneWhen: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly met: boolean;
    /** The proof that verdict stands on. */
    readonly metBy: string | null;
    /** Each is judged by itself; meeting the line takes a comparison across them. */
    readonly platforms?: readonly string[];
  }>;
  /** What stands for each platform, by requirement id. */
  readonly coverage?: Readonly<Record<string, readonly PlatformState[]>>;
  readonly boundaries: string;
  readonly approach: string;
  readonly check: boolean;
  /** Goals that must be done before this one starts. */
  readonly after: readonly string[];
  /** Where the owner put its dot, measured from its first session's card. */
  readonly place: { readonly dx: number; readonly dy: number } | null;
  readonly managerId: string | null;
  readonly rank: number;
  readonly status: GoalStatus;
  /** Null until the owner approved it, also while a draft is paused. */
  readonly approval?: string | null;
  readonly summary: string | null;
  readonly finishedAt: number | null;
  /** False when it finished by itself and the owner hasn't looked yet. */
  readonly seen?: boolean;
  /** Nothing in it waits for the owner any more; it closes once its loose ends are settled. */
  readonly accepted?: boolean;
  readonly tasks: readonly GoalTask[];
  readonly items: readonly GoalItem[];
  /** What each task last said about each requirement, oldest first. */
  readonly proofs: readonly GoalProof[];
}

export interface PlatformState {
  readonly name: string;
  readonly state: "met" | "not met" | "reported" | "redoing" | "open";
}

export interface GoalProof {
  readonly id: string;
  /** Null, or no longer in the list, when it matches no requirement. */
  readonly criterionId: string | null;
  readonly taskId: string | null;
  readonly text: string;
  /** The build, test or clip that shows it. */
  readonly proof: string | null;
  readonly met?: boolean | null;
  /** The platform it is about, or "all" for the comparison across them. */
  readonly platform?: string | null;
  /** What the requirement said at the time. */
  readonly wording: string | null;
  readonly at: number;
}

export interface CleanupResult {
  readonly subagents: number;
  readonly conversations: number;
  readonly bytes: number;
}

export interface OffGraphCleanupResult {
  readonly at: string;
  readonly minInactiveDays: number;
  readonly deleted: number;
  readonly skipped?: number;
  readonly providerFilesDeleted?: number;
  readonly providerDbRowsDeleted?: number;
  readonly attachmentFilesDeleted?: number;
}

export interface ScheduleCheckRecord {
  readonly at: string;
  readonly note: string;
}

export type TasksTab = "goals" | "schedules";

export interface GoalBoard {
  /** Pending task IDs from the last scheduler pass. Older servers omit this. */
  readonly queueOrder?: readonly string[];
  readonly goals: readonly Goal[];
  readonly managerId: string | null;
  readonly cleanup: {
    readonly approved: boolean;
    readonly running: boolean;
    readonly last: (CleanupResult & { readonly at: number }) | null;
    readonly offGraph?: {
      readonly enabled: boolean;
      readonly minInactiveDays: number;
      readonly last: OffGraphCleanupResult | null;
    };
  };
  readonly scheduleChecks?: Readonly<Record<string, ScheduleCheckRecord>>;
}

/** Tasks and Nodes share the tree, but each has its own expansion and selection. */
interface Opened {
  /** Explicitly collapsed folders, by frame. Everything else starts expanded. */
  readonly closedFolders: ReadonlySet<string>;
  /** The goal being read. */
  readonly picked: string | null;
}

interface State extends Opened {
  readonly graphOpened: Opened;
  /** Goals whose temporary sessions have their own cards on the graph. */
  readonly shownWorkers: ReadonlySet<string>;
  readonly open: boolean;
  readonly tab: TasksTab;
  /** The goals in the owner's frames. Null until the graph was read. */
  readonly tree: GoalTree | null;
  readonly board: GoalBoard | null;
  readonly error: string | null;
}

const OPEN_KEY = "t3:goals-open";
const readOpen = () => {
  try {
    return localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
};

const OPENED_KEY = "t3:goal-folders";
const GRAPH_OPENED_KEY = "t3:node-graph-folders";
type Surface = "tasks" | "graph";
const readOpened = (key: string): Opened => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as {
      closed?: string[];
      picked?: string | null;
    };
    return { closedFolders: new Set(saved.closed), picked: saved.picked ?? null };
  } catch {
    return { closedFolders: new Set(), picked: null };
  }
};

const WORKERS_KEY = "t3:node-graph-workers";
const readWorkers = (): ReadonlySet<string> => {
  try {
    return new Set(JSON.parse(localStorage.getItem(WORKERS_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
};

let state: State = {
  ...readOpened(OPENED_KEY),
  graphOpened: readOpened(GRAPH_OPENED_KEY),
  shownWorkers: readWorkers(),
  open: typeof window !== "undefined" && readOpen(),
  tab: "goals",
  tree: null,
  board: null,
  error: null,
};
const listeners = new Set<() => void>();
let timer: number | undefined;
/** Open views that draw goals live, besides the board itself. */
let watching = 0;
let raw = "";

const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
};
type Frames = Pick<NodeGraphSnapshot, "nodes" | "annotations" | "legacyMeta">;
let frames: Frames | null = null;
let rawFrames = "";
/** Open graphs. They hand over their frames, so the panel doesn't read them again. */
let graphs = 0;
const treeOf = (board: GoalBoard | null) =>
  board && frames
    ? goalTree(
        board.goals,
        frames.annotations,
        threadNodes(new Set(frames.nodes.map((n) => n.nodeId)), frames.legacyMeta),
      )
    : null;

/** Takes the frames and cards of the graph on screen. */
export function receiveFrames(graph: Frames) {
  const next = JSON.stringify([
    graph.nodes.map((n) => n.nodeId),
    graph.annotations.filter((a) => a.kind === "frame"),
    graph.legacyMeta,
  ]);
  if (next === rawFrames) return;
  rawFrames = next;
  frames = graph;
  set({ tree: treeOf(state.board) });
}

async function refreshFrames() {
  if (graphs > 0 || (!state.open && watching === 0)) return;
  try {
    const graph = await nodeGraphApi.get();
    if (graphs === 0) receiveFrames(graph);
  } catch {
    // The last frames stay. Without any, all goals show at the top until the next read.
    if (!frames) receiveFrames({ nodes: [], annotations: [], legacyMeta: {} });
  }
}

/** The graph on screen decides which frames the panel shows. */
export function useGraphFrames(graph: Frames | null) {
  useEffect(() => {
    graphs++;
    return () => void graphs--;
  }, []);
  useEffect(() => {
    if (graph) receiveFrames(graph);
  }, [graph]);
}

const setOpened = (opened: Opened, surface: Surface) => {
  try {
    localStorage.setItem(
      surface === "graph" ? GRAPH_OPENED_KEY : OPENED_KEY,
      JSON.stringify({ closed: [...opened.closedFolders], picked: opened.picked }),
    );
  } catch {
    // It still opens; it just won't be remembered.
  }
  set(surface === "graph" ? { graphOpened: opened } : opened);
};

/** The flat goals list can open a goal without touching the folder layout. */
export function pickGoal(goalId: string | null, surface: Surface = "tasks", revealFolders = true) {
  const above = revealFolders && goalId && state.tree ? folderPath(state.tree, goalId) : [];
  const closedFolders = new Set((surface === "graph" ? state.graphOpened : state).closedFolders);
  for (const folder of above) closedFolders.delete(folder.id);
  setOpened({ picked: goalId, closedFolders }, surface);
}

/** Collapses or expands a folder. A goal that is read in it closes with it. */
export function toggleFolder(id: string, surface: Surface = "tasks") {
  const current = surface === "graph" ? state.graphOpened : state;
  const closedFolders = new Set(current.closedFolders);
  if (!closedFolders.delete(id)) closedFolders.add(id);
  const hidden =
    current.picked !== null &&
    state.tree !== null &&
    closedFolders.has(id) &&
    folderPath(state.tree, current.picked).some((f) => f.id === id);
  setOpened({ closedFolders, picked: hidden ? null : current.picked }, surface);
}

/** Gives a goal's temporary sessions their cards on the graph, or folds them into the goal again. */
export function toggleWorkers(goalId: string) {
  const shownWorkers = new Set(state.shownWorkers);
  if (!shownWorkers.delete(goalId)) shownWorkers.add(goalId);
  try {
    localStorage.setItem(WORKERS_KEY, JSON.stringify([...shownWorkers]));
  } catch {
    // They still show; it just won't be remembered.
  }
  set({ shownWorkers });
}

// A poll that started before a successful action must not put old checks back.
let reading: Promise<void> | null = null;

/** An unchanged board keeps its identity, so an open board does not redraw on every read. */
const receive = (board: GoalBoard) => {
  reading = null;
  const next = JSON.stringify(board);
  if (next === raw && state.error === null) return;
  raw = next;
  set({ board, tree: treeOf(board), error: null });
};

export function refreshGoals(): Promise<void> {
  if (reading) return reading;
  const pending = requestJson<GoalBoard>("/api/foreman/goals").then(
    (board) => {
      if (reading === pending) receive(board);
    },
    (error: unknown) => {
      if (reading !== pending) return;
      reading = null;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== state.error) set({ error: message });
    },
  );
  reading = pending;
  return pending;
}

/** The board as the server has it now, or null when it can't be read. */
export async function readGoalsNow(): Promise<GoalBoard | null> {
  await refreshGoals();
  return state.error === null ? state.board : null;
}

function schedule() {
  window.clearTimeout(timer);
  if (listeners.size === 0) return;
  timer = window.setTimeout(
    async () => {
      if (!document.hidden) await Promise.all([refreshGoals(), refreshFrames()]);
      if (listeners.size > 0) schedule();
    },
    state.open || watching > 0 ? 4_000 : 20_000,
  );
}

const onVisible = () => {
  if (document.hidden) return;
  void refreshGoals();
  void refreshFrames();
};
/** Sync each surface only with its own other windows. */
const onStorage = (event: StorageEvent) => {
  if (event.key === OPENED_KEY) set(readOpened(OPENED_KEY));
  if (event.key === GRAPH_OPENED_KEY) set({ graphOpened: readOpened(GRAPH_OPENED_KEY) });
  if (event.key === WORKERS_KEY) set({ shownWorkers: readWorkers() });
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshGoals();
    void refreshFrames();
    schedule();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("storage", onStorage);
    }
  };
}

export const useGoals = () =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );

/** The board, read often enough for lines and dots that move with the work. */
export function useLiveGoals(view: "graph" | "tasks" = "graph") {
  useEffect(() => {
    watching++;
    void refreshGoals();
    // The opener closes its drawer before a standalone Tasks page mounts.
    if (view === "tasks") void refreshFrames();
    schedule();
    return () => void watching--;
  }, [view]);
  return useGoals();
}

export function setTasksTab(tab: TasksTab) {
  if (state.tab !== tab) set({ tab });
}

export function setGoalsOpen(open: boolean) {
  try {
    localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  } catch {
    // The board still opens; it just won't be remembered.
  }
  set(open ? { open, tab: "goals" } : { open });
  if (open) {
    void refreshGoals();
    void refreshFrames();
    schedule();
  }
}

/** Deletes the listed sessions in the background; the board shows when it is done. */
export async function startCleanup(ids: readonly string[]) {
  receive(
    await requestJson<GoalBoard>("/api/foreman/cleanup", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  );
}

/** Sends one change and shows the board it returns. Throws with the server's reason. */
export async function goalAction(body: Readonly<Record<string, unknown>>) {
  receive(
    await requestJson<GoalBoard>("/api/foreman/goals", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}
