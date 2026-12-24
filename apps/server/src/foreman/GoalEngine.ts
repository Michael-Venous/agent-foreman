import * as Effect from "effect/Effect";

import {
  chooseDevice,
  freeDevices,
  hardwareLine,
  makeHardwareWatch,
  planOf,
  type GoalDevice,
  type HardwareState,
} from "./GoalHardware.ts";
import type {
  Goal,
  GoalCriterion,
  GoalItem,
  GoalStore,
  GoalTask,
  GoalTaskContext,
  GoalView,
} from "./GoalStore.ts";

/**
 * Runs the owner's approved goals without spending tokens: starts tasks when what they wait for is
 * done, sends finished work to a fresh reviewer, and wakes the manager only for judgment.
 */

export interface SessionState {
  readonly exists: boolean;
  readonly idle: boolean;
  /** Why it is not idle, in words for the board. */
  readonly busy: string | null;
  readonly hasHistory: boolean;
  readonly latestRunStatus: string | null;
  readonly latestRunRequestedAt: number | null;
  readonly latestRunCompletedAt: number | null;
  readonly lastOwnerMessageAt: number | null;
}

export interface GoalRuntime {
  readonly now: () => number;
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
  }) => Effect.Effect<string, Error>;
  readonly spawn: (input: {
    readonly key: string;
    readonly title: string;
    readonly like: string;
    readonly model: GoalTask["model"];
  }) => Effect.Effect<string, Error>;
  /** Shows a session on the node graph below another. */
  readonly place: (threadId: string, under: string, temporary: boolean) => Effect.Effect<void>;
  /** Takes finished temporary sessions off the graph; the daily cleanup deletes them later. */
  readonly retire: (threadIds: readonly string[]) => Effect.Effect<void>;
  readonly hardware: () => Effect.Effect<HardwareState>;
  /** The devices a session is limited to, or null for all. */
  readonly pins: (threadId: string) => readonly string[] | null;
}

const QUIET_MS = 60_000;
const WAKE_DELAY_MS = 60_000;
const RESTART_MS = 3 * 60_000;
const FRESH_MANAGER_MS = 6 * 3_600_000;
const NOTICE_KEPT_MS = 7 * 86_400_000;
export const STARTED = new Set<GoalTask["status"]>(["preparing", "working"]);
export const FINISHED = new Set<GoalTask["status"]>(["done", "cancelled"]);

export const managerOf = (store: GoalStore, goal: Pick<Goal, "managerId">) =>
  goal.managerId ?? store.getMeta("manager");

export function wakeManager(store: GoalStore, goal: Goal, message: string): void {
  const manager = managerOf(store, goal);
  if (manager) store.addWake(manager, `${goal.title} (${goal.id}): ${message}`);
}

/** Everything a task or goal waits for: its own list and that of the goal around it. */
export function waitsFor(store: GoalStore, ref: string): readonly string[] {
  const task = store.getTask(ref);
  if (task) return [...task.after, ...(store.getGoal(task.goalId)?.after ?? [])];
  return [...(store.getGoal(ref)?.after ?? []), ...store.listTasks(ref).flatMap((t) => t.after)];
}

/** Names what a task still waits for, or null when it can start. */
export function openDependency(store: GoalStore, task: GoalTask): string | null {
  for (const ref of waitsFor(store, task.id)) {
    const dependency = store.getTask(ref);
    if (dependency) {
      if (dependency.status === "gate") return `your OK on “${dependency.title}”`;
      if (dependency.status !== "done") return `“${dependency.title}”`;
      continue;
    }
    const goal = store.getGoal(ref);
    if (goal && goal.status !== "done")
      return goal.status === "review" ? `your OK on “${goal.title}”` : `“${goal.title}”`;
  }
  return null;
}

export function resolveContext(
  store: GoalStore,
  task: GoalTask,
): Exclude<GoalTaskContext, "auto"> {
  if (task.context !== "auto") return task.context;
  return task.threadId !== null && store.lastGoalOfThread(task.threadId) === task.goalId
    ? "keep"
    : "clear";
}

const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

const HANDOFF = `[Goals] This conversation is about to be cleared for a new goal. In your project's notes, save only what isn't there yet: decisions, owner feedback, unfinished work and how to resume it. Leave no jobs running. Then stop; no summary needed.`;

