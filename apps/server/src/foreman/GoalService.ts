import { readFileSync } from "node:fs";
import { batchEnd, grantFor } from "./GoalBatch.ts";
import { join } from "node:path";
import {
  ChatAttachment,
  CommandId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  FINISHED,
  askOwner,
  keptFrom,
  STARTED,
  approveGoal,
  expectPause,
  lastAccepted,
  lastWorkTask,
  openGates,
  looseEnds,
  makeGoalEngine,
  openTasks,
  reopenTask,
  waitsFor,
  GoalDeliveryError,
  type GoalEngine,
  type GoalRuntime,
  type SessionState,
} from "./GoalEngine.ts";
import {
  deviceList,
  deviceName,
  goalDevices,
  unknownHardware,
  wants,
  type GoalDevice,
} from "./GoalHardware.ts";
import { finishedWorkers, pruneTemporaryNodes } from "./ArchivedNodes.ts";
import { coverageLine, platformStates, setPlatforms } from "./GoalPlatforms.ts";
import {
  editRequirements,
  latestProofs,
  noteReworded,
  proofLine,
  proofPlace,
  requirementLines,
  unmatched,
} from "./GoalProof.ts";
import {
  getGoalStoreForStateDir,
  type Goal,
  type GoalStore,
  type GoalTask,
  type GoalView,
  type OwnerWord,
} from "./GoalStore.ts";
import { goalRules, installedRuleReader } from "./GoalLive.ts";

import type { Said } from "./GoalReview.ts";
import { loansOf } from "./GoalLoans.ts";
import { makeMail } from "./GoalQueue.ts";

import { jobNames, jobsEnded } from "./SubmittedJobs.ts";
import { LIMITS_KEY, limitsProblem } from "./Limits.ts";
import { CAPTION_TEXT, OWNER_TEXT, YES_ALLOWS } from "./OwnerText.ts";
import { getNodeGraphStoreForStateDir } from "./NodeGraphStore.ts";
import { hardwareState, lendDevice, readComputer, renderOverdue } from "./SessionBrief.ts";
import { CLEANUP_APPROVED_KEY, CLEANUP_LAST_KEY, runCleanup } from "./SessionCleanup.ts";

const RUNNING = new Set<OrchestrationV2ThreadShell["status"]>([
  "preparing",
  "queued",
  "running",
  "starting",
  "waiting",
]);

const ms = (value: DateTime.Utc | null | undefined) =>
  value === null || value === undefined ? null : DateTime.toEpochMillis(value);

const BACKGROUND = "Background work";
const WORKING = "Working";

/** A session whose submitted jobs still run is not idle, though nothing of its own runs here. */
const withJobs = (state: SessionState, jobs: readonly string[]): SessionState =>
  jobs.length === 0 || !state.exists || !(state.idle || state.background)
    ? state
    : { ...state, idle: false, background: true, busy: `Waiting for ${jobNames(jobs)}` };

/** Reads a session the way the owner would: is it free, and if not, what holds it. */
export function sessionState(
  shell: OrchestrationV2ThreadShell,
  frozen: boolean,
  now: number,
): SessionState {
  // The recovery record outlives its limit, so it counts only for the run that failed on it.
  const recovery = shell.limitRecovery;
  const tasks = shell.pendingBackgroundTasks ?? [];
  const limited =
    shell.status === "failed" &&
    shell.lastErrorClass === "usage_limit" &&
    !!shell.usageLimitResetAt &&
    (Date.parse(shell.usageLimitResetAt) > now ||
      (recovery?.autoResume === true &&
        recovery.runId === shell.latestRunId &&
        recovery.resetAt === shell.usageLimitResetAt));
  const busy = frozen
    ? "Session is frozen"
    : shell.pendingRuntimeRequest !== null
      ? "Waiting for your answer in its chat"
      : limited
        ? "Usage limit, continues after the reset"
        : shell.activeRunId !== null || RUNNING.has(shell.status)
          ? WORKING
          : (shell.runningSubagentCount ?? 0) > 0 ||
              backgroundWorkHoldsCompletion(tasks) ||
              monitorHoldsWakeCompletion(shell)
            ? BACKGROUND
            : null;
  return {
    working: busy === WORKING || (busy === BACKGROUND && (shell.runningSubagentCount ?? 0) > 0),
    frozen,
    exists: shell.deletedAt === null && shell.archivedAt === null,
    idle: busy === null,
    busy,
    background:
      busy === BACKGROUND &&
      (shell.runningSubagentCount ?? 0) === 0 &&
      tasks.every((t) => t.kind === "command" || t.kind === "monitor"),
    hasHistory: shell.latestRunId !== null,
    latestRunStatus: shell.latestRunId === null ? null : shell.status,
    latestRunRequestedAt: ms(shell.latestRunRequestedAt),
    latestRunCompletedAt: ms(shell.latestRunCompletedAt),
    lastOwnerMessageAt: ms(shell.latestUserAuthoredMessageAt),
  };
}

/** A task can finish before its final message. Keep later conversations on the graph. */
export function finishedWorkerIdle(shell: OrchestrationV2ThreadShell, doneAt: number, now: number) {
  if (shell.pinnedAt || shell.status !== "completed" || shell.pendingBackgroundTasks?.length)
    return false;
  const state = sessionState(shell, false, now);
  if (!state.exists || !state.idle || !state.latestRunCompletedAt || !state.latestRunRequestedAt)
    return false;
  if (
    state.latestRunRequestedAt > doneAt ||
    (state.lastOwnerMessageAt ?? 0) >= state.latestRunRequestedAt - 5000
  )
    return false;
  return now - Math.max(doneAt, state.latestRunCompletedAt) >= 60_000;
}

/** An exact ID or title wins, then the only title containing the reference. */
export function matchSession(
  sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>,
  reference: string,
): string | null {
  const wanted = reference.trim().toLowerCase();
  const exact = sessions.filter((s) => s.id === reference || s.title.toLowerCase() === wanted);
  const found =
    exact.length > 0 ? exact : sessions.filter((s) => s.title.toLowerCase().includes(wanted));
  return found.length === 1 ? found[0]!.id : null;
}

/** The owner's messages, each with a link to its chat. */
const makeSaid = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  return (chats: readonly string[], since = 0): readonly Said[] =>
    goalRules.ownerWords(stateDir, chats, 200, since).map((m) => ({
      ...m,
      link: formatThreadLink({ environmentId, threadId: ThreadId.make(m.thread!) }, m.where),
    }));
});

/** The board's way to the real sessions. Exported for its test. */
export const makeRuntime = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const said = yield* makeSaid;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const graph = getNodeGraphStoreForStateDir(config.stateDir);
  const store = getGoalStoreForStateDir(config.stateDir);
  const asError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));
  const shellOf = (threadId: string) =>
    threads
      .getThreadShell(ThreadId.make(threadId))
      .pipe(
        Effect.flatMap((shell) =>
          shell === null ? Effect.fail(new Error("Session not found")) : Effect.succeed(shell),
        ),
      );

  // A log that can't be written must not stop the board.
  const written = (write: () => void) =>
    Effect.try({ try: write, catch: asError }).pipe(
      Effect.catch((error) => Effect.logWarning("foreman.goals.reviewNotLogged", { error })),
    );

  const place: GoalRuntime["place"] = (threadId, hints) =>
    Effect.sync(() => graph.addNode(threadId, hints)).pipe(
      Effect.asVoid,
      Effect.catchDefect((cause) =>
        Effect.logDebug("foreman.goals.placeSkipped", { threadId, cause }),
      ),
    );

  const runtime: GoalRuntime = {
    now: () => Date.now(),
    said,
    bootedAt: Date.now(),
    session: (threadId) =>
      shellOf(threadId).pipe(
        Effect.map((shell) =>
          withJobs(
            sessionState(shell, graph.getFrozen(threadId) !== null, Date.now()),
            store.jobWaitsOf(threadId),
          ),
        ),
        Effect.option,
        Effect.map(
          Option.getOrElse((): SessionState => ({
            exists: false,
            idle: false,
            busy: null,
            hasHistory: false,
            latestRunStatus: null,
            latestRunRequestedAt: null,
            latestRunCompletedAt: null,
            lastOwnerMessageAt: null,
          })),
        ),
      ),
    send: (input) =>
      Effect.gen(function* () {
        const shell = yield* shellOf(input.threadId);
        // An answer or a review can arrive between ticks, after the scheduler checked.
        if (graph.getFrozen(input.threadId))
          return yield* new GoalDeliveryError({
            message: "The session is frozen. Retry after it is unfrozen.",
          });
        const result = yield* threads.sendToThread({
          projectId: shell.projectId,
          threadId: shell.id,
          commandId: CommandId.make(input.key),
          messageId: MessageId.make(input.key),
          ...(input.from && input.from !== input.threadId
            ? { senderThreadId: ThreadId.make(input.from) }
            : {}),
          text: input.text,
          attachments: input.attachments ?? [],
          mode: input.mode,
          ...(input.fresh ? { freshContext: true } : {}),
          createdBy: "agent",
          creationSource: "server",
        });
        return String(result.run.id);
      }).pipe(Effect.mapError(asError)),
    ...makeMail(threads),
    hurry: (threadId, messageId) =>
      threads.getThreadRecords(ThreadId.make(threadId), ["runs"]).pipe(
        Effect.flatMap((thread) => {
          const queued = thread.runs.find(
            (run) => run.status === "queued" && run.userMessageId === messageId,
          );
          const target = ThreadManagementService.latestActiveRun(thread);
          return queued && target
            ? threads.dispatch({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(`goal-hurry:${messageId}`),
                threadId: ThreadId.make(threadId),
                queuedRunId: queued.id,
                targetRunId: target.id,
              })
            : Effect.void;
        }),
        Effect.asVoid,
        Effect.mapError(asError),
      ),
    stop: (threadId, key, reason) =>
      threads
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(key),
          threadId: ThreadId.make(threadId),
          reason,
        })
        .pipe(Effect.asVoid, Effect.mapError(asError)),
    spawn: (input) =>
      Effect.gen(function* () {
        const like = yield* shellOf(input.like);
        const threadId = ThreadId.make(`goal-session:${input.key}`);
        // The board knows where it belongs, so it has its place before any page can show it.
        yield* place(threadId, input);
        yield* threads
          .dispatch({
            type: "thread.create",
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make(input.key),
            threadId,
            projectId: like.projectId,
            title: input.title.slice(0, 80),
            titleRenamed: true,
            modelSelection: input.model
              ? {
                  instanceId: ProviderInstanceId.make(input.model.instanceId),
                  model: input.model.model,
                }
              : like.modelSelection,
            runtimeMode: like.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          })
          .pipe(Effect.tapError(() => Effect.sync(() => graph.removeNodes([threadId]))));
        return String(threadId);
      }).pipe(Effect.mapError(asError)),
    place,
    retire: (threadIds) =>
      Effect.forEach(
        threadIds,
        (threadId) =>
          Effect.gen(function* () {
            for (const workspace of graph.getSnapshot().workspaces)
              graph.removeNodes([threadId], workspace.id);
            yield* threads.dispatch({
              type: "thread.settle",
              commandId: CommandId.make(`goal-settle:${threadId}:${Date.now()}`),
              threadId: ThreadId.make(threadId),
            });
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("foreman.goals.retireFailed", { threadId, cause }),
            ),
          ),
        { discard: true },
      ),
    hardware: () => Effect.promise(() => hardwareState().catch(() => unknownHardware)),
    lend: (task, device) =>
      Effect.tryPromise({ try: () => lendDevice(task, device), catch: asError }),
    needsReview: (task) => goalRules.needsReview(task, store.listAgreed(task.goalId).at(-1)?.files),
    review: async ({ sheet, threadId, manager }) => {
      const folder = goalRules.folderFor(config.stateDir, threadId, sheet);
      const chats = [...new Set([threadId, manager].filter((id) => id !== null))];
      return goalRules.runReview(
        goalRules.reviewText(sheet, goalRules.ownerWords(config.stateDir, chats), folder),
        folder,
      );
    },
    logReview: (row) => written(() => goalRules.logReview(goalRules.reviewLog(), row)),
    logChanged: (at, taskId, changed) =>
      written(() => goalRules.logChanged(goalRules.reviewLog(), at, taskId, changed)),
    jobsEnded,
  };
  return runtime;
});

