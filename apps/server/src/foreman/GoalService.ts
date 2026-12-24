import {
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
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  approveGoal,
  lastWorkTask,
  makeGoalEngine,
  openTasks,
  reopenTask,
  waitsFor,
  type GoalEngine,
  type GoalRuntime,
  type SessionState,
} from "./GoalEngine.ts";
import {
  getGoalStoreForStateDir,
  type Goal,
  type GoalStore,
  type GoalView,
} from "./GoalStore.ts";
import { getNodeGraphStoreForStateDir, type T3NodeGraphStore } from "./NodeGraphStore.ts";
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

/** Reads a session the way the owner would: is it free, and if not, what holds it. */
export function sessionState(
  shell: OrchestrationV2ThreadShell,
  frozen: boolean,
  now: number,
): SessionState {
  // The recovery record outlives its limit, so it counts only for the run that failed on it.
  const recovery = shell.limitRecovery;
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
          ? "Working"
          : (shell.runningSubagentCount ?? 0) > 0 ||
              backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
              monitorHoldsWakeCompletion(shell)
            ? "Background work"
            : null;
  return {
    exists: shell.deletedAt === null && shell.archivedAt === null,
    idle: busy === null,
    busy,
    hasHistory: shell.latestRunId !== null,
    latestRunStatus: shell.latestRunId === null ? null : shell.status,
    latestRunRequestedAt: ms(shell.latestRunRequestedAt),
    latestRunCompletedAt: ms(shell.latestRunCompletedAt),
    lastOwnerMessageAt: ms(shell.latestUserAuthoredMessageAt),
  };
}

/** An exact ID or title wins, then the only title containing the reference. */
export function matchSession(
  sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>,
  reference: string,
): string | null {
  const wanted = reference.trim().toLowerCase();
  const exact = sessions.filter((s) => s.id === reference || s.title.toLowerCase() === wanted);
  const found = exact.length > 0 ? exact : sessions.filter((s) => s.title.toLowerCase().includes(wanted));
  return found.length === 1 ? found[0]!.id : null;
}

/** The first free spot in rows below a node, so new sessions never cover others. */
export function freeSpot(graph: T3NodeGraphStore, under: string): { x: number; y: number } | null {
  const nodes = graph
    .getSnapshot()
    .nodes.flatMap((n) => (n.x === null || n.y === null ? [] : [{ id: n.nodeId, x: n.x, y: n.y }]));
  const parent = nodes.find((n) => n.id === under);
  if (!parent) return null;
  for (let row = 1; row < 12; row++)
    for (const column of [0, 1, -1, 2, -2, 3, -3]) {
      const x = parent.x + column * 220;
      const y = parent.y + row * 140;
      if (nodes.every((n) => Math.abs(n.x - x) >= 210 || Math.abs(n.y - y) >= 100)) return { x, y };
    }
  return null;
}

const makeRuntime = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const graph = getNodeGraphStoreForStateDir(config.stateDir);
  const asError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));
  const shellOf = (threadId: string) =>
    threads
      .getThreadShell(ThreadId.make(threadId))
      .pipe(
        Effect.flatMap((shell) =>
          shell === null ? Effect.fail(new Error("Session not found")) : Effect.succeed(shell),
        ),
      );

  const runtime: GoalRuntime = {
    now: () => Date.now(),
    bootedAt: Date.now(),
    session: (threadId) =>
      shellOf(threadId).pipe(
        Effect.map((shell) =>
          sessionState(shell, graph.getFrozen(threadId) !== null, Date.now()),
        ),
        Effect.option,
        Effect.map(
          Option.getOrElse(
            (): SessionState => ({
              exists: false,
              idle: false,
              busy: null,
              hasHistory: false,
              latestRunStatus: null,
              latestRunRequestedAt: null,
              latestRunCompletedAt: null,
              lastOwnerMessageAt: null,
            }),
          ),
        ),
      ),
    send: (input) =>
      Effect.gen(function* () {
        const shell = yield* shellOf(input.threadId);
        const result = yield* threads.sendToThread({
          projectId: shell.projectId,
          threadId: shell.id,
          commandId: CommandId.make(input.key),
          messageId: MessageId.make(input.key),
          ...(input.from && input.from !== input.threadId
            ? { senderThreadId: ThreadId.make(input.from) }
            : {}),
          text: input.text,
          attachments: [],
          mode: input.mode,
          ...(input.fresh ? { freshContext: true } : {}),
          createdBy: "agent",
          creationSource: "server",
        });
        return String(result.run.id);
      }).pipe(Effect.mapError(asError)),
    spawn: (input) =>
      Effect.gen(function* () {
        const like = yield* shellOf(input.like);
        const threadId = ThreadId.make(`goal-session:${input.key}`);
        yield* threads.dispatch({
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
        });
        return String(threadId);
      }).pipe(Effect.mapError(asError)),
    place: (threadId, under) =>
      Effect.sync(() => {
        const onGraph = graph.getSnapshot().nodes.some((n) => n.nodeId === threadId);
        if (!onGraph) graph.addNode(threadId, freeSpot(graph, under) ?? {});
      }).pipe(
        Effect.catchDefect((cause) =>
          Effect.logDebug("foreman.goals.placeSkipped", { threadId, cause }),
        ),
      ),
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
  };
  return runtime;
});