const goalText = (goal: Goal) => [
  `Result: ${goal.result}`,
  ...(goal.doneWhen.length > 0
    ? [`Done when:\n${goal.doneWhen.map((c, i) => `${i + 1}. ${c.text}`).join("\n")}`]
    : []),
  ...(goal.boundaries ? [`Boundaries: ${goal.boundaries}`] : []),
];

export function taskPrompt(store: GoalStore, goal: Goal, task: GoalTask, full: boolean): string {
  const background = task.after.flatMap((ref) => {
    const dependency = store.getTask(ref);
    return dependency?.summary ? [`${dependency.title}: ${dependency.summary}`] : [];
  });
  if (task.kind === "check") {
    const work = store
      .listTasks(goal.id)
      .filter((t) => t.kind === "work" && t.status === "done");
    return [
      `[Goal check ${task.id}] ${goal.title}`,
      ...goalText(goal),
      `What the sessions report:\n${list(
        work.map(
          (t) =>
            `${t.title} (session ${t.threadId}): ${t.summary ?? "no summary"}${
              t.files.length > 0 ? `\n  Files: ${t.files.join(", ")}` : ""
            }`,
        ),
      )}`,
      `You did not do this work. Try to find what is wrong with it: open the files, run what can be run, and look at visuals at full size (focus, resolution, flicker, artifacts, and against the version the owner prefers if the notes name one). Judge only the list above, not style or method. Change nothing. Finish with goal_report: "pass" with what the owner now has, or "fail" with the exact problems.`,
    ].join("\n\n");
  }
  const others = store
    .listTasks(goal.id)
    .filter((t) => t.id !== task.id && t.kind === "work" && !FINISHED.has(t.status));
  return [
    `[Goal task ${task.id}] ${task.title}`,
    ...(full ? [`Goal: ${goal.title}`, ...goalText(goal)] : []),
    ...(task.brief ? [`Your part: ${task.brief}`] : []),
    ...(hardwareLine(task) ? [hardwareLine(task)!] : []),
    ...(full && others.length > 0
      ? [`Other sessions handle, so leave it to them:\n${list(others.map((t) => t.title))}`]
      : []),
    ...(background.length > 0 ? [`Already done:\n${list(background)}`] : []),
    ...(full && goal.approach ? [`Ideas you may use or ignore: ${goal.approach}`] : []),
    ...(task.note ? [`Change requested: ${task.note}`] : []),
    ...(full
      ? [
          `You own the method. Fix small safe things you notice, as separate changes, and list them as extras. Show bigger ideas with quick proof instead of building them. Publishing, spending, prices and contacting people need the owner's OK in this goal.`,
          `Use goal_report: "look" for stills on a big visual direction (keep working), "question" when only someone else can decide, "done" when your part is finished and tested. Before "done", save decisions and owner feedback in the project notes; this chat may be cleared after it.`,
        ]
      : [`Report with goal_report when done.`]),
  ].join("\n\n");
}

export interface GoalReport {
  readonly state: "done" | "question" | "look" | "idea" | "changed" | "waiting" | "pass" | "fail";
  readonly minutes?: number | undefined;
  readonly text: string;
  readonly files?: readonly string[] | undefined;
  readonly evidence?:
    | ReadonlyArray<{ readonly item: number; readonly text: string }>
    | undefined;
  readonly extras?: readonly string[] | undefined;
  readonly ask?: "owner" | "manager" | undefined;
}

const withEvidence = (
  criteria: readonly GoalCriterion[],
  evidence: GoalReport["evidence"],
  met: boolean | null,
): readonly GoalCriterion[] =>
  criteria.map((criterion, index) => {
    const found = evidence?.find((e) => e.item === index + 1);
    return {
      ...criterion,
      evidence: found?.text ?? criterion.evidence,
      met: met ?? criterion.met,
    };
  });