export interface Goals {
  readonly store: GoalStore;
  readonly engine: GoalEngine;
  /** Applies a change now instead of at the next check. */
  readonly kick: Effect.Effect<void>;
  /** Runs several changes with no task starting in between. */
  readonly together: <A, E>(changes: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly sessionNames: Effect.Effect<ReadonlyMap<string, string>>;
  /** What the owner wrote in these chats, oldest first. */
  readonly said: (threads: readonly string[], since?: number) => readonly Said[];
  /** The sessions that wrote to this chat since then. */
  readonly sendersTo?: (threadId: string, since: number) => readonly string[];
  /** Finds a session by ID or title, so agents can name one the way the owner does. */
  readonly findSession: (reference: string) => Effect.Effect<string, Error>;
  /** Deletes the finished sessions on a list the owner approved, and repeats daily from then on. */
  readonly startCleanup: (ids: readonly string[]) => Effect.Effect<void>;
  readonly cleaning: () => boolean;
}

let primary: Goals | null = null;
/** MCP handlers and routes reach the running service here, as they do the node graph's store. */
export const getPrimaryGoals = (): Goals | null => primary;

export const SCHEDULE_CHECKS_KEY = "schedule-checks";
export interface ScheduleCheckRecord {
  readonly at: string;
  readonly note: string;
}

export function readScheduleChecks(store: GoalStore): Record<string, ScheduleCheckRecord> {
  try {
    const parsed = JSON.parse(store.getMeta(SCHEDULE_CHECKS_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, ScheduleCheckRecord>)
      : {};
  } catch {
    return {};
  }
}

export function recordScheduleCheck(
  store: GoalStore | null | undefined,
  taskId: string,
  record: ScheduleCheckRecord,
): void {
  if (!store) return;
  const current = readScheduleChecks(store);
  store.setMeta(SCHEDULE_CHECKS_KEY, JSON.stringify({ ...current, [taskId]: record }));
}

const text = Schema.optional(Schema.String);
const texts = Schema.optional(Schema.Array(Schema.String));

export const goalActionFields = {
  goalId: text,
  taskId: text,
  itemId: text,
  title: text,
  result: text,
  handoff: Schema.optional(Schema.Boolean).annotate({
    description:
      "On save_goal: route admin handoff to manager before owner card (grants no approval). Clear with false.",
  }),
  outcome: text.annotate({
    description: "Plain-language outcome with unresolved work & owner; units on all numbers.",
  }),
  doneWhen: texts,
  platforms: texts.annotate({
    description:
      "2+ platforms per doneWhen line; each gets a verdict plus `all` after comparison. [] clears.",
  }),
  requirements: texts.annotate({
    description: "With platforms: target doneWhen IDs (omit for all).",
  }),
  boundaries: text,
  approach: text,
  managerNote: text.annotate({
    description:
      "Private note visible only to the owner and goals manager; never shown to worker sessions.",
  }),
  agreed: texts.annotate({
    description: "Absolute paths (or path.md#Heading) of agreed plans kept for comparison.",
  }),
  check: Schema.optional(Schema.Boolean).annotate({
    description: "Fresh post-work checker before owner sees goal (off unless requested).",
  }),
  rank: Schema.optional(Schema.Finite).annotate({ description: "Lower runs first." }),
  brief: Schema.optional(Schema.String).annotate({
    description:
      "Aim for <=300c: deliverable, unique limits, input paths (no methods; goal/judge/hardware separate). “Admin:”=bookkeeping.",
  }),
  phase: text.annotate({
    description: "Display heading under goal (empty clears).",
  }),
  sessionId: Schema.optional(Schema.String).annotate({ description: "ID or title." }),
  under: text,
  context: Schema.optional(Schema.Literals(["auto", "keep", "compact", "clear"])).annotate({
    description: "auto: keep same goal, clear new goal.",
  }),
  after: texts,
  ownerGate: Schema.optional(Schema.Boolean),
  devices: Schema.optional(Schema.Array(Schema.Literals(goalDevices))).annotate({
    description:
      "Best first; []=no device. Include colab only for approved portable non-profiling batches (L4 first).",
  }),
  projectCleanup: Schema.optional(Schema.Boolean).annotate({
    description:
      "True for Blender delivery (default for .blend outputs); false exempts read-only audits.",
  }),
  qualification: Schema.optional(Schema.Boolean).annotate({
    description:
      "Release QA: lets failed full suites report done+releaseBlocked, keeping release blocked until passing.",
  }),
  minFreeGiB: Schema.optional(Schema.NullOr(Schema.Finite)).annotate({
    description: "Min free host RAM before starting single-host task; recheck under lock.",
  }),
  batchGrant: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        devices: Schema.Array(Schema.Literals(goalDevices)),
        minutes: Schema.Finite,
        validMinutes: Schema.optional(Schema.Finite),
        scope: Schema.String,
        portable: Schema.optional(
          Schema.Struct({ runner: Schema.String, inputs: Schema.String, output: Schema.String }),
        ),
      }),
    ),
  ).annotate({
    description:
      "Repeat batch grant (devices, minutes, scope; portable required for colab; validMinutes ignored; null revokes). Start with devices [].",
  }),
  resetScore: Schema.optional(Schema.Boolean).annotate({
    description: "With judge: start new comparison series, keeping prior evidence.",
  }),
  maxDevices: Schema.optional(Schema.Int).annotate({
    description:
      "Up to N free exclusive devices (default 1; idle extras yield; not with allDevices/batchGrant).",
  }),
  allDevices: Schema.optional(Schema.Boolean).annotate({
    description: "Wait until all listed devices are free together.",
  }),
  shared: Schema.optional(Schema.Boolean).annotate({
    description: "Exception: share listed devices for short jobs behind owner task.",
  }),
  heavy: Schema.optional(Schema.Boolean).annotate({
    description: "High host RAM (main/render/worker PC); 1 heavy task per host.",
  }),
  judge: Schema.optional(
    Schema.Struct({
      measure: Schema.String,
      reference: text,
      now: text,
      target: text,
      minimum: text,
      hours: Schema.optional(Schema.Finite),
      fallback: text,
      lower: Schema.optional(Schema.Boolean),
    }),
  ).annotate({
    description:
      "Work >1h: short values with units (<=250c total): measure, reference, now, target, minimum, hours, fallback, lower.",
  }),
  provider: text.annotate({
    description: "New temp session provider.",
  }),
  model: text.annotate({
    description: "New temp session model.",
  }),
  text,
  until: text.annotate({
    description:
      "Required on hold (optional on task pause): task/goal/item ID, job:<id>, or `owner`. Wakes once when met.",
  }),
  askOwner: Schema.optional(Schema.Boolean).annotate({
    description: `Escalate question to owner in text. ${OWNER_TEXT} Agreed parts: ${YES_ALLOWS}`,
  }),
  decision: Schema.optional(
    Schema.Struct({
      question: Schema.String,
      recommend: Schema.Literals(["yes", "no"]),
      yesMeans: Schema.String,
      noMeans: Schema.String,
      reason: Schema.String,
    }),
  ).annotate({
    description: "With askOwner: structured yes/no card (short plain sentences; can replace text).",
  }),
  covers: texts.annotate({
    description: "With askOwner: other open question IDs on same task settled by this card.",
  }),
  holdScope: Schema.optional(Schema.Literals(["task", "goal"])).annotate({
    description:
      "On hold(itemId): `task` holds only that task+dependents; `goal` holds goal. Not for outcome/criteria changes.",
  }),
  shownParts: texts.annotate({
    description: "Board UI: parts displayed on card.",
  }),
  picture: text.annotate({
    description: "With askOwner: path to 1 supporting image/clip (needs caption).",
  }),
  caption: text.annotate({ description: `With askOwner. ${CAPTION_TEXT}` }),
  letFinish: Schema.optional(Schema.Boolean).annotate({
    description: "On pause: let active turns finish.",
  }),
  accepted: Schema.optional(Schema.Boolean).annotate({
    description: "On look answer: owner yes/no.",
  }),
  allParts: Schema.optional(Schema.Boolean).annotate({
    description: "Board UI: apply answer to all open parts.",
  }),
  attachments: Schema.optional(Schema.Array(ChatAttachment)).annotate({
    description: "Optional images with owner feedback.",
  }),
};

