import { useEffect, useSyncExternalStore } from "react";

import { requestJson } from "./nodeGraphApi";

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
  readonly build?: string | null;
  /** The next task waits for the owner until then. */
  readonly holdUntil?: number | null;
  /** Agreed parts that can't be made as agreed. Nothing replaces them until the owner answers. */
  readonly parts?: readonly string[] | null;
  readonly status: "open" | "closed";
  readonly answer: string | null;
  readonly createdAt: number;
}

export interface Goal {
  readonly id: string;
  readonly title: string;
  readonly result: string;
  readonly doneWhen: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly met: boolean;
    /** The proof that verdict stands on. */
    readonly metBy: string | null;
  }>;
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

export interface GoalProof {
  readonly id: string;
  /** Null, or no longer in the list, when it matches no requirement. */
  readonly criterionId: string | null;
  readonly taskId: string | null;
  readonly text: string;
  /** The build, test or clip that shows it. */
  readonly proof: string | null;
  /** What the requirement said at the time. */
  readonly wording: string | null;
  readonly at: number;
}

export interface CleanupResult {
  readonly subagents: number;
  readonly conversations: number;
  readonly bytes: number;
}

export interface GoalBoard {
  readonly goals: readonly Goal[];
  readonly managerId: string | null;
  readonly cleanup: {
    readonly approved: boolean;
    readonly running: boolean;
    readonly last: (CleanupResult & { readonly at: number }) | null;
  };
}

interface State {
  readonly open: boolean;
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

let state: State = { open: typeof window !== "undefined" && readOpen(), board: null, error: null };
const listeners = new Set<() => void>();
let timer: number | undefined;
/** Open views that draw goals live, besides the board itself. */
let watching = 0;
let raw = "";

const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
};
/** An unchanged board keeps its identity, so an open board does not redraw on every read. */
const receive = (board: GoalBoard) => {
  const next = JSON.stringify(board);
  if (next === raw && state.error === null) return;
  raw = next;
  set({ board, error: null });
};

export async function refreshGoals() {
  try {
    receive(await requestJson<GoalBoard>("/api/foreman/goals"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== state.error) set({ error: message });
  }
}

function schedule() {
  window.clearTimeout(timer);
  timer = window.setTimeout(
    async () => {
      if (!document.hidden) await refreshGoals();
      if (listeners.size > 0) schedule();
    },
    state.open || watching > 0 ? 4_000 : 20_000,
  );
}

const onVisible = () => {
  if (!document.hidden) void refreshGoals();
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshGoals();
    schedule();
    document.addEventListener("visibilitychange", onVisible);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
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
export function useLiveGoals() {
  useEffect(() => {
    watching++;
    void refreshGoals();
    schedule();
    return () => void watching--;
  }, []);
  return useGoals();
}

export function setGoalsOpen(open: boolean) {
  try {
    localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  } catch {
    // The board still opens; it just won't be remembered.
  }
  set({ open });
  if (open) {
    void refreshGoals();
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