export const lastWorkTask = (store: GoalStore, goalId: string) =>
  store
    .listTasks(goalId)
    .filter((t) => t.kind === "work" && t.status !== "cancelled" && t.startedAt !== null)
    .toSorted((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0] ?? null;

/** Sends a finished or stuck task back to its session with what should change. */
export function reopenTask(store: GoalStore, task: GoalTask, note: string): void {
  store.updateTask(task.id, {
    status: "waiting",
    note,
    wait: null,
    nudges: 0,
    holdUntil: null,
    prepRunId: null,
    round: task.round + 1,
    context: "auto",
  });
}

/** A worker's or checker's report. Returns what the agent should know next. */
export function applyReport(
  store: GoalStore,
  threadId: string,
  report: GoalReport,
  now = Date.now(),
): string {
  const task = store.taskForThread(threadId);
  const goal = task && store.getGoal(task.goalId);
  if (!task || !goal) throw new Error("This session has no goal task.");
  const files = report.files ?? [];
  const add = (kind: "question" | "look" | "idea", forManager = false) =>
    store.addItem({ goalId: goal.id, taskId: task.id, kind, text: report.text, files, forManager });
  const checking = task.kind === "check";
  if (checking !== (report.state === "pass" || report.state === "fail"))
    if (report.state !== "question" && report.state !== "waiting")
      throw new Error(checking ? 'Report "pass" or "fail".' : `"${report.state}" is for checkers.`);

  if (report.state === "done" || report.state === "pass" || report.state === "fail")
    for (const item of store.listItems(goal.id))
      if (item.taskId === task.id && item.kind === "question" && item.status === "open")
        store.closeItem(item.id, null);

  switch (report.state) {
    case "waiting":
      store.updateTask(task.id, {
        holdUntil: now + Math.min(Math.max(report.minutes ?? 30, 1), 1440) * 60_000,
        wait: report.text.slice(0, 200),
        nudges: 0,
      });
      return "Recorded. You are messaged when the time is up; end your turn.";
    case "look":
      add("look");
      return "The owner can see it. Keep working.";
    case "idea":
      add("idea");
      return "The owner will decide. Carry on with your task.";
    case "question":
      if (report.ask === "manager") {
        wakeManager(
          store,
          goal,
          `“${task.title}” (${task.id}) asks ${add("question", true).id}: ${report.text}`,
        );
      } else add("question");
      return "Asked. The answer arrives as a message. Do what doesn't depend on it, then end your turn.";
    case "changed":
      wakeManager(store, goal, `the owner changed this in the session's chat: ${report.text}`);
      return "The manager will update the goal. Follow the owner's latest words.";
    case "done": {
      if (task.status === "done") return "Already recorded.";
      store.updateTask(task.id, {
        status: task.ownerGate ? "gate" : "done",
        summary: report.text,
        files,
        note: null,
        wait: null,
      });
      store.setMeta(`saved:${threadId}`, String(now));
      for (const extra of report.extras ?? [])
        store.addItem({ goalId: goal.id, taskId: task.id, kind: "extra", text: extra });
      store.updateGoal(goal.id, {
        summary: report.text,
        doneWhen: withEvidence(goal.doneWhen, report.evidence, null),
      });
      return task.ownerGate ? "Recorded. The owner reviews it next." : "Recorded.";
    }
    case "pass":
      store.updateTask(task.id, { status: "done", summary: report.text, files, wait: null });
      store.updateGoal(goal.id, {
        status: "review",
        summary: report.text,
        checkFailures: 0,
        doneWhen: withEvidence(goal.doneWhen, report.evidence, true),
      });
      return "Recorded.";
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
      const failures = goal.checkFailures + 1;
      store.updateGoal(goal.id, { checkFailures: failures });
      const work = lastWorkTask(store, goal.id);
      if (work && failures < 2) reopenTask(store, work, `A fresh check found: ${report.text}`);
      else {
        if (work) store.updateTask(work.id, { status: "stuck", wait: "Failed its check twice" });
        wakeManager(store, goal, `failed its check twice. Latest: ${report.text}`);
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
  if (from === "board" && store.listTasks(goal.id).length === 0)
    wakeManager(store, goal, "the owner approved it. Add its tasks.");
}

export const openTasks = (view: GoalView) => view.tasks.filter((t) => !FINISHED.has(t.status));

export const makeGoalEngine = (store: GoalStore, runtime: GoalRuntime) => {
  const block = (task: GoalTask, goal: Goal, reason: string) => {
    store.updateTask(task.id, { status: "stuck", wait: reason });
    wakeManager(store, goal, `“${task.title}” (${task.id}) is stuck: ${reason}`);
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

  const begin = Effect.fnUntraced(function* (goal: Goal, task: GoalTask, fresh: boolean) {
    const threadId = task.threadId!;
    const full = fresh || store.lastGoalOfThread(threadId) !== goal.id || task.kind === "check";
    const run = yield* attempt(
      task,
      goal,
      runtime.send({
        threadId,
        key: key(task, `start:${task.nudges}`),
        text: taskPrompt(store, goal, task, full),
        mode: "queue",
        fresh,
        from: managerOf(store, goal),
      }),
    );
    if (run === null) return;
    store.updateTask(task.id, {
      status: "working",
      startedAt: runtime.now(),
      wait: null,
      nudges: 0,
      prepRunId: null,
    });
  });

  const start = Effect.fnUntraced(function* (
    goal: Goal,
    task: GoalTask,
    session: SessionState | null,
  ) {
    const manager = managerOf(store, goal);
    if (task.threadId === null || session === null) {
      const home = store
        .listTasks(goal.id)
        .find((t) => t.threadId !== null && !t.temporary)?.threadId;
      const under = task.under ?? home ?? manager;
      const like = manager ?? under;
      if (!under || !like) return setWait(task, "Choose a manager session first");
      const threadId = yield* attempt(
        task,
        goal,
        runtime.spawn({
          key: key(task, `spawn:${task.nudges}`),
          title: task.kind === "check" ? `Check: ${goal.title}` : task.title,
          like,
          model: task.model,
        }),
      );
      if (threadId === null) return;
      store.updateTask(task.id, { threadId, temporary: true, nudges: 0 });
      yield* runtime.place(threadId, under, true);
      return yield* begin(goal, store.getTask(task.id)!, false);
    }

    if (manager && manager !== task.threadId)
      yield* runtime.place(task.threadId, manager, false);

    const context = resolveContext(store, task);
    if (context === "keep" || !session.hasHistory) return yield* begin(goal, task, false);
    const savedAt = Number(store.getMeta(`saved:${task.threadId}`) ?? 0);
    const saved = savedAt >= (session.latestRunRequestedAt ?? 0);
    if (context === "clear" && saved) return yield* begin(goal, task, true);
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

  const follow = Effect.fnUntraced(function* (goal: Goal, task: GoalTask) {
    const session = yield* runtime.session(task.threadId!);
    if (!session.exists) return block(task, goal, "its session was deleted or archived");
    if (!session.idle) {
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
      return yield* begin(goal, task, clear);
    }
    const asked = store
      .listItems(goal.id)
      .filter((i) => i.taskId === task.id && i.kind === "question" && i.status === "open");
    const spokeAt = session.lastOwnerMessageAt ?? 0;
    // Answered in the session's own chat instead of on the board.
    for (const item of asked) if (item.createdAt < spokeAt) store.closeItem(item.id, null);
    const open = asked.filter((item) => item.createdAt >= spokeAt);
    if (open.length > 0) {
      const fix = open.map((i) => i.fixId && store.getTask(i.fixId)).find(Boolean);
      return setWait(task, fix ? `Waiting for “${fix.title}”` : "Waiting for an answer");
    }
    if (restarted) {
      const run = yield* attempt(
        task,
        goal,
        runtime.send({
          threadId: task.threadId!,
          key: key(task, `resume:${session.latestRunRequestedAt}`),
          text: `[Goals] A restart of Manager stopped your turn. Check what was running, then continue “${task.title}”.`,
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
    if (task.holdUntil !== null && runtime.now() < task.holdUntil) return;
    if (runtime.now() - (session.latestRunCompletedAt ?? 0) < QUIET_MS) return;
    if (task.nudges > 0) return block(task, goal, "it ended without reporting a result");
    const run = yield* attempt(
      task,
      goal,
      runtime.send({
        threadId: task.threadId!,
        key: key(task, `nudge:${session.latestRunRequestedAt}`),
        text: `[Goals] Your turn ended without a report for “${task.title}”. Continue it, or use goal_report: "done", "question", or "waiting" with minutes if a long job is running.`,
        mode: "queue",
        from: managerOf(store, goal),
      }),
    );
    if (run !== null) store.updateTask(task.id, { nudges: 1, holdUntil: null, wait: null });
  });

  const advance = (view: GoalView) => {
    if (view.status !== "active") return;
    const live = view.tasks.filter((t) => t.status !== "cancelled");
    const work = live.filter((t) => t.kind === "work");
    if (work.length === 0 || live.some((t) => t.status !== "done")) return;
    if (view.check) {
      store.createTask(view.id, { title: "Independent check", kind: "check", temporary: true });
      return;
    }
    store.updateGoal(view.id, {
      status: "review",
      doneWhen: view.doneWhen.map((c) => ({ ...c, met: true })),
    });
  };

  /** Sends an answer to the session that asked. */
  const answer = Effect.fnUntraced(function* (itemId: string, reply: string) {
    const item = store.getItem(itemId);
    const task = item?.taskId ? store.getTask(item.taskId) : null;
    if (!item || item.status === "closed")
      return yield* Effect.fail(new Error("That item is already closed."));
    if (task?.threadId && !FINISHED.has(task.status) && reply) {
      yield* runtime.send({
        threadId: task.threadId,
        key: `goal-answer:${item.id}`,
        text: `[Goals] ${
          item.kind === "question" ? "Answer to your question" : `About your ${item.kind}`
        } “${item.text.slice(0, 160)}”: ${reply}`,
        mode: "auto",
      });
      store.updateTask(task.id, { nudges: 0 });
    } else if (reply) {
      const goal = store.getGoal(item.goalId);
      if (goal) wakeManager(store, goal, `the owner on ${item.kind} “${item.text}”: ${reply}`);
    }
    store.closeItem(item.id, reply || null);
  });

  /** Continues a blocked session once the work it needed is done. */
  const settle = Effect.fnUntraced(function* (view: GoalView) {
    const reopen = (item: GoalItem, why: string) => {
      store.setFix(item.id, null);
      wakeManager(store, view, `the work for ${item.id} ${why}. Still open: ${item.text}`);
    };
    for (const item of view.items) {
      if (item.status !== "open" || item.fixId === null) continue;
      const fix = store.getTask(item.fixId);
      if (fix?.status === "done")
        yield* answer(item.id, `“${fix.title}” is done. ${fix.summary ?? ""}`.trim()).pipe(
          Effect.catch(() => Effect.sync(() => reopen(item, "could not be passed on"))),
        );
      else if (!fix || fix.status === "cancelled") reopen(item, "was removed");
    }
  });

  const deliverWakes = Effect.gen(function* () {
    const wakes = store.listWakes();
    for (const manager of new Set(wakes.map((w) => w.managerId))) {
      const mine = wakes.filter((w) => w.managerId === manager);
      if (runtime.now() - mine[0]!.createdAt < WAKE_DELAY_MS) continue;
      const session = yield* runtime.session(manager);
      if (!session.exists) {
        store.clearWakes(mine.map((w) => w.id));
        continue;
      }
      if (!session.idle) continue;
      const away = runtime.now() - (session.lastOwnerMessageAt ?? 0) > FRESH_MANAGER_MS;
      const sent = yield* runtime
        .send({
          threadId: manager,
          key: `goal-wake:${mine[mine.length - 1]!.id}`,
          text: `[Goals] Needs your judgment (use the goals-manager skill, then stop):\n${list(
            mine.map((w) => w.text),
          )}`,
          mode: "queue",
          fresh: away && session.hasHistory,
        })
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      if (sent) store.clearWakes(mine.map((w) => w.id));
    }
  });

  const watch = makeHardwareWatch();

  /** Wakes the manager the first time something is noticed, and again only after it was solved. */
  const report = (found: ReturnType<ReturnType<typeof makeHardwareWatch>>) => {
    const before = store.getMeta("notices") ?? "{}";
    const seen = Object.entries(JSON.parse(before) as Record<string, number>).filter(
      // Low memory or disk stays known until it recovers; the rest names tasks that come and go.
      ([key, at]) =>
        !found.clear.includes(key) &&
        (/^(memory|disk):/.test(key) || runtime.now() - at < NOTICE_KEPT_MS),
    );
    const known = new Map(seen);
    const manager = store.getMeta("manager");
    for (const notice of found.notices) {
      if (!manager || known.has(notice.key)) continue;
      known.set(notice.key, runtime.now());
      store.addWake(manager, notice.text);
    }
    const after = JSON.stringify(Object.fromEntries(known));
    if (after !== before) store.setMeta("notices", after);
  };

  /** Tells a session at work that the manager planned other hardware for it. */
  const replan = Effect.fnUntraced(function* (task: GoalTask, device: GoalDevice | null) {
    store.updateTask(task.id, { device });
    const changed = store.getTask(task.id)!;
    // A task still saving its notes reads this when it starts.
    if (task.status !== "working") return;
    yield* runtime
      .send({
        threadId: task.threadId!,
        key: `goal-device:${task.id}:${device}:${changed.updatedAt}`,
        text: `[Goals] ${hardwareLine(changed)} Finish a job that is already running first.`,
        mode: "auto",
      })
      .pipe(Effect.ignore);
  });

  /** Starts every ready task that its hardware allows, in goal rank order. */
  const schedule = Effect.gen(function* () {
    const hardware = yield* runtime.hardware();
    const views = store.listGoals({ finished: 0 });
    const running = () =>
      store
        .listGoals({ finished: 0 })
        .flatMap((v) => v.tasks)
        .filter((t) => STARTED.has(t.status));
    const plan = () => planOf(running(), hardware, runtime.pins);

    for (const task of running()) {
      if (task.devices === null) continue;
      if (task.device === null ? !task.devices.length : task.devices.includes(task.device)) continue;
      // It keeps the old device until one it can use instead is free.
      const next = task.devices.length > 0 ? freeDevices(plan(), task)[0] : null;
      if (next !== undefined) yield* replan(task, next);
    }

    const ready: Array<{ view: GoalView; task: GoalTask; session: SessionState | null }> = [];
    const busy = new Set(running().map((t) => t.threadId));
    for (const view of views) {
      if (view.status !== "active") continue;
      for (const task of view.tasks) {
        if (task.status !== "waiting") continue;
        const dependency = openDependency(store, task);
        if (task.held !== null) setWait(task, `On hold: ${task.held}`);
        else if (dependency !== null) setWait(task, `Waiting for ${dependency}`);
        else if (task.threadId === null) ready.push({ view, task, session: null });
        else if (busy.has(task.threadId)) setWait(task, "Next for its session");
        else {
          const session = yield* runtime.session(task.threadId);
          if (!session.exists) block(task, view, "its session was deleted or archived");
          else if (!session.idle) setWait(task, session.busy ?? "Session is busy");
          else ready.push({ view, task, session });
        }
      }
    }

    const waiting: Array<{ task: GoalTask; devices: readonly GoalDevice[] }> = [];
    const notices: Array<{ key: string; text: string }> = [];
    for (const [index, { view, task, session }] of ready.entries()) {
      if (task.threadId !== null && busy.has(task.threadId)) {
        setWait(task, "Next for its session");
        continue;
      }
      const choice = chooseDevice(
        plan(),
        task,
        ready.slice(index + 1).map((r) => r.task),
        (other) =>
          other.goalId === task.goalId
            ? `“${other.title}”`
            : (store.getGoal(other.goalId)?.title ?? other.title),
      );
      if (!choice.start) {
        setWait(task, choice.wait);
        waiting.push({ task, devices: choice.devices });
        if (choice.pinned)
          notices.push({
            key: `pins:${task.id}`,
            text: `“${task.title}” (${task.id}) can't start: its session's pins rule out every device it needs. Change either.`,
          });
        continue;
      }
      if (choice.device !== task.device) store.updateTask(task.id, { device: choice.device });
      yield* start(view, store.getTask(task.id)!, session);
      const after = store.getTask(task.id)!;
      if (STARTED.has(after.status)) busy.add(after.threadId);
    }
    const found = watch({ now: runtime.now(), plan: plan(), running: running(), waiting });
    report({ notices: [...notices, ...found.notices], clear: found.clear });
  });

  const tick = Effect.gen(function* () {
    for (const view of store.listGoals({ finished: 0 })) {
      if (view.status === "draft" || view.status === "review") continue;
      yield* settle(view);
      // Paused goals start nothing new, but work under way still finishes and reports.
      for (const task of view.tasks)
        if (STARTED.has(task.status)) yield* follow(view, task);
    }
    const views = store.listGoals({ finished: 0 }).filter((v) => v.status === "active");
    for (const view of views) advance(view);

    yield* schedule;
    yield* deliverWakes;
  });

  return {
    tick,
    answer,
    pins: runtime.pins,
    /** Tells sessions already at work that the goal changed. Later tasks read it when they start. */
    announce: Effect.fnUntraced(function* (goal: Goal) {
      for (const task of store.listTasks(goal.id)) {
        if (task.status !== "working" || task.threadId === null) continue;
        yield* runtime
          .send({
            threadId: task.threadId,
            key: `goal-changed:${task.id}:${goal.updatedAt}`,
            text: `[Goals] The goal changed. It now reads:\n\n${goalText(goal).join("\n\n")}\n\nAdjust and carry on.`,
            mode: "auto",
          })
          .pipe(Effect.ignore);
      }
    }),
    /** Accepts a goal and tidies its temporary sessions off the graph. */
    finish: Effect.fnUntraced(function* (goal: Goal) {
      store.updateGoal(goal.id, { status: "done", finishedAt: runtime.now() });
      const temporary = store
        .listTasks(goal.id)
        .flatMap((t) => (t.temporary && t.threadId ? [t.threadId] : []));
      yield* runtime.retire(temporary);
    }),
  };
};
export type GoalEngine = ReturnType<typeof makeGoalEngine>;