export const GoalActionInput = Schema.Struct({
  action: Schema.Literals([
    "save_goal",
    "save_task",
    "approve",
    "pause",
    "resume",
    "finish",
    "redo",
    "accept",
    "answer",
    "dismiss",
    "withdraw",
    "remove",
    "hold",
    "release",
    "manager",
    "seen",
  ]),
  ...goalActionFields,
  place: Schema.optional(Schema.NullOr(Schema.Struct({ dx: Schema.Finite, dy: Schema.Finite }))),
});
export type GoalActionInput = typeof GoalActionInput.Type;

export type GoalActor =
  | { readonly kind: "owner" }
  | { readonly kind: "session"; readonly threadId: string };

/** Whether anything in `refs`, or what those wait for in turn, waits on one of `targets`. */
function waitsOn(
  store: GoalStore,
  refs: readonly string[],
  targets: ReadonlySet<string>,
  seen = new Set<string>(),
): boolean {
  return refs.some((ref) => {
    if (seen.has(ref)) return false;
    seen.add(ref);
    const next = waitsFor(store, ref);
    return next.some((id) => targets.has(id)) || waitsOn(store, next, targets, seen);
  });
}

/** Marks a requested change that is older than the brief. */
const OLD_NOTE = "(asked before your part above was updated, which counts first) ";

const refuse = (message: string) => Effect.fail(new Error(message));
const attempt = <A>(run: () => A) =>
  Effect.try({ try: run, catch: (error) => new Error((error as Error).message) });

/** What a manager's edit would do to what the owner agreed: each old line beside its new one. */
function agreedEdits(goal: Goal, input: GoalActionInput, doneWhen: Goal["doneWhen"] | undefined) {
  const same = (a: string, b: string) =>
    a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
  const pairs = [
    ["the result", goal.result, input.result?.trim() || goal.result],
    ["the boundaries", goal.boundaries, input.boundaries ?? goal.boundaries],
    ...(doneWhen
      ? goal.doneWhen.map(
          (c) => [c.id, c.text, doneWhen.find((d) => d.id === c.id)?.text ?? ""] as const,
        )
      : []),
    // More platforms ask for more proof. Fewer would drop what was agreed.
    ...(doneWhen
      ? goal.doneWhen.flatMap((c) => {
          const now = doneWhen.find((d) => d.id === c.id);
          const had = c.platforms ?? [];
          const kept = new Set(now?.platforms?.map((p) => p.toLowerCase()));
          return now && had.some((p) => !kept.has(p.toLowerCase()))
            ? [
                [
                  `the platforms of ${c.id}`,
                  had.join(", "),
                  now.platforms?.join(", ") ?? "",
                ] as const,
              ]
            : [];
        })
      : []),
  ] as const;
  return pairs.filter(([, before, after]) => !same(before, after));
}

/** All that may change once a task has started. */
const RUNNING_FIELDS = new Set([
  "action",
  "goalId",
  "taskId",
  "phase",
  "brief",
  "devices",
  "allDevices",
  "maxDevices",
  "shared",
  "heavy",
  "judge",
  "batchGrant",
  "resetScore",
  "projectCleanup",
  "qualification",
]);

/** Another task's devices that a running task would have to wait for while it keeps its own. */
function takenFrom(store: GoalStore, task: GoalTask, devices: readonly GoalDevice[]) {
  const others = store
    .listGoals({ finished: 0 })
    .flatMap((v) => v.tasks)
    .filter((t) => t.id !== task.id && STARTED.has(t.status));
  return devices.flatMap((device) => {
    const owner = task.has.includes(device) ? null : others.find((t) => t.has.includes(device));
    return owner ? [{ device, owner }] : [];
  });
}

/** Who has the devices that a running task can't work without, if it has to wait for them. */
function waitsBehind(store: GoalStore, task: GoalTask) {
  if (!STARTED.has(task.status) || task.shared || !task.devices?.length) return [];
  const taken = takenFrom(store, task, task.devices);
  return task.allDevices || taken.length === task.devices.length ? taken : [];
}

/** Other unfinished tasks that share one of these devices and could run at the same time. */
function sharersOf(
  store: GoalStore,
  task: GoalTask | null,
  goalId: string,
  after: readonly string[],
  devices: readonly GoalDevice[],
) {
  const refs = [...after, ...(store.getGoal(goalId)?.after ?? [])];
  const own = new Set([goalId, ...(task ? [task.id] : [])]);
  const inTurn = (other: GoalTask) =>
    refs.includes(other.id) ||
    refs.includes(other.goalId) ||
    waitsOn(store, refs, new Set([other.id, other.goalId])) ||
    waitsOn(store, [other.id], own);
  return store
    .listGoals({ finished: 0 })
    .flatMap((v) => v.tasks)
    .flatMap((other) => {
      const device = devices.find((d) => other.devices?.includes(d));
      return !other.shared ||
        !device ||
        other.id === task?.id ||
        FINISHED.has(other.status) ||
        inTurn(other)
        ? []
        : [{ device, other }];
    });
}

/** Every change the board, the manager or another session makes. Returns what it touched. */
export const goalAction = (goals: Goals, input: GoalActionInput, actor: GoalActor) => {
  const change = applyGoalAction(goals, input, actor);
  // Read the item and deliver its answer in one turn. Otherwise a withdrawal
  // can race delivery and overwrite an owner's answer. Batches already hold it.
  return input.action === "answer" || input.action === "withdraw" || input.action === "dismiss"
    ? goals.together(change)
    : change;
};