export interface Goals {
  readonly store: GoalStore;
  readonly engine: GoalEngine;
  /** Applies a change now instead of at the next check. */
  readonly kick: Effect.Effect<void>;
  /** Finds a session by ID or title, so agents can name one the way the owner does. */
  readonly findSession: (reference: string) => Effect.Effect<string, Error>;
  /** Deletes the finished sessions on a list the owner approved, and repeats daily from then on. */
  readonly startCleanup: (ids: readonly string[]) => Effect.Effect<void>;
  readonly cleaning: () => boolean;
}

let primary: Goals | null = null;
/** MCP handlers and routes reach the running service here, as they do the node graph's store. */
export const getPrimaryGoals = (): Goals | null => primary;

const text = Schema.optional(Schema.String);
const texts = Schema.optional(Schema.Array(Schema.String));

export const goalActionFields = {
  goalId: text,
  taskId: text,
  itemId: text,
  title: text,
  result: text,
  doneWhen: texts,
  boundaries: text,
  approach: text,
  check: Schema.optional(Schema.Boolean).annotate({
    description: "Independent check before the owner sees it. Default true.",
  }),
  rank: Schema.optional(Schema.Finite).annotate({ description: "Lower runs first." }),
  brief: text,
  sessionId: Schema.optional(Schema.String).annotate({ description: "ID or title." }),
  under: text,
  context: Schema.optional(Schema.Literals(["auto", "keep", "compact", "clear"])).annotate({
    description: "auto: keep for the same goal, clear for a new one.",
  }),
  after: texts,
  ownerGate: Schema.optional(Schema.Boolean),
  provider: text,
  model: text,
  text,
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
    "remove",
    "manager",
  ]),
  ...goalActionFields,
  place: Schema.optional(
    Schema.NullOr(Schema.Struct({ dx: Schema.Finite, dy: Schema.Finite })),
  ),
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

const refuse = (message: string) => Effect.fail(new Error(message));

