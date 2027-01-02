import { createHash } from "node:crypto";

import type { ChatAttachment } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  batchInstructions,
  batchLapsed,
  expireBatches,
  requestBatch,
  withoutBatch,
} from "./GoalBatch.ts";
import {
  checkedEnd,
  checkedPauseEnd,
  endedHolds,
  ownerSpoke,
  pauseEnds,
  stillNews,
  STUCK_WORK,
  unendedWork,
} from "./GoalHolds.ts";
import { goalRules } from "./GoalLive.ts";
import {
  HANDOFF_MS,
  IDLE_MS,
  KEEP_MS,
  accessOf,
  deviceList,
  deviceLimit,
  deviceName,
  hardwareLine,
  heavyBlocks,
  isClear,
  keep,
  loadsHosts,
  makeComputerWatch,
  memoryWait,
  notebookOpen,
  makeIdleWatch,
  pick,
  satisfied,
  inLine,
  waitText,
  waitsForDevice,
  wants,
  type GoalDevice,
  type HardwareState,
  type HeavyHost,
  type Notice,
  type Plan,
} from "./GoalHardware.ts";

import { checkPlatforms, coverageLine, reopenPlatforms } from "./GoalPlatforms.ts";
import {
  checkEvidence,
  checkWording,
  latestProofs,
  proofLine,
  proofPlace,
  recordEvidence,
  requirementLines,
  unsaved,
  type Evidence,
} from "./GoalProof.ts";

import {
  QUALIFICATION,
  checkReleaseBlocked,
  failedParts,
  noteQualification,
} from "./GoalQualification.ts";

import type { Reason, Review, ReviewRow, Said } from "./GoalReview.ts";

import type { Quoted } from "./GoalOwner.ts";
import type { Deviation } from "./GoalRouting.ts";
import { decisionText, OWNER_TEXT, unreadable, YES_ALLOWS } from "./OwnerText.ts";

import {
  ANSWER_MS,
  hungLongEnough,
  hungRows,
  isFarPast,
  isUsed,
  makeCardWatch,
  managerText,
  saveHungRow,
  sessionText,
  wantedBy,
  type HungRow,
} from "./HungJobs.ts";
import type { PlaceHints } from "./NodePlacement.ts";
import { isLent, lendable, loanLine, loansOf, logLoan, mayLend, setLoan } from "./GoalLoans.ts";
import { makeKeeper, type GoalMail } from "./GoalQueue.ts";
import type {
  Goal,
  GoalDecision,
  GoalItem,
  GoalJudge,
  GoalStore,
  GoalTask,
  GoalTaskContext,
  GoalView,
  OwnerWord,
} from "./GoalStore.ts";

/**
 * Runs the owner's approved goals without spending tokens: starts tasks when what they wait for is
 * done, sends finished work to a fresh reviewer, and wakes the manager only for judgment.
 */

export class GoalDeliveryError extends Schema.TaggedError<GoalDeliveryError>()(
  "GoalDeliveryError",
  { message: Schema.String },
) {}

export interface SessionState {
  readonly exists: boolean;
  readonly idle: boolean;
  /** Why it is not idle, in words for the board. */
  readonly busy: string | null;
  /** In a turn, or its helpers are. */
  readonly working?: boolean;
  readonly frozen?: boolean;
  /** Only shells or monitors that it waits for keep it from being idle. */
  readonly background?: boolean;
  readonly hasHistory: boolean;
  readonly latestRunStatus: string | null;
  readonly latestRunRequestedAt: number | null;
  readonly latestRunCompletedAt: number | null;
  readonly lastOwnerMessageAt: number | null;
}

/** Can get a message now. The owner may have frozen it or stopped its turn. */
const reachable = (session: SessionState) =>
  session.exists &&
  !session.frozen &&
  session.latestRunStatus !== "interrupted" &&
  session.latestRunStatus !== "cancelled";

export interface GoalRuntime extends GoalMail {
  readonly now: () => number;
  /** What the owner wrote in these chats after `since`, oldest first. */
  readonly said: (threads: readonly string[], since?: number) => readonly Said[];
  /** When the server started, to tell turns its restart stopped from ones the owner stopped. */
  readonly bootedAt: number;
  readonly session: (threadId: string) => Effect.Effect<SessionState>;
  readonly send: (input: {
    readonly threadId: string;
    readonly key: string;
    readonly text: string;
    readonly mode: "queue" | "auto";
    readonly fresh?: boolean;
    readonly from?: string | null;
    readonly attachments?: readonly ChatAttachment[];
  }) => Effect.Effect<string, Error>;
  /** Gives the owner's message to a running turn if it still waits for that turn to end. */
  readonly hurry: (threadId: string, messageId: string) => Effect.Effect<void, Error>;
  /** Ends a session's turn and the work it left running. */
  readonly stop: (threadId: string, key: string, reason: string) => Effect.Effect<void, Error>;
  readonly spawn: (input: {
    readonly key: string;
    readonly title: string;
    readonly like: string;
    readonly model: GoalTask["model"];
    readonly near: readonly string[];
    readonly beside: string | null;
    readonly lead: string | null;
  }) => Effect.Effect<string, Error>;
  /** Shows a session on the node graph with the ones it belongs to, unless it has a place. */
  readonly place: (threadId: string, hints: PlaceHints) => Effect.Effect<void>;
  /** Takes finished temporary sessions off the graph; the daily cleanup deletes them later. */
  readonly retire: (threadIds: readonly string[]) => Effect.Effect<void>;
  readonly hardware: () => Effect.Effect<HardwareState>;
  /** Takes a device from a task, if its session has no job left and nothing changed. */
  readonly lend?: (task: GoalTask, device: GoalDevice) => Effect.Effect<void, Error>;
  /** Whether a task is looked at before it starts, and why. */
  readonly needsReview: (task: GoalTask) => Reason | null;
  /** Asks the independent reviewer, who also gets the owner's own words from these chats. */
  readonly review: (input: {
    readonly sheet: string;
    readonly threadId: string | null;
    readonly manager: string | null;
  }) => Promise<Review>;
  readonly logReview: (row: ReviewRow) => Effect.Effect<void>;
  /** Adds to the log what came of a review. */
  readonly logChanged: (at: number, taskId: string, changed: string) => Effect.Effect<void>;
  /** How each `gpu submit` job ended, or null when any of them has not. */
  readonly jobsEnded: (ids: readonly string[]) => readonly string[] | null;
}

const QUIET_MS = 60_000;
/** The manager often saves a goal in several steps. */
const CHANGE_QUIET_MS = 30_000;
/** What a paused task says once its session is quiet. */
const PAUSED = "Paused";
/** A turn that only started a waiter often continues by itself. */
const BACKGROUND_MS = 2 * 60_000;
const WAKE_DELAY_MS = 60_000;
/** The owner may still be reading or typing, so nothing nudges a session they talk with. */
const TALK_MS = 10 * 60_000;
/** A task often starts right after the words in its chat that it is about. */
const JUST_BEFORE_MS = 10 * 60_000;
const RESTART_MS = 3 * 60_000;
const FRESH_MANAGER_MS = 6 * 3_600_000;
const NOTICE_KEPT_MS = 7 * 86_400_000;
/** Long enough for a device that changes hands anyway. */
const PAUSED_MS = 10 * 60_000;
/** What needs the owner's look waits this long for it, then carries on without it. */
const LOOK_HOLD_MS = 4 * 3_600_000;
/** How long a task that could start waits for its review, and then for the manager's answer. */
const REVIEW_MS = 15 * 60_000;
/** The manager is reminded once of a question it left this long. */
const MANAGER_MS = 15 * 60_000;
/** A story is only the owner's to change, so a reviewer's question about one waits for their answer.
 * A reviewer that couldn't answer found nothing, and code still compares the agreed files. */
const storyHeld = (verdict: string | null) => verdict === "ask owner";
/** How long nobody asks a reviewer whose account has nothing left. */
const REVIEWER_OUT_MS = 30 * 60_000;
/** Each takes some memory and usage, and several goals can become ready at once. */
const REVIEWS_AT_ONCE = 3;
const REVIEW_TRIES = 3;
/** A place in line needs nobody: the board hands the device over. Only a wait this long may need a new plan. */
const QUEUE_MS = 4 * 3_600_000;
const QUEUE_TASKS = 2;
/** The work counted between two looks at a task; a longer gap means the server was away. */
const STEP_MS = 60_000;
export const STARTED = new Set<GoalTask["status"]>(["preparing", "working"]);
export const FINISHED = new Set<GoalTask["status"]>(["done", "cancelled"]);

export const managerOf = (store: GoalStore, goal: Pick<Goal, "managerId">) =>
  goal.managerId ?? store.getMeta("manager");

/** Surface scheduling contradictions without starting a job or granting upload permission. */
export function dispatchNotices(
  views: readonly GoalView[],
  hardware: HardwareState,
  now: number,
): Notice[] {
  const result: Notice[] = [];
  const cloud = hardware.devices.get("colab");
  const cloudFree =
    cloud &&
    !cloud.held &&
    !cloud.user &&
    !cloud.job &&
    !cloud.queue.length &&
    !views.some((g) => g.tasks.some((t) => t.has.includes("colab")));
  const candidates: string[] = [];
  const expiredWindows: string[] = [];
  for (const g of views) {
    if (g.status !== "active") continue;
    const loose = looseEnds(g).filter((i) => now - i.createdAt >= 30 * 60_000);
    if (loose.length >= 3)
      result.push({
        key: `triage:${g.id}:${loose.at(-1)!.id}`,
        text: `${g.title} (${g.id}) has ${loose.length} unassigned follow-ups over 30 minutes old. Reconcile them with existing task IDs via answer, keeping evidence and release gates. See board with goalId.`,
      });
    for (const t of g.tasks) {
      if (t.pause || t.held || t.kind !== "work") continue;
      if (t.status === "stuck" && t.threadId) {
        const used = [...hardware.devices]
          .filter(([, d]) => d.user === t.threadId)
          .map(([id]) => id);
        if (used.length)
          result.push({
            key: `outside:${t.id}:${t.round}`,
            text: `${t.title} (${t.id}) is marked stuck but its session has a job on ${used.join(", ")}. Check receipts, schedule and session before any retry. Do not duplicate work or take its device.`,
          });
      }
      if (
        cloudFree &&
        (t.status === "waiting" || t.status === "working") &&
        !t.devices?.includes("colab") &&
        (t.progress.batch?.portable
          ? batchLapsed(t, now) && !t.progress.batch.unavailable
          : !t.dropped?.includes("colab")) &&
        /\b(?:prefer|prioriti[sz]e|request|use) (?:the )?(?:paid )?(?:Google )?(?:Colab|L4)\b/i.test(
          t.brief,
        ) &&
        !/\b(?:do not|never|don't) (?:use|request|upload to) (?:Google )?(?:Colab|L4)\b/i.test(
          t.brief,
        )
      ) {
        candidates.push(t.id);
        if (t.progress.batch?.portable) expiredWindows.push(t.id + "@" + t.progress.batch.until);
      }
    }
  }
  if (candidates.length)
    result.push({
      key: `portable:${[...candidates, ...expiredWindows].sort().join(":")}`,
      text: `Colab is free. ${candidates.join(", ")} mention portable work with no notebook route. Check for a ready bundle, actual runner and permission. Split ready work where useful or record the blocker. No allocation or upload is implied.`,
    });
  return result;
}

export function wakeManager(
  store: GoalStore,
  goal: Goal,
  message: string,
  about: readonly string[] = [],
): void {
  const manager = managerOf(store, goal);
  const note = goal.managerNote.trim()
    ? `\n  Manager note (private): ${goal.managerNote.trim()}`
    : "";
  if (manager) store.addWake(manager, `${goal.title} (${goal.id}): ${message}${note}`, about);
}

/** Everything a task or goal waits for: its own list and that of the goal around it. */
export function waitsFor(store: GoalStore, ref: string): readonly string[] {
  const task = store.getTask(ref);
  if (task) return [...task.after, ...(store.getGoal(task.goalId)?.after ?? [])];
  return [...(store.getGoal(ref)?.after ?? []), ...store.listTasks(ref).flatMap((t) => t.after)];
}

/** A goal whose work is done but not confirmed. After a failed check that includes the repairs. */
const unchecked = (store: GoalStore, goal: Goal) =>
  goal.check &&
  goal.status !== "review" &&
  goal.status !== "done" &&
  (goal.checkFailures > 0 ||
    store
      .listTasks(goal.id)
      .every((t) => t.kind === "check" || t.status === "done" || t.status === "cancelled"));

/** Unfinished tasks of other goals that build on this task or its goal. */
export const dependents = (store: GoalStore, task: GoalTask): readonly GoalTask[] =>
  store
    .listGoals({ finished: 0 })
    .filter((g) => g.id !== task.goalId)
    .flatMap((g) => g.tasks)
    .filter(
      (t) =>
        t.status === "waiting" &&
        waitsFor(store, t.id).some((ref) => ref === task.id || ref === task.goalId),
    );

/** A look of this task that the next step waits for. */
export const holdingLook = (store: GoalStore, task: GoalTask) =>
  store
    .listItems(task.goalId)
    .find((i) => i.taskId === task.id && i.status === "open" && i.holdUntil !== null) ?? null;

const heldLooks = (store: GoalStore, task: GoalTask, now: number) =>
  store
    .listItems(task.goalId)
    .filter((i) => i.taskId === task.id && i.status === "open" && (i.holdUntil ?? 0) > now);

/** The round and looks of a task that made room for its session's next one. */
const parkedKey = (taskId: string) => `parked:${taskId}`;

/** The looks that a task made room for, or null when it didn't. */
function parkedLooks(store: GoalStore, task: GoalTask): readonly GoalItem[] | null {
  if (task.status !== "waiting") return null;
  const parked = JSON.parse(store.getMeta(parkedKey(task.id)) || "null") as {
    readonly round: number;
    readonly looks: readonly string[];
  } | null;
  if (parked?.round !== task.round) return null;
  return parked.looks.flatMap((id) => store.getItem(id) ?? []);
}

/** Said to a session that comes back to a task that made room for another. */
function parkedNote(looks: readonly GoalItem[], now: number): readonly string[] {
  const open = looks.filter((i) => i.status === "open");
  const over = open.filter((i) => (i.holdUntil ?? 0) <= now);
  const held = open.filter((i) => (i.holdUntil ?? 0) > now);
  const named = (items: readonly GoalItem[]) =>
    items.map((i) => `“${i.text.slice(0, 160)}”`).join(", ");
  return [
    `You already worked on this and showed ${named(looks)}. Go on from where it stood; don't start over.`,
    ...(over.length > 0
      ? [
          `The owner hasn't answered ${named(over)} in 4 hours. Carry on without it; an answer still reaches you.`,
        ]
      : []),
    ...(held.length > 0 ? [`Only what needs their OK on ${named(held)} still waits.`] : []),
  ];
}

/** A look that keeps this task from starting, though its `after` doesn't name it. */
function lookBefore(store: GoalStore, task: GoalTask, now: number): string | null {
  const parked = parkedLooks(store, task);
  // One answer is enough to go on with.
  if (parked?.length && parked.every((i) => i.status === "open" && (i.holdUntil ?? 0) > now))
    return "your look";
  if (task.kind !== "work" || task.threadId === null || !goalRules.buildsOnLook(task.title))
    return null;
  for (const other of store.listTasks(task.goalId)) {
    if (other.id === task.id || other.threadId !== task.threadId || other.status === "cancelled")
      continue;
    const look = heldLooks(store, other, now).find(
      (i) =>
        goalRules.sameFilm(goalRules.firstNamed(i.about, i.text, other.title) ?? "", task.title) !==
        false,
    );
    if (look) return `your look at “${other.title}”`;
  }
  return null;
}

/** A qualification that failed, in this goal or in work it builds on, keeps a release from starting. */
function releaseBlocker(store: GoalStore, task: GoalTask): string | null {
  if (goalRules.needsReview(task) !== "publishes") return null;
  const goals = new Set<string>();
  const seen = new Set<string>();
  const visit = (ref: string) => {
    if (seen.has(ref)) return;
    seen.add(ref);
    const goalId = store.getTask(ref)?.goalId ?? store.getGoal(ref)?.id;
    if (goalId) goals.add(goalId);
    waitsFor(store, ref).forEach(visit);
  };
  visit(task.id);
  for (const id of goals) {
    // The owner's word that a goal is done stands, whatever is left in it.
    const goal = store.getGoal(id)!;
    const failed = goal.status === "done" ? [] : failedParts(store, id);
    if (failed.length > 0) return `“${goal.title}” to pass its qualification: ${failed.join(", ")}`;
  }
  return null;
}

/** Names what a task still waits for, or null when it can start. */
export function openDependency(store: GoalStore, task: GoalTask, now = Date.now()): string | null {
  for (const ref of waitsFor(store, task.id)) {
    const dependency = store.getTask(ref);
    if (dependency) {
      if (dependency.status === "gate") return `your OK on “${dependency.title}”`;
      // Work that was still to come when the owner called its goal done isn't needed any more.
      const dropped =
        dependency.status === "cancelled" && store.getGoal(dependency.goalId)?.status === "done";
      if (dropped) continue;
      if (dependency.status !== "done") return `“${dependency.title}”`;
      if ((holdingLook(store, dependency)?.holdUntil ?? 0) > now)
        return `your look at “${dependency.title}”`;
      // Within a goal nothing waits for the check, which itself waits for all of the goal's work.
      const goal = dependency.goalId === task.goalId ? null : store.getGoal(dependency.goalId);
      if (goal && unchecked(store, goal)) return `the check of “${goal.title}”`;
      continue;
    }
    const goal = store.getGoal(ref);
    if (goal && goal.status !== "done") {
      if (goal.status !== "review") return `“${goal.title}”`;
      return `${goal.accepted ? "the loose ends of" : "your OK on"} “${goal.title}”`;
    }
  }
  return lookBefore(store, task, now) ?? releaseBlocker(store, task);
}

export function resolveContext(store: GoalStore, task: GoalTask): Exclude<GoalTaskContext, "auto"> {
  if (task.context !== "auto") return task.context;
  return task.threadId !== null && store.lastGoalOfThread(task.threadId) === task.goalId
    ? "keep"
    : "clear";
}

/** Starts a loose end in a wake, which is left out once it is settled. */
const LISTED = "\n  - ";

const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

const HANDOFF = `[Goals] This conversation is about to be cleared for a new goal. In your project's notes, save only what isn't there yet: decisions, owner feedback, unfinished work and how to resume it. Leave no jobs running. Then stop; no summary needed.`;

const PASSED_ON = `Other goals build on this; the board gives them your result by itself, so don't send it to them.`;

/** The whole goal as a session is told it, in one piece. */
const goalBlock = (store: GoalStore, goal: Goal) =>
  [...goalText(goal), ...goalRules.agreedText(store, goal.id)].join("\n\n");

/** What a session that knows the goal is reminded of. */
const doneBlock = (store: GoalStore, goal: Goal) =>
  [
    ...(goal.doneWhen.length > 0
      ? [`The goal is done when:\n${requirementLines(goal).join("\n")}`]
      : []),
    ...goalRules.agreedText(store, goal.id),
  ].join("\n\n");

const goalText = (goal: Goal) => [
  `Result: ${goal.result}`,
  ...(goal.doneWhen.length > 0 ? [`Done when:\n${requirementLines(goal).join("\n")}`] : []),
  ...(goal.boundaries ? [`Boundaries: ${goal.boundaries}`] : []),
];

/** What a later session would otherwise have to look for. */
const facts = (tasks: readonly GoalTask[]) => {
  const files = [...new Set(tasks.flatMap((t) => t.files))];
  const builds = [...new Set(tasks.flatMap((t) => t.build ?? []))];
  return [
    ...(builds.length > 0 ? [`Build: ${builds.join("; ")}`] : []),
    ...(files.length > 0 ? [`Files: ${files.join(", ")}`] : []),
  ];
};

const judged = (task: GoalTask, judge: GoalJudge) => {
  const stands = goalRules.standing(task);
  return `Judged on: ${goalRules.judgeLine(judge)}.${stands ? ` So far: ${stands}.` : ""} Compare like for like; mark rejected trials diagnostic:true; report final value with done.`;
};

const CLEANUP =
  "Follow blender-projects/cleanup.md before done; keep active/uncertain files; report cleanup {removed, kept, verified}.";

const changedPart = (store: GoalStore, task: GoalTask) =>
  [
    ...(task.brief ? [`Your part: ${task.brief}`] : []),
    ...(task.progress.projectCleanup ? [CLEANUP] : []),
    ...(task.progress.qualification ? [QUALIFICATION] : []),
    ...(task.progress.batch ? [batchInstructions(task)] : []),
    ...goalRules.wordsLines(task),
    ...(goalRules.leftTo(store, task.id).length > 0
      ? [
          `Left for this task by earlier work:\n${list(goalRules.leftTo(store, task.id).map((i) => i.text))}`,
        ]
      : []),
    ...(task.judge ? [judged(task, task.judge)] : []),
  ].join("\n\n");

const OUTCOME =
  "Write for the owner in about 60 words. Lead with what actually happened, name any unresolved issue and who has it, and state the effect of accepting. Give numbers units and meaning. Put supporting detail in evidence. Ask at most one question with a clear recommendation. Use everyday words, without ids, error messages or file paths. Resolve routine technical choices yourself.";

/** Nothing for a goal whose requirements name no platforms. */
const platformProof = (criteria: readonly { readonly platforms?: readonly string[] }[]) =>
  criteria.some((c) => c.platforms)
    ? [
        `Platform requirements: report 1 entry per platform you tested (\`platform\`, \`met\`); omit platforms you didn't test. Use \`platform: "all"\` only when comparing all platforms. Report failures/gaps on tested platforms as \`met: false\`.`,
      ]
    : [];

const priorResults = (store: GoalStore, task: GoalTask) =>
  task.after.flatMap((ref) => {
    const dependency = store.getTask(ref) ?? store.getGoal(ref);
    if (!dependency?.summary) return [];
    // A goal's facts are with the tasks that made them.
    const made = "goalId" in dependency ? [dependency] : store.listTasks(dependency.id);
    return [[`${dependency.title}: ${dependency.summary}`, ...facts(made)].join("\n  ")];
  });

const otherWork = (store: GoalStore, task: GoalTask) =>
  store
    .listTasks(task.goalId)
    .filter((t) => t.id !== task.id && t.kind === "work" && !FINISHED.has(t.status))
    .map((t) => t.title);

/** Enough of a met requirement to keep to it. The full text is one lookup away. */
const MET_SHOWN = 120;

/** What came of one task, for the manager. Its board view leaves out older finished ones. */
function taskRecord(store: GoalStore, goal: Goal, task: GoalTask): string {
  const proofs = latestProofs({ ...goal, proofs: store.listProofs(goal.id) }).filter(
    (p) => p.taskId === task.id,
  );
  return [
    `${task.id} [${task.status}] ${task.title}`,
    ...(task.threadId ? [`Session: ${task.threadId}`] : []),
    ...(task.brief ? [`Brief: ${task.brief}`] : []),
    ...(task.judge ? [`Judged on: ${goalRules.judgeLine(task.judge)}`] : []),
    ...(task.summary ? [`Result: ${task.summary}`] : []),
    ...facts([task]),
    ...proofs.map((p) => `${p.criterionId ?? "Proof"}${proofPlace(p)}: ${proofLine(p)}`),
  ].join("\n");
}

/** Exact project references on demand, without unrelated board tasks or the assignment again. */
export function taskReferences(
  store: GoalStore,
  threadId: string,
  taskId: string,
  section?: string,
) {
  const task = store.getTask(taskId);
  const goal = task && store.getGoal(task.goalId);
  if (!task || !goal) return null;
  const manages = threadId === store.getMeta("manager") || threadId === goal.managerId;
  if (task.threadId !== threadId && !manages) return null;
  if (manages && !section?.trim()) return taskRecord(store, goal, task);
  switch (section?.trim().toLowerCase()) {
    case "scope":
      return [
        goal.result,
        ...otherWork(store, task).map((title) => "Other session: " + title),
      ].join("\n");
    case "history":
      return list(priorResults(store, task)) || "No previous results.";
    case "approach":
      return goal.approach || "No optional approach.";
    case "brief":
      return changedPart(store, task) || task.title;
    case undefined:
    case "requirements":
      return requirementLines(goal).join("\n") || "No project requirements.";
    default:
      return "Choose requirements, scope, history, approach or brief in text.";
  }
}