const applyGoalAction = Effect.fn("foreman.goalAction")(function* (
  goals: Goals,
  input: GoalActionInput,
  actor: GoalActor,
) {
  const { store, engine, kick } = goals;
  const owner = actor.kind === "owner";
  if (!owner && input.action === "save_goal" && store.getMeta("manager") === null)
    store.setMeta("manager", actor.threadId);
  const goal = input.goalId ? store.getGoal(input.goalId) : null;
  const task = input.taskId ? store.getTask(input.taskId) : null;
  if (input.goalId && !goal) return yield* refuse(`No goal ${input.goalId}.`);
  if (input.taskId && !task) return yield* refuse(`No task ${input.taskId}.`);
  const addressed =
    (input.action === "withdraw" || input.action === "answer") && input.itemId
      ? store.getItem(input.itemId)
      : null;
  const target =
    goal ?? (task && store.getGoal(task.goalId)) ?? (addressed && store.getGoal(addressed.goalId));
  if (
    target &&
    ((task && task.goalId !== target.id) || (addressed && addressed.goalId !== target.id))
  )
    return yield* refuse("That item or task belongs to a different goal.");
  const manages =
    owner ||
    actor.threadId === store.getMeta("manager") ||
    (target !== null && actor.threadId === target.managerId);
  // Any session may suggest a goal; planning and approving belong to the manager and the owner.
  if (!manages && !(input.action === "save_goal" && target === null))
    return yield* refuse("Only the goals manager can do that. Save a new goal to suggest one.");

  // What the manager does here on its own is no verdict of the owner; quoted words are.
  const verdict = (
    kind: "look" | "task" | "goal",
    subject: string,
    accepted: boolean,
    said = input.text?.trim() ?? "",
  ) => store.addVerdict({ kind, subject, accepted, by: owner ? "owner" : "manager", text: said });
  /** The owner's words in the manager's chat and those of the goal's sessions. */
  const chatsOf = (goalId: string) => [
    ...new Set([
      ...(owner ? [] : [actor.threadId]),
      ...store.listTasks(goalId).flatMap((t) => t.threadId ?? []),
    ]),
  ];
  /** Also the chats that passed something on to this one, and the owner's words on the board. */
  const saidAnywhere = (goalId: string, since: number) =>
    attempt(() => {
      const chats = chatsOf(goalId);
      const senders = owner ? [] : (goals.sendersTo?.(actor.threadId, since) ?? []);
      const more = senders.filter((id) => !chats.includes(id));
      // Apart, so that many other chats can't crowd out these ones.
      return goalRules.mergeSaid(
        goals.said(chats),
        more.length > 0 ? goals.said(more, since) : [],
        goalRules.boardWords(store, goalId),
      );
    });
  /** Only the owner releases what they still have to decide. */
  const undecided = (goalId: string, of?: string) => {
    const holds = owner ? [] : goalRules.openHolds(store, goalId, of);
    return holds.length === 0
      ? Effect.void
      : refuse(
          `The owner still decides ${holds.map((i) => `${i.id}: ${goalRules.partsText(i)}`).join("; ")}. Answer those first with their exact words.`,
        );
  };
  /** Quotes in the manager's text that code finds in the owner's messages, or doesn't. */
  const quotes = (goalId: string) =>
    attempt(() => {
      const now = Date.now();
      const { found, missed } = goalRules.ownerQuotes(
        goals.said(chatsOf(goalId)),
        input.text ?? "",
        now,
      );
      // The board already acted on what the owner wrote there, so that isn't taken in again.
      const board = goalRules.boardWords(store, goalId);
      const unheard = missed.filter(
        (q) => goalRules.ownerQuotes(board, `“${q}”`, now).found.length === 0,
      );
      return { found, missed: unheard };
    });
  const unknown = (missed: readonly string[]) =>
    !owner && missed.length > 0 && /\bowner\b/i.test(input.text ?? "")
      ? `Code finds no message where the owner said ${missed.map((q) => `“${cut(q, 80)}”`).join(", ")}, so the session gets it as your words.`
      : null;
  let touched = target;
  let taskId = task?.id ?? null;
  let note: string | null = null;
  switch (input.action) {
    case "manager": {
      if (!owner || !input.sessionId) return yield* refuse("Choose a session.");
      store.setMeta("manager", input.sessionId);
      break;
    }
    case "seen": {
      if (!owner || !target) return yield* refuse("Choose a goal.");
      if (!target.seen) verdict("goal", target.id, true);
      store.updateGoal(target.id, { seen: true });
      return { goalId: target.id, taskId, note };
    }
    case "save_goal": {
      if (!target && (!input.title?.trim() || !input.result?.trim()))
        return yield* refuse("A goal needs a title and a result.");
      if ((input.outcome !== undefined || input.handoff !== undefined) && !manages)
        return yield* refuse("Only the manager or owner can route the final handoff.");
      if (input.managerNote !== undefined && !manages)
        return yield* refuse("Only the manager or owner can edit the private manager note.");
      if (
        input.outcome !== undefined &&
        (!target ||
          !["review", "done"].includes(target.status) ||
          !input.outcome.trim() ||
          input.outcome.trim() === target.result.trim())
      )
        return yield* refuse("Give the actual result for a reviewed or finished goal.");
      if (input.handoff && target?.status === "done")
        return yield* refuse("The handoff is closed.");
      const own = target ? [target.id, ...store.listTasks(target.id).map((t) => t.id)] : [];
      if (input.after?.some((ref) => !store.getGoal(ref)))
        return yield* refuse("A goal can only wait for other goals.");
      if (
        input.after?.some((ref) => own.includes(ref)) ||
        waitsOn(store, input.after ?? [], new Set(own))
      )
        return yield* refuse("These goals would wait for each other.");
      const sessionId = input.sessionId && (yield* goals.findSession(input.sessionId));
      if (input.requirements && !input.platforms)
        return yield* refuse("Requirements only says which lines platforms are for.");
      const listed = input.doneWhen
        ? yield* attempt(() =>
            editRequirements(
              target ?? { doneWhen: [] },
              target ? store.listProofs(target.id) : [],
              input.doneWhen!,
            ),
          )
        : null;
      const edited = input.platforms
        ? yield* attempt(() => ({
            doneWhen: setPlatforms(
              listed?.doneWhen ?? target?.doneWhen ?? [],
              input.platforms!,
              input.requirements,
            ),
            note: listed?.note ?? null,
          }))
        : listed;
      const edits =
        target && target.approval !== null ? agreedEdits(target, input, edited?.doneWhen) : [];
      const files = yield* attempt(() => goalRules.keepFiles(input.agreed ?? []));
      let words = owner ? "Edited on the board" : "";
      const plans = target ? goalRules.fileEdits(store, target.id, files) : [];
      const had = target ? (store.listAgreed(target.id).at(-1)?.files ?? []) : [];
      const added = files.some((f) => !had.some((k) => k.path === f.path));
      if (
        target &&
        target.approval !== null &&
        !owner &&
        (edits.length > 0 || plans.length > 0 || added)
      ) {
        // Boundaries often quote the owner themselves, which is as good.
        const quoted = [input.text, input.result, input.boundaries, ...(input.doneWhen ?? [])];
        const found = goalRules.quotedFrom(
          yield* saidAnywhere(target.id, target.createdAt),
          quoted.filter(Boolean).join("\n"),
          target.createdAt,
        );
        const own = [
          ...edits.flatMap(([name, before, after]) =>
            goalRules.coversEdit(found, before, after) ? [] : [name],
          ),
          ...plans.flatMap(({ name, before, after }) =>
            goalRules.coversSection(found, name, before, after) ? [] : [name],
          ),
          ...(added && !goalRules.agrees(found) ? ["a plan the board doesn't keep yet"] : []),
        ];
        if (own.length > 0)
          return yield* refuse(
            `Nothing was saved. The owner agreed ${own.join(", ")}, so this takes their exact words on it, quoted in text. Code finds none that you quote. If they didn't say it, ask them. New doneWhen lines, briefs and tasks need no words.`,
          );
        words = found.map((f) => f.words).join(" ");
      }
      note = edited?.note ?? null;
      const saved = target ?? store.createGoal({ title: input.title!, result: input.result! });
      if (!target && sessionId)
        store.createTask(saved.id, { title: input.title!.trim(), threadId: sessionId });
      if (input.handoff !== undefined) {
        store.setMeta("handoff:" + saved.id, input.handoff ? "yes" : "");
        store.setMeta("outcome-notified:" + saved.id, "");
      }
      store.updateGoal(saved.id, {
        summary: input.outcome?.trim(),
        title: input.title?.trim() || undefined,
        result: input.result?.trim() || undefined,
        boundaries: input.boundaries,
        approach: input.approach,
        managerNote: input.managerNote,
        check: input.check,
        after: input.after,
        place: input.place,
        rank: input.rank,
        doneWhen: edited?.doneWhen,
      } as Parameters<GoalStore["updateGoal"]>[1]);
      touched = store.getGoal(saved.id);
      if (target && touched) noteReworded(store, target, touched);
      if (edits.length > 0 || plans.length > 0 || added)
        // Before the approval, this is what the owner will approve.
        if (target?.approval)
          goalRules.agree(store, { goalId: saved.id, words, parts: null, files });
        else
          store.addAgreed({ goalId: saved.id, words: "Before the approval", parts: null, files });
      const reads = (g: Goal) => JSON.stringify([g.result, g.boundaries, requirementLines(g)]);
      if (target && touched && reads(target) !== reads(touched)) engine.announce(touched);
      break;
    }
    case "save_task": {
      if (!target) return yield* refuse("Choose a goal.");
      if (target.status === "done")
        return yield* refuse(
          "That goal is done. Use redo with what should change, or another goal.",
        );
      if (!task && !input.title?.trim()) return yield* refuse("A task needs a title.");
      const phase =
        input.phase === undefined ? undefined : cut(input.phase.replace(/\s+/g, " ").trim(), 40);
      // A heading alone starts, reopens and announces nothing, so any task can get one.
      const { action: _, goalId: _goal, taskId: _task, phase: _phase, ...rest } = input;
      if (task && phase !== undefined && Object.values(rest).every((v) => v === undefined)) {
        store.setPhase(task.id, phase || null);
        taskId = task.id;
        break;
      }
      if (
        task &&
        task.status !== "waiting" &&
        (FINISHED.has(task.status) ||
          Object.entries(input).some(([k, v]) => v !== undefined && !RUNNING_FIELDS.has(k)))
      )
        return yield* refuse(
          "It already started, so only its brief, judge and hardware can change. Use redo with a note, or remove it.",
        );
      if (
        task?.status === "stuck" &&
        [input.devices, input.shared, input.allDevices, input.maxDevices, input.heavy].some(
          (value) => value !== undefined,
        )
      )
        return yield* refuse(
          "This task is stuck and holds no hardware. Resolve the failure, then use redo with a note before changing its hardware.",
        );
      const missing = input.after?.find((ref) => !store.getTask(ref) && !store.getGoal(ref));
      if (missing) return yield* refuse(`No task or goal ${missing}.`);
      if (input.after?.some((ref) => ref === target.id || ref === task?.id))
        return yield* refuse("A task cannot wait for itself or its own goal.");
      if (
        input.after &&
        waitsOn(store, input.after, new Set([target.id, ...(task ? [task.id] : [])]))
      )
        return yield* refuse("These tasks would wait for each other.");
      if (!!input.provider !== !!input.model)
        return yield* refuse("Give the model and provider together.");
      const sessionId = input.sessionId && (yield* goals.findSession(input.sessionId));
      if ((sessionId || task?.threadId) && input.provider)
        note =
          "This existing session keeps its current provider and model. Change its selection in the session.";
      const under = input.under && (yield* goals.findSession(input.under));
      const devices = input.devices && [...new Set(input.devices)];
      const plan = {
        devices: devices ?? task?.devices ?? null,
        allDevices: input.allDevices ?? task?.allDevices ?? false,
        shared: input.shared ?? task?.shared ?? false,
      };
      const maxDevices = input.maxDevices ?? task?.maxDevices ?? 1;
      if (!Number.isSafeInteger(maxDevices) || maxDevices < 1)
        return yield* refuse("maxDevices must be a positive integer.");
      if (
        (plan.allDevices && input.maxDevices !== undefined) ||
        (maxDevices > 1 &&
          (plan.allDevices ||
            plan.shared ||
            (input.batchGrant === undefined ? task?.progress.batch : input.batchGrant)))
      )
        return yield* refuse(
          "maxDevices requires exclusive devices without allDevices or batchGrant. Reset maxDevices to 1 before switching modes.",
        );
      if (maxDevices > 1 && input.maxDevices !== undefined && !plan.devices?.length)
        return yield* refuse("Name the devices for maxDevices too.");
      const memory =
        input.minFreeGiB === undefined
          ? task?.status === "waiting"
            ? task.progress.minFreeGiB
            : null
          : input.minFreeGiB;
      if (
        memory != null &&
        (memory <= 0 ||
          !Number.isFinite(memory) ||
          plan.devices?.length !== 1 ||
          plan.devices[0] === "colab" ||
          plan.shared)
      )
        return yield* refuse(
          "A memory floor needs a positive GiB value and one exclusive host device.",
        );
      if (input.projectCleanup !== undefined && task && task.kind !== "work")
        return yield* refuse(
          "Assign project cleanup to production. The independent check is read-only.",
        );
      if (
        input.qualification &&
        (task?.kind === "check" ||
          goalRules.needsReview({
            kind: "work",
            title: input.title?.trim() || task!.title,
            judge: null,
          }) === "publishes")
      )
        return yield* refuse(
          "A qualification is work that tests a release. The independent check and the release itself can't be one.",
        );
      if (input.resetScore && !input.judge)
        return yield* refuse("A new score series needs a judge.");
      // With devices: [] the finished batch goes back and the new grant comes in one step.
      const batch = task?.progress.batch;
      if (input.batchGrant && batch?.request && task!.devices?.length && devices?.length !== 0)
        return yield* refuse(
          `“${batch.request.label}” still ${task!.has.length > 0 ? `has the ${deviceList(task!.has, "and")}` : `waits for the ${deviceList(task!.devices, "or")}`}. Once its results are verified${task!.has.includes("colab") ? " and its notebook is recorded closed" : ""}, send this again with devices: [] to end that batch and give the new grant at once, or let its session drop it first.`,
        );
      if (input.batchGrant && (plan.shared || plan.allDevices || task?.kind === "check"))
        return yield* refuse(
          `Repeat batches are for exclusive work, and this ${task?.kind === "check" ? "is a check" : plan.shared ? "shares its device (shared: false ends that)" : "needs all its devices at once (allDevices: false ends that)"}.`,
        );
      const grant = input.batchGrant ? yield* attempt(() => grantFor(input.batchGrant!)) : null;
      if (input.batchGrant?.validMinutes !== undefined)
        note =
          "validMinutes is ignored: this grant lasts until the task ends or pauses, or you send batchGrant: null.";
      if ((plan.allDevices || plan.shared) && !plan.devices?.length)
        return yield* refuse("Name the devices too.");
      if (plan.shared && plan.devices?.includes("colab"))
        return yield* refuse(
          "Colab requires an exclusive reservation. Remove shared or choose other devices.",
        );
      // Each sharer adds its jobs to the owner's queue, so a device has one at most.
      if (plan.shared && (input.shared || input.devices))
        for (const { device, other } of sharersOf(
          store,
          task,
          target.id,
          input.after ?? task?.after ?? [],
          plan.devices!,
        ))
          return yield* refuse(
            `“${other.title}” (${other.id}) already shares the ${deviceName(device)}, and a device takes one sharer. Let this wait for it with after, give it another device, or take shared off that one first.`,
          );
      // It would hold its own devices while waiting for more, and so could two tasks for each other.
      if (
        task &&
        STARTED.has(task.status) &&
        task.has.length > 0 &&
        plan.allDevices &&
        !plan.shared
      )
        for (const { device, owner } of takenFrom(store, task, plan.devices!))
          return yield* refuse(
            `It already has the ${deviceList(task.has, "and")}, and the ${deviceName(device)} belongs to “${owner.title}” (${owner.id}). Free that first, or plan the rest as its own task.`,
          );
      const asked = input.itemId ? store.getItem(input.itemId) : null;
      if (
        input.itemId &&
        ((asked?.kind !== "question" && asked?.kind !== "leftover") || asked.status !== "open")
      )
        return yield* refuse("That question or loose end is not open.");
      if (asked?.parts)
        return yield* refuse(
          "Only the owner settles that one. Plan the work without itemId, and pass on their exact words with answer.",
        );
      if (asked?.kind === "question") {
        const asking = asked.taskId ? store.getTask(asked.taskId) : null;
        const session = sessionId || task?.threadId;
        if (asking?.id === task?.id || (session && session === asking?.threadId))
          return yield* refuse("The session that asked is waiting for this. Answer it instead.");
        const blocked = new Set([asked.goalId, ...(asked.taskId ? [asked.taskId] : [])]);
        const refs = [...(input.after ?? task?.after ?? []), ...target.after];
        if (refs.some((ref) => blocked.has(ref)) || waitsOn(store, refs, blocked))
          return yield* refuse("This work waits for the task that asked.");
      }
      // Work goes on after what was to be the last, so the owner is asked about that one now.
      if (!task) openGates(store, target.id);
      const saved = task ?? store.createTask(target.id, { title: input.title!.trim() });
      store.updateTask(saved.id, {
        title: input.title?.trim() || undefined,
        phase: phase === undefined ? undefined : phase || null,
        brief: input.brief,
        // A restart sends both. The brief is the newer word.
        note:
          task?.note && input.brief !== undefined && !task.note.startsWith(OLD_NOTE)
            ? `${OLD_NOTE}${task.note}`
            : undefined,
        threadId: sessionId || undefined,
        temporary: sessionId ? false : task ? undefined : true,
        under: under || undefined,
        context: input.context,
        after: input.after,
        ownerGate: input.ownerGate,
        devices,
        allDevices: input.allDevices,
        maxDevices: input.maxDevices,
        shared: input.shared,
        heavy: input.heavy,
        // The next batch can be asked for at once, as after `gpu drop`.
        ...(input.batchGrant && batch?.request && devices?.length === 0
          ? { has: [], told: [] }
          : {}),
        judge: input.judge,
        model:
          sessionId || (task?.threadId && input.provider)
            ? null
            : input.provider
              ? { instanceId: input.provider, model: input.model! }
              : undefined,
      } as Parameters<GoalStore["updateTask"]>[1]);
      taskId = saved.id;
      const updated = store.getTask(taskId)!;
      const reset =
        input.resetScore ||
        (task?.judge &&
          input.judge &&
          (task.judge.measure !== input.judge.measure || task.judge.lower !== input.judge.lower));
      if (
        input.projectCleanup !== undefined ||
        input.qualification !== undefined ||
        input.minFreeGiB !== undefined ||
        input.batchGrant !== undefined ||
        reset ||
        (task?.progress.batch &&
          (input.devices || input.sessionId || input.shared || input.allDevices))
      ) {
        store.setProgress(taskId, {
          ...(input.projectCleanup !== undefined ? { projectCleanup: input.projectCleanup } : {}),
          ...(input.qualification !== undefined ? { qualification: input.qualification } : {}),
          ...(input.minFreeGiB !== undefined ? { minFreeGiB: input.minFreeGiB } : {}),
          ...(reset
            ? { scoreFrom: updated.progress.rounds.length, read: 0, final: null, reviewAt: 0 }
            : {}),
          ...(input.batchGrant !== undefined || input.sessionId || input.shared || input.allDevices
            ? { batch: grant }
            : input.devices && updated.progress.batch
              ? { batch: { ...updated.progress.batch, request: null } }
              : {}),
        });
      }
      if (
        task &&
        (input.batchGrant !== undefined ||
          (input.projectCleanup !== undefined &&
            input.projectCleanup !== task.progress.projectCleanup) ||
          (input.qualification !== undefined &&
            input.qualification !== (task.progress.qualification ?? false)) ||
          input.resetScore ||
          (input.brief !== undefined && input.brief !== task.brief) ||
          (input.judge && JSON.stringify(input.judge) !== JSON.stringify(task.judge)))
      )
        engine.announcePart(store.getTask(saved.id)!);
      // A new time limit is a new chance to notice it.
      if (task && input.judge && input.judge.hours !== task.judge?.hours)
        store.setProgress(saved.id, { over: false });
      // The reply says who has it, so nobody is woken when its session stops for that.
      if (input.devices && waitsBehind(store, store.getTask(saved.id)!).length > 0)
        expectPause(store, saved.id);
      if (asked?.kind === "question") store.setFix(asked.id, saved.id);
      else if (asked) {
        store.setFix(asked.id, saved.id);
        if (STARTED.has(saved.status)) engine.announcePart(store.getTask(saved.id)!);
      }
      if (target.status === "review") store.updateGoal(target.id, { status: "active" });
      break;
    }
    case "approve": {
      if (!target) return yield* refuse("Choose a goal.");
      if (target.status !== "draft" && !(target.status === "paused" && target.approval === null))
        return yield* refuse("It is already approved.");
      if (!owner && target.doneWhen.length === 0)
        return yield* refuse("Add doneWhen first, so everyone agrees on what finished means.");
      if (!owner && !input.text?.trim())
        return yield* refuse("Quote the owner's go-ahead in text. Don't approve without one.");
      approveGoal(
        store,
        target,
        owner ? "Approved on the board" : `“${input.text!.trim()}”`,
        owner ? "board" : "manager",
      );
      if (!owner && !store.listAgreed(target.id).at(-1)?.files.length)
        note = "If the owner agreed a plan in a file, keep it with save_goal and `agreed`.";
      break;
    }
    case "pause":
    case "resume": {
      if (task) {
        const pause = input.action === "pause";
        if (FINISHED.has(task.status) || task.status === "gate")
          return yield* refuse("It has finished already.");
        if (pause === (task.pause !== null))
          return yield* refuse(pause ? "It is already paused." : "It isn't paused.");
        const end = pause ? input.until?.trim() : "";
        const until = end ? yield* attempt(() => engine.pauseEnd(task, end)) : null;
        const words = input.text?.trim() ?? "";
        const quoted = owner ? null : yield* quotes(task.goalId);
        // Only words that say so: "keep it paused until tomorrow" is no go.
        const last = quoted?.found
          .map((q) => ({ ...q, words: goalRules.wholeWords(q) }))
          .filter(({ words }) =>
            goalRules
              .hear(words, pause ? () => true : goalRules.isNamed([task.title]))
              .some(
                (h) =>
                  h.kind === (pause ? "pause" : "go") &&
                  (pause ||
                    goalRules.resumes(h.words, goalRules.sameThing(task.title, h.words) > 0)),
              ),
          )
          .toSorted((a, b) => Date.parse(a.message.at) - Date.parse(b.message.at))
          .at(-1);
        const at = last ? Date.parse(last.message.at) : 0;
        if (!owner && !pause && task.pause!.by === "owner" && at <= task.pause!.at)
          return yield* refuse(
            `The owner paused it: ${goalRules.wordText(task.pause!)}. Only a newer go of theirs lifts that. Quote it in text.`,
          );
        const word: OwnerWord = last
          ? {
              ...{ kind: pause ? "pause" : "go", words: cut(last.words, 300), at, by: "owner" },
              ...{ thread: last.message.thread ?? null, link: last.message.link ?? null },
            }
          : {
              kind: pause ? "pause" : "go",
              words: words || (pause ? "Paused on the board" : "Continued on the board"),
              ...{ at: Date.now(), by: owner ? "owner" : "manager", thread: null, link: null },
            };
        yield* goals.together(
          pause
            ? engine.pauseTask(
                task.id,
                until ? { ...word, until } : word,
                input.letFinish !== true,
                owner ? null : actor.threadId,
              )
            : Effect.sync(() => engine.continueTask(task.id, word)),
        );
        note = quoted && unknown(quoted.missed);
        break;
      }
      if (!target) return yield* refuse("Choose a goal.");
      const pause = input.action === "pause";
      if (pause && input.until?.trim())
        return yield* refuse("until works on one task's pause. Give its taskId.");
      if (pause ? !["active", "draft"].includes(target.status) : target.status !== "paused")
        return yield* refuse(`This goal is ${target.status}, so it can't ${input.action}.`);
      // A draft put aside still needs the owner's approval afterwards.
      const back = target.approval === null ? "draft" : "active";
      if (!pause) {
        store.updateGoal(target.id, { status: back });
        break;
      }
      const running = yield* goals.together(
        engine.pause(target, input.letFinish === true, owner ? null : actor.threadId),
      );
      if (running.length > 0)
        note = `${running.join(", ")} still ${running.length > 1 ? "finish their turns" : "finishes its turn"}.`;
      break;
    }
    case "hold":
    case "release": {
      if (input.action === "hold" && input.itemId) {
        const item = store.getItem(input.itemId);
        if (!item || (target && item.goalId !== target.id)) return yield* refuse("No such item.");
        if (!input.holdScope) return yield* refuse("Say holdScope: task or goal.");
        yield* attempt(() => goalRules.scopeHold(store, item, input.holdScope!));
        touched = store.getGoal(item.goalId);
        note =
          input.holdScope === "task"
            ? `${item.id} keeps back only its task and what follows it. Publishing, acceptance and finishing still wait for the owner.`
            : `${item.id} keeps the whole goal back again.`;
        break;
      }
      if (!task) return yield* refuse("Choose a task. To stop a whole goal, pause it.");
      if (task.status !== "waiting")
        return yield* refuse("It already started. Use pause with taskId and until.");
      const reason = input.text?.trim();
      if (input.action === "hold" && !reason) return yield* refuse("Give the reason in text.");
      const until = input.until?.trim() || (owner ? "owner" : "");
      if (input.action === "hold" && !until)
        return yield* refuse(
          "Say in until what ends it: a task, goal or item id, job:<id> of a gpu submit job, or owner. You are woken once when that happens.",
        );
      const hold =
        input.action === "hold" ? yield* attempt(() => engine.holdEnd(task, until)) : null;
      store.updateTask(task.id, { held: hold ? reason! : null, wait: null });
      store.setProgress(task.id, { hold });
      break;
    }
    // Lets a finished task that waits for the owner's look continue.
    case "accept": {
      if (task?.status !== "gate") return yield* refuse("That task is not waiting for an OK.");
      if (!owner && !input.text?.trim()) return yield* refuse("Quote the owner's OK in text.");
      yield* undecided(task.goalId, task.id);
      // With the last work approved, so is the goal.
      if (lastAccepted(store, target!, task)) yield* undecided(target!.id);
      const quoted = owner ? null : yield* quotes(task.goalId);
      yield* goals.together(
        engine.accept(
          task,
          input.text?.trim() ?? "",
          owner ? "owner" : "manager",
          owner ||
            !!quoted?.found.some((q) =>
              goalRules.approvesWork(goalRules.wholeWords(q), task.title),
            ),
        ),
      );
      break;
    }
    case "finish": {
      if (!target) return yield* refuse("Choose a goal.");
      if (target.status === "done") break;
      if (target.status === "draft" && !owner) return yield* refuse("It hasn't started yet.");
      if (!owner && !input.text?.trim()) return yield* refuse("Quote the owner's OK in text.");
      yield* undecided(target.id);
      if (target.status === "review") verdict("goal", target.id, true);
      const quoted = owner ? null : yield* quotes(target.id);
      yield* goals.together(
        engine.approve(
          target,
          owner ||
            !!quoted?.found.some((q) =>
              goalRules.approvesWork(goalRules.wholeWords(q), target.title),
            ),
        ),
      );
      break;
    }
    case "redo": {
      const note = input.text?.trim();
      if (!target || !note) return yield* refuse("Say what should change.");
      const again = task ?? lastWorkTask(store, target.id);
      if (!again) return yield* refuse("Nothing has run yet. Edit the goal instead.");
      if (again.status === "working" || again.status === "preparing")
        return yield* refuse("It is still working. Message its session instead.");
      if (again.status === "gate") verdict("task", again.id, false);
      else if (target.status === "review" || target.status === "done")
        verdict("goal", target.id, false);
      const quoted = owner ? null : yield* quotes(target.id);
      reopenTask(
        store,
        again,
        [
          owner ? `The owner, on the board at ${goalRules.stamp(Date.now())}: ${note}` : note,
          ...goalRules.ownerMark(quoted?.found ?? []),
        ].join("\n\n"),
      );
      if (owner) store.updateTask(again.id, { pause: null });
      if (input.attachments && input.attachments.length > 0)
        store.setMeta(`redo-attachments:${again.id}`, JSON.stringify(input.attachments));
      store.updateGoal(target.id, {
        status: "active",
        checkFailures: 0,
        finishedAt: null,
        seen: true,
      });
      break;
    }
    case "withdraw": {
      const from = addressed?.taskId && store.getTask(addressed.taskId);
      if (!addressed || !from || (task && task.id !== from.id))
        return yield* refuse("Name the proposal by itemId.");
      note = yield* engine.withdraw(from, addressed.id, input.text ?? "");
      break;
    }
    case "answer": {
      if (!input.itemId) return yield* refuse("Choose what to answer.");
      const item = addressed;
      if (!item) return yield* refuse("No such item.");
      touched = store.getGoal(item.goalId);
      if (item.kind === "leftover") {
        if (item.status === "closed") return yield* refuse("That loose end is already settled.");
        // Words meant for the owner are no reason to drop it, and would never reach them.
        if (input.askOwner || input.decision || input.covers || input.picture || input.caption)
          return yield* refuse(
            `Nothing was changed, and the owner was not asked: askOwner is for a session's open question, and ${item.id} is a loose end. Have a task's session ask it with goal_report "question", then pass that on with askOwner. To settle the loose end itself, give only the taskId that takes it on, or only the reason to drop it in text.`,
          );
        const reason = input.text?.trim();
        if (task && FINISHED.has(task.status))
          return yield* refuse("That task is finished, so it can't take this on.");
        if (!task && !reason)
          return yield* refuse(
            "Give the taskId that has it now, or the reason to drop it in text.",
          );
        if (task) {
          if (task.kind !== "work" || task.status === "gate")
            return yield* refuse("Choose an unfinished work task.");
          store.setFix(item.id, task.id);
          if (STARTED.has(task.status)) engine.announcePart(task);
        } else store.closeItem(item.id, `Dropped: ${reason}`);
        break;
      }
      const reply = input.text?.trim() ?? "";
      if (
        input.shownParts &&
        item.status === "open" &&
        JSON.stringify(input.shownParts) !== JSON.stringify(item.parts ?? [])
      )
        return yield* refuse(
          "This question changed since you opened it, so nothing was saved. Look at it again.",
        );
      if (input.askOwner) {
        note = yield* attempt(() => askOwner(store, item, reply, input));
        break;
      }
      if (touched?.status === "paused")
        note = "Its goal is paused, so its session gets this when it goes on.";
      if (item.parts !== null && !owner) {
        // They may have answered in a chat that passed it on, such as the one that watches the board.
        const found = yield* saidAnywhere(item.goalId, item.createdAt);
        const asker = (item.taskId ? store.getTask(item.taskId)?.threadId : null) ?? null;
        const soleHold = item.taskId
          ? goalRules.openHolds(store, item.goalId, item.taskId).length === 1
          : goalRules.openHolds(store, item.goalId).length === 1;
        const decision = yield* attempt(
          () =>
            goalRules.answerTo(found, reply, item, { threadId: asker, soleHold }) ??
            goalRules.listedYes(found, reply, item, goalRules.askedOwner(store)),
        );
        if (!decision)
          return yield* refuse(
            `Only the owner decides this, on the board or in chat. Code finds no message of theirs since ${item.id} was asked that you quote and that decides ${goalRules.partsText(item)}. One reply such as “proceed with recommendations” or “2. allow” counts when your message right before it lists each question as its own point, with its id and “Recommend Yes”.`,
          );
        yield* engine.answer(item.id, decision.words, undefined, "manager", decision.parts);
        break;
      }
      const by = owner ? "owner" : "manager";
      const quoted = owner ? null : yield* quotes(item.goalId);
      if (goalRules.asksToGoOn(item) && !owner) {
        const last = quoted!.found
          .filter((q) => Date.parse(q.message.at) > item.createdAt)
          .toSorted((a, b) => Date.parse(a.message.at) - Date.parse(b.message.at))
          .at(-1);
        if (!last)
          return yield* refuse(
            `Only the owner decides this, and code finds no message of theirs since ${item.id} was asked that you quote.`,
          );
        yield* engine.answer(item.id, goalRules.wholeWords(last), undefined, "owner", undefined, {
          at: Date.parse(last.message.at),
          ...{ thread: last.message.thread ?? null, link: last.message.link ?? null },
        });
        break;
      }
      if (item.kind !== "look") {
        if (item.kind === "review")
          note = keptFrom(item.taskId ? store.getTask(item.taskId) : null, item) ?? note;
        const decided = owner && item.parts !== null && input.allParts ? item.parts : undefined;
        yield* engine.answer(item.id, reply, undefined, by, decided, undefined, input.attachments);
        // The owner's words also lift the pause or the step that they are about.
        const asker = (item.taskId ? store.getTask(item.taskId)?.threadId : null) ?? null;
        if (asker && quoted?.found.length) yield* engine.passedOn(asker, quoted.found);
        note ??= quoted && unknown(quoted.missed);
        break;
      }
      // The manager may pass on words that are neither a yes nor a no.
      if (!owner && !reply && input.accepted === undefined)
        return yield* refuse("Say what the owner said in text, or accepted: true or false.");
      const accepted = input.accepted ?? (owner ? !reply : undefined);
      yield* engine.answer(
        item.id,
        accepted === false ? `Not yet. ${reply}`.trim() : reply,
        accepted,
        by,
        undefined,
        undefined,
        input.attachments,
      );
      note ??= quoted && unknown(quoted.missed);
      if (owner) verdict("look", `${item.taskId ?? item.goalId}:${item.about ?? ""}`, accepted!);
      break;
    }
    case "dismiss": {
      if (!owner) return yield* refuse("Only the owner can dismiss a check.");
      if (!input.itemId) return yield* refuse("Choose what to dismiss.");
      const item = store.getItem(input.itemId);
      if (!item) return yield* refuse("No such item.");
      touched = store.getGoal(item.goalId);
      if (item.status === "closed") break;
      if (item.kind === "question") {
        if (item.parts !== null)
          return yield* refuse(
            "That decision holds agreed parts. Answer it or keep as agreed instead.",
          );
        if (goalRules.asksToGoOn(item))
          return yield* refuse("That question controls a pause. Answer yes or no instead.");
      } else if (item.kind !== "look" && item.kind !== "review") {
        return yield* refuse(`Can't dismiss a ${item.kind} item.`);
      }
      store.closeItem(item.id, "Dismissed by owner");
      break;
    }
    case "remove": {
      if (task) {
        if (task.startedAt === null) store.deleteTask(task.id);
        else store.updateTask(task.id, { status: "cancelled", wait: null });
        break;
      }
      if (!target) return yield* refuse("Choose a goal or task.");
      yield* undecided(target.id);
      const running = openTasks(store.view(target)).some((t) => t.status === "working");
      if (running && !owner) return yield* refuse("Sessions are working on it. Pause it first.");
      if (!owner && looseEnds(store.view(target)).length > 0)
        return yield* refuse("Settle its loose ends first; they would be lost with it.");
      yield* engine.finish(target, true, true);
      store.deleteGoal(target.id);
      touched = null;
      break;
    }
  }
  // Any choice the owner makes on the board can be the word a hold waits for.
  if (owner && touched && ["approve", "resume", "accept", "redo", "answer"].includes(input.action))
    engine.ownerSpoke(touched);
  yield* kick;
  return { goalId: touched?.id ?? null, taskId, note };
});

