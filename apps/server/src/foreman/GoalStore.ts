import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { boardAudit, type GoalAudit } from "./GoalAudit.ts";
import type { GoalDevice } from "./GoalHardware.ts";
import type { WordKind } from "./GoalWords.ts";
import { PushStore } from "./PushStore.ts";

/** draft: being planned. active: approved by the owner. review: checked and waiting for the owner. */
export type GoalStatus = "draft" | "active" | "paused" | "review" | "done";
/** waiting: not started. preparing: saving notes or compacting first. gate: finished, owner decides. */
export type GoalTaskStatus =
  | "waiting"
  | "preparing"
  | "working"
  | "gate"
  | "stuck"
  | "done"
  | "cancelled";
/** auto keeps the conversation for the same goal and clears it for a new one. */
export type GoalTaskContext = "auto" | "keep" | "compact" | "clear";
export type GoalItemKind =
  | "question"
  | "look"
  | "idea"
  | "extra"
  | "finding"
  | "leftover"
  | "review";

/** One requirement of a goal. Its id stays when the list is reordered, added to or reworded. */
export interface GoalCriterion {
  readonly id: string;
  readonly text: string;
  readonly met: boolean;
  /** The proof that verdict stands on. Without one it is open. */
  readonly metBy: string | null;
  /** Each needs its own verdict before one on all of them can meet it. Absent for a plain one. */
  readonly platforms?: readonly string[];
}
export const criterion = (line: string): GoalCriterion => ({
  id: `r-${randomBytes(3).toString("hex")}`,
  text: line,
  met: false,
  metBy: null,
});

/** What one report said about one requirement. Rows are only ever added. */
export interface GoalProof {
  readonly id: string;
  readonly goalId: string;
  /** Null when it is about the task alone, or when nobody can tell which requirement it was for. */
  readonly criterionId: string | null;
  /** Null for proof from before tasks kept their own. */
  readonly taskId: string | null;
  readonly text: string;
  /** The build, test or clip that shows it. */
  readonly proof: string | null;
  /** The verdict of a check, or of the work itself in a goal without one. */
  readonly met: boolean | null;
  /** The platform it is about, "all" for the comparison across them, or null when none was named. */
  readonly platform: string | null;
  /** What the requirement said at the time. */
  readonly wording: string | null;
  readonly at: number;
}

export interface GoalPlace {
  readonly dx: number;
  readonly dy: number;
}

export interface Goal {
  readonly id: string;
  readonly managerId: string | null;
  readonly title: string;
  readonly result: string;
  readonly doneWhen: readonly GoalCriterion[];
  readonly boundaries: string;
  readonly approach: string;
  readonly check: boolean;
  /** Goals that must be done before any of this one's tasks start. */
  readonly after: readonly string[];
  /** Where the owner put it on the node graph, measured from its first session. */
  readonly place: GoalPlace | null;
  readonly rank: number;
  readonly status: GoalStatus;
  readonly approval: string | null;
  readonly checkFailures: number;
  readonly summary: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly finishedAt: number | null;
  /** False when it closed by itself and the owner has not opened it since. */
  readonly seen: boolean;
  /** Passed and accepted, or nothing in it is the owner's to decide. It closes once no loose end is open. */
  readonly accepted: boolean;
}

/** How a task is judged. `measure` alone is enough; the rest is what the manager knows. */
export interface GoalJudge {
  readonly measure: string;
  /** A picture or clip that shows what good looks like. */
  readonly reference?: string | undefined;
  /** What customers have now. */
  readonly now?: string | undefined;
  readonly target?: string | undefined;
  readonly minimum?: string | undefined;
  /** Time limit in hours of work; waiting for a device doesn't count. */
  readonly hours?: number | undefined;
  /** What ships if it misses the minimum. */
  readonly fallback?: string | undefined;
  /** Lower numbers are better. */
  readonly lower?: boolean | undefined;
}

export interface GoalRound {
  readonly at: number;
  /** Null for proof without a number, and for a new plan. */
  readonly value: number | null;
  readonly text: string;
  readonly files: readonly string[];
  readonly plan?: true;
  readonly diagnostic?: number;
  readonly reason?: string;
  readonly build?: string;
}

/** What code keeps about a task's measured rounds. `GoalRounds.ts` reads and changes it. */
export interface GoalProgress {
  /** Set on production handoffs. Undefined uses final Blender file detection. */
  readonly projectCleanup?: boolean;
  readonly minFreeGiB?: number | null;
  /** Set by the manager on QA that may end with the release blocked, see `GoalQualification.ts`. */
  readonly qualification?: boolean;
  /** What failed in it and hasn't passed since. */
  readonly blocked?: readonly import("./GoalQualification.ts").FailedPart[];
  readonly batch?: import("./GoalBatch.ts").BatchGrant | null;
  /** What ends the manager's hold, see `GoalHolds.ts`. Its reason is in `held`. */
  readonly hold?: {
    readonly until: string;
    readonly at: number;
    readonly told?: boolean;
  } | null;
  readonly reviewAt?: number;
  readonly scoreFrom?: number;
  readonly rounds: readonly GoalRound[];
  /** Milliseconds in a turn or with an own job on a device. */
  readonly worked: number;
  /** Measured rounds when the reviewer last looked. */
  readonly read: number;
  readonly half: boolean;
  /** Its session was asked for a measure. */
  readonly asked: boolean;
  /** The manager heard that the time limit passed. */
  readonly over: boolean;
  /** The reviewer said to change, and the session has not answered yet. */
  readonly due: boolean;
  readonly verdict: string | null;
  /** Small points of a reviewer who said go. They wait for the next message to its session. */
  readonly advice?: string | null;
  readonly final: number | null;
  /** The review before it started, or null when it had none yet. */
  readonly start: GoalReviewed | null;
  /** When a review was logged that still lacks what came of it. */
  readonly unanswered: number | null;
}