export function taskPrompt(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  full: boolean,
  /** The goal's text changed since a session that knows the goal may have read it. */
  changed = false,
  concise = false,
): string {
  if (task.kind === "check") {
    const work = store.listTasks(goal.id).filter((t) => t.kind === "work" && t.status === "done");
    const proofs = latestProofs({ ...goal, proofs: store.listProofs(goal.id) });
    return [
      `[Goal check ${task.id}] ${goal.title}`,
      ...goalText(goal),
      ...goalRules.agreedText(store, goal.id),
      `What the sessions report:\n${list(
        work.map((t) =>
          [
            `${t.title} (session ${t.threadId}): ${t.summary ?? "no summary"}`,
            ...facts([t]),
            ...(t.judge
              ? [`Judged on: ${goalRules.judgeLine(t.judge)}. Reported: ${goalRules.standing(t)}`]
              : []),
            ...proofs
              .filter((p) => p.taskId === t.id && p.criterionId !== null)
              .map((p) => `For ${p.criterionId}${proofPlace(p)}: ${proofLine(p)}`),
          ].join("\n  "),
        ),
      )}`,
      ...(hardwareLine(task) ? [hardwareLine(task)!] : []),
      ...(looseEnds(store.view(goal)).length > 0
        ? [
            `Loose ends already recorded, so don't repeat them:\n${list(
              looseEnds(store.view(goal)).map((i) => i.text),
            )}`,
          ]
        : []),
      ...(work.some((t) => t.progress.projectCleanup)
        ? [
            "Include the production cleanup reports in this checklist. Verify retained files and dependencies. Fail on missing evidence or broken references. Never move or delete files.",
          ]
        : []),
      OUTCOME,
      `You did not do this work. If a report names a test count, first compare it with the full suite. Then try to find what is wrong: open the files, run what can be run, and look at visuals at full size (focus, resolution, flicker, artifacts, and against the version the owner prefers if the notes name one). Judge only the list above, not style or method. Change nothing. As soon as one failure is confirmed, send it once with goal_report "failing" and keep checking. Finish with "pass" and what the owner now has, or "fail" and every exact problem. Give your verdict on each requirement in \`evidence\`, with its id as item: met: true with the build, test or clip you saw it in as \`proof\`, or met: false and why. In a pass, met: false is only for what nobody can show yet; the owner sees it as open. A pass needs \`leftovers\`: whatever the reports or your check show still has to be done outside the list above, such as a submission or a follow-up someone promised, or [] for nothing. The goal stays open until each has an owner or a reason to drop it.`,
      ...platformProof(goal.doneWhen),
    ].join("\n\n");
  }
  const background = priorResults(store, task);
  const others = otherWork(store, task);
  const lines = requirementLines(goal);
  // Never shorten owner changes, publication gates, checks or the independent reviewer's plan.
  const risk = goalRules.needsReview(task, store.listAgreed(goal.id).at(-1)?.files);
  const defer = concise && !changed && risk !== "publishes" && risk !== "story";
  const part = changedPart(store, task);
  // A self-contained brief and judge can stand in for the broader project result.
  const specific = defer && !!task.brief?.trim() && !!task.judge;
  const history = defer && background.join("\n").length > 500;
  const scope = full && defer && others.join(", ").length > 250;
  const viewCriteria = defer && goal.doneWhen.length > 0 ? store.view(goal).doneWhen : null;
  const openCriteria = viewCriteria ? viewCriteria.filter((c) => !c.met) : goal.doneWhen;
  const metCriteria = viewCriteria ? viewCriteria.filter((c) => c.met) : [];
  const openLines =
    viewCriteria && metCriteria.length > 0
      ? [
          ...openCriteria.map(
            (c) =>
              `- ${c.id}: ${c.text}${c.platforms ? `\n  Judged on each platform: ${c.platforms.join(", ")}` : ""}`,
          ),
          "Already met, so don't break these:",
          ...metCriteria.map((c) => `- ${c.id}: ${goalRules.cut(c.text, MET_SHOWN)}`),
        ]
      : lines;
  return [
    `[Goal task ${task.id}] ${task.title}`,
    full && `Goal: ${goal.title}`,
    (full || changed) && !specific && `Result: ${goal.result}`,
    openLines.length &&
      `${full || changed ? "Done when" : "The goal is done when"}:\n${openLines.join("\n")}`,
    (full || changed) && goal.boundaries && `Boundaries: ${goal.boundaries}`,
    ...goalRules.agreedText(store, goal.id),
    part,
    hardwareLine(task),
    full &&
      others.length &&
      !scope &&
      `Other sessions handle, so leave it to them:\n${list(others)}`,
    !history && background.length && `Already done:\n${list(background)}`,
    full && goal.approach && !defer && `Ideas you may use or ignore: ${goal.approach}`,
    history &&
      `If you need prior results: goals(action="board", taskId="${task.id}", text="history").`,
    scope &&
      `Before overlapping other work, check ownership: goals(action="board", taskId="${task.id}", text="scope").`,
    task.note && `Change requested: ${task.note}`,
    dependents(store, task).length && PASSED_ON,
    defer && "Use the supplied brief and criteria directly. Look up only missing details.",
    "Choices that keep the result, requirements, boundaries, agreed files and owner decisions are yours: don't ask or report them. Ask before changing any of those (even after refusal). Owner approval required for publish/pricing/spend/outreach. After testing, goal_report done (result, evidence by ID, leftovers); save decisions in project notes.",
    ...platformProof(openCriteria),
    !goal.check && openCriteria.length && "Include met for each requirement you cover.",
  ]
    .filter(Boolean)
    .join(defer ? "\n" : "\n\n");
}

export interface GoalReport {
  readonly state:
    | (
        | "ready"
        | "unavailable"
        | "done"
        | "round"
        | "plan"
        | "question"
        | "answered"
        | "withdraw"
        | "look"
        | "idea"
        | "changed"
        | "waiting"
      )
    | ("failing" | "pass" | "fail");
  readonly devices?: readonly GoalDevice[] | undefined;
  readonly cleanup?:
    | { readonly removed: string; readonly kept: string; readonly verified: string }
    | undefined;
  readonly diagnostic?: boolean | undefined;
  readonly value?: number | undefined;
  readonly measure?: string | undefined;
  readonly lower?: boolean | undefined;
  readonly build?: string | undefined;
  readonly about?: string | undefined;
  readonly reference?: string | undefined;
  readonly caption?: string | undefined;
  readonly hold?: boolean | undefined;
  readonly minutes?: number | undefined;
  readonly text: string;
  readonly files?: readonly string[] | undefined;
  readonly evidence?: readonly Evidence[] | undefined;
  readonly extras?: readonly string[] | undefined;
  readonly leftovers?: readonly string[] | undefined;
  readonly ask?: "owner" | "manager" | undefined;
  /** On a question about agreed parts: a requirement not met yet, another way to it, or another result. */
  readonly change?: "unmet" | "method" | "outcome" | undefined;
  readonly parts?: readonly string[] | undefined;
  readonly version?: number | undefined;
  readonly deviations?: readonly Deviation[] | undefined;
  /** On "done" of a qualification: its suite ran to the end, and what failed blocks the release. */
  readonly releaseBlocked?: boolean | undefined;
}

/** Whether the owner's OK on this task is the last one its goal needs. */
export const lastAccepted = (store: GoalStore, goal: Goal, task: GoalTask) =>
  store
    .listTasks(goal.id)
    .filter((t) => t.kind === "work" && t.id !== task.id && t.status !== "cancelled")
    // The check, if there is one, still has to see work that the owner didn't.
    .every((t) => t.status === "done" && (!goal.check || t.ownerGate));