type Change = {
  readonly goalId: string | null;
  readonly taskId: string | null;
  /** What the change left behind that whoever made it should know. */
  readonly note?: string | null;
};
const decodeChange = Schema.decodeUnknownEffect(GoalActionInput, { onExcessProperty: "error" });

/** Saves several changes at once. `#1` in a later one stands for what the first one made. */
export const goalBatch = Effect.fn("foreman.goalBatch")(function* (
  goals: Goals,
  changes: ReadonlyArray<Readonly<Record<string, unknown>>>,
  actor: GoalActor,
) {
  if (changes.length === 0) return yield* refuse("Give the changes to save.");
  const made: Change[] = [];
  // This already runs together, and asking for that again would wait for ever.
  const each: Goals = { ...goals, kick: Effect.void, together: (more) => more };
  const saveAll = Effect.gen(function* () {
    for (const [index, change] of changes.entries()) {
      const saved = yield* Effect.gen(function* () {
        const real = (value: unknown, goal: boolean): unknown => {
          const nth = typeof value === "string" ? /^#(\d+)$/.exec(value) : null;
          if (!nth) return value;
          const earlier = made[Number(nth[1]) - 1];
          return (goal ? earlier?.goalId : (earlier?.taskId ?? earlier?.goalId)) ?? value;
        };
        const input = yield* decodeChange({
          ...change,
          ...(change.goalId === undefined ? {} : { goalId: real(change.goalId, true) }),
          ...(change.taskId === undefined ? {} : { taskId: real(change.taskId, false) }),
          ...(change.until === undefined ? {} : { until: real(change.until, false) }),
          ...(Array.isArray(change.after)
            ? { after: change.after.map((ref) => real(ref, false)) }
            : {}),
        });
        return yield* goalAction(each, input, actor);
      }).pipe(
        Effect.mapError((error) => {
          const before = index === 0 ? "nothing was saved" : `1 to ${index} were saved`;
          return new Error(`Change ${index + 1} failed, ${before}: ${String(error.message)}`);
        }),
      );
      made.push(saved);
    }
  });
  yield* goals.together(saveAll).pipe(Effect.ensuring(goals.kick));
  return made;
});