/** What the independent reviewer said about a task before it started. */
export interface GoalReviewed {
  /** When it was logged. */
  readonly at: number;
  /** When the reviewer was asked, so what the owner said later counts as newer. */
  readonly asked: number;
  /** The plan it was about, see `planOf` in GoalEngine. */
  readonly plan: string;
  /** Null when it could not be reviewed. */
  readonly verdict: "go" | "change" | "ask owner" | null;
  /** The item the manager answers, when it found something. */
  readonly itemId: string | null;
}
export const noProgress: GoalProgress = {
  rounds: [],
  worked: 0,
  read: 0,
  half: false,
  asked: false,
  over: false,
  due: false,
  verdict: null,
  final: null,
  start: null,
  unanswered: null,
};

/** Something the owner said that counts for a task, or a pause. */
export interface OwnerWord {
  readonly kind: WordKind;
  readonly words: string;
  readonly at: number;
  readonly by: "owner" | "manager";
  /** The chat they said it in, or null for a button. */
  readonly thread: string | null;
  readonly link: string | null;
  /** On a pause: the owner wrote on without a go, so they are asked ("due"), were asked, or said no. */
  readonly asked?: string;
  /** On a manager's pause: what ends it, see `GoalHolds.ts`. */
  readonly until?: string;
  /** What the manager heard about `until`: it is over, or it rests itself and so won't end alone. */
  readonly told?: "ended" | "paused";
}
const WORDS_KEPT = 10;