export const lastWorkTask = (store: GoalStore, goalId: string) =>
  store
    .listTasks(goalId)
    .filter((t) => t.kind === "work" && t.status !== "cancelled" && t.startedAt !== null)
    .toSorted((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0] ?? null;

/** Sends a finished or stuck task back to its session with what should change. */
export function reopenTask(store: GoalStore, task: GoalTask, note: string): void {
  reopenPlatforms(store, task);
  // A retry of unfinished work keeps its scope and deadline, never the previous request.
  const batch = task.progress.batch;
  const retry = batch && !FINISHED.has(task.status) && task.status !== "gate";
  store.updateTask(task.id, {
    ...(retry || batch?.request ? { devices: [] } : {}),
    status: "waiting",
    note,
    wait: null,
    nudges: 0,
    holdUntil: null,
    prepRunId: null,
    round: task.round + 1,
    context: "auto",
    progress: {
      ...goalRules.renewed(task.progress),
      batch: retry ? { ...batch, request: null } : null,
    },
    words: task.words.filter((w) => w.words !== goalRules.APPROVED_ON_BOARD),
  });
}

/** Names the round of a task whose numbers a review is about. */
const roundOf = (task: GoalTask) => `round ${task.round}`;

/** Names a plan, so that a changed one is seen. For what gets published, everything counts. */
function planOf(store: GoalStore, goal: Goal, task: GoalTask, strict: boolean): string {
  const state = (t: GoalTask) => [t.id, t.round, t.build, t.summary, t.files];
  // Ordinary work is reviewed again only when the work changed, not its layout or time estimate.
  const { hours: _, ...measure } = task.judge ?? {};
  const parts = [
    ...(strict
      ? [task.brief, task.judge]
      : [
          goalRules.workIn(task.brief),
          Object.entries(measure).sort(([a], [b]) => (a < b ? -1 : 1)),
        ]),
    ...(strict
      ? [
          task.title,
          task.note,
          goal.result,
          goal.boundaries,
          goal.doneWhen.map((c) => c.text),
          waitsFor(store, task.id).map((ref) => {
            const before = store.getTask(ref);
            return before ? state(before) : [ref, ...store.listTasks(ref).map(state)];
          }),
        ]
      : []),
  ];
  return `plan ${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16)}`;
}

/** Whether all the work a task builds on is done, though perhaps not checked or approved yet. */
const builtOn = (store: GoalStore, task: GoalTask) =>
  waitsFor(store, task.id).every((ref) => {
    const before = store.getTask(ref) ?? store.getGoal(ref);
    return !before || ["done", "gate", "review"].includes(before.status);
  });

/** From ~/Assistant/research/improvement/dead-ends. */
const ODDS = `It misjudged 2 of 10 past runs, so say so if it is wrong.`;

const changedKey = (taskId: string, what: "part" | "goal") => `changed-${what}:${taskId}`;
const pausedKey = (taskId: string) => `paused:${taskId}`;
/** Set to the round of a task while its goal is paused, until its session is told to go on. */
const restKey = (taskId: string) => `rest:${taskId}`;
/**
 * The session a temporary one works for: as the manager said, or else the lasting one in its goal,
 * first one whose work it continues, or the project session its approach names. In a goal without
 * those, the first temporary one leads. Without any it is on its own, and keeps a card.
 */
export function leadOf(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  manager: string | null,
): string | null {
  if (task.under) return task.under;
  const others = store
    .listTasks(goal.id)
    .filter(
      (t) =>
        t.id !== task.id &&
        t.threadId !== null &&
        t.threadId !== manager &&
        t.threadId !== task.threadId &&
        t.status !== "cancelled",
    );
  const lasting = others.filter((t) => !t.temporary);
  const before = new Set(waitsFor(store, task.id));
  return (
    (lasting.find((t) => before.has(t.id)) ?? lasting[0])?.threadId ??
    /\bProject session: *([\w:-]+)/.exec(goal.approach)?.[1] ??
    others.find((t) => !t.under)?.threadId ??
    null
  );
}

/** The temporary session of a task that already left the graph. */
const awayKey = (taskId: string) => `away:${taskId}`;
/** Answers that came in meanwhile. */
const newsKey = (taskId: string) => `news:${taskId}`;
const HEARS_SINCE = "hears-since";
/** When the owner last wrote in a session's chat while a question of it was open. */
/** The queued pause that was brought forward last. */
const hurriedKey = (threadId: string) => `hurried:${threadId}`;
const spokeKey = (taskId: string) => `spoke:${taskId}`;

/** The board sends this task's session nothing now. The owner can still chat with it. */
export const atRest = (store: GoalStore, task: GoalTask) =>
  store.getGoal(task.goalId)?.status === "paused" || task.pause !== null || toResume(store, task);

/** Its session still has to hear that the goal goes on. */
const toResume = (store: GoalStore, { id, status, round }: GoalTask) =>
  (status === "working" || status === "stuck") &&
  !!store.getMeta(restKey(id))?.startsWith(`${round}:`);

/** Set on work whose OK from the owner comes after the check. */
const gateKey = (taskId: string) => `gate-after-check:${taskId}`;

/** Why the answer to a review doesn't reach the session, or null when it does. */
export function keptFrom(task: GoalTask | null, item: GoalItem): string | null {
  if (!task || FINISHED.has(task.status))
    return "That work has ended, so its session doesn't get this.";
  if (task.progress.start?.itemId !== item.id)
    return "This only goes in the log. To tell its session, change its brief.";
  return task.status === "gate"
    ? "That work waits for the owner, so its session gets this only if it goes on."
    : null;
}

/** Asks the owner about work that went to the check first. */
export function openGates(store: GoalStore, goalId: string): void {
  for (const { id, status } of store.listTasks(goalId)) {
    if (!store.getMeta(gateKey(id))) continue;
    store.setMeta(gateKey(id), "");
    if (status === "done") store.updateTask(id, { status: "gate" });
  }
}

const newsOf = (store: GoalStore, taskId: string) =>
  JSON.parse(store.getMeta(newsKey(taskId)) || "[]") as readonly string[];

/** What a review left for its session: a change it has to answer, or the small points of a go. */
const adviceText = (task: GoalTask) =>
  task.progress.advice
    ? [
        task.progress.due
          ? `The independent reviewer read this plan and would change it. Check each point at its source and adopt what holds. Then use goal_report "plan" to say in a sentence or two what you changed and which points were wrong. What was agreed with the owner, the result and the devices stay as they are. If a point would change one of those, or you disagree on something costly, ask with "question" first.\n\n${task.progress.advice}`
          : `The independent reviewer says go, with small points. Check each at its source and fold in what holds and fits your part. They change nothing that was agreed and need no answer.\n\n${task.progress.advice}`,
      ]
    : [];

const keepNews = (store: GoalStore, taskId: string, message: string) =>
  store.setMeta(newsKey(taskId), JSON.stringify([...newsOf(store, taskId), message]));

/** What only the owner can settle before this task's session goes on, or null. */
const ownerAsk = (store: GoalStore, task: GoalTask): GoalItem | null =>
  openQuestions(store, task).find((i) => !i.forManager) ?? waitingLook(store, task);

/** The held look its session waits for. A batch for something else that it asked for since goes on. */
const waitingLook = (store: GoalStore, task: GoalTask): GoalItem | null => {
  const look = holdingLook(store, task);
  const request = task.devices?.length ? task.progress.batch?.request : null;
  return look && request && request.at >= look.createdAt ? null : look;
};

/** Why a held look keeps a batch from being asked for, or null when the batch is for something else. */
function lookBlocks(store: GoalStore, task: GoalTask, report: GoalReport, now: number) {
  const since = task.progress.batch?.request?.at ?? 0;
  for (const look of heldLooks(store, task, now)) {
    // The batch that failed was already for something else.
    if (report.state === "unavailable" && since >= look.createdAt) continue;
    const about = report.about?.trim() || goalRules.firstNamed(report.text);
    const same = goalRules.sameSubject(look, about ?? report.text);
    // Other words in its text alone don't say that it is for something else.
    if (same === false && about) continue;
    const name = `${look.id}, your look “${(look.about ?? look.text).slice(0, 80)}”,`;
    return same
      ? `${name} waits for the owner, and this batch is for the same thing. Another film or scene can go on: name it in about`
      : `${name} waits for the owner. If this batch is for something else, say in about which film, scene or part it is for`;
  }
  return null;
}

const openQuestions = (store: GoalStore, task: GoalTask) =>
  store
    .listItems(task.goalId)
    .filter((i) => i.taskId === task.id && i.kind === "question" && i.status === "open");

/** What was said in a chat outlives the task it was about: its session's next task has it then. */
function passOn(store: GoalStore, task: GoalTask): void {
  const steps = task.words.filter((w) => w.kind === "before");
  if (task.threadId === null || (task.pause === null && steps.length === 0)) return;
  const rank = (t: GoalTask) => store.getGoal(t.goalId)!.rank;
  const next = store
    .tasksOfThread(task.threadId)
    .filter((t) => t.id !== task.id && t.status === "waiting" && t.kind === "work")
    .toSorted((a, b) => rank(a) - rank(b))[0];
  // The button on a task is about that task alone.
  const pause = task.pause?.thread === task.threadId ? task.pause : null;
  if (next)
    store.updateTask(next.id, {
      pause:
        next.pause ?? (pause?.asked && pause.asked !== "no" ? { ...pause, asked: "due" } : pause),
      words: [...steps, ...next.words],
    });
  store.updateTask(task.id, { pause: null, words: task.words.filter((w) => w.kind !== "before") });
}

/** Lets a paused task go on. Its session is told, unless the owner just said it in its chat. */
function continueTask(store: GoalStore, taskId: string, word: OwnerWord, heard: boolean): void {
  const task = store.getTask(taskId)!;
  store.updateTask(taskId, { pause: null, wait: null });
  goalRules.addWord(store, taskId, word);
  goalRules.closeStillPaused(store, taskId, goalRules.wordText(word));
  if (!heard)
    return store.setMeta(
      newsKey(taskId),
      JSON.stringify([...newsOf(store, taskId), `This lets it go on: ${goalRules.wordText(word)}`]),
    );
  const changed = (["part", "goal"] as const).some((what) =>
    store.getMeta(changedKey(taskId, what)),
  );
  if (
    newsOf(store, taskId).length === 0 &&
    !changed &&
    store.getGoal(task.goalId)!.status !== "paused"
  )
    store.setMeta(restKey(taskId), "");
}

/** What the owner answered to "Go on with it?". A no is final, so they aren't asked again. */
function stillPaused(store: GoalStore, item: GoalItem, yes: boolean, word: OwnerWord): void {
  const task = item.taskId ? store.getTask(item.taskId) : null;
  if (task?.pause && yes) continueTask(store, task.id, word, word.thread === task.threadId);
  else if (task?.pause) store.updateTask(task.id, { pause: { ...task.pause, asked: "no" } });
  if (store.getItem(item.id)?.status === "open") store.closeItem(item.id, goalRules.wordText(word));
}

/** The newest question of this session that a new one replaces, by its id or because it says so. */
function replaced(store: GoalStore, threadId: string, report: GoalReport): GoalItem | null {
  const open = store
    .questionsOfThread(threadId)
    .filter((i) => i.parts === null && !goalRules.asksToGoOn(i));
  const about = report.about?.trim();
  if (about) return open.find((i) => i.id === about) ?? null;
  const says = /\breplaces?\b|\binstead of my\b/i.test(report.text);
  const named = open.find((i) => report.text.includes(i.id));
  if (named && says) return named;
  return (says && open.findLast((i) => goalRules.sameThing(i.text, report.text) >= 2)) || null;
}

/** The manager knows that this task's session waits for its device, so it isn't woken for it. */
export function expectPause(store: GoalStore, taskId: string, now = Date.now()): void {
  const notices = JSON.parse(store.getMeta("notices") ?? "{}") as Record<string, number>;
  store.setMeta("notices", JSON.stringify({ ...notices, [pausedKey(taskId)]: now }));
}

const OWES_PLAN = `The reviewer still waits for your answer: goal_report "plan" with a new approach, or with the number that shows it wrong.`;

const LOOK_BATCH_MS = 10 * 60_000;
const normAbout = (value: string | null | undefined) => value?.trim().toLowerCase() || null;

/** Closes older looks on the same task that a newer look supersedes. */
function replaceLooks(
  store: GoalStore,
  task: GoalTask,
  about: string | null,
  all = false,
  now = Date.now(),
  build: string | null = null,
): void {
  const key = normAbout(about);
  const closeAll = all || key === null;
  for (const item of store.listItems(task.goalId)) {
    if (item.kind !== "look" || item.taskId !== task.id || item.status !== "open") continue;
    const itemKey = normAbout(item.about);
    const sameAbout = itemKey === key;
    const olderRound = now - item.createdAt >= LOOK_BATCH_MS;
    const differentBuild = (item.build ?? null) !== (build ?? null);
    if (closeAll || itemKey === null || sameAbout || olderRound || differentBuild)
      store.closeItem(item.id, "Replaced by a newer one");
  }
}

/** Withdrawal retires a proposal. It is never an answer or a new agreed version. */
function proposal(store: GoalStore, task: GoalTask, id: string | undefined, reason: string) {
  const item = store.getItem(id?.trim() ?? "");
  if (
    !item ||
    item.taskId !== task.id ||
    item.goalId !== task.goalId ||
    item.kind !== "question" ||
    item.parts === null ||
    item.forManager ||
    goalRules.asksToGoOn(item)
  )
    return new Error("Name the exact agreed-part proposal from this task.");
  if (!reason.trim()) return new Error("Explain what replaces this proposal in text.");
  if (item.status === "closed" && !item.answer?.startsWith(`Withdrawn ${item.id} by `))
    return new Error("This question was already settled.");
  return item;
}

const withdrawal = (item: GoalItem, by: "manager" | "session", reason: string) =>
  `Withdrawn ${item.id} by ${by}. No exception granted. Keep all agreed requirements. ${reason.trim()}`;

/** Stops these parts until the owner decides. A newer question on the same parts replaces it. */
function hold(
  store: GoalStore,
  task: GoalTask,
  text: string,
  parts: readonly string[],
  files: readonly string[] = [],
  caption?: string,
  more: {
    readonly decision?: GoalDecision | undefined;
    readonly change?: GoalReport["change"];
  } = {},
): string {
  for (const old of goalRules.openHolds(store, task.goalId, task.id))
    if (JSON.stringify(old.parts) === JSON.stringify(parts)) {
      if (
        old.text === text &&
        JSON.stringify(old.files) === JSON.stringify(files) &&
        old.caption === (caption?.trim() || null)
      )
        return `Already asked as ${old.id}. Keep the files and wait for the owner's decision on these parts.`;
      store.closeItem(old.id, "Replaced by a newer one");
    }
  const { id } = store.addItem({
    ...{ goalId: task.goalId, taskId: task.id, kind: "question", text, files, parts, caption },
    decision: more.decision,
  });
  if (more.change) store.setMeta(goalRules.changeKey(id), more.change);
  return `The owner decides this first, asked as ${id}. Until then stop ${
    parts.length > 0 ? parts.join(", ") : "what it is about"
  }: build no replacement, and keep the files you have. Carry on with the rest, then end your turn; the answer arrives as a message.`;
}

const UNMET = "Unmet, so this isn't done:";
const DIFFERS = "Not as agreed, so this isn't done:";
const reportsDeviation = (item: GoalItem) =>
  item.forManager && (item.text.startsWith(UNMET) || item.text.startsWith(DIFFERS));
const NOT_WAIVED =
  "This waives nothing. Every requirement stays as agreed, and unmet ones stay open.";
/** The parts a question to the manager is about, for when it goes to the owner. */
const partsKey = (itemId: string) => `deviates:${itemId}`;
const ASKED_OWNER = "Asked the owner as ";
/** The parts a manager's question is about, or null when it is an ordinary one. */
const deviationOf = (store: GoalStore, item: GoalItem): readonly string[] | null => {
  if (!item.forManager || item.kind !== "question") return null;
  const parts = JSON.parse(store.getMeta(partsKey(item.id)) || "null") as string[] | null;
  return parts ?? (reportsDeviation(item) ? (item.about ? [item.about] : []) : null);
};
/** The owner's question that settles this review. */
const passedKey = (itemId: string) => `passed:${itemId}`;

/** Counts how often this round of a task said that a part isn't met. True from the second time on. */
function unmetAgain(store: GoalStore, task: GoalTask, parts: readonly string[]): boolean {
  const name = `unmet:${task.id}`;
  const before = JSON.parse(store.getMeta(name) || "{}") as {
    readonly round?: number;
    readonly parts?: Readonly<Record<string, number>>;
  };
  const counts: Record<string, number> = before.round === task.round ? { ...before.parts } : {};
  const keys = parts.length > 0 ? parts.map(goalRules.plain) : [""];
  const again = keys.some((part) => (counts[part] ?? 0) > 0);
  for (const part of keys) counts[part] = (counts[part] ?? 0) + 1;
  store.setMeta(name, JSON.stringify({ round: task.round, parts: counts }));
  return again;
}

/** Tells the manager once that finished work isn't as agreed. Its answer can't make that acceptable. */
function reportDeviations(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  open: readonly Deviation[],
  files: readonly string[] = [],
  /** Parts that the owner decided before, so nobody asks for them. */
  settled: readonly string[] = [],
): string {
  const unmet = goalRules.isUnmet(open);
  const label = (d: Deviation) => {
    const kind = unmet ? null : goalRules.deviationKind(d);
    return kind ? ` (${kind})` : "";
  };
  const text = `${unmet ? UNMET : DIFFERS} ${open.map((d) => `${d.part}${label(d)}: ${d.text}`).join("; ")}`;
  const about = open.map((d) => d.part).join(", ");
  const same = (i: GoalItem) => goalRules.plain(i.text) === goalRules.plain(text);
  const asked = store
    .listItems(goal.id)
    .filter((i) => i.taskId === task.id && deviationOf(store, i) !== null);
  const waiting = asked.find((i) => i.status === "open" && (same(i) || i.about === about));
  if (waiting)
    return `Not done yet. The manager already has this as ${waiting.id}, and the answer arrives as a message. ${NOT_WAIVED} If the facts changed, use "question" with ask: "manager" and ${waiting.id} in about.`;
  const last = asked.at(-1);
  if (last && same(last)) {
    const passed = last.answer?.startsWith(ASKED_OWNER)
      ? store.getItem(last.answer.slice(ASKED_OWNER.length))
      : null;
    return `Not done yet. The ${passed ? "owner" : "manager"} answered this as ${(passed ?? last).id}: “${(passed ?? last).answer ?? ""}” ${NOT_WAIVED} Do that, and report "done" once the result changed. If you can't, say why with "question" and ask: "manager".`;
  }
  const { id } = store.addItem({
    ...{ goalId: goal.id, taskId: task.id, kind: "question", text, files, about, forManager: true },
  });
  store.setMeta(partsKey(id), JSON.stringify(open.map((d) => d.part)));
  wakeManager(
    store,
    goal,
    `“${task.title}” (${task.id}) can't finish, ${id}. ${text}\n${settled.length > 0 ? `Don't ask the owner again about ${settled.join("; ")}. ` : ""}${NOT_WAIVED} Answer ${id} with the next step, or give the missing work a task with itemId ${id}. If a part changes no requirement, boundary, agreed file or owner decision, it isn't a deviation: say so, and the session reports done without it.${
      unmet
        ? ""
        : ` If only the owner can choose, answer it with askOwner: true and your own text for them, not this report. ${OWNER_TEXT} ${YES_ALLOWS} Your own answer approves nothing.`
    }`,
    [id],
  );
  return `Not done yet. The manager has this as ${id}, and the answer arrives as a message. ${NOT_WAIVED} Build no replacement for it, and keep the files you have. Do what doesn't depend on it, then end your turn.`;
}

/**
 * Puts a question a session asked the manager to the owner, in the manager's plain words. One about
 * agreed parts holds them, and only the owner settles it.
 */
export function askOwner(
  store: GoalStore,
  item: GoalItem,
  words: string,
  shown: {
    readonly picture?: string | undefined;
    readonly caption?: string | undefined;
    readonly decision?: GoalDecision | undefined;
    /** Other open questions of the same task that this one card settles too. */
    readonly covers?: readonly string[] | undefined;
  } = {},
): string {
  const task = item.taskId ? store.getTask(item.taskId) : null;
  const review = item.kind === "review" && task?.progress.start?.itemId === item.id;
  if (!task || !item.forManager || (item.kind !== "question" && !review))
    throw new Error("askOwner is for a session's open question to you.");
  if (item.status === "closed") throw new Error("That item is already closed.");
  const passed = review && store.getMeta(passedKey(item.id));
  if (passed) throw new Error(`The owner already has it as ${passed}.`);
  const { decision } = shown;
  const text = words.trim() || (decision ? decisionText(decision) : "");
  if (!text.includes("?"))
    throw new Error(`Put one plain question to the owner in text. ${OWNER_TEXT} ${YES_ALLOWS}`);
  const caption = shown.caption?.trim();
  const problem = [text, caption, ...(decision ? Object.values(decision) : [])]
    .map((line) => (line ? unreadable(line) : null))
    .find((found) => found !== null);
  if (problem) throw new Error(`Nothing was sent. ${problem}`);
  const open = openQuestions(store, task).filter((i) => i.forManager && i.id !== item.id);
  const covered = (shown.covers ?? [])
    .filter((id) => id !== item.id)
    .map((id) => {
      const other = open.find((i) => i.id === id);
      if (!other) throw new Error(`Nothing was sent. ${id} is no open question of this task.`);
      return other;
    });
  const left = open.filter((i) => !covered.includes(i) && deviationOf(store, i) !== null);
  if (left.length > 0)
    throw new Error(
      `Nothing was sent. The same task has more to decide: ${left
        .map((i) => `${i.id} (${deviationOf(store, i)!.join(", ") || i.text.slice(0, 80)})`)
        .join(
          "; ",
        )}. Settle them first, or put them in this one card: name them in covers and in your text.`,
    );
  const asked = [item, ...covered];
  const own = [...new Set(asked.flatMap((i) => i.files))];
  const picture = shown.picture?.trim();
  if (picture && !own.includes(picture))
    throw new Error(
      `Nothing was sent. picture is one of this report's files: ${own.join(", ") || "none"}.`,
    );
  if (picture && !caption)
    throw new Error("Nothing was sent. Say in caption what the picture shows.");
  const files = picture ? [picture, ...own.filter((f) => f !== picture)] : own;
  const parts = [...new Set(asked.flatMap((i) => deviationOf(store, i) ?? []))];
  const holds = parts.length > 0 || asked.some(reportsDeviation);
  if (holds) hold(store, task, text, parts, files, caption, { decision });
  const { id } = holds
    ? goalRules.openHolds(store, task.goalId, task.id).findLast((i) => i.text === text)!
    : store.addItem({
        ...{ goalId: task.goalId, taskId: task.id, kind: "question", text, files },
        ...{ caption, decision },
      });
  for (const one of asked)
    if (one.kind === "review") store.setMeta(passedKey(one.id), id);
    else store.closeItem(one.id, `${ASKED_OWNER}${id}`);
  store.audit?.ask(task.id, item.id, id, holds ? "agreement" : review ? "review" : "question");
  return `The owner has it as ${id}. Only their words settle it.`;
}

const NOT_FOUND = `Nothing was saved, and it stays open: code finds no message of the owner`;

/** Why a finished part isn't what was agreed, or null when it is as far as code can tell. */
function notAsAgreed(
  store: GoalStore,
  task: GoalTask,
  report: GoalReport,
  said: readonly Said[],
): string | null {
  // A retry for a retired cut must not resurrect its holds or record new decisions.
  if (report.state === "done" && report.deviations?.length) {
    const latest = store.listAgreed(task.goalId).at(-1);
    if (latest && report.version !== latest.version)
      throw new Error(
        `Nothing was saved. Compare with version: ${latest.version} before reporting deviations.`,
      );
  }
  const deviations = (report.deviations ?? []).filter((d) => d.part.trim());
  const settled: string[] = [];
  const heard = goalRules.mergeSaid(said, goalRules.boardWords(store, task.goalId));
  const open = deviations.flatMap(({ part, ...how }) =>
    goalRules.splitParts([part]).flatMap((one) => {
      const { text } = how;
      if (goalRules.allowed(store, task.goalId, one) !== null) return [];
      const words = goalRules.decisionOn(heard, text, one, task.startedAt ?? 0);
      if (words === null) {
        const prior = goalRules.decidedBefore(store, task, { part: one, ...how }, said);
        if (!prior) return [{ part: one, ...how }];
        settled.push(`${one}, on ${prior.on}: “${prior.words}”`);
        return [];
      }
      goalRules.agree(store, { goalId: task.goalId, words, parts: [one] });
      return goalRules.allowed(store, task.goalId, one) === null ? [{ part: one, ...how }] : [];
    }),
  );
  // A finished qualification may report what is missing. It stays unmet, so nobody has to allow it.
  if (open.length > 0 && !report.releaseBlocked) {
    const question = `Made differently from what you agreed: ${open.map((d) => `${d.part}: ${d.text}`).join("; ")}. Is that what you want?`;
    const goal = store.getGoal(task.goalId)!;
    // The manager first: it sends the work back, or puts one plain question to the owner.
    if (managerOf(store, goal)) {
      const holds = goalRules.openHolds(store, goal.id, task.id);
      // The owner was asked to approve exactly this before it went to the manager.
      for (const old of holds)
        if (old.text === question)
          store.closeItem(old.id, "The manager has this now. No exception granted.");
      const asked = holds.filter((i) => i.text !== question);
      if (open.every((d) => asked.some((i) => i.parts!.includes(d.part))))
        return `Not done yet. The owner already decides this as ${asked.map((i) => i.id).join(", ")}. End your turn; the answer arrives as a message.`;
      return reportDeviations(store, goal, task, open, report.files, settled);
    }
    return `Not done yet. ${hold(
      store,
      task,
      question,
      open.map((d) => d.part),
      report.files,
    )} Then report "done" again.`;
  }
  const holds = goalRules.openHolds(store, task.goalId, task.id);
  if (holds.length > 0)
    throw new Error(
      `Nothing was saved. This isn't done while the owner decides ${holds.map((i) => `${i.id}: ${goalRules.partsText(i)}`).join("; ")}. End your turn; the answer arrives as a message.`,
    );
  const now = store.listAgreed(task.goalId).at(-1);
  if (!now || report.state !== "done") return null;
  if (report.version !== now.version || !report.deviations)
    throw new Error(
      `Nothing was saved. Compare your result with the agreed one, then add version: ${now.version} and deviations: each part that isn't as agreed, with kind "unmet" when it is missing or failed or "proposed" when it is made another way, and how; [] for none. Choices that keep the result, requirements, boundaries, agreed files and owner decisions aren't deviations.\n\n${goalRules.agreedText(store, task.goalId).join("\n\n")}`,
    );
  const edited = goalRules.editedFiles(store, task.goalId);
  if (edited.length > 0)
    throw new Error(
      `Nothing was saved. This is not what the owner agreed: ${goalRules.editedText(edited)}. Put it back (goals "agreed" has the text), or ask with "question" and \`parts\`.`,
    );
  return null;
}

/** Said to a session that has a device while it can't go on before the owner answers. */
function releaseHint(store: GoalStore, { id }: GoalTask): readonly string[] {
  const task = store.getTask(id)!;
  if (task.has.length === 0 || !ownerAsk(store, task)) return [];
  const teardown = task.has.includes("colab")
    ? "confirm the notebook is torn down and record `gpu notebook closed`, then "
    : "";
  return [
    `You still have the ${deviceList(task.has, "and")}. If its device work is finished, ${teardown}run \`gpu drop ${task.has.join(",")}\` before you end your turn, so that other work can start. Keep it if you have more jobs that don't depend on the answer.`,
  ];
}

/** A worker's or checker's report. Returns what the agent should know next. */
export function applyReport(
  store: GoalStore,
  threadId: string,
  report: GoalReport,
  now = Date.now(),
  /** What the owner wrote in this session's chat and the manager's. */
  said: readonly Said[] = [],
): string {
  // The owner may answer in a chat whose own work is already done, or hasn't started.
  const asked =
    report.state === "answered"
      ? (store.questionsOfThread(threadId).find((i) => i.id === report.about?.trim()) ??
        store.questionsOfThread(threadId).findLast((i) => !goalRules.asksToGoOn(i)))
      : null;
  const task =
    (asked?.taskId && store.getTask(asked.taskId)) || store.taskForThread(threadId) || null;
  const goal = task && store.getGoal(task.goalId);
  if (!task || !goal) throw new Error("This session has no goal task.");
  const [advice] = adviceText(task);
  // Read in the same turn, so a small fix is neither missed nor worth a message of its own.
  if (advice && report.state === "done" && task.status === "working") {
    store.setProgress(task.id, { advice: null });
    return `Not saved yet. A review came back that you haven't seen. Settle its points first, then report "done" again.\n\n${advice}`;
  }
  const reply = record(store, threadId, task, goal, report, now, said);
  if (report.state === "answered") ownerSpoke(store, goal.id, now);
  if (["done", "pass", "fail"].includes(report.state)) return reply;
  if (goal.status !== "paused" && task.pause === null) {
    if (advice) store.setProgress(task.id, { advice: null });
    const more = [
      ...(advice ? [advice] : []),
      ...(["question", "look", "waiting"].includes(report.state) ? releaseHint(store, task) : []),
    ];
    if (["question", "answered", "withdraw", "changed"].includes(report.state))
      return [reply, ...more].join("\n\n");
    const edited = goalRules.editedFiles(store, goal.id);
    return [
      reply,
      ...more,
      ...(edited.length > 0
        ? [
            `This is not what the owner agreed: ${goalRules.editedText(edited)}. Put it back (goals "agreed" has the text) or ask with "question" and \`parts\` before more work on it.`,
          ]
        : []),
      ...goalRules.heldText(store, goal.id),
    ].join("\n\n");
  }
  return `${reply.split(". ")[0]!.replace(/\.$/, "")}. This work is paused, so do only what the owner asks here and end your turn. You get a message when it goes on.`;
}

function record(
  store: GoalStore,
  threadId: string,
  task: GoalTask,
  goal: Goal,
  report: GoalReport,
  now: number,
  said: readonly Said[],
): string {
  const files = report.files ?? [];
  const add = (kind: "question" | "idea", forManager = false, about: string | null = null) =>
    store.addItem({
      goalId: goal.id,
      taskId: task.id,
      kind,
      text: report.text,
      files,
      forManager,
      about,
      caption: report.caption,
    });
  const { judge, progress } = task;
  const checking = task.kind === "check";
  if (checking !== ["failing", "pass", "fail"].includes(report.state))
    if (!["question", "answered", "withdraw", "waiting"].includes(report.state))
      throw new Error(
        checking ? 'Report "failing", "pass" or "fail".' : `"${report.state}" is for checkers.`,
      );

  if ((report.state === "done" || report.state === "pass") && task.status === "done") {
    const more = unsaved(store, goal, task, report.evidence);
    if (more.length === 0) {
      // Repeating old words can't close what was opened since.
      const open = goal.doneWhen.filter(
        (c) =>
          c.platforms &&
          !c.met &&
          report.evidence?.some((e) => e.met && String(e.item).trim() === c.id),
      );
      return open.length === 0
        ? "Already recorded."
        : `Already recorded, and still open: ${open.map((c) => `${c.id} (${coverageLine(store.view(goal), c)})`).join("; ")}. After new work, say what you compared this time.`;
    }
    checkEvidence(goal, "done", more);
    checkPlatforms(store, goal, task, more, now);
    recordEvidence(store, goal, task, "done", more, now);
    return "Already recorded. The new proof is added.";
  }
  // Require the receipt before recording any evidence, releasing devices or starting a check.
  // For older plans without an explicit flag, catch a final scene handed over as a file.
  const delivery =
    report.state === "done" &&
    (progress.projectCleanup ??
      (files.some((path) => /\.blend$/i.test(path.trim())) &&
        store
          .listTasks(goal.id)
          .every((t) => t.id === task.id || t.kind === "check" || FINISHED.has(t.status))));
  const receipt = report.cleanup;
  if (receipt && report.state !== "done")
    throw new Error("Only production reports cleanup with done.");
  if (
    (delivery || receipt) &&
    (!receipt?.removed?.trim() || !receipt.kept?.trim() || !receipt.verified?.trim())
  )
    throw new Error(CLEANUP);

  // Asked for outright, so that forgetting to look can't pass for finding nothing.
  if (report.state === "pass" && report.leftovers === undefined)
    throw new Error(
      "Add leftovers: what still has to be done outside this goal's list, or [] when there is nothing.",
    );
  if (report.state === "done" && judge && files.length === 0 && report.value === undefined)
    throw new Error(
      `Give the final value or files that show it. Judged on: ${goalRules.judgeLine(judge)}`,
    );
  if (
    report.state === "done" &&
    report.value !== undefined &&
    (report.diagnostic ||
      (judge && report.measure && report.measure.trim() !== judge.measure.trim()))
  )
    throw new Error(
      "Keep diagnostics in round evidence. Supply a comparable final number or just files.",
    );
  const final = ["done", "pass", "fail"].includes(report.state);
  if (final) {
    checkEvidence(goal, report.state, report.evidence);
    checkWording(store, goal, task, report.evidence);
    checkPlatforms(store, goal, task, report.evidence, now);
  }
  if (report.releaseBlocked) checkReleaseBlocked(goal, task, report);
  if (report.state === "done" || report.state === "pass") {
    const stop = notAsAgreed(store, task, report, said);
    if (stop !== null) {
      // The work isn't done, but what it lacks is a finding that shouldn't wait for that.
      const lacks = unsaved(
        store,
        goal,
        task,
        report.evidence?.filter((e) => e.met === false),
      );
      if (lacks.length > 0) recordEvidence(store, goal, task, report.state, lacks, now);
      return stop;
    }
  }
  if (report.state === "done" || report.state === "pass")
    for (const text of report.leftovers ?? [])
      if (text.trim())
        store.addItem({ goalId: goal.id, taskId: task.id, kind: "leftover", text: text.trim() });

  if (final) {
    recordEvidence(store, goal, task, report.state, report.evidence, now);
    for (const item of store.listItems(goal.id))
      if (item.taskId === task.id && item.kind === "question" && item.status === "open")
        if (item.parts === null) store.closeItem(item.id, null);
    passOn(store, task);
  }

  switch (report.state) {
    case "ready":
    case "unavailable": {
      const edited = goalRules.editedFiles(store, goal.id);
      const asked = [
        ...goalRules.holdsOn(store, task),
        ...openQuestions(store, task).filter((i) => i.parts === null),
      ];
      const blocker =
        goal.status !== "active"
          ? `the goal is ${goal.status}`
          : atRest(store, task)
            ? "this task is paused"
            : report.parts?.length
              ? "parts belong to a question"
              : asked.length > 0
                ? asked
                    .map((i) =>
                      i.parts === null
                        ? `${i.id} is unanswered`
                        : `${i.id} on ${goalRules.partsText(i)}${
                            i.taskId === task.id || !i.taskId
                              ? ""
                              : `, from “${store.getTask(i.taskId)?.title}”`
                          }`,
                    )
                    .join("; ")
                : edited.length > 0
                  ? goalRules.editedText(edited)
                  : lookBlocks(store, task, report, now);
      if (blocker !== null)
        throw new Error(
          `Resolve holds or questions first. No batch was requested. What blocks it: ${blocker}.`,
        );
      const result = requestBatch(store, task, now, report);
      if (report.state === "unavailable")
        wakeManager(
          store,
          goal,
          `Colab unavailable for ${task.id}: ${report.text.slice(0, 240)}. ${result}`,
        );
      return result;
    }
    case "waiting": {
      const announced = report.text.slice(0, 200);
      const lacks = waitsForDevice(task);
      const timed = !lacks || report.minutes !== undefined;
      store.updateTask(task.id, {
        holdUntil: timed ? now + Math.min(Math.max(report.minutes ?? 30, 1), 1440) * 60_000 : null,
        announced,
        wait: announced,
        nudges: 0,
      });
      const when = [
        ...(lacks ? [`you can use the ${wants(task)}`] : []),
        ...(timed ? ["the time is up"] : []),
      ];
      return `Recorded. You are messaged when ${when.join(" or ")}; end your turn.`;
    }
    case "look": {
      const about = report.about?.trim() || null;
      const build = report.build ?? null;
      replaceLooks(store, task, about, about === null, now, build);
      store.addItem({
        goalId: goal.id,
        taskId: task.id,
        kind: "look",
        text: report.text,
        files,
        about,
        reference: report.reference ?? judge?.reference ?? null,
        caption: report.caption,
        build,
        holdUntil: report.hold ? now + LOOK_HOLD_MS : null,
        createdAt: now,
      });
      return report.hold
        ? "The owner can see it. Only what needs their OK on it waits, such as its long render. Go straight on with the rest of this task, other films and scenes included; `ready` works for those, with about naming them. When nothing else is left, end your turn: your next task starts, and you come back to this one when they answer, or after 4 hours to carry on without it."
        : "The owner can see it. Keep working.";
    }
    case "round": {
      if (FINISHED.has(task.status)) throw new Error("This task is finished.");
      const measure = report.measure?.trim();
      const reason = report.diagnostic
        ? "diagnostic"
        : judge && measure && judge.measure.trim() !== measure
          ? "different measure"
          : judge?.lower !== undefined && report.lower !== undefined && report.lower !== judge.lower
            ? "different direction"
            : null;
      const value = reason ? null : (report.value ?? null);
      if (value !== null && !judge && !measure)
        throw new Error(
          "Add measure: what the number says, and lower: true when lower is better. The manager named none for this task.",
        );
      const lower = report.lower === undefined ? {} : { lower: report.lower };
      const known: GoalJudge | null = judge
        ? judge.lower === undefined && report.lower !== undefined
          ? { ...judge, ...lower }
          : judge
        : measure
          ? { measure, ...lower }
          : null;
      if (known !== judge) store.updateTask(task.id, { judge: known });
      const before = goalRules.bestOf({ judge: known, progress });
      const rounds = [
        ...progress.rounds,
        {
          at: now,
          value,
          text: report.text,
          files,
          ...(report.build ? { build: report.build } : {}),
          ...(reason && report.value !== undefined ? { diagnostic: report.value, reason } : {}),
        },
      ];
      const best = goalRules.bestOf({ judge: known, progress: { ...progress, rounds } });
      // A better number is the answer to a reviewer who saw no gain.
      const better = value !== null && before !== null && best!.number > before.number;
      store.setProgress(task.id, { rounds, due: progress.due && !better });
      return [
        value === null
          ? reason
            ? `Recorded as ${reason}. The score is unchanged.`
            : "Recorded, without a number."
          : best!.since === 0
            ? "Recorded. The best so far."
            : `Recorded. Round ${best!.number} is still the best, with ${best!.value}.`,
        ...(progress.due && !better ? [OWES_PLAN] : []),
      ].join(" ");
    }
    case "plan":
      store.setProgress(task.id, {
        rounds: [
          ...progress.rounds,
          { at: now, value: null, text: report.text, files, plan: true },
        ],
        read: goalRules.bestOf(task)?.rounds ?? 0,
        due: false,
      });
      return "Recorded. Carry on.";
    case "idea":
      add("idea");
      return "The owner will decide. Carry on with your task.";
    case "question": {
      const managed = !!managerOf(store, goal);
      const timer = managed && goalRules.isTaskTimer(task, report);
      const parts = timer ? [] : goalRules.splitParts(report.parts ?? []);
      const change = timer ? undefined : report.change;
      const again = change === "unmet" && unmetAgain(store, task, parts);
      const route = timer ? "manager" : goalRules.routeQuestion(report, { managed, again });
      if (route === "fix")
        return "Requirements stand. Keep fixing. Nobody was asked. If the same part still can't be met after another real try, report it again with what you tried and measured.";
      if (route === "owner" && (report.parts || change === "outcome"))
        return hold(store, task, report.text, parts, files, report.caption, { change });
      const forManager = route === "manager";
      if (forManager && !managed)
        throw new Error("No manager is assigned. The question was not sent.");
      const old = replaced(store, threadId, report);
      const duplicate = openQuestions(store, task).find(
        (item) =>
          item.parts === null &&
          item.forManager === forManager &&
          !goalRules.asksToGoOn(item) &&
          item.text === report.text &&
          JSON.stringify(item.files) === JSON.stringify(files),
      );
      if (duplicate && (!old || old.id === duplicate.id))
        return `Already asked as ${duplicate.id}. Keep working on independent steps.`;
      const { id } = add("question", forManager, parts.join(", ") || null);
      if (old) store.closeItem(old.id, `Replaced by ${id}`);
      if (forManager) {
        if (change) {
          store.setMeta(partsKey(id), JSON.stringify(parts));
          store.setMeta(goalRules.changeKey(id), change);
        }
        const about = parts.length > 0 ? ` on ${parts.join(", ")}` : "";
        const kind =
          change === "unmet"
            ? `can't meet what was agreed${about}, `
            : change === "method"
              ? `wants another way${about}, `
              : "asks ";
        wakeManager(
          store,
          goal,
          `“${task.title}” (${task.id}) ${kind}${id}: ${report.text}${change ? `\n${NOT_WAIVED} Answer ${id} with the next step.` : ""}${
            timer
              ? ""
              : " If only the owner can choose, answer it with askOwner: true and your own plain text for them."
          }`,
          [id],
        );
        return `Asked the manager as ${id}. No exception granted. Continue independent work while waiting, then end your turn; the answer arrives as a message.`;
      }
      return `Asked as ${id}. The answer arrives as a message. If the owner answers in this chat instead, use goal_report "answered" with their exact words in quotes. Do what doesn't depend on it, then end your turn.`;
    }
    case "withdraw": {
      const item = proposal(store, task, report.about, report.text);
      if (item instanceof Error) throw item;
      if (item.status === "closed") return "Already withdrawn.";
      const note = withdrawal(item, "session", report.text);
      store.closeItem(item.id, note);
      wakeManager(store, goal, note);
      return note;
    }
    case "answered": {
      const open = store.questionsOfThread(threadId);
      const about = report.about?.trim();
      const item = about
        ? open.find((i) => i.id === about)
        : open.length === 1 && !goalRules.asksToGoOn(open[0]!)
          ? open[0]
          : null;
      if (!item)
        throw new Error(
          open.length === 0
            ? "You have no open question."
            : `Say which one in about: ${open.map((i) => `${i.id} “${i.text.slice(0, 80)}”`).join("; ")}`,
        );
      if (item.parts !== null) {
        const soleHold = goalRules.openHolds(store, goal.id, task.id).length === 1;
        const decision =
          goalRules.answerTo(said, report.text, item, { threadId, soleHold }) ??
          goalRules.listedYes(said, report.text, item, goalRules.askedOwner(store));
        if (!decision)
          throw new Error(
            `${NOT_FOUND} since ${item.id} was asked that you quote and that decides ${goalRules.partsText(item)}. Quote their exact words in text, or wait for their answer on the board.`,
          );
        const left = goalRules.decide(store, item, decision.parts, decision.words);
        wakeManager(
          store,
          goal,
          `the owner decided on ${goalRules.partsText({ ...item, parts: decision.parts })} in chat: “${decision.words}”`,
        );
        return `Recorded: “${decision.words}” Do exactly that.${left.length > 0 ? ` Still for the owner to decide: ${left.join(", ")}.` : ""}`;
      }
      const words = goalRules
        .quotedFrom(said, report.text, item.createdAt, true)
        .map((f) => f.words)
        .join(" ");
      if (words === "")
        throw new Error(
          `${NOT_FOUND} since ${item.id} was asked that you quote. Quote at least two of their exact words in text, or all of a shorter message, or wait for their answer on the board.`,
        );
      if (goalRules.asksToGoOn(item)) {
        const yes = goalRules.goesOn(words);
        const last = said.findLast((m) => Date.parse(m.at) > item.createdAt);
        if (yes === null)
          throw new Error(
            `Nothing was saved, and it stays paused: “${words.slice(0, 200)}” says neither yes nor no.`,
          );
        stillPaused(store, item, yes, {
          ...{ kind: "go", words, at: last ? Date.parse(last.at) : now, by: "owner" },
          ...{ thread: threadId, link: last?.link ?? null },
        });
        return yes ? "Recorded. Carry on." : "Recorded. It stays paused.";
      }
      if (!goalRules.canAnswer(item, words, goalRules.hear(words)))
        throw new Error(
          `Nothing was saved, and it stays open: “${words.slice(0, 200)}” doesn't answer ${item.id}. If it changes what you would ask, ask again with "question" and ${item.id} in about.`,
        );
      store.closeItem(item.id, report.text);
      if (goalRules.agreesTo(item.text, words))
        goalRules.liftSteps(store, task.id, item.text, now, true);
      return "Recorded. Carry on.";
    }
    case "changed": {
      const since = task.startedAt ?? 0;
      const parts = goalRules.splitParts(report.about ? [report.about] : []);
      const heard = goalRules.mergeSaid(said, goalRules.boardWords(store, goal.id));
      const found = goalRules.quotedFrom(heard, report.text, since);
      if (parts.length && !found.length && /["“][^"”]+["”]/.test(report.text))
        throw new Error(
          "Nothing was saved and no hold was opened. Quote the owner's exact change, or use update_brief for progress. Ask with question and parts before departing from the agreement.",
        );
      if (parts.length === 0 && found.length > 0)
        throw new Error(
          "Nothing was saved. Name in about the one part the owner changed, the way they called it.",
        );
      const latest = store.listAgreed(goal.id).at(-1);
      // A manager edit may already include the whole direction. A worker's
      // different label for it must not turn that same quote into a new hold.
      if (
        latest?.parts === null &&
        found.length &&
        latest.words === found.map((f) => f.words).join(" ")
      )
        return "Already recorded. Keep the current agreement. Ask separately before any departure.";
      const decided = parts.flatMap((part) => {
        const words = goalRules.decisionOn(heard, report.text, part, since);
        return words === null ? [] : [{ part, words }];
      });
      const open = parts.filter((part) => !decided.some((d) => d.part === part));
      if (decided.length === 0 && goalRules.saysWhat(found)) {
        const quotedWords = new Set(found.flatMap((f) => [...goalRules.wordsIn(f.words)]));
        const partial = [
          ...new Set(
            parts.flatMap((part) => goalRules.shared(goalRules.wordsIn(part), quotedWords)),
          ),
        ];
        const hint = partial.length > 0 ? ` (only matched: ${partial.join(", ")})` : "";
        throw new Error(
          `Nothing was saved, and no hold was opened. The owner's words you quote don't name ${parts.join(", ")}${hint}. Give about the way they called it. If you are only following the owner's direct chat instruction and not contradicting an agreed deliverable, carry on without calling "changed"; otherwise ask with "question" and \`parts\` before you change anything.`,
        );
      }
      const words = [...new Set(decided.map((d) => d.words))].join(" ");
      if (decided.length > 0) {
        if (
          !open.length &&
          latest?.words === words &&
          (!latest.parts || parts.every((part) => latest.parts!.includes(part)))
        )
          return "Already recorded. The agreement is unchanged.";
        goalRules.agree(store, { goalId: goal.id, words, parts: decided.map((d) => d.part) });
        wakeManager(
          store,
          goal,
          `the owner changed ${decided.map((d) => d.part).join(", ")} in the session's chat: “${words}” Its session says: ${report.text}`,
        );
        if (open.length === 0)
          return "Recorded with the owner's words. The manager will update the goal. Change only what they named.";
      }
      return `Code finds no message where the owner changed ${open.join(", ") || "this"}, so it isn't changed. ${hold(store, task, report.text, open, files)}`;
    }
    case "done": {
      const differences = (report.deviations ?? []).map((d) => {
        const part = goalRules.splitParts([d.part])[0]!;
        const words = goalRules.allowed(store, goal.id, part);
        const prior =
          words === null ? goalRules.decidedBefore(store, task, { ...d, part }, said) : null;
        if (prior)
          return `Not as first agreed, ${d.part}: ${d.text} The owner decided this on ${prior.on}: “${prior.words}”`;
        return words === null
          ? `Still missing, ${d.part}: ${d.text}`
          : `Not as first agreed, ${d.part}: ${d.text} The owner: “${words}”`;
      });
      const failed = progress.qualification
        ? noteQualification(store, goal, task, report.evidence, report.releaseBlocked === true)
        : [];
      // The finished result is newer than any look on the way there.
      if (task.ownerGate) replaceLooks(store, task, null, true);
      // The check of the whole goal comes before the owner, who then approves it all at once.
      const checked =
        goal.check &&
        store
          .listTasks(goal.id)
          .every((t) => t.id === task.id || t.kind === "check" || FINISHED.has(t.status));
      const gate = task.ownerGate && !checked;
      store.setMeta(gateKey(task.id), task.ownerGate && checked ? "yes" : "");
      if (report.value !== undefined || receipt)
        store.setProgress(task.id, {
          ...(report.value !== undefined ? { final: report.value } : {}),
          ...(receipt ? { projectCleanup: true } : {}),
        });
      const summary = [
        report.text,
        ...(failed.length > 0 ? [`The release stays blocked: ${failed.join(", ")} not met.`] : []),
        ...differences,
        ...(report.extras?.length ? [`Also improved: ${report.extras.join("; ")}`] : []),
      ];
      if (receipt)
        summary.push(
          "Project cleanup",
          "Removed · " + receipt.removed.trim(),
          "Kept · " + receipt.kept.trim(),
          "Verified · " + receipt.verified.trim(),
        );
      store.updateTask(task.id, {
        status: gate ? "gate" : "done",
        summary: summary.join("\n"),
        files,
        build: report.build ?? task.build,
        note: null,
        wait: null,
      });
      store.setMeta(`saved:${threadId}`, String(now));
      store.updateGoal(goal.id, { summary: summary.join("\n") });
      if (failed.length > 0)
        wakeManager(
          store,
          goal,
          `“${task.title}” (${task.id}) finished its qualification, and the release stays blocked: ${failed.join(", ")} not met. Its session is done and needs no answer. Give the blockers it left to a task, then qualify again with redo; the goal waits for that: ${report.text}`,
          [task.id],
        );
      return [
        gate
          ? "Recorded. The owner reviews it next."
          : task.ownerGate
            ? "Recorded. It is checked first, then the owner reviews it."
            : "Recorded.",
        ...(failed.length > 0
          ? [
              "The release stays blocked and the manager has the blockers. Your part is done, so repair nothing.",
            ]
          : []),
        ...(judge?.fallback &&
        report.value !== undefined &&
        goalRules.reaches(judge, report.value, judge.minimum) === false
          ? [
              `${report.value} is below the minimum, so this ships instead: ${judge.fallback}. If that isn't what you left in place, do it now.`,
            ]
          : []),
        ...(goal.check && dependents(store, task).length > 0 ? [PASSED_ON] : []),
      ].join(" ");
    }
    case "failing":
      if (store.listItems(goal.id).some((i) => i.taskId === task.id && i.kind === "finding"))
        return "The first failure was already sent. Keep the rest for your full verdict.";
      store.addItem({
        goalId: goal.id,
        taskId: task.id,
        kind: "finding",
        text: report.text,
        files,
      });
      return "Its session is told now. Keep checking, then report the full verdict.";
    case "pass": {
      store.updateTask(task.id, { status: "done", summary: report.text, files, wait: null });
      openGates(store, goal.id);
      store.updateGoal(goal.id, {
        status: "review",
        summary: report.text,
        checkFailures: 0,
      });
      const open = store.getGoal(goal.id)!.doneWhen.filter((c) => !c.met);
      if (open.length > 0 && !store.view(store.getGoal(goal.id)!).managerReview)
        wakeManager(
          store,
          goal,
          `passed its check, but these requirements have no proof yet, so the owner sees them as open: ${open.map((c) => `${c.id} “${c.text}”`).join("; ")}. Add a task for what can still be shown, or leave it to the owner.`,
        );
      return "Recorded.";
    }
    case "fail": {
      store.updateTask(task.id, { status: "done", summary: report.text, files, wait: null });
      store.addItem({
        goalId: goal.id,
        taskId: task.id,
        kind: "finding",
        text: report.text,
        files,
        status: "closed",
      });
      // The full verdict covers an early failure that was not passed on yet.
      for (const item of store.listItems(goal.id))
        if (item.taskId === task.id && item.kind === "finding") store.closeItem(item.id, null);
      const failures = goal.checkFailures + 1;
      store.updateGoal(goal.id, { checkFailures: failures });
      const work = lastWorkTask(store, goal.id);
      if (work && failures < 2) reopenTask(store, work, `A fresh check found: ${report.text}`);
      else {
        if (work) store.updateTask(work.id, { status: "stuck", wait: "Failed its check twice" });
        wakeManager(
          store,
          goal,
          `failed its check twice. Latest: ${report.text}`,
          work ? [work.id] : [],
        );
      }
      return "Recorded.";
    }
  }
}

/** The owner's go-ahead, from the board or quoted by the manager, who then plans it itself. */
export function approveGoal(
  store: GoalStore,
  goal: Goal,
  approval: string,
  from: "board" | "manager",
): void {
  store.updateGoal(goal.id, { status: "active", approval });
  goalRules.agree(store, { goalId: goal.id, words: approval, parts: null });
  if (from === "board" && store.listTasks(goal.id).length === 0)
    wakeManager(store, goal, "the owner approved it. Add its tasks.");
}

/** Settled by the approval itself. */
const APPROVED = /^(optional\b|owner: *(approve|accept)\b)/i;

/** Whether a goal that passed its check still needs the owner. */
export const needsOwner = (view: GoalView) => !view.accepted && asksOwner(view);

const asksOwner = (view: GoalView) =>
  !view.check ||
  view.doneWhen.some((c) => !c.met) ||
  view.tasks.some((t) => t.ownerGate && t.status !== "cancelled") ||
  view.items.some((i) => i.kind === "question" && i.status === "open") ||
  [
    view.title,
    view.result,
    ...view.doneWhen.map((c) => c.text),
    ...view.tasks.map((t) => t.title),
  ].some((line) => goalRules.PUBLISHES.test(line));

/** Work a goal left behind that nobody has yet, and nobody decided to drop. */
export const looseEnds = (view: GoalView) =>
  view.items.filter((i) => i.kind === "leftover" && i.status === "open" && i.fixId === null);

export const openTasks = (view: GoalView) => view.tasks.filter((t) => !FINISHED.has(t.status));

export const makeGoalEngine = (store: GoalStore, runtime: GoalRuntime) => {
  const keeper = makeKeeper(store, runtime);
  // Publish the last complete scheduling pass. Session and dependency waits have no slot yet.
  let queueOrder: readonly string[] | undefined;
  // Work that began before the board kept this can have messages waiting too.
  for (const { tasks } of store.listGoals({ finished: 0 }))
    for (const task of tasks)
      if (STARTED.has(task.status) && task.threadId !== null) keeper.remember(task);

  const block = (task: GoalTask, goal: Goal, reason: string) => {
    store.updateTask(task.id, { status: "stuck", wait: reason });
    wakeManager(store, goal, `“${task.title}” (${task.id}) is stuck: ${reason}`, [task.id]);
  };

  const setWait = (task: GoalTask, wait: string | null) => {
    if (task.wait !== wait) store.updateTask(task.id, { wait });
  };

  const key = (task: GoalTask, step: string) => `goal:${task.id}:${task.round}:${step}`;

  /** A send that keeps failing becomes the manager's problem instead of retrying forever. */
  const attempt = <A>(task: GoalTask, goal: Goal, effect: Effect.Effect<A, Error>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (task.nudges >= 2) block(task, goal, `could not start: ${error.message}`);
          else
            store.updateTask(task.id, {
              nudges: task.nudges + 1,
              wait: `Retrying: ${error.message}`.slice(0, 200),
            });
          return null;
        }),
      ),
    );

  const chatsOf = (goal: Goal) => [
    ...new Set(
      [managerOf(store, goal), ...store.listTasks(goal.id).map((t) => t.threadId)].filter(
        (id) => id !== null,
      ),
    ),
  ];
  /** Says which of a manager's words are the owner's, when code finds them in a message of theirs. */
  const marked = (goal: Goal, text: string): readonly string[] =>
    /["“]/.test(text)
      ? goalRules.ownerMark(
          goalRules.ownerQuotes(runtime.said(chatsOf(goal)), text, runtime.now()).found,
        )
      : [];

  /** The owner is in this chat now, or was until its last turn, which they started. */
  const talking = (session: SessionState) => {
    const spoke = session.lastOwnerMessageAt;
    if (spoke === null) return false;
    const theirs = spoke >= (session.latestRunRequestedAt ?? 0) - 5_000;
    const last = theirs ? Math.max(spoke, session.latestRunCompletedAt ?? 0) : spoke;
    return runtime.now() - last < TALK_MS;
  };

  const begin = Effect.fnUntraced(function* (view: Goal, old: GoalTask, fresh: boolean) {
    // The text has every change up to now, so only later ones are passed on after it.
    const goal = store.getGoal(view.id) ?? view;
    const task = store.getTask(old.id) ?? old;
    const changed = !!store.getMeta(changedKey(task.id, "goal"));
    for (const what of ["part", "goal"] as const) store.setMeta(changedKey(task.id, what), "");
    const news = [...newsOf(store, task.id), ...adviceText(task)];
    const looks = parkedLooks(store, task) ?? [];
    const back = looks.length > 0 ? parkedNote(looks, runtime.now()) : [];
    store.setProgress(task.id, { advice: null });
    store.setMeta(restKey(task.id), "");
    store.setMeta(newsKey(task.id), "");
    const threadId = task.threadId!;
    const full = fresh || store.lastGoalOfThread(threadId) !== goal.id || task.kind === "check";
    // Before the sending, so nothing waits in a queue that the board doesn't know.
    keeper.remember(task, {
      hardware: hardwareLine(task) ?? "",
      part: task.kind === "check" ? "" : changedPart(store, task),
      goal: full || changed ? goalBlock(store, goal) : doneBlock(store, goal),
      news: [...back, ...news],
    });
    const rawAttachments = store.getMeta(`redo-attachments:${task.id}`);
    const redoAttachments = rawAttachments
      ? (JSON.parse(rawAttachments) as readonly ChatAttachment[])
      : [];
    const run = yield* attempt(
      task,
      goal,
      runtime.send({
        threadId,
        key: key(task, `start:${task.nudges}`),
        text: [
          taskPrompt(store, goal, task, full, changed, true),
          ...marked(goal, `${task.brief}\n${task.note ?? ""}`),
          ...back,
          ...news,
        ].join("\n\n"),
        mode: "queue",
        fresh,
        from: managerOf(store, goal),
        ...(redoAttachments.length > 0 ? { attachments: redoAttachments } : {}),
      }),
    );
    if (run === null) {
      if (changed) noteChange(task, "goal");
      return store.setMeta(newsKey(task.id), JSON.stringify([...news, ...newsOf(store, task.id)]));
    }
    if (rawAttachments) store.setMeta(`redo-attachments:${task.id}`, "");
    if (looks.length > 0) store.setMeta(parkedKey(task.id), "");
    for (const look of looks)
      if (look.status === "open" && look.holdUntil !== null && look.holdUntil <= runtime.now())
        store.endHold(look.id);
    store.updateTask(task.id, {
      status: "working",
      startedAt: runtime.now(),
      wait: null,
      nudges: 0,
      prepRunId: null,
      told: accessOf(task),
    });
  });

  const start = Effect.fnUntraced(function* (
    goal: Goal,
    task: GoalTask,
    session: SessionState | null,
  ) {
    const manager = managerOf(store, goal) || null;
    // It belongs with the session it helps, or else with the goal's others, the lasting ones first.
    const others = store
      .listTasks(goal.id)
      .flatMap((t) => (t.threadId ? [{ id: t.threadId, temporary: t.temporary }] : []))
      .toSorted((a, b) => Number(a.temporary) - Number(b.temporary))
      .map((t) => t.id)
      .filter((id) => id !== manager && id !== task.threadId);
    const near = [...(task.under ? [task.under] : []), ...others];
    const lead = leadOf(store, goal, task, manager);
    if (task.threadId === null || session === null) {
      const like = manager ?? near[0];
      if (!like) return setWait(task, "Choose a manager session first");
      const threadId = yield* attempt(
        task,
        goal,
        runtime.spawn({
          key: key(task, `spawn:${task.nudges}`),
          title: task.kind === "check" ? `Check: ${goal.title}` : task.title,
          like,
          model: task.model,
          near,
          beside: manager,
          lead,
        }),
      );
      if (threadId === null) return;
      store.updateTask(task.id, { threadId, temporary: true, nudges: 0, under: lead });
      return yield* begin(goal, store.getTask(task.id)!, false);
    }

    if (manager && manager !== task.threadId)
      yield* runtime.place(task.threadId, {
        near,
        beside: manager,
        ...(task.temporary ? { lead } : {}),
      });

    const context = resolveContext(store, task);
    if (context === "keep" || !session.hasHistory) return yield* begin(goal, task, false);
    if (context === "clear" && talking(session)) return setWait(task, "Talking with you");
    const savedAt = Number(store.getMeta(`saved:${task.threadId}`) ?? 0);
    const saved = savedAt >= (session.latestRunRequestedAt ?? 0);
    // Something of its own still runs, so it gets a turn to end that before it is cleared.
    if (context === "clear" && saved && !session.background) return yield* begin(goal, task, true);
    keeper.remember(task);
    const run = yield* attempt(
      task,
      goal,
      runtime.send({
        threadId: task.threadId,
        key: key(task, `prepare:${task.nudges}`),
        text: context === "compact" ? "/compact" : HANDOFF,
        mode: "queue",
        from: manager,
      }),
    );
    if (run === null) return;
    store.updateTask(task.id, {
      status: "preparing",
      prepRunId: run,
      nudges: 0,
      wait: context === "compact" ? "Compacting first" : "Saving notes first",
    });
  });

  /** Tasks with their session in a turn, and the work counted since it was last saved. */
  const inWork = new Set<string>();
  const worked = new Map<string, number>();
  let countedAt = runtime.now();
  /** Reviews under way or just back, by task. `result` is null while one still runs. */
  const reviews = new Map<
    string,
    {
      readonly task: GoalTask;
      readonly asked: number;
      /** The plan it is about, or the round of the task whose numbers it reads. */
      readonly about: string;
      readonly rounds: number;
      readonly result: Review | Error | null;
    }
  >();
  /** Reviews that came back too late to matter. They cost the same, so they are logged too. */
  const late: Array<{ readonly task: GoalTask; readonly result: Review | Error }> = [];
  /** Tasks whose reviewer still runs, also when its answer isn't wanted any more. */
  const underway = new Set<string>();
  const reviewTries = new Map<string, number>();
  /** Why the reviewer can't be asked now, and until when nobody tries. */
  let reviewerOut: { readonly error: Error; readonly until: number } | null = null;
  const reviewerIsOut = () => reviewerOut !== null && runtime.now() < reviewerOut.until;
  /** When a task first lacked nothing but its review. */
  const readySince = new Map<string, number>();

  /** Sessions that stopped because they lack a device, with the end of their last turn. */
  const paused = new Map<string, number>();
  /** Tasks whose session was asked whether its background work should hold them back. */
  const askedAbout = new Set<string>();
  /** Tasks at rest whose session is in a turn all the same, for example with the owner. */
  const awake = new Set<string>();
  /** Waiting tasks that had all they need while their session was in a turn, at the last look. */
  let inTurn: ReadonlySet<string> = new Set();

  /** Asks a session once whether what the owner wrote since then answers its open question. */
  const askOnce = Effect.fnUntraced(function* (
    goal: Goal,
    task: GoalTask,
    open: readonly GoalItem[],
    session: SessionState,
  ) {
    const spokeAt = session.lastOwnerMessageAt ?? 0;
    const since = open.filter((i) => i.createdAt < spokeAt);
    if (since.length === 0 || !session.idle || !reachable(session) || talking(session)) return;
    if (store.getMeta(spokeKey(task.id)) === String(spokeAt)) return;
    // Only the session can tell an answer in its chat from another remark.
    yield* runtime
      .send({
        threadId: task.threadId!,
        key: `goal-spoke:${task.id}:${spokeAt}`,
        text: `[Goals] The owner wrote here since you asked:\n${list(
          since.map((i) => `${i.id}: ${i.text.slice(0, 160)}`),
        )}\n\nIf they answered it, send goal_report "answered" with their exact words in quotes in text and the id in about, and carry on. If their words leave it unclear, ask once more with "question" and the id in about. If they wrote about something else, change nothing and stop; it stays open.`,
        mode: "queue",
        from: managerOf(store, goal),
      })
      .pipe(
        Effect.andThen(Effect.sync(() => store.setMeta(spokeKey(task.id), String(spokeAt)))),
        Effect.ignore,
      );
  });

  /**
   * A task that only waits for a look goes back in line, so its session starts its next task. It
   * comes back once the owner answers, or after 4 hours. False when there is nothing else to start,
   * or something of this task still runs.
   */
  const makeRoom = Effect.fnUntraced(function* (task: GoalTask, session: SessionState) {
    const now = runtime.now();
    const threadId = task.threadId!;
    if (
      task.kind !== "work" ||
      task.status !== "working" ||
      session.latestRunStatus !== "completed" ||
      now < (task.holdUntil ?? 0) ||
      talking(session) ||
      (isLent(task) && loansOf(store)[task.id] !== undefined) ||
      store.jobWaitsOf(threadId).length > 0
    )
      return false;
    const own = store.tasksOfThread(threadId);
    if (own.some((t) => t.pause?.thread === threadId)) return false;
    const next = own.some(
      (t) =>
        t.id !== task.id &&
        t.kind === "work" &&
        t.status === "waiting" &&
        t.held === null &&
        t.pause === null &&
        store.getGoal(t.goalId)?.status === "active" &&
        openDependency(store, t, now) === null &&
        goalRules.editedFiles(store, t.goalId).length === 0,
    );
    if (!next) return false;
    const hardware = yield* runtime.hardware();
    if ([...hardware.devices.values()].some((d) => d.user === threadId)) return false;
    if (task.has.some((d) => notebookOpen(hardware, d))) return false;
    const round = task.round + 1;
    const looks = heldLooks(store, task, now).map((i) => i.id);
    store.setMeta(parkedKey(task.id), JSON.stringify({ round, looks }));
    store.updateTask(task.id, {
      ...{ status: "waiting", round, wait: "Waiting for your look", context: "auto" },
      ...{ has: [], told: [], nudges: 0, holdUntil: null, announced: null, prepRunId: null },
    });
    return true;
  });

  const follow = Effect.fnUntraced(function* (goal: Goal, task: GoalTask) {
    const session = yield* runtime.session(task.threadId!);
    if (!session.exists) return block(task, goal, "its session was deleted or archived");
    // It was told to leave no job running, so what is left only waits for something outside.
    if (!session.idle && !(task.status === "preparing" && session.background)) {
      if (session.working) inWork.add(task.id);
      return setWait(task, session.busy);
    }
    const restarted =
      session.latestRunStatus === "cancelled" &&
      Math.abs((session.latestRunCompletedAt ?? 0) - runtime.bootedAt) < RESTART_MS;
    if (task.status === "preparing") {
      if (restarted)
        return store.updateTask(task.id, { status: "waiting", round: task.round + 1, wait: null });
      const clear = resolveContext(store, task) === "clear";
      // Never clear a conversation whose notes may not have been saved.
      if (clear && session.latestRunStatus !== "completed")
        return block(task, goal, "saving its notes did not finish, so it was not cleared");
      // What it publishes may have changed while the session saved its notes.
      const said = yield* spokeLast(goal, task, session);
      if (!mayPublish(goal, task, said)) {
        // Its notes are saved, so it isn't asked for them again.
        if (clear) store.setMeta(`saved:${task.threadId}`, String(runtime.now()));
        return store.updateTask(task.id, { status: "waiting", round: task.round + 1, wait: null });
      }
      return yield* begin(goal, task, clear);
    }
    const open = openQuestions(store, task);
    // A restart stopped the rest of its work too, so it hears about that first.
    if (open.length > 0 && !restarted) {
      const fix = open.map((i) => i.fixId && store.getTask(i.fixId)).find(Boolean);
      const managers = open.every((i) => i.forManager && runtime.now() - i.createdAt >= MANAGER_MS);
      setWait(
        task,
        fix ? `Waiting for “${fix.title}”` : managers ? "With manager" : "Waiting for an answer",
      );
      return yield* askOnce(goal, task, open, session);
    }
    if (restarted) {
      const run = yield* attempt(
        task,
        goal,
        runtime.send({
          threadId: task.threadId!,
          key: key(task, `resume:${session.latestRunRequestedAt}`),
          text: `[Goals] A restart of Manager stopped your turn. Check what was running, then continue “${task.title}”.${
            task.brief ? `\n\nYour part, as it stands now: ${task.brief}` : ""
          }${goalRules
            .agreedText(store, goal.id)
            .map((line) => `\n\n${line}`)
            .join("")}`,
          mode: "queue",
          from: managerOf(store, goal),
        }),
      );
      if (run !== null) setWait(task, null);
      return;
    }
    // The owner stopped it, so nothing restarts it for them.
    if (session.latestRunStatus === "interrupted" || session.latestRunStatus === "cancelled")
      return setWait(task, "Stopped in its chat");
    const look = waitingLook(store, task);
    if (look && runtime.now() < look.holdUntil!) {
      if (!(yield* makeRoom(task, session))) setWait(task, "Waiting for your look");
      return;
    }
    if (look) {
      const run = yield* attempt(
        task,
        goal,
        runtime.send({
          threadId: task.threadId!,
          key: `goal-look:${look.id}`,
          text: `[Goals] The owner hasn't answered your look “${look.text.slice(0, 160)}” in 4 hours. Carry on without it; an answer still reaches you.`,
          mode: "queue",
          from: managerOf(store, goal),
        }),
      );
      if (run === null) return;
      store.endHold(look.id);
      return store.updateTask(task.id, { nudges: 0, wait: null });
    }
    const announced = task.holdUntil !== null && runtime.now() < task.holdUntil;
    // It was told to end its turn until it has its device, so it owes no report.
    if (
      waitsForDevice(task) &&
      (announced || (task.holdUntil === null && session.latestRunStatus === "completed"))
    ) {
      // `schedule` says whose task has it.
      paused.set(task.id, session.latestRunCompletedAt ?? runtime.now());
      return;
    }
    if (announced) return setWait(task, task.announced ?? "Waiting for what its session announced");
    if (runtime.now() - (session.latestRunCompletedAt ?? 0) < QUIET_MS) return;
    if (talking(session)) return setWait(task, "Talking with you");
    if (task.nudges > 0) return block(task, goal, "it ended without reporting a result");
    const run = yield* attempt(
      task,
      goal,
      runtime.send({
        threadId: task.threadId!,
        key: key(task, `nudge:${session.latestRunRequestedAt}`),
        text: `[Goals] Your turn ended without a report for “${task.title}”. ${task.progress.due ? `${OWES_PLAN} Then continue` : "Continue it"}, or use goal_report: "done", "question", or "waiting" with minutes if a long job is running.${adviceText(
          task,
        )
          .map((line) => `\n\n${line}`)
          .join("")}`,
        mode: "queue",
        from: managerOf(store, goal),
      }),
    );
    if (run === null) return;
    store.updateTask(task.id, { nudges: 1, holdUntil: null, wait: null });
    store.setProgress(task.id, { advice: null });
  });

  /**
   * Whether a session that only has background work left can start its next task. After it reported
   * its last one done, that work is a wait for something outside, such as a deploy. Otherwise only
   * the session knows, so it is asked once.
   */
  const onlyWaits = Effect.fnUntraced(function* (
    goal: Goal,
    task: GoalTask,
    session: SessionState,
  ) {
    if (!session.background) return false;
    const reported = Number(store.getMeta(`saved:${task.threadId}`) ?? 0);
    if (
      reported >= (session.latestRunRequestedAt ?? 0) &&
      reported >= (session.lastOwnerMessageAt ?? 0)
    )
      return true;
    const asked = key(task, "background");
    if (
      !askedAbout.has(asked) &&
      !talking(session) &&
      runtime.now() - (session.latestRunCompletedAt ?? 0) >= BACKGROUND_MS
    ) {
      askedAbout.add(asked);
      keeper.remember(task);
      yield* runtime
        .send({
          threadId: task.threadId!,
          key: asked,
          text: `[Goals] “${task.title}” is your next task. Only your background work holds it back. If that is a job of your own, leave it and end your turn; the task starts when it ends. If you only wait for something outside, such as a restart, a deploy or a review, stop that waiter and clear it with t3_background_wait and waiting false. The task then starts by itself, so don't begin it now.`,
          mode: "queue",
          from: managerOf(store, goal),
        })
        .pipe(Effect.ignore);
    }
    return false;
  });

  const advance = (view: GoalView) => {
    if (view.status !== "active") return;
    const live = view.tasks.filter((t) => t.status !== "cancelled");
    const work = live.filter((t) => t.kind === "work");
    if (work.length === 0 || live.some((t) => t.status !== "done")) return;
    if (work.some((t) => (holdingLook(store, t)?.holdUntil ?? 0) > runtime.now())) return;
    // Neither ready for the owner, nor for a check that would only find the same.
    if (failedParts(store, view.id).length > 0) return;
    if (view.check) {
      // It checks on the hardware the work was done on, and goes before other waiting tasks.
      const planned = work
        .filter((t) => t.devices !== null)
        .toSorted((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
      // A manager may have narrowed the check to file inspection. Keep that choice
      // only for a repeat after a device-free repair, never for a new hardware run.
      const prior = live.findLast((t) => t.kind === "check");
      const fileRecheck =
        view.checkFailures > 0 &&
        prior?.devices?.length === 0 &&
        !prior.dropped?.length &&
        work.every(
          (t) =>
            (t.devices?.length === 0 && !t.dropped?.length) ||
            (t.startedAt !== null && prior.startedAt !== null && t.startedAt < prior.startedAt),
        );
      const { devices = null, allDevices = false } = fileRecheck
        ? { devices: [], allDevices: false }
        : (planned.find((t) => t.devices!.length > 0) ?? planned[0] ?? {});
      store.createTask(view.id, {
        title: "Independent check",
        kind: "check",
        temporary: true,
        devices,
        allDevices,
      });
      return;
    }
    store.updateGoal(view.id, { status: "review" });
  };

  /** Writes what came of a task's last review next to it in the log. */
  const cameOf = Effect.fnUntraced(function* (taskId: string, changed: string) {
    const at = store.getTask(taskId)?.progress.unanswered ?? null;
    if (at === null) return;
    store.setProgress(taskId, { unanswered: null });
    yield* runtime.logChanged(at, taskId, changed);
  });

  const settleReview = Effect.fnUntraced(function* (item: GoalItem, changed: string) {
    store.closeItem(item.id, changed);
    if (!item.taskId) return;
    const start = store.getTask(item.taskId)?.progress.start;
    if (start?.itemId === item.id) yield* runtime.logChanged(start.at, item.taskId, changed);
    else yield* cameOf(item.taskId, changed);
  });

  /** Asks the reviewer, who answers minutes later while the board goes on. */
  const askReviewer = (goal: Goal, task: GoalTask, about: string, sheet: string) => {
    const { id, threadId } = task;
    // One at a time for each task, so a brief that changes often doesn't start many.
    if (underway.has(id) || underway.size >= REVIEWS_AT_ONCE) return;
    const asked = runtime.now();
    const rounds = goalRules.bestOf(task)?.rounds ?? 0;
    if (reviewerIsOut())
      return void reviews.set(id, { task, asked, about, rounds, result: reviewerOut!.error });
    underway.add(id);
    const settled = (result: Review | Error) => {
      if (reviews.get(id)?.about === about) reviews.set(id, { task, asked, about, rounds, result });
    };
    reviews.set(id, { task, asked, about, rounds, result: null });
    runtime.review({ sheet, threadId, manager: managerOf(store, goal) }).then(
      (result) => {
        underway.delete(id);
        reviewTries.delete(id);
        reviewerOut = null;
        if (reviews.get(id)?.about === about) settled(result);
        else late.push({ task, result });
      },
      (error: unknown) => {
        underway.delete(id);
        const out = error instanceof Error && goalRules.outOfQuota(error);
        if (out) reviewerOut = { error, until: runtime.now() + REVIEWER_OUT_MS };
        const tries = (reviewTries.get(id) ?? 0) + 1;
        reviewTries.set(id, tries);
        if (!out && tries < REVIEW_TRIES) {
          if (reviews.get(id)?.about === about) reviews.delete(id);
          return;
        }
        reviewTries.delete(id);
        settled(error instanceof Error ? error : new Error(String(error)));
      },
    );
  };

  /** Logs a review that came back, whatever it says, and returns its verdict. */
  const logged = Effect.fnUntraced(function* (
    task: GoalTask,
    trigger: string,
    result: Review | Error,
  ) {
    const at = runtime.now();
    const failed = result instanceof Error;
    const verdict = failed ? null : goalRules.verdictOf(result.answer);
    const said = failed ? result.message.slice(0, 300) : goalRules.withoutVerdict(result.answer);
    yield* runtime.logReview({
      at,
      taskId: task.id,
      title: task.title,
      trigger,
      verdict: verdict ?? "none",
      found: said,
      tokens: failed ? 0 : result.tokens,
      minutes: failed ? 0 : result.minutes,
    });
    return { at, verdict, said };
  });

  /** Leaves the manager something to answer, so that what it decided ends up in the log. */
  const tellReview = (
    goal: Goal,
    task: GoalTask,
    said: string,
    message: (id: string) => string,
  ) => {
    const item = store.addItem({
      goalId: goal.id,
      taskId: task.id,
      kind: "review",
      text: said,
      files: [],
      forManager: true,
    });
    wakeManager(store, goal, `${message(item.id)}\n\n${said}`, [item.id]);
    return item.id;
  };

  /**
   * Records a review of a plan that came back. A change goes to the session that does the work, with
   * its first message or right away once it started. The manager gets what publishes or is the owner's.
   */
  const takeReview = Effect.fnUntraced(function* (goal: Goal, taskId: string) {
    const review = reviews.get(taskId);
    if (!review || review.result === null) return;
    const task = store.getTask(taskId)!;
    reviews.delete(taskId);
    const { at, verdict: given, said } = yield* logged(task, "before start", review.result);
    const reason = runtime.needsReview(task);
    const publishes = reason === "publishes";
    // A failed second look doesn't settle what the first one left to the owner.
    const verdict =
      given ??
      (reason === "story" && storyHeld(task.progress.start?.verdict ?? null) ? "ask owner" : null);
    const story = reason === "story" && storyHeld(verdict);
    const strict = publishes || story;
    if (review.about !== planOf(store, goal, task, publishes))
      return yield* runtime.logChanged(at, taskId, "Not used: the plan changed meanwhile");
    const name = `“${task.title}” (${task.id})`;
    const next = STARTED.has(task.status)
      ? "It has started already."
      : story
        ? "It makes part of the agreed story, so it waits until this is settled. Only the owner changes the story, its characters, ending or look: unless their words settle it already, use answer with this itemId, askOwner: true and your own plain question for them."
        : publishes
          ? "It publishes, so it waits for you."
          : `Without an answer it starts by itself ${REVIEW_MS / 60_000} minutes after this, or after it is ready.`;
    const how = (id: string) =>
      `Check at source. ${next} Edit the brief or answer itemId ${id} with only the verified changes (aim for one sentence). The session already gets the brief. Omit the review recap.`;
    const direct = verdict === "change" && !publishes;
    if (direct) yield* cameOf(taskId, "Nothing before the next review");
    const itemId =
      verdict === "go" || direct || (verdict === null && !strict)
        ? null
        : tellReview(goal, task, said, (id) =>
            verdict === null
              ? `${name} could not be reviewed. ${how(id)}`
              : verdict === "change"
                ? `the reviewer would change the plan of ${name}. ${how(id)}`
                : `the reviewer has something for the owner to decide about ${name}. Ask the owner only if the board and their words don't settle it. ${how(id)}`,
          );
    store.setProgress(taskId, {
      start: { at, asked: review.asked, plan: review.about, verdict, itemId },
      advice: direct
        ? said
        : review.result instanceof Error
          ? null
          : goalRules.pointsOf(review.result.answer),
      ...(direct ? { due: true, unanswered: at } : {}),
    });
    const now = store.getTask(taskId)!;
    if (!direct || now.status !== "working" || !now.threadId) return;
    const sent = yield* runtime
      .send({
        threadId: now.threadId,
        key: `goal-progress:${taskId}:${now.round}:plan:${at}`,
        text: `[Goals] ${adviceText(now)[0]}`,
        mode: "auto",
        from: managerOf(store, goal),
      })
      .pipe(
        Effect.as(true),
        // It goes with the next message instead.
        Effect.catch(() => Effect.succeed(false)),
      );
    if (sent) store.setProgress(taskId, { advice: null });
  });

  /** When the owner last spoke where a review reads it: this session's chat and the manager's. */
  const spokeLast = Effect.fnUntraced(function* (
    goal: Goal,
    task: GoalTask,
    session: SessionState | null,
  ) {
    const own = session?.lastOwnerMessageAt ?? 0;
    const manager = managerOf(store, goal) || null;
    if (manager === null || runtime.needsReview(task) !== "publishes") return own;
    return Math.max(own, (yield* runtime.session(manager)).lastOwnerMessageAt ?? 0);
  });

  /** Whether nothing changed since the review of work that publishes. True for all other work. */
  const mayPublish = (goal: Goal, task: GoalTask, spokeAt: number) => {
    if (runtime.needsReview(task) !== "publishes") return true;
    const { start } = task.progress;
    return start?.plan === planOf(store, goal, task, true) && spokeAt <= start.asked;
  };

  /**
   * Has costly work looked at before it starts, while it still waits for something else. Returns why
   * it can't start yet, or null. Only work that publishes, or that
   * makes an agreed story without a clear go, waits longer than `REVIEW_MS`.
   */
  const beforeStart = Effect.fnUntraced(function* (
    goal: Goal,
    taskId: string,
    /** Null while it still waits for something else. */
    spokeAt: number | null,
  ) {
    const reason = runtime.needsReview(store.getTask(taskId)!);
    if (reason === null) return null;
    const publishes = reason === "publishes";
    const story = reason === "story";
    const plan = planOf(store, goal, store.getTask(taskId)!, publishes);
    if (reviews.get(taskId)?.about !== plan && reviews.get(taskId)?.result === null)
      // Its answer is about a plan that is gone.
      reviews.delete(taskId);
    yield* takeReview(goal, taskId);
    const task = store.getTask(taskId)!;
    const past = task.progress.start;
    let item = past?.itemId ? store.getItem(past.itemId) : null;
    // The owner had the review's question, so their answer settles it.
    const passed =
      item?.status === "open" ? store.getItem(store.getMeta(passedKey(item.id)) ?? "") : null;
    if (item && passed?.status === "closed") {
      // Without a session the answer reached nobody yet.
      if (task.threadId === null && passed.answer)
        keepNews(store, taskId, `The owner on “${passed.text.slice(0, 160)}”: ${passed.answer}`);
      yield* settleReview(item, `The owner: ${passed.answer ?? "no answer"}`);
      item = store.getItem(item.id);
    }
    const open = item?.status === "open" ? item : null;
    // The owner's newest word counts, also when it came after the review.
    const spoke = publishes && past !== null && (spokeAt ?? 0) > past.asked;
    let reviewed = past?.plan === plan && !spoke;
    if (past && !reviewed) {
      store.setProgress(taskId, { advice: null, due: false });
      if (past.verdict === "change" && !open) yield* cameOf(taskId, "The plan changed first");
      if (open)
        yield* settleReview(open, spoke ? "The owner spoke since" : "The manager changed the plan");
      // That was the answer to the review, so the new plan needs no second one.
      if (!publishes && past.itemId !== null && !(story && storyHeld(past.verdict))) {
        store.setProgress(taskId, { start: { ...past, plan } });
        reviewed = true;
      }
    }
    // Advice that can't come holds nothing back. Publishing and the owner's open story choice still wait.
    if (
      !reviewed &&
      !publishes &&
      !reviews.has(taskId) &&
      reviewerIsOut() &&
      !(story && storyHeld(past?.verdict ?? null))
    )
      return null;
    if (!reviewed && !reviews.has(taskId))
      askReviewer(
        goal,
        task,
        plan,
        goalRules.planSheet(
          reason,
          // With what the manager answered to an earlier review, because its session gets that too.
          [taskPrompt(store, goal, task, true), ...newsOf(store, taskId)].join("\n\n"),
          runtime.now(),
        ),
      );
    if (spokeAt === null || (reviewed && !open)) return null;
    const wait = !reviewed
      ? "Being reviewed first"
      : passed?.status === "open"
        ? "Waiting for your decision on the story"
        : "Reviewed, and waiting for the manager's answer";
    if (publishes || (story && (!reviewed || storyHeld(past!.verdict))))
      return { wait, keepsSession: false };
    if (!readySince.has(taskId)) readySince.set(taskId, runtime.now());
    // The manager gets the same time to answer as the reviewer got to look.
    const since = Math.max(readySince.get(taskId)!, reviewed ? past!.at : 0);
    if (runtime.now() - since >= REVIEW_MS) return null;
    return { wait, keepsSession: true };
  });

  /** A withdrawal leaves the agreement and the evidence untouched. */
  const withdraw = Effect.fnUntraced(function* (task: GoalTask, itemId: string, reason: string) {
    const item = proposal(store, task, itemId, reason);
    if (item instanceof Error) return yield* Effect.fail(item);
    if (item.status === "closed") return "Already withdrawn.";
    const note = withdrawal(item, "manager", reason);
    if (task.threadId && !FINISHED.has(task.status)) {
      if (atRest(store, task) || task.status === "waiting" || task.status === "stuck") {
        keepNews(store, task.id, note);
      } else
        yield* runtime.send({
          threadId: task.threadId,
          key: `goal-withdraw:${item.id}`,
          text: `[Goals] ${note}`,
          mode: "auto",
        });
    }
    store.closeItem(item.id, note);
    return note;
  });

  const answer = Effect.fnUntraced(function* (
    itemId: string,
    reply: string,
    accepted?: boolean,
    /** Whose words these are. The board speaks when finished work settles a question. */
    by: "owner" | "manager" | "board" = "owner",
    /** The parts it decides, when code found the owner's words on them. */
    decided?: readonly string[],
    /** Where the owner said it, when the manager passes it on. */
    from?: Pick<OwnerWord, "at" | "thread" | "link">,
    /** Optional image attachments uploaded by the owner with their feedback. */
    attachments?: readonly ChatAttachment[],
  ) {
    const item = store.getItem(itemId);
    const task = item?.taskId ? store.getTask(item.taskId) : null;
    if (!item || item.status === "closed")
      return yield* Effect.fail(
        new Error(
          item?.kind === "review"
            ? `That review is already settled (${(item.answer ?? "no answer").slice(0, 160)}), so its session doesn't get this. Put it in the brief instead.`
            : "That item is already closed.",
        ),
      );
    if (
      attachments?.length &&
      (!task?.threadId || FINISHED.has(task.status) || atRest(store, task))
    )
      return yield* new GoalDeliveryError({
        message: "Images need an active session. Resume it before sending feedback.",
      });
    if (item.kind === "review") {
      if (!reply) return yield* Effect.fail(new Error("Say in text what you decided, and why."));
      const about = store.getGoal(item.goalId);
      const plan = task?.progress.start?.itemId === item.id;
      if (about && task && plan && !FINISHED.has(task.status)) {
        if (
          runtime.needsReview(task) === "publishes" &&
          task.progress.start?.plan !== planOf(store, about, task, true)
        )
          return yield* settleReview(item, "Not used: the release changed before the answer");
        const news = [
          `The ${by}'s answer to the independent review of this plan, which adds to your part:`,
          reply,
          ...(by === "manager" ? marked(about, reply) : []),
        ].join("\n\n");
        // Its start or the message when it goes on has it. Only a session at work gets it now.
        if (atRest(store, task) || (task.status !== "working" && task.status !== "stuck"))
          keepNews(store, task.id, news);
        else {
          yield* runtime.send({
            threadId: task.threadId!,
            key: `goal-answer:${item.id}`,
            text: `[Goals] ${news}`,
            mode: "auto",
          });
          store.updateTask(task.id, { nudges: 0 });
        }
      }
      return yield* settleReview(item, reply);
    }
    if (goalRules.asksToGoOn(item)) {
      const yes = goalRules.goesOn(reply);
      if (yes === null)
        return yield* Effect.fail(
          new Error("Answer yes or no. It stays paused until then. You can add more after it."),
        );
      return stillPaused(store, item, yes, {
        ...{ kind: "go", words: reply.slice(0, 300), at: runtime.now(), by: "owner" },
        ...{ thread: null, link: null, ...from },
      });
    }
    if (item.parts !== null && !reply)
      return yield* Effect.fail(new Error("Say in text what the owner decided."));
    if (by === "owner" || item.parts !== null) ownerSpoke(store, item.goalId, runtime.now());
    const parts =
      item.parts === null ? null : (decided ?? goalRules.partsAnswered(item.parts, reply));
    if (item.parts !== null && parts === null)
      return yield* Effect.fail(
        new Error(`Say which you mean: ${item.parts.join(", ")}, or all of them.`),
      );
    const left = item.parts?.filter((part) => !parts!.includes(part)) ?? [];
    const close = () => {
      if (parts !== null) goalRules.decide(store, item, parts, reply);
      else store.closeItem(item.id, reply || (accepted ? "Accepted" : null));
      // Without `from` it was their own click, not words that the manager passes on.
      if (by === "owner" && !from) store.setMeta(goalRules.ownerAnsweredKey(item.id), "yes");
      if (item.kind === "look" && item.taskId && by === "owner") {
        const answeredKey = normAbout(item.about);
        for (const other of store.listItems(item.goalId)) {
          if (
            other.id === item.id ||
            other.kind !== "look" ||
            other.taskId !== item.taskId ||
            other.status !== "open" ||
            other.createdAt >= item.createdAt
          )
            continue;
          const otherKey = normAbout(other.about);
          const sameBatchDistinct =
            answeredKey !== null &&
            otherKey !== null &&
            otherKey !== answeredKey &&
            item.createdAt - other.createdAt < LOOK_BATCH_MS;
          if (!sameBatchDistinct) store.closeItem(other.id, "Superseded by answer on newer check");
        }
      }
    };
    const words =
      reply ||
      (accepted || item.holdUntil !== null
        ? "accepted. Carry on."
        : attachments && attachments.length > 0
          ? "see attached reference image(s)."
          : "");
    const goal = store.getGoal(item.goalId);
    const tellManager = Effect.sync(() => {
      if (goal && reply && by !== "manager")
        wakeManager(
          store,
          goal,
          `${by === "owner" ? "the owner on" : "settled,"} ${item.kind} “${item.text}”: ${reply}`,
        );
    });
    if (
      goal &&
      task?.status === "done" &&
      accepted === false &&
      item.kind === "look" &&
      (item.holdUntil ?? 0) > runtime.now()
    ) {
      // The next step still waits for this look, so its task goes on instead.
      reopenTask(store, task, `About your look “${item.text.slice(0, 160)}”: ${words}`);
      if (goal.status !== "active" && goal.status !== "paused")
        store.updateGoal(goal.id, { status: "active", finishedAt: null });
    } else if (task?.threadId && !FINISHED.has(task.status) && words) {
      const news = `${
        parts?.length
          ? `The owner decided on ${parts.join(", ")}, asked in`
          : `${
              by === "owner"
                ? `The owner, on the board at ${goalRules.stamp(runtime.now())}, to`
                : by === "manager"
                  ? "The manager, to"
                  : "Settled:"
            } your ${item.kind}`
      } “${item.text.slice(0, 160)}”: ${[
        words,
        ...(deviationOf(store, item) !== null ? [NOT_WAIVED] : []),
        ...(goal && by === "manager" ? marked(goal, reply) : []),
      ].join(
        "\n\n",
      )}${left.length > 0 ? `\n\nStill for the owner to decide, so build no replacement: ${left.join(", ")}.` : ""}`;
      // Its session may be at work on its next task, so it hears this when it comes back.
      const parked = parkedLooks(store, task) !== null;
      if (atRest(store, task) || parked) {
        keepNews(store, task.id, news);
        if (parked && attachments?.length) {
          const kept = store.getMeta(`redo-attachments:${task.id}`);
          store.setMeta(
            `redo-attachments:${task.id}`,
            JSON.stringify([...(kept ? JSON.parse(kept) : []), ...attachments]),
          );
        }
        if (task.status === "stuck") rest(task);
        if (task.status === "gate") yield* tellManager;
        return close();
      }
      const sending = runtime.send({
        threadId: task.threadId,
        key: `goal-answer:${item.id}${left.length > 0 ? `:${left.length}` : ""}`,
        text: `[Goals] ${news}`,
        mode: "auto",
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      });
      // The owner's word on a look counts, also when its session is gone.
      yield* item.kind === "look" && !attachments?.length
        ? sending.pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if ((yield* runtime.session(task.threadId!)).exists)
                  return yield* Effect.fail(error);
                yield* tellManager;
              }),
            ),
          )
        : sending;
      store.updateTask(task.id, { nudges: 0 });
    } else yield* tellManager;
    close();
    if (task && item.kind === "question" && by === "owner" && goalRules.agreesTo(item.text, reply))
      goalRules.liftSteps(store, task.id, item.text, runtime.now(), true);
  });

  /** Only an explicit handoff changes the audience of a manager question. */
  const remindManager = (view: GoalView) => {
    for (const item of view.items) {
      if (item.status !== "open" || !item.forManager || item.fixId !== null) continue;
      if (runtime.now() - item.createdAt < MANAGER_MS) continue;
      const task = item.taskId ? store.getTask(item.taskId) : null;
      if (!task || FINISHED.has(task.status) || task.pause !== null) continue;
      const start = task.progress.start;
      const story =
        item.kind === "review" &&
        start?.itemId === item.id &&
        runtime.needsReview(task) === "story" &&
        storyHeld(start.verdict);
      if ((item.kind !== "question" && !story) || store.getMeta(passedKey(item.id))) continue;
      if (!managerOf(store, view)) continue;
      const key = `reminded:${item.id}`;
      // Not before it had the question itself.
      if (store.getMeta(key) || store.listWakes().some((w) => w.about.includes(item.id))) continue;
      store.setMeta(key, String(runtime.now()));
      wakeManager(
        store,
        view,
        `“${task.title}” (${task.id}) still waits for your answer to ${item.id}: ${item.text.slice(0, 400)}`,
        [item.id],
      );
    }
  };

  /** Continues a blocked session once the work it needed is done. */
  const settle = Effect.fnUntraced(function* (view: GoalView) {
    const reopen = (item: GoalItem, why: string) => {
      store.setFix(item.id, null);
      wakeManager(store, view, `the work for ${item.id} ${why}. Still open: ${item.text}`, [
        item.id,
      ]);
    };
    for (const { id, status, progress } of view.tasks) {
      if (progress.unanswered === null || (progress.due && !FINISHED.has(status))) continue;
      if (view.items.some((i) => i.kind === "review" && i.taskId === id && i.status === "open"))
        continue;
      const since = progress.rounds.filter((r) => r.at >= progress.unanswered!);
      const otherwise = FINISHED.has(status)
        ? "The work ended first"
        : since.some((r) => r.value !== null)
          ? "A better number came in"
          : "The task was sent back first";
      yield* cameOf(id, since.findLast((r) => r.plan)?.text ?? otherwise);
    }
    for (const item of view.items) {
      if (item.status !== "open") continue;
      if (item.kind === "review") {
        const about = item.taskId ? store.getTask(item.taskId) : null;
        if (!about || FINISHED.has(about.status))
          yield* settleReview(item, "Not answered before the work ended");
        continue;
      }
      if (item.kind === "finding") {
        const work = lastWorkTask(store, view.id);
        store.closeItem(item.id, null);
        // Its session may be on another goal by now. The full verdict still reaches it.
        if (work?.threadId && store.taskForThread(work.threadId)?.goalId === view.id)
          yield* runtime
            .send({
              threadId: work.threadId,
              key: `goal-finding:${item.id}`,
              text: `[Goals] The check of “${view.title}” already confirmed a failure: ${item.text}\n\nFind the cause and prepare the fix without changing what is being checked, and don't report it done yet. The task reopens with the full verdict.`,
              mode: "auto",
            })
            .pipe(Effect.ignore);
        continue;
      }
      const asker = item.taskId ? store.getTask(item.taskId) : null;
      if (goalRules.asksToGoOn(item) && asker?.pause?.asked !== item.id) {
        store.closeItem(item.id, asker?.pause ? "Paused again" : "It isn't paused any more");
        continue;
      }
      if (item.kind === "question" && item.taskId && (!asker || asker.status === "cancelled")) {
        store.closeItem(item.id, "Its task was dropped");
        continue;
      }
      if (item.fixId === null || item.kind === "leftover") continue;
      const fix = store.getTask(item.fixId);
      if (fix?.status === "done")
        yield* answer(
          item.id,
          `“${fix.title}” is done. ${fix.summary ?? ""}`.trim(),
          undefined,
          "board",
        ).pipe(Effect.catch(() => Effect.sync(() => reopen(item, "could not be passed on"))));
      else if (!fix || fix.status === "cancelled") reopen(item, "was removed");
    }
  });

  const deliverWakes = Effect.gen(function* () {
    const settled = (id: string) => {
      if (id.startsWith("outcome:")) {
        const goal = store.getGoal(id.slice("outcome:".length));
        return !goal || !store.view(goal).managerReview;
      }
      if (id.startsWith(STUCK_WORK)) return !stillNews(store, id, runtime.now());
      return id.startsWith("t-")
        ? store.getTask(id)?.status !== "stuck"
        : store.getItem(id)?.status !== "open";
    };
    const wakes = store.listWakes().flatMap((wake) => {
      const over = wake.about.filter(settled);
      if (over.length === 0) return [wake];
      if (over.length === wake.about.length) {
        store.clearWakes([wake.id], "settled");
        return [];
      }
      const [head, ...lines] = wake.text.split(LISTED);
      const left = lines.filter((line) => !over.some((id) => line.startsWith(`${id}:`)));
      return [{ ...wake, text: [head, ...left].join(LISTED) }];
    });
    for (const manager of new Set(wakes.map((w) => w.managerId))) {
      const mine = wakes.filter((w) => w.managerId === manager);
      if (runtime.now() - mine[0]!.createdAt < WAKE_DELAY_MS) continue;
      const session = yield* runtime.session(manager);
      // A missing projection during startup or Freeze is not an acknowledgement.
      if (!session.exists || session.frozen || (!session.idle && !session.background)) continue;
      const away = runtime.now() - (session.lastOwnerMessageAt ?? 0) > FRESH_MANAGER_MS;
      const sent = yield* runtime
        .send({
          threadId: manager,
          key: `goal-wake:${mine[mine.length - 1]!.id}`,
          text: `[Goals] Needs your judgment (use the goals-manager skill, then stop):\n${list(
            mine.map((w) => w.text),
          )}`,
          mode: "queue",
          fresh: away && session.hasHistory && !session.background,
        })
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      if (sent) {
        // A delayed first delivery already serves as the reminder.
        for (const wake of mine)
          if (runtime.now() - wake.createdAt >= MANAGER_MS)
            for (const id of wake.about)
              if (id.startsWith("i-")) store.setMeta(`reminded:${id}`, String(runtime.now()));
        store.clearWakes(
          mine.map((w) => w.id),
          "delivered",
        );
      }
    }
  });

  const idleWatch = makeIdleWatch();
  const computerWatch = makeComputerWatch();
  const cardWatch = makeCardWatch();

  /** Wakes the manager the first time something is noticed, and again only after it was solved. */
  const report = (found: {
    readonly notices: ReadonlyArray<
      Notice & { readonly also?: readonly string[]; readonly about?: readonly string[] }
    >;
    readonly clear: readonly string[];
  }) => {
    const before = store.getMeta("notices") ?? "{}";
    const seen = Object.entries(JSON.parse(before) as Record<string, number>).filter(
      // Low memory or disk, or a paused session, stays known until that is over; the rest names
      // tasks that come and go.
      ([key, at]) =>
        !found.clear.includes(key) &&
        (/^(memory|disk|paused|queue):/.test(key) || runtime.now() - at < NOTICE_KEPT_MS),
    );
    const known = new Map(seen);
    const manager = store.getMeta("manager");
    for (const notice of found.notices) {
      if (!manager || known.has(notice.key)) continue;
      for (const key of [notice.key, ...(notice.also ?? [])]) known.set(key, runtime.now());
      store.addWake(manager, notice.text, notice.about, notice.key);
    }
    const after = JSON.stringify(Object.fromEntries(known));
    if (after !== before) store.setMeta("notices", after);
  };

  const nameFor = (task: GoalTask) => (other: GoalTask) =>
    other.goalId === task.goalId
      ? `“${other.title}”`
      : (store.getGoal(other.goalId)?.title ?? other.title);

  const fixOf = (task: GoalTask) =>
    store
      .listItems(task.goalId)
      .flatMap((i) =>
        i.taskId === task.id && i.kind !== "leftover" && i.status === "open" && i.fixId !== null
          ? [store.getTask(i.fixId)]
          : [],
      )
      .filter((fix) => fix !== null && !FINISHED.has(fix.status));

  /** Running tasks that wait for other work, and all the work that they wait for. */
  const loans = (running: readonly GoalTask[]) => {
    const lenders = new Set<string>();
    const borrowers = new Set<string>();
    const queue: GoalTask[] = [];
    const add = (tasks: ReadonlyArray<GoalTask | null>) => {
      for (const task of tasks)
        if (task && !FINISHED.has(task.status) && !borrowers.has(task.id)) {
          borrowers.add(task.id);
          queue.push(task);
        }
    };
    for (const task of running) {
      const fixes = fixOf(task);
      if (fixes.length > 0) lenders.add(task.id);
      add(fixes);
    }
    for (let task = queue.pop(); task; task = queue.pop()) {
      const { threadId, goalId } = task;
      add(fixOf(task));
      add(running.filter((t) => t.threadId !== null && t.threadId === threadId));
      for (const ref of waitsFor(store, task.id)) {
        const other = store.getTask(ref);
        // Another goal's work counts once its check passed, so that check is waited for too.
        if (!other) add(store.listTasks(ref));
        else {
          add([other]);
          if (other.goalId !== goalId)
            add(store.listTasks(other.goalId).filter((t) => t.kind === "check"));
        }
      }
    }
    return { lenders, borrowers };
  };

  /** Since when a waiting task keeps these devices for itself. */
  const keeping = new Map<string, { readonly devices: string; readonly at: number }>();
  /**
   * What `keep` says, but for `KEEP_MS` at a time. A change in what is free starts a new spell, so
   * the task still gets its turn once the work it waits for ends.
   */
  const keepSome = (plan: Plan, task: GoalTask): readonly GoalDevice[] => {
    const free = keep(plan, task);
    const devices = free.join();
    if (devices === "") {
      keeping.delete(task.id);
      return free;
    }
    if (keeping.get(task.id)?.devices !== devices)
      keeping.set(task.id, { devices, at: runtime.now() });
    return runtime.now() - keeping.get(task.id)!.at < KEEP_MS ? free : [];
  };

  /** Records who has a device and takes it from whoever lent it. */
  const give = (plan: Plan, task: GoalTask, has: readonly GoalDevice[]): GoalTask => {
    const now = store.getTask(task.id)!;
    for (const device of has) {
      for (const other of [
        plan.owners.get(device),
        plan.kept.get(device)?.task,
        plan.extras?.get(device),
      ])
        if (other && other.id !== task.id) {
          const before = store.getTask(other.id)!;
          store.updateTask(other.id, { has: before.has.filter((d) => d !== device) });
        }
      plan.owners.delete(device);
      plan.kept.delete(device);
      plan.extras?.delete(device);
    }
    if (now.has.join() !== has.join()) store.updateTask(task.id, { has });
    return store.getTask(task.id)!;
  };

  /** Costly work doesn't start on an agreed plan that was edited. The manager hears it once. */
  const notAgreed = (goal: Goal, task: GoalTask): boolean => {
    if (runtime.needsReview(task) === null) return false;
    const edited = goalRules.editedFiles(store, goal.id);
    const [name, found] = [`edited:${goal.id}`, edited.length > 0 ? JSON.stringify(edited) : ""];
    if ((store.getMeta(name) ?? "") !== found) {
      store.setMeta(name, found);
      if (found)
        wakeManager(
          store,
          goal,
          `“${task.title}” (${task.id}) doesn't start, because this is not what the owner agreed: ${goalRules.editedText(edited)}. Have it put back (goals "agreed" has the text), or ask the owner and save their answer with save_goal, \`agreed\` and their words in text.`,
        );
    }
    return found !== "";
  };

  /**
   * Gives each device to one task and starts every ready task that has what it needs, in goal rank
   * order. No running task ever keeps one device while it waits for another, so none can deadlock.
   */
  const schedule = Effect.gen(function* () {
    yield* keepLoans;
    const hardware = yield* runtime.hardware();
    const candidates = store.listGoals({ finished: 0 });
    const expired = expireBatches(
      store,
      candidates.filter((g) => g.status === "active").flatMap((g) => g.tasks),
      hardware,
      runtime.now(),
    );
    for (const t of expired) {
      // A pending request never received a hardware message. Send its owner one fresh state.
      if (!t.told.length) noteChange(store.getTask(t.id)!, "part");
    }
    const views = expired.length ? store.listGoals({ finished: 0 }) : candidates;
    const active = views.filter((v) => v.status === "active");
    const running = active
      .flatMap((v) => v.tasks)
      .filter((t) => STARTED.has(t.status) && t.pause === null);
    if (store.audit) for (const t of running) store.audit.observe(t);
    const { lenders, borrowers } = loans(running);
    // Keep the primary grant stable. A missing reading is not proof that a card is idle.
    const idleCard = (d: GoalDevice) => {
      const state = hardware.devices.get(d);
      return (
        state && !state.user && !state.job && !state.queue.length && !notebookOpen(hardware, d)
      );
    };
    const extras = new Map<GoalDevice, GoalTask>();
    for (const t of running) {
      if (
        deviceLimit(t) <= 1 ||
        t.allDevices ||
        t.shared ||
        t.status !== "working" ||
        atRest(store, t)
      )
        continue;
      const eligible = t.has.filter((d) => t.devices?.includes(d));
      for (const d of eligible.slice(1)) if (idleCard(d)) extras.set(d, t);
    }
    const fixed = (t: GoalTask) => t.has.filter((d) => extras.get(d)?.id !== t.id);
    // Work under way in a paused goal still fills the memory. A task that waits for its device
    // doesn't: it would keep memory from the work that has the device, and wait for it for ever.
    const heavy = new Map<HeavyHost, GoalTask>();
    const markHeavy = (task: GoalTask, has: readonly GoalDevice[], force = false) => {
      for (const host of loadsHosts(task, has))
        if (force || !heavy.has(host)) heavy.set(host, task);
    };
    const heavyTasks = views
      .flatMap((v) => v.tasks)
      .filter(
        (t) =>
          STARTED.has(t.status) &&
          satisfied(t) &&
          loadsHosts(t, t.has).length > 0 &&
          (awake.has(t.id) || !atRest(store, t)),
      );
    for (const t of heavyTasks.filter((t) => !lenders.has(t.id))) markHeavy(t, fixed(t));
    for (const t of heavyTasks.filter((t) => lenders.has(t.id))) markHeavy(t, fixed(t));
    const plan: Plan = {
      hardware,
      owners: new Map(),
      extras,
      kept: new Map(),
      heavy,
      lenders,
      borrowers,
    };
    const clear = (task: GoalTask) =>
      task.has.every((device) => {
        // A sharer's jobs are short and go after the owner's, so nobody waits for them to run out.
        const user = hardware.devices.get(device)?.user;
        const guest = running.some(
          (t) => t.shared && t.threadId === user && t.devices?.includes(device),
        );
        return guest || isClear(hardware, device, task.threadId);
      });
    /** Tasks that only a device keeps from working. */
    const lacking: GoalTask[] = [];

    // What the manager took off a running task's list, or gave to two tasks, goes back first.
    for (const task of running) {
      const has = task.shared
        ? []
        : task.has.filter((d) => task.devices?.includes(d) && !plan.owners.has(d));
      const kept = task.allDevices
        ? has
        : has.filter((d, i) => i < deviceLimit(task) || !idleCard(d));
      if (kept.length !== task.has.length) store.updateTask(task.id, { has: kept });
      for (const device of kept)
        if (extras.get(device)?.id !== task.id) plan.owners.set(device, store.getTask(task.id)!);
    }
    const blocked = (
      task: GoalTask,
      reason: "hold" | "dependency" | "agreement" | "memory" | "session" | "paused",
      wait: string,
    ) => {
      store.audit?.decision("schedule", task, reason, [], []);
      setWait(task, wait);
    };
    const ready: Array<{
      view: GoalView;
      task: GoalTask;
      session: SessionState | null;
      /** Set for a task at work that lost its device, or needs another one now. */
      runs?: boolean;
      /** Set while its session still finishes a turn. It keeps its place, and its device. */
      turn?: string;
    }> = [];
    const busy = new Set(
      views
        .flatMap((v) => v.tasks)
        // "Pause" in a session's chat is for that session, so it doesn't start other work instead.
        .flatMap((t) =>
          STARTED.has(t.status) || (t.pause?.thread && t.pause.thread === t.threadId)
            ? [t.threadId]
            : [],
        ),
    );
    for (const view of active)
      for (const task of view.tasks) {
        if (task.pause !== null) {
          if (task.status === "waiting") blocked(task, "paused", PAUSED);
          continue;
        }
        if (STARTED.has(task.status)) {
          const now = store.getTask(task.id)!;
          if (now.devices === null || lenders.has(now.id) || satisfied(now)) continue;
          // It gets all it needs in its turn below, or keeps nothing.
          for (const device of now.has) plan.owners.delete(device);
          ready.push({ view, task: now, session: null, runs: true });
          continue;
        }
        if (task.status !== "waiting") continue;
        const dependency = openDependency(store, task, runtime.now());
        const edited = task.held === null && dependency === null && notAgreed(view, task);
        const taken = task.threadId !== null && busy.has(task.threadId);
        const agreed = store.listAgreed(view.id).at(-1)?.files ?? [];
        const noStory = `story-missing:${view.id}`;
        if (
          task.held === null &&
          dependency === null &&
          goalRules.lacksStory(view, task, agreed) &&
          !store.getMeta(noStory)
        ) {
          store.setMeta(noStory, String(runtime.now()));
          wakeManager(
            store,
            view,
            `“${task.title}” (${task.id}) starts making the film, but the board keeps no agreed story to compare it with. If the owner agreed one, keep it with save_goal and \`agreed\`.`,
          );
        }
        // What it publishes may still change until everything before it is done.
        if (
          task.held === null &&
          !edited &&
          (runtime.needsReview(task) === "publishes"
            ? dependency === null && !taken
            : builtOn(store, task))
        )
          yield* beforeStart(view, task.id, null);
        const lowRam = memoryWait(task, hardware, runtime.now());
        if (task.held !== null) blocked(task, "hold", `On hold: ${task.held}`);
        else if (dependency !== null) blocked(task, "dependency", `Waiting for ${dependency}`);
        else if (edited)
          blocked(task, "agreement", "The agreed plan was changed without the owner");
        else if (lowRam) blocked(task, "memory", lowRam);
        else if (task.threadId === null) ready.push({ view, task, session: null });
        else if (taken) blocked(task, "session", "Next for its session");
        else {
          const session = yield* runtime.session(task.threadId);
          if (!session.exists) block(task, view, "its session was deleted or archived");
          else if (session.idle || (yield* onlyWaits(view, task, session)))
            ready.push({ view, task, session });
          else ready.push({ view, task, session, turn: session.busy ?? "Session is busy" });
        }
        if (task.has.length > 0 && ready.at(-1)?.task.id !== task.id)
          store.updateTask(task.id, { has: [] });
      }
    // Work that others wait for goes first, then checks, then the goals' own order.
    // A session often works on its next task already, so a check doesn't take that one's device.
    const at = ready.filter(
      (r) =>
        r.task.has.length > 0 &&
        satisfied(r.task) &&
        (r.turn !== undefined || inTurn.has(r.task.id)),
    );
    const settled = new Set(at.map((r) => r.task.id));
    inTurn = new Set(at.flatMap((r) => (r.turn === undefined ? [] : [r.task.id])));
    const urgency = (t: GoalTask) =>
      plan.borrowers.has(t.id) ? 0 : settled.has(t.id) ? 1 : t.kind === "check" ? 2 : 3;
    ready.sort((a, b) => urgency(a.task) - urgency(b.task));

    /** Tasks that lack nothing but their review, and those whose 15 minutes are up. */
    const reviewed = new Set<string>();
    const pending: string[] = [];
    for (const [
      index,
      {
        view,
        task: { id },
        session,
        runs,
        turn,
      },
    ] of ready.entries()) {
      let task = store.getTask(id)!;
      const later = ready.slice(index + 1).map((r) => r.task);
      let eligible: readonly GoalDevice[] = [];
      const choose = () =>
        pick(plan, task, later, (free) => {
          eligible = free;
        });
      const record = (
        reason: "session" | "hardware" | "review" | "busy" | "ready",
        chosen: readonly GoalDevice[],
      ) => store.audit?.decision("schedule", task, reason, chosen, eligible, task.devices, index);
      if (runs) {
        const chosen = choose();
        record(chosen ? "ready" : "hardware", chosen ?? []);
        task = give(plan, task, chosen ?? []);
        for (const device of task.has) plan.owners.set(device, task);
        if (!satisfied(task)) {
          pending.push(id);
          if (paused.has(id)) setWait(task, waitText(plan, task, nameFor(task)));
          lacking.push(store.getTask(id)!);
        } else {
          for (const host of loadsHosts(task, task.has))
            if (!plan.heavy.has(host)) plan.heavy.set(host, task);
        }
        continue;
      }
      if (task.threadId !== null && busy.has(task.threadId)) {
        blocked(task, "session", "Next for its session");
        if (task.has.length > 0) store.updateTask(id, { has: [] });
        continue;
      }
      pending.push(id);
      const has = choose();
      if (turn !== undefined) {
        // Often the turn already does this work, after a redo for example.
        setWait(task, turn);
        const kept = has ?? keepSome(plan, task);
        record("session", kept);
        task = give(plan, task, kept);
        for (const device of task.has) plan.kept.set(device, { task, whole: false });
        busy.add(task.threadId);
        continue;
      }
      if (has === null) {
        setWait(task, waitText(plan, task, nameFor(task)));
        const kept = keepSome(plan, task);
        record("hardware", kept);
        task = give(plan, task, kept);
        for (const device of task.has) plan.kept.set(device, { task, whole: false });
        lacking.push(task);
        // Another task has the device while this one is reviewed. Its minutes go on.
        if (readySince.has(id)) reviewed.add(id);
        continue;
      }
      const review = yield* beforeStart(view, id, yield* spokeLast(view, task, session));
      reviewed.add(id);
      if (review !== null) {
        // Others may use the device meanwhile. It keeps its rank, so it is next once that is free.
        record("review", []);
        setWait(task, review.wait);
        if (task.has.length > 0) store.updateTask(id, { has: [] });
        if (review.keepsSession) busy.add(task.threadId);
        continue;
      }
      const available = clear({ ...task, has });
      record(available ? "ready" : "busy", has);
      task = give(plan, task, has);
      if (!available) {
        setWait(task, `Next on the ${deviceList(has, "and")}, after a job still running there`);
        for (const device of has) plan.kept.set(device, { task, whole: true });
        continue;
      }
      yield* start(view, task, session);
      const after = store.getTask(id)!;
      if (!STARTED.has(after.status)) continue;
      pending.pop();
      readySince.delete(id);
      busy.add(after.threadId);
      for (const device of has) plan.owners.set(device, after);
      for (const host of loadsHosts(after, has)) plan.heavy.set(host, after);
    }

    // Give every ready task its first choice before distributing spare capacity in goal order.
    // Re-read after dispatch: gpu drop may have narrowed the device list while we awaited a turn.
    const recipients: GoalTask[] = [];
    for (const snapshot of active.flatMap((v) => v.tasks)) {
      if (deviceLimit(snapshot) <= 1) continue;
      let task = store.getTask(snapshot.id)!;
      if (
        task.status !== "working" ||
        !task.has.length ||
        atRest(store, task) ||
        task.shared ||
        task.allDevices
      )
        continue;
      const selected = new Set(task.has.filter((d) => plan.owners.get(d)?.id === task.id));
      const eligibleExtras = store.audit ? [...selected] : undefined;
      if (selected.size && !lenders.has(task.id) && !ownerAsk(store, task)) {
        for (const d of [...new Set([...task.has, ...(task.devices ?? [])])]) {
          if (selected.size >= deviceLimit(task) && !eligibleExtras) break;
          if (
            !task.devices?.includes(d) ||
            plan.owners.has(d) ||
            plan.kept.has(d) ||
            !idleCard(d) ||
            hardware.devices.get(d)?.held ||
            heavyBlocks(plan, task, [...selected, d])
          )
            continue;
          eligibleExtras?.push(d);
          if (selected.size < deviceLimit(task)) selected.add(d);
        }
      }
      // Changing which jobs are active must not reorder grants or send a spurious update.
      const has = [...new Set([...task.has.filter((d) => selected.has(d)), ...selected])];
      store.audit?.decision("schedule", task, "extras", has, eligibleExtras);
      if (has.join() !== task.has.join() || has.some((d) => extras.has(d))) {
        task = give(plan, task, has);
        for (const d of has) plan.owners.set(d, task);
        markHeavy(task, has);
        if (!running.some((t) => t.id === task.id)) recipients.push(task);
      }
    }
    queueOrder = pending;

    // Something else keeps the others now, so their minutes start again when they are ready.
    for (const id of readySince.keys()) if (!reviewed.has(id)) readySince.delete(id);

    for (const { id } of active.flatMap((v) => v.tasks)) {
      const task = store.getTask(id)!;
      if (task.pause === null && toResume(store, task)) yield* resume(plan, task);
    }
    for (const { id } of [...running, ...recipients]) {
      const task = store.getTask(id)!;
      if (atRest(store, task)) continue;
      if (task.devices === null || lenders.has(id)) continue;
      const access = accessOf(task);
      const line = lineOf(task)!;
      if (task.status !== "working") continue;
      if (access.join() === task.told.join()) {
        // It has the same as before, but may wait for something else now.
        const old = keeper.told(task)?.hardware;
        if (old !== undefined && old !== line) {
          yield* keeper.correct(task, "hardware", line);
          keeper.remember(task, { hardware: line });
        }
        continue;
      }
      const lost = task.told.some((d) => !access.includes(d));
      if (!lost && !(satisfied(task) && clear(task))) {
        if (satisfied(task) && paused.has(id))
          setWait(task, `Waiting for a job still running on the ${deviceList(task.has, "and")}`);
        continue;
      }
      const batch = task.progress.batch;
      if (access.length && batch?.request && !batch.request.grantedAt) {
        store.setProgress(task.id, {
          batch: {
            ...batch,
            request: { ...batch.request, grantedAt: runtime.now(), grantedDevice: task.has[0]! },
          },
        });
      }
      const sent =
        (yield* keeper.correct(task, "hardware", line)) ||
        (yield* runtime
          .send({
            threadId: task.threadId!,
            key: `goal-device:${task.id}:${access.join("+")}:${task.updatedAt}`,
            text: `[Goals] ${line}`,
            mode: "auto",
          })
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ));
      if (sent) keeper.remember(task, { hardware: line });
      if (sent)
        store.updateTask(task.id, {
          told: access,
          // What it waited for is here, so its silence counts again.
          ...(lost ? {} : { holdUntil: null, nudges: 0 }),
        });
    }

    count(running, hardware);
    yield* hungJobs(plan, lacking);
    const found = computerWatch(hardware);
    const idle = yield* idleNotice(plan, lacking);
    const stopped = pauseNotices(plan, lacking);
    const queues = queueNotices(plan, lacking, idle?.also ? [idle.key, ...idle.also] : []);
    report({
      notices: [
        ...(idle ? [idle] : []),
        ...stopped.notices,
        ...queues.notices,
        ...found.notices,
        ...looseNotices(views),
        ...dispatchNotices(active, hardware, runtime.now()),
      ],
      clear: [...stopped.clear, ...queues.clear, ...found.clear],
    });
  });

  const rest = (task: GoalTask) =>
    store.setMeta(restKey(task.id), `${task.round}:${runtime.now()}`);

  /** Tells a session once that its goal goes on, with all that changed while it was paused. */
  const resume = Effect.fnUntraced(function* (plan: Plan, task: GoalTask) {
    const goal = store.getGoal(task.goalId)!;
    const threadId = task.threadId!;
    const session = yield* runtime.session(threadId);
    if (!session.exists) {
      store.setMeta(restKey(task.id), "");
      return block(task, goal, "its session was deleted or archived");
    }
    const working = task.status === "working";
    if (session.frozen) return working ? setWait(task, session.busy) : undefined;
    if (working && heavyBlocks(plan, task, task.has))
      return setWait(task, waitText(plan, task, nameFor(task)));
    const news = newsOf(store, task.id);
    const jobs = store.jobWaitsOf(threadId);
    const ended = jobs.length > 0 ? runtime.jobsEnded(jobs) : null;
    const look = holdingLook(store, task);
    const over = look && runtime.now() >= look.holdUntil! ? look : null;
    const questions = openQuestions(store, task);
    const [part, words] = (["part", "goal"] as const).map((what) => {
      const name = changedKey(task.id, what);
      return { name, mark: store.getMeta(name) };
    });
    const hardware = working ? (lineOf(task) ?? "") : "";
    const about = words!.mark
      ? goalBlock(store, goal)
      : goalRules.agreedText(store, goal.id).join("\n\n");
    const once = [
      ...news,
      ...(ended ? [`These jobs have ended:\n${list(ended)}`] : []),
      ...(over
        ? [`The owner hasn't answered your look “${over.text.slice(0, 160)}”. Carry on without it.`]
        : []),
    ];
    const sameBrief =
      !part!.mark &&
      !words!.mark &&
      task.brief.length > 500 &&
      task.kind === "work" &&
      runtime.needsReview(task) !== "publishes";
    const brief = changedPart(store, task);
    const reminder = sameBrief
      ? brief.replace(
          task.brief,
          () =>
            `Same assignment. Read it with goals(action="board", taskId="${task.id}", text="brief").`,
        )
      : brief;
    keeper.remember(task, { hardware, part: brief, goal: about, news: once });
    const run = yield* attempt(
      task,
      goal,
      runtime.send({
        threadId,
        key: `goal-resumed:${task.id}:${store.getMeta(restKey(task.id))}:${task.nudges}`,
        text: [
          `[Goals] “${task.title}” was paused and goes on now. Continue from where it stood. If the owner told you something newer in this chat, that counts first.`,
          ...(about ? [about] : []),
          ...(reminder ? [reminder] : []),
          ...(task.note ? [`Change requested: ${task.note}`] : []),
          ...marked(goal, `${task.brief}\n${task.note ?? ""}`),
          ...(hardware ? [hardware] : []),
          ...once,
          ...(questions.length > 0
            ? [
                `Still open, unless the owner answered it here (then use goal_report "answered"):\n${list(
                  questions.map((i) => `${i.id}: ${i.text.slice(0, 160)}`),
                )}`,
              ]
            : []),
        ].join("\n\n"),
        mode: "auto",
        from: managerOf(store, goal),
      }),
    );
    if (run === null) {
      // The manager has it now.
      if (task.nudges >= 2) store.setMeta(restKey(task.id), "");
      return;
    }
    if (ended) store.dropJobWaits(threadId, jobs);
    if (over) store.endHold(over.id);
    // What came in during the sending is still to be told.
    const later = newsOf(store, task.id).slice(news.length);
    store.setMeta(newsKey(task.id), later.length > 0 ? JSON.stringify(later) : "");
    if (later.length > 0) rest(task);
    else store.setMeta(restKey(task.id), "");
    for (const { name, mark } of [part!, words!])
      if (store.getMeta(name) === mark) store.setMeta(name, "");
    store.updateTask(task.id, {
      nudges: 0,
      ...(working ? { told: accessOf(task), holdUntil: null, wait: null } : {}),
    });
    if (working) for (const host of loadsHosts(task, task.has)) plan.heavy.set(host, task);
  });

  /** Counts work only: a turn, or an own job on a device. Waiting in a queue or for an answer isn't. */
  const count = (running: readonly GoalTask[], hardware: HardwareState) => {
    const now = runtime.now();
    const step = Math.min(now - countedAt, STEP_MS);
    countedAt = now;
    const states = [...hardware.devices.values()];
    for (const { id, threadId, kind } of running) {
      if (kind === "check") continue;
      const onDevice = states.some((d) => d.user !== null && d.user === threadId);
      const queued = states.some((d) => threadId !== null && d.queue.includes(threadId));
      if (!onDevice && (queued || !inWork.has(id))) continue;
      const total = (worked.get(id) ?? 0) + step;
      const saves = total >= STEP_MS;
      worked.set(id, saves ? 0 : total);
      if (saves) store.setProgress(id, { worked: store.getTask(id)!.progress.worked + total });
    }
  };

  /** Several tasks that wait long for one session's devices, which only a new plan solves. */
  const lackingSince = new Map<string, number>();
  const queueNotices = (plan: Plan, lacking: readonly GoalTask[], idle: readonly string[]) => {
    const now = runtime.now();
    const ids = new Set(lacking.map((t) => t.id));
    for (const id of lackingSince.keys()) if (!ids.has(id)) lackingSince.delete(id);
    const behind = new Map<string, { readonly holder: GoalTask; readonly tasks: Set<GoalTask> }>();
    for (const task of lacking) {
      if (!lackingSince.has(task.id)) lackingSince.set(task.id, now);
      if (now - lackingSince.get(task.id)! < QUEUE_MS) continue;
      for (const device of task.devices ?? []) {
        const holder = plan.owners.get(device);
        if (!holder || holder.id === task.id || task.has.includes(device)) continue;
        const found = behind.get(holder.id) ?? { holder, tasks: new Set() };
        found.tasks.add(task);
        behind.set(holder.id, found);
      }
    }
    const long = [...behind.values()].filter(({ tasks }) => tasks.size >= QUEUE_TASKS);
    const holders = new Set(long.map(({ holder }) => holder.id));
    const known = Object.keys(JSON.parse(store.getMeta("notices") ?? "{}") as object);
    // Unused devices are a reason of their own, which the manager heard about already.
    const told = (id: string) => [...known, ...idle].some((key) => key.startsWith(`idle:${id}:`));
    return {
      notices: long
        .filter(({ holder }) => !told(holder.id))
        .map(({ holder, tasks }) => ({
          key: `queue:${holder.id}`,
          text: `${tasks.size} tasks have waited over ${QUEUE_MS / 3_600_000} hours for the ${deviceList(holder.has, "and")} of “${holder.title}” (${holder.id}): ${[
            ...tasks,
          ]
            .map((t) => `“${t.title}” (${t.id})`)
            .join(
              ", ",
            )}. Give one another device, let it share, or leave the order as it is; you won't be asked again.`,
        })),
      // After a restart nobody has waited long yet, which doesn't mean that the queue is gone.
      clear: known.filter(
        (key) =>
          key.startsWith("queue:") &&
          !holders.has(key.slice(6)) &&
          lacking.every((t) => now - lackingSince.get(t.id)! >= QUEUE_MS),
      ),
    };
  };

  /** Asks about a task whose numbers stopped getting better, or that has none by half time. */
  const watch = Effect.fnUntraced(function* (goal: Goal, taskId: string) {
    const task = store.getTask(taskId)!;
    if (task.status !== "working" || !task.threadId) return;
    const tell = (step: string, text: string) =>
      runtime
        .send({
          threadId: task.threadId!,
          key: `goal-progress:${task.id}:${task.round}:${step}:${task.progress.rounds.length}`,
          text: `[Goals] ${text}`,
          mode: "auto",
          from: managerOf(store, goal),
        })
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
    const about = roundOf(task);
    const review = reviews.get(taskId);
    if (review?.result === null) return;
    // It started before the review of its plan was back.
    if (review?.about.startsWith("plan ")) return yield* takeReview(goal, taskId);
    // An answer about an earlier round of the task says nothing about this one.
    const back = review?.about === about ? review : undefined;
    if (review && !back) return;
    if (!back && goalRules.nextStep(task, runtime.now()) === null) return;
    const session = yield* runtime.session(task.threadId);
    if (!reachable(session) || talking(session)) return;
    if (back?.result) {
      const { result } = back;
      // A new best that came in meanwhile is the better answer.
      const outdated = (goalRules.bestOf(task)?.number ?? 0) > back.rounds;
      const wants = result instanceof Error || outdated ? null : goalRules.verdictOf(result.answer);
      if (
        wants === "change" &&
        !(yield* tell(
          "change",
          `The independent reviewer looked at “${task.title}” and says to change the approach:\n\n${goalRules.withoutVerdict((result as Review).answer)}\n\nCheck its points at their source, then answer with goal_report "plan": your new approach, or what shows it wrong. ${ODDS}`,
        ))
      )
        return;
      reviews.delete(taskId);
      for (const item of store.listItems(goal.id))
        if (item.kind === "review" && item.taskId === taskId && item.status === "open")
          yield* settleReview(item, "Not answered before the next review");
      yield* cameOf(taskId, "Nothing before the next review");
      const { at, verdict, said } = yield* logged(task, "stalled", result);
      if (outdated) yield* runtime.logChanged(at, taskId, "Not used: a new best came in meanwhile");
      if (wants === "ask owner")
        tellReview(
          goal,
          task,
          said,
          (id) =>
            `the reviewer has something for the owner to decide about “${task.title}” (${task.id}, ${goalRules.standing(task) ?? "no numbers"}), which stopped getting better. It carries on meanwhile, and its session wasn't told. Ask the owner only if the board and their words don't settle it. Change its brief if needed, then use answer with itemId ${id} and what you decided. That answer only goes in the log.`,
        );
      return store.setProgress(taskId, {
        read: goalRules.bestOf(task)?.rounds ?? 0,
        reviewAt: runtime.now(),
        half: task.progress.half || goalRules.halfway(task),
        verdict: outdated || !verdict ? null : `${verdict}: ${said}`,
        due: wants === "change",
        ...(wants === "go" ? { advice: goalRules.pointsOf((result as Review).answer) } : {}),
        ...(wants === "change" || wants === "ask owner" ? { unanswered: at } : {}),
      });
    }
    switch (goalRules.nextStep(task, runtime.now())) {
      case "over":
        wakeManager(
          store,
          goal,
          `“${task.title}” (${task.id}) used its ${task.judge!.hours} hours of work: ${goalRules.standing(task) ?? "no measured round"}. ${goalRules.judgeLine(task.judge!)}. It carries on until you change its brief or time limit.`,
        );
        return store.setProgress(taskId, { over: true });
      case "ask":
        if (
          yield* tell(
            "measure",
            `Half the time for “${task.title}” is used and no round was reported. Measure where it stands against what the owner asked for, and send it with goal_report "round": value, measure, and files as proof. If nothing here can be measured, send one without a value that says what is proven so far.`,
          )
        )
          store.setProgress(taskId, { asked: true });
        return;
      case "read":
        if (reviewerIsOut()) return;
        askReviewer(
          goal,
          task,
          about,
          goalRules.stallSheet(
            goalRules.roundsText(task),
            taskPrompt(store, goal, task, true),
            runtime.now(),
          ),
        );
    }
  });

  /** Notes a change to what a task was told. Several in one go are sent as one, in their last form. */
  const noteChange = (task: GoalTask, what: "part" | "goal") => {
    if (!FINISHED.has(task.status))
      store.setMeta(changedKey(task.id, what), `${task.round}:${runtime.now()}`);
  };

  /** Passes on changes to work under way, once its session can be reached. */
  const tellChanges = Effect.fnUntraced(function* (taskId: string) {
    const changes = (["part", "goal"] as const).flatMap((what) => {
      const mark = store.getMeta(changedKey(taskId, what));
      return mark ? [{ what, mark, at: Number(mark.split(":")[1]) }] : [];
    });
    const task = store.getTask(taskId)!;
    if (changes.length === 0 || task.status !== "working" || task.threadId === null) return;
    const goal = store.getGoal(task.goalId)!;
    const textOf = (what: "part" | "goal") =>
      what === "part" ? changedPart(store, task) : goalBlock(store, goal);
    const quotes = marked(goal, task.brief);
    const passed = Effect.fnUntraced(function* (what: "part" | "goal", mark: string) {
      const key = changedKey(taskId, what);
      // One made during the sending is still to be told.
      if (store.getMeta(key) === mark) store.setMeta(key, "");
      const itemId = what === "part" ? task.progress.start?.itemId : null;
      const item = itemId ? store.getItem(itemId) : null;
      if (item?.status === "open") yield* settleReview(item, "The manager changed the plan");
    });
    const left: typeof changes = [];
    for (const change of changes) {
      const { what, mark } = change;
      const text = [textOf(what), ...(what === "part" ? quotes : [])].join("\n\n");
      // A queued message with the old text gets the new one at once.
      if (yield* keeper.correct(task, what, text)) yield* passed(what, mark);
      else left.push(change);
    }
    if (left.length === 0 || left.some(({ at }) => runtime.now() - at < CHANGE_QUIET_MS)) return;
    if (!reachable(yield* runtime.session(task.threadId))) return;
    const parts = left.map(({ what }) =>
      what === "part"
        ? `Your part of “${goal.title}” changed. It now reads:\n\n${textOf("part")}`
        : `The goal changed. It now reads:\n\n${textOf("goal")}`,
    );
    const told = yield* runtime
      .send({
        threadId: task.threadId,
        key: `goal-change:${taskId}:${left.map((c) => `${c.what}:${c.mark}`).join(":")}`,
        text: `[Goals] ${[...parts, ...(left.some((c) => c.what === "part") ? quotes : [])].join(
          "\n\n",
        )}\n\nAdjust and carry on.${adviceText(task)
          .map((line) => `\n\n${line}`)
          .join("")}`,
        mode: "auto",
        from: managerOf(store, goal),
      })
      .pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
    if (!told) return;
    if (task.progress.advice) store.setProgress(taskId, { advice: null });
    for (const { what, mark } of left) {
      keeper.remember(task, { [what]: textOf(what) });
      yield* passed(what, mark);
    }
  });

  /** Takes back what still waits for a session whose task rests, is held or has ended. */
  const recall = Effect.gen(function* () {
    const back = yield* keeper.recall(
      (task) =>
        FINISHED.has(task.status) ||
        task.status === "gate" ||
        task.held !== null ||
        atRest(store, task),
    );
    for (const { task, told, keys } of back) {
      if (FINISHED.has(task.status) || task.status === "gate") continue;
      const { id, round } = task;
      if (told.news!.length > 0)
        store.setMeta(newsKey(id), JSON.stringify([...told.news!, ...newsOf(store, id)]));
      // It never began, so it starts anew once it may.
      if (
        task.status === "working" &&
        keys.some((k) => k.startsWith(`goal:${id}:${round}:start:`))
      ) {
        if (told.goal?.startsWith("Result: ")) noteChange(task, "goal");
        store.updateTask(id, {
          status: "waiting",
          round: round + 1,
          told: [],
          // Its session never read the goal, so the next start has it in full again.
          ...(told.goal?.startsWith("Result: ") ? { startedAt: null } : {}),
        });
      } else if (
        told.goal ||
        keys.some((k) => k.startsWith("goal-change:") && k.includes(":goal:"))
      )
        noteChange(task, "goal");
    }
  });

  /** Wakes sessions whose submitted jobs have ended. The list outlives a restart. */
  const continueAfterJobs = Effect.gen(function* () {
    for (const wait of store.listJobWaits()) {
      const ended = runtime.jobsEnded(wait.jobs);
      if (ended === null) continue;
      const task = store.taskForThread(wait.threadId);
      if (task && atRest(store, task)) continue;
      const session = yield* runtime.session(wait.threadId);
      if (session.frozen) continue;
      // The wait can be cleared, shortened or replaced during the session lookup.
      if (!store.isCurrentJobWait(wait)) continue;
      const current = store.taskForThread(wait.threadId);
      if (current && atRest(store, current)) continue;
      const sent =
        !session.exists ||
        (yield* runtime
          .send({
            threadId: wait.threadId,
            key: `job-wait:${wait.id}:${wait.jobs.length}`,
            text: `[Jobs] What you waited for has ended:\n${list(ended)}`,
            mode: "auto",
          })
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ));
      if (sent) store.dropJobWaits(wait.threadId, wait.jobs);
    }
  });

  /** What finished goals left behind. The goal waits until the manager settled each of them. */
  const looseNotices = (views: readonly GoalView[]) =>
    views.flatMap((view) => {
      // The owner's approval settles most of them, so the manager isn't asked before it.
      const open = view.status === "review" && !needsOwner(view) ? looseEnds(view) : [];
      if (open.length === 0) return [];
      return [
        {
          key: `loose:${view.id}:${open.map((i) => i.id).join()}`,
          also: open.map((i) => `loose:${view.id}:${i.id}`),
          about: open.map((i) => i.id),
          text: `${view.title} (${view.id}) passed, but these loose ends keep it open. Give each to a task (save_task with its itemId, or answer with itemId and the taskId that has it), or drop it with the reason (answer with itemId and text):${open
            .map((i) => `${LISTED}${i.id}: ${i.text}`)
            .join("")}`,
        },
      ];
    });

  /**
   * Sessions that do nothing until they get a device, unless the manager planned or knows it. Behind
   * other work that is only a place in line, until it takes very long.
   */
  const pauseNotices = (plan: Plan, lacking: readonly GoalTask[]) => {
    const known = Object.keys(JSON.parse(store.getMeta("notices") ?? "{}") as object);
    const waits = new Set(lacking.map((t) => pausedKey(t.id)));
    return {
      notices: lacking.flatMap((task) => {
        const since = paused.get(task.id);
        if (since === undefined || runtime.now() - since < PAUSED_MS) return [];
        if (inLine(plan, task) && runtime.now() - since < QUEUE_MS) return [];
        if (known.some((key) => key.startsWith("idle:") && key.endsWith(`:${task.id}`))) return [];
        return [
          {
            key: pausedKey(task.id),
            text: `“${task.title}” (${task.id}) has stopped with nothing running. ${task.wait}. Give it another device, let it share one, or leave it: it continues by itself when it gets one.`,
          },
        ];
      }),
      clear: known.filter((key) => key.startsWith("paused:") && !waits.has(key)),
    };
  };

  /**
   * Tells the session of a job that seems to hang while other work wants its card, once, and the
   * manager when that session can't hear it or hasn't settled it. The job itself is left alone.
   */
  const hungJobs = Effect.fnUntraced(function* (plan: Plan, lacking: readonly GoalTask[]) {
    const now = runtime.now();
    const manager = store.getMeta("manager");
    const idle = cardWatch(plan.hardware);
    const tellManager = (row: HungRow) => {
      const wake = managerText(row, now);
      if (manager) store.addWake(manager, wake, [], "hung");
      saveHungRow(store, { ...row, managerTold: now, wake });
    };
    /** What still waits to be read is no longer true. */
    const withdraw = Effect.fnUntraced(function* (row: HungRow) {
      if (row.sessionTold) yield* runtime.revise(row.session, `hung-job:${row.lease}`, null);
      store.clearWakes(store.listWakes().flatMap((w) => (w.text === row.wake ? [w.id] : [])));
    });

    const rows = hungRows(store);
    for (const row of rows) {
      const state = plan.hardware.devices.get(row.device);
      if (row.ended || !state) continue;
      if (state.job?.lease !== row.lease) {
        saveHungRow(store, { ...row, ended: now });
        yield* withdraw(row);
        continue;
      }
      if (row.usedAgain) continue;
      if (isUsed(state.use, row)) {
        saveHungRow(store, { ...row, usedAgain: now });
        yield* withdraw(row);
        continue;
      }
      if (row.left || row.managerTold || row.sessionTold === null) continue;
      const session = yield* runtime.session(row.session);
      const quiet = session.idle || session.background === true;
      if (
        quiet &&
        session.latestRunStatus === "completed" &&
        (session.latestRunCompletedAt ?? 0) > row.sessionTold
      )
        saveHungRow(store, { ...row, left: now });
      else if (now - row.sessionTold >= ANSWER_MS) tellManager(row);
    }

    for (const [device, spell] of idle) {
      const { job, user, queue } = plan.hardware.devices.get(device)!;
      if (!job || !user || job.estimate === null || rows.some((r) => r.lease === job.lease))
        continue;
      if (!isFarPast(job, now) || !hungLongEnough(spell)) continue;
      const wanted = wantedBy(device, user, {
        queue,
        lacking,
        holders: [plan.owners.get(device), plan.kept.get(device)?.task],
      });
      if (wanted === null) continue;
      const row: HungRow = {
        lease: job.lease,
        device,
        job: job.id,
        label: job.label,
        session: user,
        name: job.session || user,
        startedAt: job.startedAt,
        estimate: job.estimate,
        idleSince: spell.since,
        wanted,
        sessionTold: null,
        managerTold: null,
      };
      const session = yield* runtime.session(user);
      // In a turn, a job without an ID is most likely what that turn waits for.
      const hears =
        reachable(session) &&
        (session.idle ||
          session.background === true ||
          (session.working === true && job.id !== null));
      const told =
        hears &&
        (yield* runtime
          .send({
            threadId: user,
            key: `hung-job:${job.lease}`,
            text: sessionText(row, job, now),
            mode: "auto",
            from: manager,
          })
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ));
      if (told) saveHungRow(store, { ...row, sessionTold: now });
      else tellManager(row);
    }
  });

  const lineOf = (task: GoalTask) => {
    const loan = loansOf(store)[task.id];
    return loan && isLent(task) ? loanLine(store, loan) : hardwareLine(task);
  };

  /**
   * Gives each lender its place in the queue back once the owner answered, and tells it about a new
   * loan. The board is read again each time, so a restart in the middle of a loan is nothing special.
   */
  const keepLoans = Effect.gen(function* () {
    for (const [id, loan] of Object.entries(loansOf(store))) {
      const task = store.getTask(id);
      if (!task || !isLent(task)) {
        // It ended, or the manager planned its hardware anew.
        setLoan(store, id, null);
        continue;
      }
      if (store.getItem(loan.item)?.status !== "open" || !ownerAsk(store, task)) {
        // It waits for the device like any other task. The borrower keeps it as long as it works.
        store.updateTask(id, { devices: [loan.device], has: [], told: [] });
        setLoan(store, id, null);
        logLoan(store, runtime.now(), `${id} queues for the ${loan.device} again`);
        continue;
      }
      if (loan.told) continue;
      const line = loanLine(store, loan);
      const sent = yield* runtime
        .send({
          threadId: task.threadId!,
          key: `goal-device:${id}:lent:${loan.at}`,
          text: `[Goals] ${line}`,
          mode: "auto",
        })
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      if (!sent) continue;
      keeper.remember(task, { hardware: line });
      setLoan(store, id, { ...loan, told: true });
    }
  });

  /** Lends an unused device to a task that starts with it at once. False leaves it to the manager. */
  const lend = Effect.fnUntraced(function* (
    lender: GoalTask,
    device: GoalDevice,
    borrower: GoalTask,
    ask: GoalItem,
  ) {
    const now = runtime.now();
    if (!runtime.lend || !mayLend(store) || !lendable(lender) || !lendable(borrower)) return false;
    if (store.jobWaitsOf(lender.threadId!).length > 0) return false;
    if (ownerAsk(store, borrower)) return false;
    // Work that is still reviewed would only keep the device from others.
    const start = borrower.progress.start;
    if (
      !STARTED.has(borrower.status) &&
      runtime.needsReview(borrower) !== null &&
      (!start || (start.itemId !== null && store.getItem(start.itemId)?.status === "open"))
    )
      return false;
    // Written first: if the server stops in between, the next one finds out what became of it.
    setLoan(store, lender.id, {
      ...{ device, borrower: borrower.id, item: ask.id, at: now, told: false },
    });
    const refused = yield* runtime.lend(store.getTask(lender.id)!, device).pipe(
      Effect.as(null),
      Effect.catch((error) => Effect.succeed(error.message)),
    );
    // The board says whether it happened, also when the command was cut off after it.
    const about = `the ${device} of ${lender.id} to ${borrower.id}`;
    if (!isLent(store.getTask(lender.id))) {
      setLoan(store, lender.id, null);
      logLoan(store, now, `Not lent: ${about}. ${refused ?? "The board didn't change"}`);
      yield* Effect.logInfo("foreman.goals.loanRefused", { about, refused });
      return false;
    }
    logLoan(store, now, `Lent ${about}, until the owner answers ${ask.id}`);
    yield* Effect.logInfo("foreman.goals.loan", { about, item: ask.id });
    const next = store.getTask(borrower.id);
    if (next && !FINISHED.has(next.status) && lendable(next) && next.devices![0] === device)
      store.updateTask(next.id, { has: [device] });
    yield* keepLoans;
    return true;
  });

  /** One message for all devices that sit unused while a task that could start now needs them. */
  const idleNotice = Effect.fnUntraced(function* (plan: Plan, lacking: readonly GoalTask[]) {
    const held = new Map([
      ...[...plan.kept].map(([device, { task }]) => [device, task] as const),
      ...plan.owners,
    ]);
    const now = runtime.now();
    const known = JSON.parse(store.getMeta("notices") ?? "{}") as Record<string, number>;
    const unused = new Map<GoalDevice, number>();
    /** What the owner still has to answer before the holder can go on. */
    const asks = new Map<GoalDevice, GoalItem>();
    for (const [device, at] of idleWatch.read(now, plan.hardware, held)) {
      const task = held.get(device)!;
      const ask = STARTED.has(task.status) ? ownerAsk(store, task) : null;
      const least = ask ? HANDOFF_MS : IDLE_MS;
      if (now - at < least || !idleWatch.isNew(device, at)) continue;
      // A question that just came up may be answered at once.
      if (ask && now - ask.createdAt < HANDOFF_MS) continue;
      if (STARTED.has(task.status)) {
        const session = yield* runtime.session(task.threadId!);
        const turn = session.latestRunCompletedAt ?? 0;
        if (!session.idle || now - turn < least || (!ask && now < (task.holdUntil ?? 0))) continue;
      }
      unused.set(device, at);
      if (ask) asks.set(device, ask);
    }
    const lines: string[] = [];
    const handoffs: string[] = [];
    const keys: string[] = [];
    for (const task of lacking) {
      if (!task.devices?.length) continue;
      const free = (d: GoalDevice) =>
        !plan.hardware.devices.get(d)?.held && isClear(plan.hardware, d, task.threadId);
      const taken = (d: GoalDevice) => held.has(d) && held.get(d)!.id !== task.id;
      const spare = task.devices.filter((d) => taken(d) && unused.has(d));
      const starts = task.allDevices
        ? !heavyBlocks(plan, task, task.devices) &&
          task.devices.every((d) => free(d) && (!taken(d) || unused.has(d)))
        : spare.some((d) => !heavyBlocks(plan, task, [d]));
      if (!starts) continue;
      const fresh = spare.filter((d) => !(`idle:${held.get(d)!.id}:${d}:${task.id}` in known));
      if (fresh.length === 0) continue;
      for (const device of fresh) {
        const holder = held.get(device)!;
        const ask = asks.get(device);
        // Whoever is first in line for it gets it, or the loan would go to somebody else.
        const first = lacking.find((t) => t.id !== holder.id && t.devices?.includes(device));
        if (ask && first?.id === task.id && (yield* lend(holder, device, task, ask))) {
          held.delete(device);
          plan.owners.delete(device);
          continue;
        }
        keys.push(`idle:${holder.id}:${device}:${task.id}`);
        idleWatch.report(device, unused.get(device)!);
        if (ask) {
          const rest = holder.has.filter((d) => d !== device);
          const teardown =
            device === "colab"
              ? ` First have its session confirm the notebook is torn down and record \`gpu notebook closed\`; its last report is “${plan.hardware.devices.get(device)?.notebook ?? "none within the hour"}”.`
              : "";
          handoffs.push(
            `“${holder.title}” (${holder.id}) has no job left on the ${deviceName(device)} and waits for the owner's answer to ${ask.id}, while “${task.title}” (${task.id}) could use it now.${teardown} To hand it over, use save_task with taskId ${holder.id} and devices: [${rest.map((d) => `"${d}"`).join(", ")}], and give it back if the answer needs more device work`,
          );
          continue;
        }
        lines.push(
          `the ${deviceList([device], "or")} of “${holder.title}” (${holder.id}), which “${task.title}” (${task.id}) could use now`,
        );
      }
    }
    if (keys.length === 0) return null;
    const minutes = IDLE_MS / 60_000;
    return {
      key: keys[0]!,
      also: keys.slice(1),
      text: [
        ...(handoffs.length > 0 ? [`${handoffs.join(". ")}. You won't be asked again.`] : []),
        ...(lines.length > 0
          ? [
              `no job for ${minutes} minutes on ${lines.join("; ")}. Change a task's devices to move it, or leave it as it is; you won't be asked again.`,
            ]
          : []),
      ].join("\n"),
    };
  });

  /**
   * Closes a goal that passed by itself, and tidies its temporary sessions off the graph. With loose
   * ends it only counts as accepted, and closes when the last one is settled.
   */
  const finish = Effect.fnUntraced(function* (goal: Goal, seen: boolean, drop = false) {
    if (!drop && looseEnds(store.view(goal)).length > 0)
      return store.updateGoal(goal.id, { status: "review", accepted: true, seen });
    store.updateGoal(goal.id, { status: "done", finishedAt: runtime.now(), seen });
    yield* retire(store.listTasks(goal.id));
  });

  /** Takes the temporary sessions of these tasks off the graph, each once. */
  const retire = Effect.fnUntraced(function* (tasks: readonly GoalTask[]) {
    const away = tasks.filter(
      (t) => t.temporary && t.threadId && store.getMeta(awayKey(t.id)) !== t.threadId,
    );
    for (const t of away) store.setMeta(awayKey(t.id), t.threadId!);
    yield* runtime.retire(away.map((t) => t.threadId!));
  });

  /** A finished check leaves the graph: its result is in the goal by now. */
  const clearChecks = Effect.fnUntraced(function* (view: GoalView) {
    for (const task of view.tasks) {
      if (task.kind !== "check" || task.status !== "done" || !task.threadId) continue;
      if (store.getMeta(awayKey(task.id)) === task.threadId) continue;
      const session = yield* runtime.session(task.threadId);
      if (session.idle && !talking(session)) yield* retire([task]);
    }
  });

  /** Pauses a goal. Its sessions stop now, unless they may finish their turn. */
  const pause = Effect.fnUntraced(function* (
    goal: Goal,
    letFinish: boolean,
    /** The session that pauses it, which can't be stopped in the middle of that. */
    by: string | null,
  ) {
    store.updateGoal(goal.id, { status: "paused" });
    // Finished work keeps what it ran on: the check of the goal uses the same.
    for (const task of store.listTasks(goal.id))
      if (!FINISHED.has(task.status)) store.updateTask(task.id, withoutBatch(task));
    const running: string[] = [];
    for (const task of store.listTasks(goal.id)) {
      const { id, threadId, status } = task;
      if (threadId === null || !(STARTED.has(status) || status === "stuck")) continue;
      if (status === "working") rest(task);
      // Its notes may be saved, but the owner can still say more, so it is asked again later.
      if (status === "preparing")
        store.updateTask(id, { status: "waiting", round: task.round + 1, prepRunId: null });
      const session = yield* runtime.session(threadId);
      // A stuck task's session may have gone on to other work.
      const elsewhere = status === "stuck" && store.taskForThread(threadId)?.id !== id;
      if (!session.exists || session.idle || session.frozen || elsewhere) continue;
      if (status === "stuck") rest(task);
      const stopped =
        !letFinish &&
        threadId !== by &&
        (yield* runtime
          .stop(threadId, `goal-pause:${id}:${runtime.now()}`, `“${goal.title}” was paused`)
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ));
      if (!stopped) running.push(`“${task.title}”`);
    }
    return running;
  });

  /** Kept so that no session asks for it again. Only the owner's own approval counts. */
  const approvedNow = (taskId: string, owners: boolean) =>
    owners &&
    goalRules.addWord(store, taskId, {
      ...{ kind: "go", words: goalRules.APPROVED_ON_BOARD, at: runtime.now() },
      ...{ by: "owner", thread: null, link: null },
    });

  /**
   * The owner's word that a goal is done. Nothing in it runs or starts any more, and what only
   * waited for this approval goes to the session that did the work.
   */
  const approve = Effect.fnUntraced(function* (goal: Goal, owners: boolean) {
    // First, so no check or report can reopen it.
    store.updateGoal(goal.id, {
      status: "done",
      seen: true,
      finishedAt: runtime.now(),
    });
    /** What each session is told, by session. */
    const letters = new Map<string, GoalItem[]>();
    for (const { id, kind, status, threadId, startedAt } of store.listTasks(goal.id)) {
      if (kind === "work" && startedAt !== null && status !== "cancelled") approvedNow(id, owners);
      if (!FINISHED.has(status)) {
        const worked = kind === "work" && startedAt !== null;
        store.updateTask(id, { status: worked ? "done" : "cancelled", wait: null });
        if (threadId !== null && STARTED.has(status)) {
          if (kind === "work") letters.set(threadId, []);
          else
            yield* runtime
              .stop(threadId, `goal-approved:${id}`, `The owner approved “${goal.title}”`)
              .pipe(Effect.ignore);
        }
      }
      yield* cameOf(id, "The owner approved the goal first");
    }
    const manager = managerOf(store, goal) || null;
    const outwardLeftovers: GoalItem[] = [];
    for (const item of store.listItems(goal.id)) {
      if (item.status !== "open" || item.kind === "idea") continue;
      const later = item.kind === "leftover" && item.fixId ? store.getTask(item.fixId) : null;
      if (later && later.goalId !== goal.id && !FINISHED.has(later.status)) continue;
      if (item.kind === "review") yield* settleReview(item, "The owner approved the goal first");
      else if (item.kind !== "leftover")
        store.closeItem(
          item.id,
          item.parts === null ? null : "The owner approved the goal as it is",
        );
      else if (goalRules.outward(item.text)) {
        if (manager !== null) outwardLeftovers.push(item);
        else {
          store.addItem({
            goalId: goal.id,
            taskId: item.taskId,
            kind: "question",
            text: `This is left, and needs your word: ${item.text}`,
          });
          store.closeItem(item.id, "Asked the owner");
        }
      } else if (APPROVED.test(item.text)) store.closeItem(item.id, "Settled by the approval");
      else {
        const own = item.taskId ? store.getTask(item.taskId) : null;
        const worker = (own?.kind === "work" ? own : lastWorkTask(store, goal.id))?.threadId ?? "";
        letters.set(worker, [...(letters.get(worker) ?? []), item]);
      }
    }
    yield* retire(store.listTasks(goal.id));
    if (outwardLeftovers.length > 0)
      wakeManager(
        store,
        goal,
        `the owner approved it, and these publishing/outward loose ends are left (not sent to the session). Drop stale or routine ones, or assign/escalate them cleanly (answer with itemId and text):${outwardLeftovers
          .map((i) => `${LISTED}${i.id}: ${i.text}`)
          .join("")}`,
        outwardLeftovers.map((i) => i.id),
      );
    for (const [threadId, items] of letters) {
      const next = store.taskForThread(threadId);
      const free =
        threadId !== "" &&
        !(next && atRest(store, next)) &&
        reachable(yield* runtime.session(threadId));
      const sent =
        free &&
        (yield* runtime
          .send({
            threadId,
            key: `goal-approved:${goal.id}:${goal.updatedAt}:${threadId}`,
            text: [
              `[Goals] The owner approved “${goal.title}”, so it is done. Start nothing more for it.`,
              ...(items.length > 0
                ? [
                    `These loose ends are left:\n${list(items.map((i) => i.text))}`,
                    `Do the ones that only waited for this approval. Delete only what they name. If one needs more, such as publishing, spending, contacting someone or a choice, leave it and tell the manager${manager ? ` (session ${manager})` : ""} with t3_thread_send. This needs no goal_report.`,
                  ]
                : []),
            ].join("\n\n"),
            mode: items.length > 0 ? "queue" : "auto",
            from: manager,
          })
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ));
      if (sent)
        for (const item of items) store.closeItem(item.id, "With its session since the approval");
      else if (items.length > 0)
        wakeManager(
          store,
          goal,
          `the owner approved it, but its session can't be reached for these loose ends. Give each to someone, or drop it with the reason (answer with itemId and text):${items
            .map((i) => `${LISTED}${i.id}: ${i.text}`)
            .join("")}`,
          items.map((i) => i.id),
        );
    }
  });

  /** The owner's OK on finished work, which lets the next step start or ends the goal. */
  const accept = Effect.fnUntraced(function* (
    task: GoalTask,
    words: string,
    by: "owner" | "manager",
    /** False when the manager gives it without words of the owner that code found. */
    owners = by === "owner",
  ) {
    const goal = store.getGoal(task.goalId)!;
    store.addVerdict({ kind: "task", subject: task.id, accepted: true, by, text: words });
    if (by === "owner") ownerSpoke(store, goal.id, runtime.now());
    if (by === "owner")
      yield* Effect.try({
        try: () => goalRules.keepAccepted(store, task, words || "Accepted on the board"),
        catch: (error) => error as Error,
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() =>
            wakeManager(
              store,
              goal,
              `the owner accepted “${task.title}” (${task.id}), but its agreed text could not be kept: ${error.message}`,
            ),
          ),
        ),
      );
    store.updateTask(task.id, { status: "done", wait: null });
    approvedNow(task.id, owners);
    if (lastAccepted(store, goal, task)) yield* approve(goal, owners);
  });

  /** Rests one task; the others of its goal go on. A turn that the owner is in isn't stopped. */
  const pauseTask = Effect.fnUntraced(function* (
    taskId: string,
    word: OwnerWord,
    stop: boolean,
    by: string | null = null,
  ) {
    const task = store.getTask(taskId)!;
    const { id, threadId, status } = task;
    if (status === "working" || status === "stuck") rest(task);
    store.updateTask(id, {
      ...withoutBatch(task),
      ...{ pause: word, has: [], told: [], wait: PAUSED },
      ...(status === "preparing"
        ? { status: "waiting" as const, round: task.round + 1, prepRunId: null }
        : {}),
    });
    if (!stop || threadId === null || threadId === by || !STARTED.has(status)) return;
    const session = yield* runtime.session(threadId);
    if (session.exists && !session.idle && !session.frozen)
      yield* runtime
        .stop(threadId, `goal-pause:${id}:${runtime.now()}`, `“${task.title}” was paused`)
        .pipe(Effect.ignore);
  });

  /** The task that words in a session's chat are about. */
  const taskInChat = (threadId: string, go = false) => {
    const open = store
      .tasksOfThread(threadId)
      .filter((t) => !["draft", "done"].includes(store.getGoal(t.goalId)!.status));
    const rank = (t: GoalTask) => store.getGoal(t.goalId)!.rank;
    return (
      (go ? open.find((t) => t.pause !== null) : null) ??
      open.find((t) => STARTED.has(t.status)) ??
      open.find((t) => t.status === "stuck") ??
      open.filter((t) => t.status === "waiting").toSorted((a, b) => rank(a) - rank(b))[0] ??
      open.find((t) => t.status === "gate") ??
      null
    );
  };

  /** "Approved" in the chat of the session that made it, when it can only mean one thing. */
  const acceptInChat = Effect.fnUntraced(function* (threadId: string, text: string, at: number) {
    const own = store.tasksOfThread(threadId);
    const gates = own.filter((t) => t.status === "gate");
    if (gates.length > 0) {
      const [task] = gates;
      const goal = store.getGoal(task!.goalId)!;
      const clear = gates.length === 1 && goalRules.openHolds(store, goal.id).length === 0;
      if (clear && goalRules.approves(text, `${task!.title} ${goal.title}`))
        yield* accept(task!, text, "owner");
      return;
    }
    const goals = store.listGoals({ finished: 0 }).filter((view) => {
      const work = view.tasks.filter((t) => t.kind === "work" && t.status !== "cancelled");
      return (
        view.status === "review" &&
        needsOwner(view) &&
        goalRules.openHolds(store, view.id).length === 0 &&
        work.length > 0 &&
        work.every((t) => t.threadId === threadId) &&
        goalRules.approves(text, [view.title, ...work.map((t) => t.title)].join(" "))
      );
    });
    if (goals.length === 1) {
      store.addVerdict({
        ...{ kind: "goal", subject: goals[0]!.id, accepted: true, by: "owner", text },
      });
      return yield* approve(goals[0]!, true);
    }
    const looks = own
      .filter((t) => store.getGoal(t.goalId)?.status !== "done")
      .flatMap((t) =>
        store
          .listItems(t.goalId)
          .filter((i) => i.taskId === t.id && i.kind === "look" && i.status === "open"),
      );
    if (
      looks.length === 1 &&
      looks[0]!.createdAt < at &&
      // Its session may be on another film by now.
      goalRules.sameFilm(goalRules.firstNamed(looks[0]!.about, looks[0]!.text) ?? "", text) !==
        false &&
      goalRules.approves(text, looks[0]!.text)
    ) {
      const [look] = looks;
      const about = store.getTask(look!.taskId!)!;
      if (parkedLooks(store, about))
        keepNews(
          store,
          about.id,
          `The owner, in this chat, to your look “${look!.text.slice(0, 160)}”: ${text}`,
        );
      store.closeItem(look!.id, text);
      store.setMeta(goalRules.ownerAnsweredKey(look!.id), "yes");
      store.addVerdict({
        ...{ kind: "look", subject: `${look!.taskId}:${look!.about ?? ""}` },
        ...{ accepted: true, by: "owner", text },
      });
      return;
    }
    // Targeted feedback can retire a preview. Permission gates and agreed parts need
    // their own explicit answer, even when the owner steers a turn in this chat.
    const addressed = looks.filter(
      (i) =>
        i.createdAt < at &&
        i.holdUntil === null &&
        goalRules.sameThing(i.about ?? i.text, text) >= 2,
    );
    if (addressed.length === 1) store.closeItem(addressed[0]!.id, text);
  });

  /** Pauses that may still wait in their chat's queue. */
  const toHurry: Array<{ threadId: string; messageId: string; taskId: string }> = [];

  /**
   * Takes over what the owner said to a session, or what the manager passes on in their exact words.
   * What is unclear changes nothing.
   */
  const takeIn = Effect.fnUntraced(function* (
    threadId: string,
    message: Said,
    /** Null when it was said elsewhere and passed on. */
    chat: readonly Said[] | null,
  ) {
    const at = Date.parse(message.at);
    const { text } = message;
    const titles = store.tasksOfThread(threadId).flatMap((t) => {
      const goal = store.getGoal(t.goalId)!;
      return goal.status === "done" ? [] : [t.title, goal.title];
    });
    const heard = goalRules.hear(text, goalRules.isNamed(titles));
    if (heard.length === 0) return;
    const spokenOf = taskInChat(threadId);
    if (spokenOf) ownerSpoke(store, spokenOf.goalId, at);
    const word = (kind: OwnerWord["kind"], words: string): OwnerWord => ({
      ...{ kind, words: words.slice(0, 300), at, by: "owner" },
      ...{ thread: message.thread ?? threadId, link: message.link ?? null },
    });

    const open = store
      .questionsOfThread(threadId)
      .filter((i) => i.parts === null && !i.forManager && i.fixId === null && i.createdAt < at);
    let settled = false;
    for (const item of open) {
      const first =
        chat !== null &&
        !chat.some((m) => Date.parse(m.at) > item.createdAt && Date.parse(m.at) < at);
      const only =
        chat !== null && !open.some((i) => i !== item && goalRules.bothName(i.text, item.text));
      // The session tells from its chat whether a bare yes is about the pause.
      if (
        goalRules.asksToGoOn(item) ||
        !goalRules.settles(item, heard, text, first, open.length === 1, only)
      )
        continue;
      settled = true;
      store.closeItem(item.id, `“${text.slice(0, 300)}” (the owner, ${goalRules.stamp(at)})`);
      if (item.taskId && !goalRules.refuses(heard) && heard.some((h) => h.kind === "go"))
        goalRules.liftSteps(store, item.taskId, item.text, at, true);
    }

    /** "Continue" in another chat is about the work there, unless it names this one. */
    const here = (words: string) =>
      chat !== null ||
      message.thread === threadId ||
      titles.some((title) => goalRules.sameThing(title, words) > 0);
    const said: string[] = [];
    let ordered = false;
    for (const { kind, words } of heard) {
      const go = kind === "go" && (settled || !goalRules.onlyAgrees(words));
      const task = taskInChat(threadId, kind === "go");
      if (!task) break;
      const newest = Math.max(
        task.pause?.at ?? 0,
        ...task.words.filter((w) => w.kind === "go").map((w) => w.at),
      );
      if (kind === "pause") {
        if (
          here(words) &&
          task.status !== "gate" &&
          at > newest &&
          at > task.createdAt - JUST_BEFORE_MS
        ) {
          yield* pauseTask(task.id, word(kind, words), chat === null);
          if (chat !== null && message.id)
            toHurry.push({ threadId, messageId: message.id, taskId: task.id });
        }
      } else if (kind === "before") goalRules.addWord(store, task.id, word(kind, words));
      else {
        const named = titles.some((title) => goalRules.sameThing(title, words) > 0);
        if (
          go &&
          here(words) &&
          task.pause !== null &&
          task.pause.at < at &&
          goalRules.resumes(words, named)
        )
          continueTask(store, task.id, word(kind, words), chat !== null);
        else if (go || kind === "decision") ordered = true;
        if (go && (chat !== null || message.thread === threadId || goalRules.namesThing(words)))
          goalRules.liftSteps(store, task.id, words, at);
        const kept = kind === "decision" || settled || goalRules.strict(words);
        if (!said.includes(words) && kept && goalRules.saysMore(words)) said.push(words);
      }
    }
    if (chat !== null && !settled) yield* acceptInChat(threadId, text, at);
    const task = taskInChat(threadId);
    if (chat !== null && ordered && task?.pause && task.pause.at < at && !task.pause.asked)
      store.updateTask(task.id, { pause: { ...task.pause, asked: "due" } });
    if (!task || said.length === 0) return;
    const decision = word("decision", said.join(" "));
    goalRules.addWord(store, task.id, decision);
    if (chat === null) return;
    // The manager only hears what may change work that this session doesn't do.
    const others = store
      .listGoals({ finished: 0 })
      .flatMap((g) => g.tasks)
      .filter(
        (t) =>
          t.threadId !== threadId &&
          t.kind === "work" &&
          !FINISHED.has(t.status) &&
          goalRules.sameThing(t.title, decision.words) >= (t.goalId === task.goalId ? 2 : 3),
      );
    if (others.length > 0)
      wakeManager(
        store,
        store.getGoal(task.goalId)!,
        `the owner said in the chat of “${task.title}” (${task.id}): ${goalRules.wordText(decision)}. Its session and the board have it. It may also change ${others
          .map((t) => `“${t.title}” (${t.id})`)
          .join(", ")}.`,
      );
  });

  /** Reads what the owner wrote in the sessions' chats since the last look. */
  const listen = Effect.gen(function* () {
    // Nothing said before the board listened counts now.
    if (store.getMeta(HEARS_SINCE) === null) store.setMeta(HEARS_SINCE, String(runtime.now()));
    const began = Number(store.getMeta(HEARS_SINCE));
    for (const threadId of store.threadsInUse()) {
      if (threadId === store.getMeta("manager")) continue;
      const spoke = (yield* runtime.session(threadId)).lastOwnerMessageAt;
      const key = `heard:${threadId}`;
      const last = Number(store.getMeta(key) ?? 0);
      if (spoke === null || spoke <= Math.max(last, began)) continue;
      // What was said here between two tasks was about neither.
      const asked = new Set(store.questionsOfThread(threadId).map((i) => i.taskId));
      const known = Math.min(
        ...store
          .tasksOfThread(threadId)
          .filter(
            (t) =>
              asked.has(t.id) ||
              (t.status !== "cancelled" && store.getGoal(t.goalId)!.status !== "done"),
          )
          .map((t) => t.createdAt),
      );
      const since = Math.max(began, last, known - JUST_BEFORE_MS);
      const chat = runtime.said([threadId], known - JUST_BEFORE_MS);
      const fresh = chat.filter((m) => Date.parse(m.at) > since);
      const early = store.getMeta(hurriedKey(threadId));
      for (const message of fresh) {
        // It was heard already, and got a new time when it went in.
        if (!message.id || message.id !== early) yield* takeIn(threadId, message, chat);
        store.setMeta(key, String(Date.parse(message.at)));
      }
      const queued = toHurry.splice(0).at(-1);
      if (queued && store.getTask(queued.taskId)?.pause) {
        store.setMeta(hurriedKey(threadId), queued.messageId);
        yield* runtime.hurry(threadId, queued.messageId).pipe(Effect.ignore);
      }
      // Its text can come a moment later than its time. Some messages are none of the owner's words.
      if (fresh.length === 0 && runtime.now() - spoke > 5 * 60_000)
        store.setMeta(key, String(spoke));
    }
  });

  /** Gives a loose end to the later task it names. It leaves the list when that one is done. */
  const sortLeftovers = () => {
    const tasks = store.listGoals({ finished: 0 }).flatMap((g) => g.tasks);
    for (const item of store.openLeftovers()) {
      const has = item.fixId ? store.getTask(item.fixId) : null;
      if (has?.status === "done") store.closeItem(item.id, `Done with “${has.title}”`);
      else if (item.fixId && (!has || has.status === "cancelled")) {
        store.setFix(item.id, null);
        const goal = store.getGoal(item.goalId)!;
        wakeManager(
          store,
          goal,
          `the task that had loose end ${item.id} was dropped. Give it to another (answer with itemId and the taskId), or drop it with the reason: ${item.text}`,
          [item.id],
        );
      } else if (!has) {
        const later = goalRules.namedTask(tasks, item);
        if (!later) continue;
        store.setFix(item.id, later.id);
        noteChange(later, "part");
      }
    }
  };

  /** Wakes the manager once for each hold or pause whose end has come, and for work that nothing will move. */
  const findStuckWork = () => {
    const views = store.listGoals({ finished: 0 }).filter((v) => v.status === "active");
    for (const { task, text, about } of endedHolds(store, views, runtime.jobsEnded)) {
      const goal = store.getGoal(task.goalId)!;
      if (!managerOf(store, goal)) continue;
      store.setProgress(task.id, { hold: { ...task.progress.hold!, told: true } });
      wakeManager(store, goal, text, [about]);
    }
    for (const { task, news, text, about } of pauseEnds(store, views, runtime.jobsEnded)) {
      const goal = store.getGoal(task.goalId)!;
      if (!managerOf(store, goal)) continue;
      const { told: _, ...pause } = task.pause!;
      store.updateTask(task.id, { pause: news ? { ...pause, told: news } : pause });
      if (news) wakeManager(store, goal, text, [about]);
    }
    const before = store.getMeta("stuck-work") ?? "[]";
    const known = new Set(JSON.parse(before) as string[]);
    const found = unendedWork(store, views, runtime.now()).filter((f) => managerOf(store, f.goal));
    for (const { key, goal, text } of found)
      if (!known.has(key)) wakeManager(store, goal, text, [key]);
    // What was solved is forgotten, so the same trouble later is news again.
    const after = JSON.stringify(found.map((f) => f.key));
    if (after !== before) store.setMeta("stuck-work", after);
  };

  const tick = Effect.gen(function* () {
    paused.clear();
    inWork.clear();
    awake.clear();
    yield* listen;
    yield* recall;
    sortLeftovers();
    yield* continueAfterJobs;
    for (const [id, review] of reviews) {
      if (review.result === null) continue;
      const task = store.getTask(id);
      const over = !task || FINISHED.has(task.status);
      if (!over && (review.about.startsWith("plan ") || review.about === roundOf(task))) continue;
      late.push({ task: review.task, result: review.result });
      reviews.delete(id);
    }
    for (const { task, result } of late.splice(0)) {
      const { at } = yield* logged(task, "outdated", result);
      yield* runtime.logChanged(at, task.id, "Not used: the plan or its numbers changed meanwhile");
    }
    // Wait for a usable outcome before returning a result to the owner.
    // Individual owner questions, explicit gates and acceptance rules stay in force.
    for (const view of [...store.listGoals({ finished: 0 }), ...store.unseenWithoutOutcome()]) {
      if (view.managerReview) {
        const key = "outcome-notified:" + view.id;
        const version = String(view.updatedAt);
        if (store.getMeta(key) !== version) {
          store.setMeta(key, version);
          wakeManager(
            store,
            view,
            "Write a short outcome using save_goal with outcome. Say what happened, what remains and where it went. For an authorized administrative handoff close with finish after preserving open work. Otherwise set handoff false to show the owner the decision.",
            ["outcome:" + view.id],
          );
        }
        if (view.status === "review") yield* clearChecks(view);
        continue;
      }
      if (view.status === "done") continue;
      yield* clearChecks(view);
      if (view.status === "review" && !needsOwner(view)) {
        // It passed and nothing in it is the owner's to decide, so the owner isn't asked.
        if (!view.accepted || looseEnds(view).length === 0)
          yield* finish(view, view.accepted && view.seen);
        continue;
      }
      if (view.status === "paused") {
        for (const task of view.tasks) {
          if (task.status !== "working") continue;
          if (!toResume(store, task)) rest(task);
          const session = yield* runtime.session(task.threadId!);
          if (session.working) awake.add(task.id);
          setWait(task, session.idle || session.background ? PAUSED : (session.busy ?? PAUSED));
        }
        continue;
      }
      if (view.status !== "active") continue;
      yield* settle(view);
      remindManager(view);
      for (const task of view.tasks)
        if (atRest(store, task)) {
          // `schedule` tells it to go on, once its devices are known.
          if (task.threadId === null) continue;
          const session = yield* runtime.session(task.threadId);
          if (session.working) awake.add(task.id);
          // Once, after the owner has left the chat.
          if (
            task.pause?.asked === "due" &&
            (session.idle || session.background) &&
            !talking(session)
          )
            goalRules.askStillPaused(store, task);
          if (task.pause === null || task.status !== "working") continue;
          setWait(task, session.idle || session.background ? PAUSED : (session.busy ?? PAUSED));
        } else if (STARTED.has(task.status)) {
          yield* follow(view, task);
          yield* tellChanges(task.id);
          yield* watch(view, task.id);
        } else if (task.status === "waiting" && task.threadId !== null) {
          const open = openQuestions(store, task);
          if (open.length > 0)
            yield* askOnce(view, task, open, yield* runtime.session(task.threadId));
        }
    }
    const views = store.listGoals({ finished: 0 }).filter((v) => v.status === "active");
    for (const view of views) advance(view);

    yield* schedule;
    findStuckWork();
    yield* deliverWakes;
  });

  return {
    tick,
    ownerSpoke: (goal: Goal) => ownerSpoke(store, goal.id, runtime.now()),
    /** What a new hold names as its end, or an error when code can't see it end. */
    holdEnd: (task: GoalTask, until: string) => ({
      until: checkedEnd(store, task, until, runtime.jobsEnded),
      at: runtime.now(),
    }),
    /** The same for a pause, which also can't wait for work that rests. */
    pauseEnd: (task: GoalTask, until: string) =>
      checkedPauseEnd(store, task, until, runtime.jobsEnded),
    queueOrder: () => queueOrder,
    withdraw,
    answer,
    finish,
    pause,
    approve,
    accept,
    pauseTask,
    continueTask: (taskId: string, word: OwnerWord) => continueTask(store, taskId, word, false),
    /** What the manager or another session passes on in the owner's own words. */
    passedOn: (threadId: string, found: readonly Quoted[]) =>
      Effect.forEach(
        found,
        (quoted) =>
          takeIn(threadId, { ...quoted.message, text: goalRules.wholeWords(quoted) }, null),
        { discard: true },
      ),
    /** Its session is told that the manager changed its part, if it knows the old one. */
    announcePart: (task: GoalTask) => noteChange(task, "part"),
    /** The same for the goal's text, for all its sessions. */
    announce: (goal: Goal) => {
      for (const task of store.listTasks(goal.id)) noteChange(task, "goal");
    },
  };
};
export type GoalEngine = ReturnType<typeof makeGoalEngine>;