type Names = ReadonlyMap<string, string>;
const cut = (value: string, length: number) =>
  value.length > length ? `${value.slice(0, length).trimEnd()}…` : value;

function taskLine(task: GoalTask, names: Names, withId = false): string {
  const name = task.threadId && names.get(task.threadId);
  const repeated = name && [...names.values()].filter((n) => n === name).length > 1;
  const id = task.threadId && (withId || !name || repeated) ? task.threadId : null;
  const session = task.threadId
    ? [name && `“${name}”`, id && (name ? `(${id})` : id)].filter(Boolean).join(" ")
    : "a new temporary session";
  const hardware =
    FINISHED.has(task.status) || task.status === "stuck"
      ? []
      : [
          ...(task.has.length > 0
            ? [`${STARTED.has(task.status) ? "has" : "next on"} the ${deviceList(task.has, "and")}`]
            : []),
          ...(task.devices === null
            ? []
            : [`${task.shared ? "shares" : "devices"} ${wants(task) || "none"}`]),
          ...(task.heavy ? ["heavy"] : []),
        ];
  const facts = [
    ...hardware,
    ...(task.progress.projectCleanup ? ["project cleanup"] : []),
    ...(task.progress.qualification ? ["qualification"] : []),
    ...(task.progress.blocked?.length
      ? [`failed ${[...new Set(task.progress.blocked.map((f) => f.item))].join(", ")}`]
      : []),
    ...(task.progress.minFreeGiB ? [`start at ${task.progress.minFreeGiB} GiB free RAM`] : []),
    ...(task.progress.batch && !FINISHED.has(task.status)
      ? [
          `batch grant ${task.progress.batch.devices.join("/")} up to ${task.progress.batch.minutes}m ${batchEnd(task.progress.batch)}${task.progress.batch.unavailable ? " · Colab unavailable" : ""}`,
        ]
      : []),
    ...(task.ownerGate ? ["owner gate"] : []),
    ...(goalRules.standing(task) ? [goalRules.standing(task)!] : []),
    ...(task.progress.due ? ["reviewer says change"] : []),
    ...(task.model ? [`${task.model.instanceId}/${task.model.model}`] : []),
    ...(task.after.length > 0 ? [`after ${task.after.join(", ")}`] : []),
  ];
  const wait = task.pause
    ? `Paused${task.pause.until ? ` until ${task.pause.until}` : ""}: ${goalRules.wordText(task.pause)}`
    : task.held !== null && !STARTED.has(task.status)
      ? `On hold${task.progress.hold ? ` until ${task.progress.hold.until}` : ""}: ${task.held}`
      : task.wait;
  return `${task.id} [${task.status}] ${task.title} @ ${session}${facts.map((f) => ` · ${f}`).join("")}${
    wait ? ` — ${wait}` : ""
  }`;
}