/** Every change the board, the manager or another session makes. Returns the goal it touched. */
export const goalAction = Effect.fn("foreman.goalAction")(function* (
  goals: Goals,
  input: GoalActionInput,
  actor: GoalActor,
) {
  const { store, engine, kick } = goals;
  const owner = actor.kind === "owner";
  if (!owner && store.getMeta("manager") === null) store.setMeta("manager", actor.threadId);
  const goal = input.goalId ? store.getGoal(input.goalId) : null;
  const task = input.taskId ? store.getTask(input.taskId) : null;
  if (input.goalId && !goal) return yield* refuse(`No goal ${input.goalId}.`);
  if (input.taskId && !task) return yield* refuse(`No task ${input.taskId}.`);
  const target: Goal | null = goal ?? (task && store.getGoal(task.goalId));
  const manages =
    owner ||
    actor.threadId === store.getMeta("manager") ||
    (target !== null && actor.threadId === target.managerId);
  // Any session may suggest a goal; planning and approving belong to the manager and the owner.
  if (!manages && !(input.action === "save_goal" && target === null))
    return yield* refuse("Only the goals manager can do that. Save a new goal to suggest one.");

  let touched = target;
  switch (input.action) {
    case "manager": {
      if (!owner || !input.sessionId) return yield* refuse("Choose a session.");
      store.setMeta("manager", input.sessionId);
      break;
    }
    case "save_goal": {
      if (!target && (!input.title?.trim() || !input.result?.trim()))
        return yield* refuse("A goal needs a title and a result.");
      const own = target ? [target.id, ...store.listTasks(target.id).map((t) => t.id)] : [];
      if (input.after?.some((ref) => !store.getGoal(ref)))
        return yield* refuse("A goal can only wait for other goals.");
      if (
        input.after?.some((ref) => own.includes(ref)) ||
        waitsOn(store, input.after ?? [], new Set(own))
      )
        return yield* refuse("These goals would wait for each other.");
      const sessionId = input.sessionId && (yield* goals.findSession(input.sessionId));
      const saved = target ?? store.createGoal({ title: input.title!, result: input.result! });
      if (!target && sessionId)
        store.createTask(saved.id, { title: input.title!.trim(), threadId: sessionId });
      store.updateGoal(saved.id, {
        title: input.title?.trim() || undefined,
        result: input.result?.trim() || undefined,
        boundaries: input.boundaries,
        approach: input.approach,
        check: input.check,
        after: input.after,
        place: input.place,
        rank: input.rank,
        doneWhen: input.doneWhen
          ?.map((line) => line.trim())
          .filter(Boolean)
          .map(
            (line) =>
              saved.doneWhen.find((c) => c.text === line) ?? {
                text: line,
                met: false,
                evidence: null,
              },
          ),
      } as Parameters<GoalStore["updateGoal"]>[1]);
      touched = store.getGoal(saved.id);
      const changed = [input.result, input.boundaries, input.doneWhen].some((v) => v !== undefined);
      if (target && touched && changed && target.status !== "draft")
        yield* engine.announce(touched);
      break;
    }
    case "save_task": {
      if (!target) return yield* refuse("Choose a goal.");
      if (!task && !input.title?.trim()) return yield* refuse("A task needs a title.");
      if (task && task.status !== "waiting")
        return yield* refuse("It already started. Use redo with a note, or remove it.");
      const missing = input.after?.find((ref) => !store.getTask(ref) && !store.getGoal(ref));
      if (missing) return yield* refuse(`No task or goal ${missing}.`);
      if (input.after?.some((ref) => ref === target.id || ref === task?.id))
        return yield* refuse("A task cannot wait for itself or its own goal.");
      if (input.after && waitsOn(store, input.after, new Set([target.id, ...(task ? [task.id] : [])])))
        return yield* refuse("These tasks would wait for each other.");
      if (input.provider && !input.model) return yield* refuse("Give the model with the provider.");
      const sessionId = input.sessionId && (yield* goals.findSession(input.sessionId));
      const under = input.under && (yield* goals.findSession(input.under));
      const asked = input.itemId ? store.getItem(input.itemId) : null;
      if (input.itemId && (asked?.kind !== "question" || asked.status !== "open"))
        return yield* refuse("That question is not open.");
      if (asked) {
        const asking = asked.taskId ? store.getTask(asked.taskId) : null;
        const session = sessionId || task?.threadId;
        if (asking?.id === task?.id || (session && session === asking?.threadId))
          return yield* refuse("The session that asked is waiting for this. Answer it instead.");
        const blocked = new Set([asked.goalId, ...(asked.taskId ? [asked.taskId] : [])]);
        const refs = [...(input.after ?? task?.after ?? []), ...target.after];
        if (refs.some((ref) => blocked.has(ref)) || waitsOn(store, refs, blocked))
          return yield* refuse("This work waits for the task that asked.");
      }
      const saved = task ?? store.createTask(target.id, { title: input.title!.trim() });
      store.updateTask(saved.id, {
        title: input.title?.trim() || undefined,
        brief: input.brief,
        threadId: sessionId || undefined,
        temporary: sessionId ? false : task ? undefined : true,
        under: under || undefined,
        context: input.context,
        after: input.after,
        ownerGate: input.ownerGate,
        model: input.provider
          ? { instanceId: input.provider, model: input.model! }
          : undefined,
      } as Parameters<GoalStore["updateTask"]>[1]);
      if (asked) store.setFix(asked.id, saved.id);
      if (target.status === "review") store.updateGoal(target.id, { status: "active" });
      break;
    }
    case "approve": {
      if (!target) return yield* refuse("Choose a goal.");
      if (target.status !== "draft") return yield* refuse("It is already approved.");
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
      break;
    }
    case "pause":
    case "resume": {
      if (!target) return yield* refuse("Choose a goal.");
      const from = input.action === "pause" ? "active" : "paused";
      if (target.status !== from) return yield* refuse(`This goal is not ${from}.`);
      store.updateGoal(target.id, { status: input.action === "pause" ? "paused" : "active" });
      break;
    }
    // Lets a finished task that waits for the owner's look continue.
    case "accept": {
      if (task?.status !== "gate") return yield* refuse("That task is not waiting for an OK.");
      if (!owner && !input.text?.trim()) return yield* refuse("Quote the owner's OK in text.");
      store.updateTask(task.id, { status: "done", wait: null });
      break;
    }
    case "finish": {
      if (!target) return yield* refuse("Choose a goal.");
      if (target.status !== "review" && !owner) return yield* refuse("It is not ready for review yet.");
      if (!owner && !input.text?.trim()) return yield* refuse("Quote the owner's OK in text.");
      yield* engine.finish(target);
      break;
    }
    case "redo": {
      const note = input.text?.trim();
      if (!target || !note) return yield* refuse("Say what should change.");
      const again = task ?? lastWorkTask(store, target.id);
      if (!again) return yield* refuse("Nothing has run yet. Edit the goal instead.");
      if (again.status === "working" || again.status === "preparing")
        return yield* refuse("It is still working. Message its session instead.");
      reopenTask(store, again, note);
      store.updateGoal(target.id, { status: "active", checkFailures: 0 });
      break;
    }
    case "answer": {
      if (!input.itemId) return yield* refuse("Choose what to answer.");
      const item = store.getItem(input.itemId);
      if (!item) return yield* refuse("No such item.");
      touched = store.getGoal(item.goalId);
      yield* engine.answer(item.id, input.text?.trim() ?? "");
      break;
    }
    case "remove": {
      if (task) {
        if (task.startedAt === null) store.deleteTask(task.id);
        else store.updateTask(task.id, { status: "cancelled", wait: null });
        break;
      }
      if (!target) return yield* refuse("Choose a goal or task.");
      const running = openTasks(store.view(target)).some((t) => t.status === "working");
      if (running && !owner) return yield* refuse("Sessions are working on it. Pause it first.");
      yield* engine.finish(target);
      store.deleteGoal(target.id);
      touched = null;
      break;
    }
  }
  yield* kick;
  return touched ? store.getGoal(touched.id) : null;
});