export interface GoalTask {
  readonly id: string;
  readonly goalId: string;
  readonly kind: "work" | "check";
  readonly title: string;
  /** The heading it is shown under in its goal. It decides nothing about when it runs. */
  readonly phase: string | null;
  readonly brief: string;
  readonly threadId: string | null;
  readonly temporary: boolean;
  readonly under: string | null;
  readonly context: GoalTaskContext;
  readonly after: readonly string[];
  readonly ownerGate: boolean;
  readonly model: { readonly instanceId: string; readonly model: string } | null;
  /** Devices it can use, best first. Empty for no device jobs at all, null when nobody said. */
  readonly devices: readonly GoalDevice[] | null;
  /** What it was planned with, when its session gave a device back early with `gpu drop`. */
  readonly dropped: readonly GoalDevice[] | null;
  /** It needs all of `devices` at once. Otherwise any one will do. */
  readonly allDevices: boolean;
  readonly maxDevices: number;
  /** The manager lets it run short jobs on `devices` while they belong to another task. */
  readonly shared: boolean;
  /** Takes much of its host PC's memory (main, render or worker PC), so only one such task runs there at a time. */
  readonly heavy: boolean;
  /**
   * The devices that are its alone: `gpu` refuses everyone else. Kept for the next task in line
   * while it waits, and given back whenever it stops running.
   */
  readonly has: readonly GoalDevice[];
  /** The access its session was last told about, see `accessOf`. */
  readonly told: readonly string[];
  /** Why the manager holds it back. */
  readonly held: string | null;
  /** Set while this task alone is paused; the rest of its goal goes on. */
  readonly pause: OwnerWord | null;
  /** Steps that wait for the owner, and what they decided in chat. Oldest first. */
  readonly words: readonly OwnerWord[];
  readonly status: GoalTaskStatus;
  /** Why it has not started or moved, shown on the board. */
  readonly wait: string | null;
  /** What the owner, checker or manager wants changed; sent when the task starts again. */
  readonly note: string | null;
  readonly prepRunId: string | null;
  readonly nudges: number;
  /** The worker waits on a long job until then, so silence is expected. */
  readonly holdUntil: number | null;
  /** What it said it waits on. `wait` shows its turn until that has ended. */
  readonly announced: string | null;
  readonly round: number;
  readonly summary: string | null;
  readonly files: readonly string[];
  /** The commit or version of its result, and where that is installed. */
  readonly build: string | null;
  readonly judge: GoalJudge | null;
  readonly progress: GoalProgress;
  readonly startedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A choice for the owner in parts, so that a card needn't read them out of its text. */
export interface GoalDecision {
  readonly question: string;
  readonly recommend: "yes" | "no";
  readonly yesMeans: string;
  readonly noMeans: string;
  readonly reason: string;
}

export interface GoalItem {
  readonly id: string;
  readonly goalId: string;
  readonly taskId: string | null;
  readonly kind: GoalItemKind;
  readonly text: string;
  readonly files: readonly string[];
  /** A question for the manager, so it never shows as waiting for the owner. */
  readonly forManager: boolean;
  /** The task that settles this question; its result is the answer. */
  readonly fixId: string | null;
  /** What a look shows, so that a newer look on the same thing replaces it. */
  readonly about: string | null;
  /** The picture or clip to compare it with. */
  readonly reference: string | null;
  /** One sentence for the owner on what its first picture or clip shows. */
  readonly caption: string | null;
  readonly build: string | null;
  /** The next task waits for the owner's answer until then. */
  readonly holdUntil: number | null;
  /**
   * Set on a question that says the agreed result can't be made: the parts it is about, or none by
   * name. Only the owner settles it, part by part.
   */
  readonly parts: readonly string[] | null;
  /** What an open hold on agreed parts keeps back: the whole goal, or its own task and what follows it. */
  readonly holdScope: "goal" | "task";
  readonly decision: GoalDecision | null;
  readonly status: "open" | "closed";
  readonly answer: string | null;
  readonly createdAt: number;
  /** Null while it is open, and for items closed before this was kept. */
  readonly closedAt: number | null;
}

export interface AgreedFile {
  /** With `#Heading` for one part of it. */
  readonly path: string;
  readonly text: string;
}

/** One version of what the owner agreed: their approval first, then each decision since. */
export interface GoalAgreed {
  readonly goalId: string;
  readonly version: number;
  readonly at: number;
  /** What they said, word for word. */
  readonly words: string;
  /** The parts a decision was about. */
  readonly parts: readonly string[] | null;
  /** The goal as it read then. */
  readonly goal: string;
  readonly files: readonly AgreedFile[];
}

export interface GoalWake {
  readonly id: number;
  readonly managerId: string;
  readonly text: string;
  readonly about: readonly string[];
  readonly createdAt: number;
}

/** What the owner or manager said about a result, for "accepted the first time". */
export interface GoalVerdict {
  readonly subject: string;
  readonly kind: "look" | "task" | "goal";
  readonly accepted: boolean;
  readonly by: "owner" | "manager";
  readonly text: string;
}

/** A session that continues once these `gpu submit` jobs have ended. It survives a restart. */
export interface GoalJobWait {
  readonly id: number;
  readonly threadId: string;
  readonly jobs: readonly string[];
  readonly createdAt: number;
}

export interface GoalView extends Goal {
  /** An administrative handoff or missing outcome is with the manager. */
  readonly managerReview?: boolean;
  readonly tasks: readonly GoalTask[];
  readonly items: readonly GoalItem[];
  readonly proofs: readonly GoalProof[];
}

const id = (prefix: string) => `${prefix}${randomBytes(4).toString("hex")}`;
const text = (value: unknown) => (typeof value === "string" ? value : "");
const nullable = (value: unknown) => (typeof value === "string" ? value : null);
const parse = <T>(value: unknown, fallback: T): T => {
  try {
    return typeof value === "string" ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
};

type Row = Record<string, unknown>;

const toGoal = (r: Row): Goal => ({
  id: text(r.id),
  managerId: nullable(r.manager_id),
  title: text(r.title),
  result: text(r.result),
  doneWhen: parse<GoalCriterion[]>(r.done_when, []).map(({ id, text, metBy, platforms }) => ({
    id,
    text,
    met: !!metBy,
    metBy: metBy ?? null,
    ...(platforms?.length ? { platforms } : {}),
  })),
  boundaries: text(r.boundaries),
  approach: text(r.approach),
  check: r.needs_check === 1,
  after: parse<string[]>(r.after_json, []),
  place: parse<GoalPlace | null>(r.place_json, null),
  rank: Number(r.rank),
  status: r.status as GoalStatus,
  approval: nullable(r.approval),
  checkFailures: Number(r.check_failures),
  summary: nullable(r.summary),
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
  finishedAt: r.finished_at === null ? null : Number(r.finished_at),
  seen: r.seen === 1,
  accepted: r.accepted === 1,
});

const toTask = (r: Row): GoalTask => ({
  id: text(r.id),
  goalId: text(r.goal_id),
  kind: r.kind as GoalTask["kind"],
  title: text(r.title),
  phase: nullable(r.phase),
  brief: text(r.brief),
  threadId: nullable(r.thread_id),
  temporary: r.temporary === 1,
  under: nullable(r.under_id),
  context: r.context as GoalTaskContext,
  after: parse<string[]>(r.after_json, []),
  ownerGate: r.owner_gate === 1,
  model: parse<GoalTask["model"]>(r.model_json, null),
  devices: parse<GoalTask["devices"]>(r.devices_json, null),
  dropped: parse<GoalTask["dropped"]>(r.dropped_json, null),
  allDevices: r.all_devices === 1,
  maxDevices: Number(r.max_devices),
  shared: r.shared === 1,
  heavy: r.heavy === 1,
  has: parse<GoalDevice[]>(r.has_json, []),
  told: parse<string[]>(r.told_json, []),
  held: nullable(r.held),
  pause: parse<OwnerWord | null>(r.pause_json, null),
  words: parse<OwnerWord[]>(r.words_json, []),
  status: r.status as GoalTaskStatus,
  wait: nullable(r.wait),
  note: nullable(r.note),
  prepRunId: nullable(r.prep_run_id),
  nudges: Number(r.nudges),
  holdUntil: r.hold_until === null ? null : Number(r.hold_until),
  announced: nullable(r.announced),
  round: Number(r.round),
  summary: nullable(r.summary),
  files: parse<string[]>(r.files_json, []),
  build: nullable(r.build),
  judge: parse<GoalJudge | null>(r.judge_json, null),
  progress: { ...noProgress, ...parse<Partial<GoalProgress>>(r.progress_json, {}) },
  startedAt: r.started_at === null ? null : Number(r.started_at),
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

const toItem = (r: Row): GoalItem => ({
  id: text(r.id),
  goalId: text(r.goal_id),
  taskId: nullable(r.task_id),
  kind: r.kind as GoalItemKind,
  text: text(r.text),
  files: parse<string[]>(r.files_json, []),
  forManager: r.for_manager === 1,
  fixId: nullable(r.fix_id),
  about: nullable(r.about),
  reference: nullable(r.reference),
  caption: nullable(r.caption),
  build: nullable(r.build),
  holdUntil: r.hold_until === null ? null : Number(r.hold_until),
  parts: parse<string[] | null>(r.parts_json, null),
  holdScope: r.hold_scope === "task" ? "task" : "goal",
  decision: parse<GoalDecision | null>(r.decision_json, null),
  status: r.status as GoalItem["status"],
  answer: nullable(r.answer),
  createdAt: Number(r.created_at),
  closedAt: r.closed_at === null ? null : Number(r.closed_at),
});

const toProof = (r: Row): GoalProof => ({
  id: text(r.id),
  goalId: text(r.goal_id),
  criterionId: nullable(r.criterion_id),
  taskId: nullable(r.task_id),
  text: text(r.text),
  proof: nullable(r.proof),
  met: r.met === null ? null : r.met === 1,
  platform: nullable(r.platform),
  wording: nullable(r.wording),
  at: Number(r.at),
});

export type GoalPatch = Partial<
  Omit<Goal, "id" | "createdAt" | "updatedAt" | "doneWhen"> & {
    doneWhen: readonly GoalCriterion[];
  }
>;
export type GoalTaskPatch = Partial<Omit<GoalTask, "id" | "goalId" | "createdAt" | "updatedAt">>;

const GOAL_COLUMNS: Record<keyof GoalPatch, readonly [string, (v: never) => unknown]> = {
  managerId: ["manager_id", (v) => v],
  title: ["title", (v) => v],
  result: ["result", (v) => v],
  doneWhen: ["done_when", (v) => JSON.stringify(v)],
  boundaries: ["boundaries", (v) => v],
  approach: ["approach", (v) => v],
  check: ["needs_check", (v) => (v ? 1 : 0)],
  after: ["after_json", (v) => JSON.stringify(v)],
  place: ["place_json", (v) => (v === null ? null : JSON.stringify(v))],
  rank: ["rank", (v) => v],
  status: ["status", (v) => v],
  approval: ["approval", (v) => v],
  checkFailures: ["check_failures", (v) => v],
  summary: ["summary", (v) => v],
  finishedAt: ["finished_at", (v) => v],
  seen: ["seen", (v) => (v ? 1 : 0)],
  accepted: ["accepted", (v) => (v ? 1 : 0)],
};

const TASK_COLUMNS: Record<keyof GoalTaskPatch, readonly [string, (v: never) => unknown]> = {
  kind: ["kind", (v) => v],
  title: ["title", (v) => v],
  phase: ["phase", (v) => v],
  brief: ["brief", (v) => v],
  threadId: ["thread_id", (v) => v],
  temporary: ["temporary", (v) => (v ? 1 : 0)],
  under: ["under_id", (v) => v],
  context: ["context", (v) => v],
  after: ["after_json", (v) => JSON.stringify(v)],
  ownerGate: ["owner_gate", (v) => (v ? 1 : 0)],
  model: ["model_json", (v) => (v === null ? null : JSON.stringify(v))],
  devices: ["devices_json", (v) => (v === null ? null : JSON.stringify(v))],
  dropped: ["dropped_json", (v) => (v === null ? null : JSON.stringify(v))],
  maxDevices: ["max_devices", (v) => v],
  allDevices: ["all_devices", (v) => (v ? 1 : 0)],
  shared: ["shared", (v) => (v ? 1 : 0)],
  heavy: ["heavy", (v) => (v ? 1 : 0)],
  has: ["has_json", (v) => JSON.stringify(v)],
  told: ["told_json", (v) => JSON.stringify(v)],
  held: ["held", (v) => v],
  pause: ["pause_json", (v) => (v === null ? null : JSON.stringify(v))],
  words: [
    "words_json",
    // A step that waits for the owner is never forgotten.
    (v: readonly OwnerWord[]) => {
      const recent = new Set(v.filter((w) => w.kind !== "before").slice(-WORDS_KEPT));
      return JSON.stringify(v.filter((w) => w.kind === "before" || recent.has(w)));
    },
  ],
  status: ["status", (v) => v],
  wait: ["wait", (v) => v],
  note: ["note", (v) => v],
  prepRunId: ["prep_run_id", (v) => v],
  nudges: ["nudges", (v) => v],
  holdUntil: ["hold_until", (v) => v],
  announced: ["announced", (v) => v],
  round: ["round", (v) => v],
  summary: ["summary", (v) => v],
  files: ["files_json", (v) => JSON.stringify(v)],
  build: ["build", (v) => v],
  judge: ["judge_json", (v) => (v === null ? null : JSON.stringify(v))],
  progress: ["progress_json", (v) => JSON.stringify(v)],
  startedAt: ["started_at", (v) => v],
};

export class GoalStore {
  private readonly db: DatabaseSync;
  private readonly reads;
  readonly push: PushStore;

  readonly audit: GoalAudit | undefined;
  constructor(path: string, audit?: GoalAudit) {
    this.audit = audit;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.initialize();
      this.db.exec("COMMIT");
    } catch (error) {
      // Closing the connection also rolls back a partially applied migration.
      this.db.close();
      throw error;
    }
    this.reads = this.db.createTagStore(16);
    this.push = new PushStore(this.db);
  }

  private initialize(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY, manager_id TEXT, title TEXT NOT NULL, result TEXT NOT NULL,
        done_when TEXT NOT NULL DEFAULT '[]', boundaries TEXT NOT NULL DEFAULT '',
        approach TEXT NOT NULL DEFAULT '', needs_check INTEGER NOT NULL DEFAULT 0,
        rank REAL NOT NULL, status TEXT NOT NULL DEFAULT 'draft', approval TEXT,
        check_failures INTEGER NOT NULL DEFAULT 0, summary TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS goal_tasks (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'work', title TEXT NOT NULL, brief TEXT NOT NULL,
        thread_id TEXT, temporary INTEGER NOT NULL DEFAULT 0, under_id TEXT,
        context TEXT NOT NULL DEFAULT 'auto', after_json TEXT NOT NULL DEFAULT '[]',
        owner_gate INTEGER NOT NULL DEFAULT 0, model_json TEXT,
        status TEXT NOT NULL DEFAULT 'waiting', wait TEXT, note TEXT, prep_run_id TEXT,
        nudges INTEGER NOT NULL DEFAULT 0, hold_until INTEGER, round INTEGER NOT NULL DEFAULT 0, summary TEXT,
        files_json TEXT NOT NULL DEFAULT '[]', started_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_goal_tasks_goal ON goal_tasks (goal_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_goal_tasks_thread ON goal_tasks (thread_id, status);
      CREATE TABLE IF NOT EXISTS goal_items (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        task_id TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]',
        for_manager INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open', answer TEXT, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_goal_items_goal ON goal_items (goal_id, created_at);
      CREATE TABLE IF NOT EXISTS goal_wakes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, manager_id TEXT NOT NULL, text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS goal_verdicts (
        at INTEGER NOT NULL, subject TEXT NOT NULL, kind TEXT NOT NULL, accepted INTEGER NOT NULL,
        by_whom TEXT NOT NULL, text TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS goal_job_waits (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, jobs_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS goal_proofs (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        criterion_id TEXT, task_id TEXT, text TEXT NOT NULL, proof TEXT, met INTEGER, wording TEXT,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_goal_proofs_goal ON goal_proofs (goal_id, at);
      CREATE TABLE IF NOT EXISTS goal_agreed (
        goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE, version INTEGER NOT NULL,
        at INTEGER NOT NULL, words TEXT NOT NULL, parts_json TEXT, goal TEXT NOT NULL,
        files_json TEXT NOT NULL, PRIMARY KEY (goal_id, version)
      );
      CREATE TABLE IF NOT EXISTS goal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    PushStore.create(this.db);
    this.addColumn("goals", "after_json", "TEXT NOT NULL DEFAULT '[]'");
    this.addColumn("goals", "place_json", "TEXT");
    this.addColumn("goal_items", "fix_id", "TEXT");
    this.addColumn("goal_tasks", "devices_json", "TEXT");
    this.addColumn("goal_tasks", "heavy", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("goal_tasks", "held", "TEXT");
    this.addColumn("goal_tasks", "dropped_json", "TEXT");
    this.addColumn("goal_tasks", "pause_json", "TEXT");
    this.addColumn("goal_tasks", "words_json", "TEXT NOT NULL DEFAULT '[]'");
    this.addColumn("goal_tasks", "max_devices", "INTEGER NOT NULL DEFAULT 1");
    this.addColumn("goal_tasks", "all_devices", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("goal_tasks", "shared", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("goal_tasks", "told_json", "TEXT NOT NULL DEFAULT '[]'");
    this.addColumn("goal_tasks", "announced", "TEXT");
    this.addColumn("goals", "seen", "INTEGER NOT NULL DEFAULT 1");
    this.addColumn("goals", "accepted", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("goal_tasks", "build", "TEXT");
    this.addColumn("goal_tasks", "judge_json", "TEXT");
    this.addColumn("goal_tasks", "progress_json", "TEXT NOT NULL DEFAULT '{}'");
    this.addColumn("goal_tasks", "phase", "TEXT");
    this.addColumn("goal_items", "about", "TEXT");
    this.addColumn("goal_items", "reference", "TEXT");
    this.addColumn("goal_items", "build", "TEXT");
    this.addColumn("goal_items", "hold_until", "INTEGER");
    this.addColumn("goal_items", "parts_json", "TEXT");
    this.addColumn("goal_items", "caption", "TEXT");
    this.addColumn("goal_items", "closed_at", "INTEGER");
    this.addColumn("goal_items", "hold_scope", "TEXT NOT NULL DEFAULT 'goal'");
    this.addColumn("goal_items", "decision_json", "TEXT");
    this.addColumn("goal_proofs", "platform", "TEXT");
    // `has_json` replaced a single `device`; sessions at work keep the one they had.
    if (this.addColumn("goal_tasks", "has_json", "TEXT NOT NULL DEFAULT '[]'"))
      if (this.columns("goal_tasks").includes("device"))
        this.db
          .exec(`UPDATE goal_tasks SET has_json = json_array(device), told_json = json_array(device)
          WHERE device IS NOT NULL AND status IN ('preparing', 'working')`);
    this.addColumn("goal_wakes", "about_json", "TEXT NOT NULL DEFAULT '[]'");
    this.keepOldProof();
  }

  /**
   * Requirements used to be found by their place in the list, with one proof each that the next
   * report replaced. Whose proof that was, and for what, can't be told from here, so it stays with
   * the goal as unmatched.
   */
  private keepOldProof(): void {
    type Old = Partial<GoalCriterion> & {
      readonly text: string;
      readonly evidence?: string | null;
    };
    for (const row of this.db
      .prepare("SELECT id, done_when, updated_at FROM goals")
      .all() as Row[]) {
      const old = parse<Old[]>(row.done_when, []);
      if (old.every((c) => c.id && !c.evidence)) continue;
      const goalId = text(row.id);
      for (const { evidence, text: wording } of old)
        if (evidence)
          this.addProof({
            ...{ goalId, criterionId: null, taskId: null, text: evidence, wording },
            at: Number(row.updated_at),
          });
      this.db
        .prepare("UPDATE goals SET done_when = ? WHERE id = ?")
        .run(
          JSON.stringify(
            old.map(({ evidence: _, ...c }) => ({ ...criterion(c.text), ...c, met: !!c.metBy })),
          ),
          goalId,
        );
    }
  }

  private columns(table: string): readonly string[] {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((c) => text(c.name));
  }

  private addColumn(table: string, name: string, type: string): boolean {
    if (this.columns(table).includes(name)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    return true;
  }

  getMeta(key: string): string | null {
    const row = this.reads.get`SELECT value FROM goal_meta WHERE key = ${key}` as Row | undefined;
    return row ? text(row.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO goal_meta (key, value) VALUES (?, ?)").run(key, value);
  }

  getGoal(goalId: string): Goal | null {
    const row = this.reads.get`SELECT * FROM goals WHERE id = ${goalId}` as Row | undefined;
    return row ? toGoal(row) : null;
  }

  getTask(taskId: string): GoalTask | null {
    const row = this.reads.get`SELECT * FROM goal_tasks WHERE id = ${taskId}` as Row | undefined;
    return row ? toTask(row) : null;
  }

  getItem(itemId: string): GoalItem | null {
    const row = this.reads.get`SELECT * FROM goal_items WHERE id = ${itemId}` as Row | undefined;
    return row ? toItem(row) : null;
  }

  /** Open goals by rank, then the most recently finished. */
  listGoals(options?: {
    readonly finished?: number;
    readonly goalId?: string;
  }): readonly GoalView[] {
    if (options?.goalId !== undefined) {
      const goal = this.getGoal(options.goalId);
      return goal ? [this.view(goal)] : [];
    }
    const open = this.db
      .prepare("SELECT * FROM goals WHERE status != 'done' ORDER BY rank, created_at")
      .all() as Row[];
    const done = this.db
      .prepare("SELECT * FROM goals WHERE status = 'done' ORDER BY finished_at DESC LIMIT ?")
      .all(options?.finished ?? 20) as Row[];
    return [...open, ...done].map((row) => this.view(toGoal(row)));
  }

  /** Include only older results missing an outcome, not the entire history, on ticks. */
  unseenWithoutOutcome(): readonly GoalView[] {
    return (
      this.reads.all`SELECT * FROM goals WHERE status='done' AND seen=0 AND
      (summary IS NULL OR trim(summary)='' OR trim(summary)=trim(result))` as Row[]
    ).map((r) => this.view(toGoal(r)));
  }

  view(goal: Goal): GoalView {
    const pending =
      (goal.status === "review" && !goal.accepted) || (goal.status === "done" && !goal.seen);
    const managerReview =
      pending &&
      (goal.managerId || this.getMeta("manager")) &&
      ((goal.status === "review" && this.getMeta("handoff:" + goal.id) === "yes") ||
        !goal.summary?.trim() ||
        goal.summary.trim() === goal.result.trim());
    return {
      ...(managerReview ? { managerReview: true } : {}),
      ...goal,
      tasks: this.listTasks(goal.id),
      items: this.listItems(goal.id),
      proofs: this.listProofs(goal.id),
    };
  }

  listTasks(goalId: string): readonly GoalTask[] {
    return (
      this.reads
        .all`SELECT * FROM goal_tasks WHERE goal_id = ${goalId} ORDER BY created_at, rowid` as Row[]
    ).map(toTask);
  }

  listItems(goalId: string): readonly GoalItem[] {
    return (
      this.reads
        .all`SELECT * FROM goal_items WHERE goal_id = ${goalId} ORDER BY created_at, rowid` as Row[]
    ).map(toItem);
  }

  /** Oldest first. */
  listProofs(goalId: string): readonly GoalProof[] {
    return (
      this.reads
        .all`SELECT * FROM goal_proofs WHERE goal_id = ${goalId} ORDER BY at, rowid` as Row[]
    ).map(toProof);
  }

  /** Returns its id. */
  addProof(
    proof: Omit<GoalProof, "id" | "proof" | "met" | "platform"> &
      Partial<Pick<GoalProof, "proof" | "met" | "platform">>,
  ): string {
    const proofId = id("p-");
    this.db
      .prepare(
        `INSERT INTO goal_proofs (id, goal_id, criterion_id, task_id, text, proof, met, platform, wording, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        proofId,
        proof.goalId,
        proof.criterionId,
        proof.taskId,
        proof.text,
        proof.proof ?? null,
        proof.met == null ? null : Number(proof.met),
        proof.platform ?? null,
        proof.wording,
        proof.at,
      );
    return proofId;
  }

  /** The task a session is working on, or the one it finished last in a goal still open. */
  taskForThread(threadId: string): GoalTask | null {
    const row = this.db
      .prepare(
        `SELECT t.* FROM goal_tasks t JOIN goals g ON g.id = t.goal_id
         WHERE t.thread_id = ? AND t.started_at IS NOT NULL
           AND t.status != 'cancelled' AND g.status != 'done'
         ORDER BY t.status IN ('working', 'stuck') DESC, t.started_at DESC, t.rowid DESC LIMIT 1`,
      )
      .get(threadId) as Row | undefined;
    return row ? toTask(row) : null;
  }

  /** All tasks this session has or had, oldest first. */
  tasksOfThread(threadId: string): readonly GoalTask[] {
    return (
      this.db
        .prepare("SELECT * FROM goal_tasks WHERE thread_id = ? ORDER BY created_at, rowid")
        .all(threadId) as Row[]
    ).map(toTask);
  }

  /** What this session asked and nobody answered yet, whatever became of its task. */
  questionsOfThread(threadId: string): readonly GoalItem[] {
    return (
      this.db
        .prepare(
          `SELECT i.* FROM goal_items i JOIN goal_tasks t ON t.id = i.task_id
           WHERE t.thread_id = ? AND i.kind = 'question' AND i.status = 'open'
           ORDER BY i.created_at, i.rowid`,
        )
        .all(threadId) as Row[]
    ).map(toItem);
  }

  /** Work left behind by any goal, the finished ones included. */
  openLeftovers(): readonly GoalItem[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM goal_items WHERE kind = 'leftover' AND status = 'open'
           ORDER BY created_at, rowid`,
        )
        .all() as Row[]
    ).map(toItem);
  }

  /** Sessions with a part in a goal that isn't done, or with an open question. */
  threadsInUse(): readonly string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT t.thread_id FROM goal_tasks t JOIN goals g ON g.id = t.goal_id
           WHERE t.thread_id IS NOT NULL AND (
             (g.status NOT IN ('done', 'draft') AND t.status != 'cancelled')
             OR EXISTS (SELECT 1 FROM goal_items i
               WHERE i.task_id = t.id AND i.kind = 'question' AND i.status = 'open'))`,
        )
        .all() as Row[]
    ).map((r) => text(r.thread_id));
  }

  lastGoalOfThread(threadId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT goal_id FROM goal_tasks WHERE thread_id = ? AND started_at IS NOT NULL
         ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(threadId) as Row | undefined;
    return row ? text(row.goal_id) : null;
  }

  createGoal(input: GoalPatch & { readonly title: string; readonly result: string }): Goal {
    const now = Date.now();
    const goalId = id("g-");
    const last = this.db.prepare("SELECT MAX(rank) AS rank FROM goals").get() as Row;
    this.db
      .prepare(
        `INSERT INTO goals (id, title, result, rank, needs_check, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(goalId, input.title, input.result, Number(last.rank ?? 0) + 1, now, now);
    this.updateGoal(goalId, input);
    return this.getGoal(goalId)!;
  }

  createTask(goalId: string, input: GoalTaskPatch & { readonly title: string }): GoalTask {
    const now = Date.now();
    const taskId = id("t-");
    this.db
      .prepare(
        `INSERT INTO goal_tasks (id, goal_id, title, brief, created_at, updated_at)
         VALUES (?, ?, ?, '', ?, ?)`,
      )
      .run(taskId, goalId, input.title, now, now);
    this.updateTask(taskId, input);
    return this.getTask(taskId)!;
  }

  /** A goal that is not running holds no devices, and one that runs again needs a new OK. */
  updateGoal(goalId: string, patch: GoalPatch): void {
    this.patch(
      "goals",
      goalId,
      patch.status === "active" ? { accepted: false, ...patch } : patch,
      GOAL_COLUMNS,
    );
    if (patch.status !== undefined && patch.status !== "active") {
      const held = this.audit ? this.listTasks(goalId).filter((t) => t.has.length) : [];
      this.db
        .prepare("UPDATE goal_tasks SET has_json = '[]', told_json = '[]' WHERE goal_id = ?")
        .run(goalId);
      for (const t of held) this.audit?.decision("release", t, "stopped", []);
    }
  }

  /**
   * A task that stops running, however it does, gives its devices back. Its check, or another
   * round of it, needs those that it dropped early.
   */
  updateTask(taskId: string, patch: GoalTaskPatch): void {
    const stops =
      patch.status !== undefined && patch.status !== "preparing" && patch.status !== "working";
    const before =
      stops || patch.devices !== undefined || (this.audit && patch.has)
        ? this.getTask(taskId)
        : null;
    const dropped = stops || patch.devices !== undefined ? before?.dropped : null;
    if (before && dropped) this.audit?.observe(before);
    this.patch(
      "goal_tasks",
      taskId,
      {
        ...(stops ? { has: [], told: [] } : {}),
        ...(stops && patch.status !== "waiting" && patch.status !== "stuck" ? { pause: null } : {}),
        ...(dropped ? { devices: dropped, dropped: null } : {}),
        ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      },
      TASK_COLUMNS,
    );
    if (this.audit && before && (stops || patch.has)) {
      const has = patch.has ?? [];
      if (before.has.some((d) => !has.includes(d)))
        this.audit.decision("release", before, stops ? "stopped" : "returned", has);
      if (has.some((d) => !before.has.includes(d)))
        this.audit.decision("give", before, "assigned", has);
    }
  }

  /** Kept apart from `updateTask`, because counted minutes are no change to the task. */
  setProgress(taskId: string, patch: Partial<GoalProgress>): void {
    const task = this.getTask(taskId);
    if (task)
      this.db
        .prepare("UPDATE goal_tasks SET progress_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...task.progress, ...patch }), taskId);
  }

  /** Also kept apart: a heading is no change to the work. */
  setPhase(taskId: string, phase: string | null): void {
    this.db.prepare("UPDATE goal_tasks SET phase = ? WHERE id = ?").run(phase, taskId);
  }

  private patch(
    table: "goals" | "goal_tasks",
    rowId: string,
    patch: object,
    columns: Record<string, readonly [string, (v: never) => unknown]>,
  ): void {
    const entries = Object.entries(patch).filter(([k, v]) => k in columns && v !== undefined);
    if (entries.length === 0) return;
    const sets = entries.map(([k]) => `${columns[k]![0]} = ?`);
    const values = entries.map(([k, v]) => columns[k]![1](v as never)) as (
      | string
      | number
      | null
    )[];
    this.db
      .prepare(`UPDATE ${table} SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
      .run(...values, Date.now(), rowId);
  }

  deleteGoal(goalId: string): void {
    const held = this.audit ? this.listTasks(goalId).filter((t) => t.has.length) : [];
    this.db.prepare("DELETE FROM goals WHERE id = ?").run(goalId);
    for (const t of held) this.audit?.decision("release", t, "stopped", []);
  }

  deleteTask(taskId: string): void {
    const task = this.audit && this.getTask(taskId);
    this.db.prepare("DELETE FROM goal_tasks WHERE id = ?").run(taskId);
    if (task?.has.length) this.audit?.decision("release", task, "stopped", []);
  }

  addItem(input: {
    readonly goalId: string;
    readonly taskId: string | null;
    readonly kind: GoalItemKind;
    readonly text: string;
    readonly files?: readonly string[];
    readonly forManager?: boolean;
    readonly status?: GoalItem["status"];
    readonly about?: string | null;
    readonly reference?: string | null;
    readonly caption?: string | null | undefined;
    readonly build?: string | null;
    readonly holdUntil?: number | null;
    readonly parts?: readonly string[] | null;
    readonly decision?: GoalDecision | null | undefined;
    readonly createdAt?: number;
  }): GoalItem {
    const itemId = id("i-");
    this.db
      .prepare(
        `INSERT INTO goal_items (id, goal_id, task_id, kind, text, files_json, for_manager, status, created_at,
           about, reference, build, hold_until, parts_json, caption, decision_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        itemId,
        input.goalId,
        input.taskId,
        input.kind,
        input.text,
        JSON.stringify(input.files ?? []),
        input.forManager ? 1 : 0,
        input.status ?? "open",
        input.createdAt ?? Date.now(),
        input.about ?? null,
        input.reference ?? null,
        input.build ?? null,
        input.holdUntil ?? null,
        input.parts ? JSON.stringify(input.parts) : null,
        input.caption?.trim() || null,
        input.decision ? JSON.stringify(input.decision) : null,
      );
    return this.getItem(itemId)!;
  }

  setFix(itemId: string, taskId: string | null): void {
    this.db.prepare("UPDATE goal_items SET fix_id = ? WHERE id = ?").run(taskId, itemId);
  }

  /** The time went by, so nothing waits for this look any more. */
  endHold(itemId: string): void {
    this.db.prepare("UPDATE goal_items SET hold_until = NULL WHERE id = ?").run(itemId);
  }

  addVerdict(verdict: GoalVerdict): void {
    this.db
      .prepare(
        "INSERT INTO goal_verdicts (at, subject, kind, accepted, by_whom, text) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        Date.now(),
        verdict.subject,
        verdict.kind,
        verdict.accepted ? 1 : 0,
        verdict.by,
        verdict.text,
      );
  }

  /** The owner's own verdicts on a goal, these tasks and their looks, oldest first. */
  ownerVerdicts(
    goalId: string,
    taskIds: readonly string[],
  ): ReadonlyArray<GoalVerdict & { readonly at: number }> {
    const rows = this.db
      .prepare("SELECT * FROM goal_verdicts WHERE by_whom = 'owner' ORDER BY at, rowid")
      .all() as unknown as ReadonlyArray<{
      readonly at: number;
      readonly subject: string;
      readonly kind: GoalVerdict["kind"];
      readonly accepted: number;
      readonly text: string;
    }>;
    return rows
      .filter(({ subject }) => {
        const [id = ""] = subject.split(":", 1);
        return id === goalId || taskIds.includes(id);
      })
      .map(({ at, subject, kind, accepted, text }) => ({
        ...{ at, subject, kind, text },
        ...{ accepted: accepted === 1, by: "owner" as const },
      }));
  }

  /** One wait per session: a new one adds its jobs to those it already waits for. */
  addJobWait(threadId: string, jobs: readonly string[]): void {
    const before = this.jobWaitsOf(threadId);
    const merged = [...new Set([...before, ...jobs])];
    // Replaying the same registration must retain the wake's command ID.
    if (merged.length === before.length) return;
    this.db.exec("SAVEPOINT register_jobs");
    try {
      this.dropJobWaits(threadId);
      this.db
        .prepare("INSERT INTO goal_job_waits (thread_id, jobs_json, created_at) VALUES (?, ?, ?)")
        .run(threadId, JSON.stringify(merged), Date.now());
      this.db.exec("RELEASE register_jobs");
    } catch (error) {
      this.db.exec("ROLLBACK TO register_jobs; RELEASE register_jobs");
      throw error;
    }
  }

  isCurrentJobWait(wait: GoalJobWait): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM goal_job_waits WHERE id = ? AND thread_id = ? AND jobs_json = ?")
        .get(wait.id, wait.threadId, JSON.stringify(wait.jobs)) !== undefined
    );
  }

  listJobWaits(): readonly GoalJobWait[] {
    return (this.db.prepare("SELECT * FROM goal_job_waits ORDER BY id").all() as Row[]).map(
      (r) => ({
        id: Number(r.id),
        threadId: text(r.thread_id),
        jobs: parse<string[]>(r.jobs_json, []),
        createdAt: Number(r.created_at),
      }),
    );
  }

  jobWaitsOf(threadId: string): readonly string[] {
    return this.listJobWaits().flatMap((w) => (w.threadId === threadId ? w.jobs : []));
  }

  /** Forgets some of the jobs a session waits for, or all of them. Returns how many are left. */
  dropJobWaits(threadId: string, jobs?: readonly string[]): number {
    const left = jobs ? this.jobWaitsOf(threadId).filter((job) => !jobs.includes(job)) : [];
    if (left.length === 0)
      this.db.prepare("DELETE FROM goal_job_waits WHERE thread_id = ?").run(threadId);
    else
      this.db
        .prepare("UPDATE goal_job_waits SET jobs_json = ? WHERE thread_id = ?")
        .run(JSON.stringify(left), threadId);
    return left.length;
  }

  /** The parts the owner hasn't decided yet. */
  setParts(itemId: string, parts: readonly string[]): void {
    this.db
      .prepare("UPDATE goal_items SET parts_json = ? WHERE id = ?")
      .run(JSON.stringify(parts), itemId);
  }

  setHoldScope(itemId: string, scope: GoalItem["holdScope"]): void {
    this.db.prepare("UPDATE goal_items SET hold_scope = ? WHERE id = ?").run(scope, itemId);
  }

  /** The manager can't answer it any more, so it is the owner's. Agreed parts make it a hold. */
  giveToOwner(itemId: string, parts: readonly string[] | null): void {
    this.db
      .prepare("UPDATE goal_items SET for_manager = 0, parts_json = ? WHERE id = ?")
      .run(parts ? JSON.stringify(parts) : null, itemId);
  }

  /** Adds a version with the goal as it reads now. Files not named stay as they were kept. */
  addAgreed(input: {
    readonly goalId: string;
    readonly words: string;
    readonly parts: readonly string[] | null;
    readonly files?: readonly AgreedFile[];
  }): number {
    const goal = this.getGoal(input.goalId)!;
    const last = this.listAgreed(input.goalId).at(-1);
    const version = (last?.version ?? 0) + 1;
    const files = new Map([...(last?.files ?? []), ...(input.files ?? [])].map((f) => [f.path, f]));
    this.db
      .prepare(
        `INSERT INTO goal_agreed (goal_id, version, at, words, parts_json, goal, files_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.goalId,
        version,
        Date.now(),
        input.words,
        input.parts ? JSON.stringify(input.parts) : null,
        [
          `Result: ${goal.result}`,
          ...goal.doneWhen.map(
            (c) =>
              `- ${c.id}: ${c.text}${c.platforms ? `\n  Platforms: ${c.platforms.join(", ")}` : ""}`,
          ),
          ...(goal.boundaries ? [`Boundaries: ${goal.boundaries}`] : []),
        ].join("\n"),
        JSON.stringify([...files.values()]),
      );
    return version;
  }

  /** Oldest first. */
  listAgreed(goalId: string): readonly GoalAgreed[] {
    return (
      this.db
        .prepare("SELECT * FROM goal_agreed WHERE goal_id = ? ORDER BY version")
        .all(goalId) as Row[]
    ).map((r) => ({
      goalId: text(r.goal_id),
      version: Number(r.version),
      at: Number(r.at),
      words: text(r.words),
      parts: parse<string[] | null>(r.parts_json, null),
      goal: text(r.goal),
      files: parse<AgreedFile[]>(r.files_json, []),
    }));
  }

  closeItem(itemId: string, answer: string | null): void {
    this.db
      .prepare("UPDATE goal_items SET status = 'closed', answer = ?, closed_at = ? WHERE id = ?")
      .run(answer, Date.now(), itemId);
  }

  /** `about` names the items to settle and stuck tasks it lists. Once all are settled it is dropped. */
  addWake(
    managerId: string,
    message: string,
    about: readonly string[] = [],
    notice?: string,
  ): void {
    const result = this.db
      .prepare(
        "INSERT INTO goal_wakes (manager_id, text, about_json, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(managerId, message, JSON.stringify(about), Date.now());
    this.audit?.wake(Number(result.lastInsertRowid), about, "added", undefined, notice);
  }

  listWakes(): readonly GoalWake[] {
    return (this.db.prepare("SELECT * FROM goal_wakes ORDER BY id").all() as Row[]).map((r) => ({
      id: Number(r.id),
      managerId: text(r.manager_id),
      text: text(r.text),
      about: parse<string[]>(r.about_json, []),
      createdAt: Number(r.created_at),
    }));
  }

  clearWakes(
    ids: readonly number[],
    reason: "settled" | "missing" | "delivered" | "cleared" = "cleared",
  ): void {
    const stmt = this.db.prepare("DELETE FROM goal_wakes WHERE id = ? RETURNING about_json");
    for (const wakeId of ids) {
      const row = stmt.get(wakeId);
      if (row)
        this.audit?.wake(
          wakeId,
          parse<string[]>(row.about_json, []),
          reason,
          reason === "delivered" ? ids.at(-1) : wakeId,
        );
    }
  }

  close(): void {
    this.db.close();
    for (const [path, cached] of stores) if (cached === this) stores.delete(path);
  }
}

const stores = new Map<string, GoalStore>();

export function getGoalStoreForStateDir(stateDir: string): GoalStore {
  const path = join(stateDir, "foreman-goals.sqlite");
  let store = stores.get(path);
  if (!store) {
    store = new GoalStore(path, boardAudit(stateDir));
    stores.set(path, store);
  }
  return store;
}

/** The server opens one store. MCP handlers reach it here, as they do the node graph's. */
export function getPrimaryGoalStore(): GoalStore | null {
  for (const store of stores.values()) return store;
  return null;
}