/** The plan in as few words as an agent needs. `full` adds what one goal's sessions are told. */
export function describeGoals(
  views: readonly GoalView[],
  names: Names = new Map(),
  full = false,
  loans: ReturnType<typeof loansOf> = {},
  forManager = false,
): string {
  if (views.length === 0) return "No goals yet.";
  const doneLimit = full ? 5 : 3;
  return views
    .map((view) => {
      const met = view.doneWhen.filter((c) => c.met).length;
      const partly = view.doneWhen.filter(
        (c) => !c.met && platformStates(view, c).some((s) => s.state === "met"),
      ).length;
      const proofs = latestProofs(view);
      const head = `${view.id} [${view.status}] ${view.title}`;
      if (!full && view.status === "done") return head;
      const openItems = view.items.filter((i) => i.status === "open" && i.kind !== "extra");
      const visibleTasks = view.tasks.filter((t) => t.status !== "cancelled");
      const doneTasks = visibleTasks.filter((t) => t.status === "done");
      const keepDone = new Set(
        doneTasks
          .toSorted((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, doneLimit)
          .map((t) => t.id),
      );
      const shownTasks = visibleTasks.filter(
        (t) => t.status !== "done" || keepDone.has(t.id) || Boolean(loans[t.id]),
      );
      const hiddenDone = visibleTasks.length - shownTasks.length;
      const urgentItems = openItems.filter((i) => i.kind !== "leftover");
      const leftoverItems = openItems.filter((i) => i.kind === "leftover");
      const shownLeftovers =
        !full && leftoverItems.length > 5 ? leftoverItems.slice(-5) : leftoverItems;
      const hiddenLeftovers = leftoverItems.length - shownLeftovers.length;
      const shownItems = [...urgentItems, ...shownLeftovers];
      const lines = [
        `${head}: ${view.result}`,
        ...(view.managerReview
          ? [
              "  Manager handoff pending. Write the actual outcome before asking for an owner decision.",
            ]
          : []),
        ...(view.summary && (view.status === "review" || view.status === "done")
          ? ["  Outcome: " + cut(view.summary, 400)]
          : []),
        ...(full
          ? [
              ...view.doneWhen.flatMap((c) => {
                const matched = proofs.filter((p) => p.criterionId === c.id);
                const shownProofs = c.met && matched.length > 2 ? matched.slice(-2) : matched;
                const omittedProofs = matched.length - shownProofs.length;
                return [
                  `  ${c.met ? "✓" : "·"} ${c.id}: ${c.text}`,
                  ...(c.platforms ? [`      Platforms: ${coverageLine(view, c)}`] : []),
                  ...shownProofs.map(
                    (p) => `      ${p.taskId}${proofPlace(p)}: ${proofLine(p, c.met ? 140 : 180)}`,
                  ),
                  ...(omittedProofs > 0 ? [`      ... +${omittedProofs} earlier proofs`] : []),
                ];
              }),
              ...(unmatched(view).length > 0
                ? [`  ${unmatched(view).length} more proofs match no requirement`]
                : []),
              ...(view.boundaries ? [`  Boundaries: ${view.boundaries}`] : []),
              ...(view.approach ? [`  Approach: ${view.approach}`] : []),
              ...(forManager && view.managerNote
                ? [`  Manager note (private): ${view.managerNote}`]
                : []),
              `  Rank ${view.rank}${view.after.length > 0 ? `, after ${view.after.join(", ")}` : ""}`,
            ]
          : [
              ...(view.doneWhen.length > 0
                ? [
                    `  ${met}/${view.doneWhen.length} done-when met${partly > 0 ? `, ${partly} on some platforms` : ""}`,
                  ]
                : []),
              ...(forManager && view.managerNote
                ? [`  Manager note (private): ${cut(view.managerNote, 200)}`]
                : []),
              ...(view.after.length > 0 ? [`  after ${view.after.join(", ")}`] : []),
            ]),
        ...shownTasks.flatMap((t) => [
          `  ${taskLine(t, names, full)}${
            t.status === "done" && t.summary ? ` — ${cut(t.summary, full ? 240 : 120)}` : ""
          }`,
          ...(loans[t.id]
            ? [
                `    Its ${loans[t.id]!.device} is lent to ${loans[t.id]!.borrower} until the owner answers`,
              ]
            : []),
          ...(full && t.brief && !FINISHED.has(t.status)
            ? [`    Brief: ${cut(t.brief, 600).replaceAll("\n", "\n    ")}`]
            : []),
          ...(FINISHED.has(t.status)
            ? []
            : t.words
                .filter((w) => w.kind === "before" || (full && w.kind === "decision"))
                .map(
                  (w) =>
                    `    ${w.kind === "before" ? "Waits for the owner first" : "The owner"}: ${goalRules.wordText(w)}`,
                )),
          ...(full && !FINISHED.has(t.status) && t.phase ? [`    Phase: ${t.phase}`] : []),
          ...(full && !FINISHED.has(t.status) && t.judge
            ? [`    Judged on: ${goalRules.judgeLine(t.judge)}`]
            : []),
          ...(full && !FINISHED.has(t.status) && t.progress.verdict
            ? [`    Reviewer: ${t.progress.verdict}`]
            : []),
          ...(full && !FINISHED.has(t.status) && t.note ? [`    Change requested: ${t.note}`] : []),
        ]),
        ...(hiddenDone > 0
          ? [
              `  ... +${hiddenDone} earlier done task${hiddenDone === 1 ? "" : "s"}${full ? " (inspect via taskId)" : ""}`,
            ]
          : []),
        ...shownItems.map(
          (i) =>
            `  ${i.id} ${i.kind === "leftover" ? `loose end${i.fixId ? ` (with ${i.fixId})` : ""}` : i.kind}: ${cut(i.text, full ? 300 : 160)}`,
        ),
        ...(hiddenLeftovers > 0
          ? [`  ... +${hiddenLeftovers} earlier loose ends (inspect via goalId)`]
          : []),
      ];
      return lines.join("\n");
    })
    .join("\n\n");
}

/** What an edit saved, without the rest of the goal. */
export function describeChange(store: GoalStore, change: Change, names: Names = new Map()): string {
  const task = change.taskId ? store.getTask(change.taskId) : null;
  const goal = change.goalId ? store.getGoal(change.goalId) : null;
  if (task)
    return `${taskLine(task, names)}${
      task.brief && !FINISHED.has(task.status)
        ? `${task.judge || task.kind === "check" ? "" : "\n  No judge yet: add one with its time limit if it is over an hour of work. Without a limit the reviewer looks at it first."}\n  Brief, ${task.brief.length} characters: ${cut(task.brief.replace(/\s+/g, " "), 80)}`
        : ""
    }${waitsBehind(store, task)
      .map(
        ({ device, owner }) =>
          `\n  Its session waits for the ${deviceName(device)}, which belongs to “${owner.title}” (${owner.id}).`,
      )
      .join("")}`;
  if (!goal) return "Done.";
  return `${goal.id} [${goal.status}] ${goal.title} · rank ${goal.rank} · ${goal.doneWhen.length} done-when${
    goal.boundaries ? " · boundaries set" : ""
  }${goal.managerNote ? " · manager note set" : ""}${goal.after.length > 0 ? ` · after ${goal.after.join(", ")}` : ""}${
    change.note ? `\n  ${change.note}` : ""
  }`;
}

/** Marks the owner's own words in what one session sends another, and lets the board take them over. */
export const passOwnerWords = Effect.fn("foreman.passOwnerWords")(function* (
  goals: Goals | null,
  from: string,
  to: string,
  message: string,
) {
  if (!goals || !/["“]/.test(message)) return { text: message, after: Effect.void };
  const said = yield* Effect.try({ try: () => goals.said([from]), catch: () => null }).pipe(
    Effect.orElseSucceed(() => []),
  );
  const { found } = goalRules.ownerQuotes(said, message, Date.now());
  return {
    text: [message, ...goalRules.ownerMark(found)].join("\n\n"),
    after: found.length > 0 ? goals.together(goals.engine.passedOn(to, found)) : Effect.void,
  };
});

/** One line for the manager's turns; the board itself is read only when needed. */
export function goalsReminder(store: GoalStore | null, threadId: string): string {
  if (!store || store.getMeta("manager") !== threadId) return "";
  const views = store.listGoals({ finished: 0 });
  const count = (status: Goal["status"]) => views.filter((v) => v.status === status).length;
  return `[Goals manager: ${count("draft")} drafts, ${count("active")} running, ${count(
    "review",
  )} in review. Follow the goals-manager skill; read the plan with goals action "board".]`;
}

export class GoalService extends Context.Service<GoalService, Goals>()("t3/foreman/GoalService") {}

/**
 * Whether `scripts/deploy.mjs` waits for the last turns to end, so the board starts nothing. What it
 * has to send stays in its database. A time further ahead than the script writes is a mistake.
 */
export function installing(stateDir: string, now: number): boolean {
  try {
    const left = Number(readFileSync(join(stateDir, "installing"), "utf8")) - now;
    return left > 0 && left <= 60_000;
  } catch {
    return false;
  }
}

export const layer = Layer.effect(
  GoalService,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const store = getGoalStoreForStateDir(config.stateDir);
    const readRules = installedRuleReader(config.stateDir);
    const refreshRules = Effect.suspend(() => {
      const problem = readRules();
      return problem
        ? Effect.logWarning("foreman.goals.ruleUpdateFailed", { problem })
        : Effect.void;
    });
    yield* refreshRules;
    const engine = makeGoalEngine(store, yield* makeRuntime);
    const turn = yield* Semaphore.make(1);
    const scope = yield* Effect.scope;
    const run = turn.withPermits(1)(
      refreshRules.pipe(
        Effect.andThen(() => (installing(config.stateDir, Date.now()) ? Effect.void : engine.tick)),
        Effect.catchCause((cause) => Effect.logWarning("foreman.goals.tickFailed", { cause })),
      ),
    );
    const orchestrator = yield* OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const graph = getNodeGraphStoreForStateDir(config.stateDir);
    let cleaning = false;
    const cleanup = (ids?: readonly string[]) =>
      Effect.suspend(() => {
        if (cleaning) return Effect.void;
        cleaning = true;
        return Effect.gen(function* () {
          const result = yield* runCleanup({
            stateDir: config.stateDir,
            graph,
            orchestrator,
            now: Date.now(),
            ...(ids ? { ids } : {}),
          });
          store.setMeta(CLEANUP_LAST_KEY, JSON.stringify({ at: Date.now(), ...result }));
          yield* Effect.logInfo("foreman.cleanup.completed", result);
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning("foreman.cleanup.failed", { cause })),
          Effect.ensuring(Effect.sync(() => void (cleaning = false))),
        );
      });
    const goals: Goals = {
      store,
      engine,
      kick: run.pipe(Effect.forkIn(scope), Effect.asVoid),
      together: turn.withPermits(1),
      sessionNames: threads.listProjectThreads({ includeSubagents: false }).pipe(
        Effect.map((listed) => new Map(listed.map((t) => [String(t.id), t.title]))),
        Effect.catch(() => Effect.succeed(new Map<string, string>())),
      ),
      said: yield* makeSaid,
      sendersTo: (threadId, since) => goalRules.sendersTo(config.stateDir, threadId, since),
      findSession: (reference) =>
        threads.listProjectThreads({ includeSubagents: false }).pipe(
          Effect.mapError((cause) => new Error(String(cause))),
          Effect.flatMap((listed) => {
            const found = matchSession(
              listed.map((t) => ({ id: String(t.id), title: t.title })),
              reference,
            );
            return found === null
              ? refuse(`No single session matches “${reference}”. Use its ID from t3_thread_list.`)
              : Effect.succeed(found);
          }),
        ),
      startCleanup: (ids) =>
        Effect.suspend(() => {
          store.setMeta(CLEANUP_APPROVED_KEY, String(Date.now()));
          return cleanup(ids).pipe(Effect.forkIn(scope), Effect.asVoid);
        }),
      cleaning: () => cleaning,
    };
    primary = goals;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (primary === goals) primary = null;
        store.close();
      }),
    );
    yield* Effect.forever(Effect.sleep("10 seconds").pipe(Effect.andThen(run)), {
      disableYield: true,
    }).pipe(Effect.forkScoped);
    yield* Effect.forever(
      Effect.promise(() => limitsProblem()).pipe(
        Effect.map((problem) => {
          const manager = store.getMeta("manager");
          if ((problem ?? "") === (store.getMeta(LIMITS_KEY) ?? "") || (problem && !manager))
            return;
          store.setMeta(LIMITS_KEY, problem ?? "");
          if (problem)
            store.addWake(
              manager!,
              `the weekly look is stopped: ${problem}. Only the owner changes that. Put it back from Git and find out who changed it.`,
            );
        }),
        Effect.andThen(Effect.sleep("10 minutes")),
      ),
      { disableYield: true },
    ).pipe(Effect.forkScoped);
    yield* Effect.forever(
      Effect.sleep("1 minute").pipe(
        Effect.andThen(
          turn.withPermits(1)(
            Effect.gen(function* () {
              const idle = new Set<string>();
              for (const [id, doneAt] of finishedWorkers(graph, store)) {
                const shell = yield* threads
                  .getThreadShell(ThreadId.make(id))
                  .pipe(Effect.orElseSucceed(() => null));
                if (shell && finishedWorkerIdle(shell, doneAt, Date.now())) idle.add(id);
              }
              return pruneTemporaryNodes(graph, store, idle);
            }),
          ),
        ),
        Effect.tap((removed) =>
          removed.length > 0
            ? Effect.logInfo("foreman.goals.temporaryNodesRemoved", { removed })
            : Effect.void,
        ),
        Effect.catchCause((cause) => Effect.logWarning("foreman.goals.pruneFailed", { cause })),
      ),
      { disableYield: true },
    ).pipe(Effect.forkScoped);
    let minute = 0;
    yield* Effect.forever(
      Effect.suspend(() =>
        Effect.promise(() =>
          Promise.all(
            // The others are reached over SSH, so ask them less often.
            (minute++ % 5 === 0
              ? ["main", "render", "worker", "mac", "laptop"]
              : ["main", ...(renderOverdue() ? ["render"] : [])]
            ).map((host) => readComputer(host).catch(() => undefined)),
          ),
        ),
      ).pipe(Effect.andThen(Effect.sleep("1 minute"))),
      { disableYield: true },
    ).pipe(Effect.forkScoped);
    yield* Effect.forever(
      Effect.sleep("30 minutes").pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const last = JSON.parse(store.getMeta(CLEANUP_LAST_KEY) ?? "{}") as { at?: number };
            return store.getMeta(CLEANUP_APPROVED_KEY) !== null &&
              Date.now() - (last.at ?? 0) > 86_400_000
              ? cleanup()
              : Effect.void;
          }),
        ),
      ),
      { disableYield: true },
    ).pipe(Effect.forkScoped);
    return goals;
  }),
);