/** The plan in as few words as an agent needs. */
export function describeGoals(views: readonly GoalView[]): string {
  if (views.length === 0) return "No goals yet.";
  return views
    .map((view) => {
      const lines = [
        `${view.id} [${view.status}] ${view.title}: ${view.result}`,
        ...view.doneWhen.map((c) => `  ${c.met ? "✓" : "·"} ${c.text}`),
        ...(view.boundaries ? [`  Boundaries: ${view.boundaries}`] : []),
        ...view.tasks
          .filter((t) => t.status !== "cancelled")
          .map(
            (t) =>
              `  ${t.id} [${t.status}] ${t.title}${t.threadId
                  ? ` @ ${t.threadId}`
                  : " @ a new temporary session (set sessionId to use an existing one)"}${
                t.after.length > 0 ? ` after ${t.after.join(", ")}` : ""
              }${t.wait ? ` — ${t.wait}` : ""}${
                t.status === "done" && t.summary ? ` — ${t.summary.slice(0, 300)}` : ""
              }`,
          ),
        ...view.items
          .filter((i) => i.status === "open" && i.kind !== "extra")
          .map((i) => `  ${i.id} ${i.kind}: ${i.text.slice(0, 400)}`),
      ];
      return lines.join("\n");
    })
    .join("\n\n");
}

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

export const layer = Layer.effect(
  GoalService,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const store = getGoalStoreForStateDir(config.stateDir);
    const engine = makeGoalEngine(store, yield* makeRuntime);
    const turn = yield* Semaphore.make(1);
    const scope = yield* Effect.scope;
    const run = turn.withPermits(1)(
      engine.tick.pipe(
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
    yield* Effect.addFinalizer(() => Effect.sync(() => void (primary = null)));
    yield* Effect.forever(Effect.sleep("10 seconds").pipe(Effect.andThen(run)), {
      disableYield: true,
    }).pipe(Effect.forkScoped);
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

