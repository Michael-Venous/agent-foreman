import type { Goal, GoalStore, GoalTask, GoalView } from "./GoalStore.ts";

// What ends a hold, and work that nothing will ever move. All of it is read from the board when it
// ticks: no timer, no model turn. The manager is woken once per finding, by `findStuckWork`.

/** Marks what a wake is about, so that it is dropped when that is solved before it is delivered. */
export const STUCK_WORK = "stuck-work:";
const JOB = /^job:([0-9a-f]{16})$/;
const ENDS =
  "a task (t-…), goal (g-…) or item (i-…), job:<id> of a gpu submit job, or owner for their next word on this goal";

type JobsEnded = (ids: readonly string[]) => readonly string[] | null;

const over = (task: GoalTask) => task.status === "done" || task.status === "cancelled";
const ownerKey = (goalId: string) => `owner-spoke:${goalId}`;

/** The owner answered, approved or wrote something about this goal. */
export function ownerSpoke(store: GoalStore, goalId: string, at: number): void {
  if (at > Number(store.getMeta(ownerKey(goalId)) ?? 0))
    store.setMeta(ownerKey(goalId), String(at));
}

/** What `task` itself waits for, by its own list and by its hold. */
const waitsOf = (store: GoalStore, task: GoalTask): readonly string[] => [
  ...task.after,
  ...(store.getGoal(task.goalId)?.after ?? []),
  ...(task.held !== null && task.progress.hold ? [task.progress.hold.until] : []),
  ...(task.pause?.until ? [task.pause.until] : []),
];

/** Whether `ref` can only come after `task`, so that waiting for it would never end. */
function needs(store: GoalStore, ref: string, task: GoalTask, seen = new Set<string>()): boolean {
  if (ref === task.id || ref === task.goalId) return true;
  if (seen.has(ref)) return false;
  seen.add(ref);
  const other = store.getTask(ref);
  const goal = other ? null : store.getGoal(ref);
  const item = other || goal ? null : store.getItem(ref);
  const next = other
    ? over(other)
      ? []
      : waitsOf(store, other)
    : goal
      ? goal.status === "done"
        ? []
        : [
            ...goal.after,
            ...store
              .listTasks(goal.id)
              .filter((t) => !over(t))
              .map((t) => t.id),
          ]
      : item?.status === "open" && item.fixId
        ? [item.fixId]
        : [];
  return next.some((id) => needs(store, id, task, seen));
}

/** What happened, once the end that a hold names has come. Null until then. */
function ended(
  store: GoalStore,
  task: GoalTask,
  hold: { readonly until: string; readonly at: number },
  jobsEnded: JobsEnded,
): string | null {
  const { until, at } = hold;
  if (until === "owner")
    return Number(store.getMeta(ownerKey(task.goalId)) ?? 0) > at
      ? "the owner has said something on this goal"
      : null;
  const job = JOB.exec(until)?.[1];
  if (job) return jobsEnded([job])?.join() ?? null;
  const other = store.getTask(until);
  if (other) return over(other) ? `“${other.title}” (${other.id}) is ${other.status}` : null;
  const goal = store.getGoal(until);
  if (goal) return goal.status === "done" ? `“${goal.title}” (${goal.id}) is done` : null;
  const item = store.getItem(until);
  if (item)
    return item.status === "closed"
      ? `${item.id} is settled${item.answer ? `: “${item.answer.slice(0, 200)}”` : ""}`
      : null;
  return `${until} is no longer on the board`;
}

/** The end a new hold names, when code can see it come. */
export function checkedEnd(
  store: GoalStore,
  task: GoalTask,
  text: string,
  jobsEnded: JobsEnded,
): string {
  const until = text.trim();
  if (
    until !== "owner" &&
    !JOB.test(until) &&
    !store.getTask(until) &&
    !store.getGoal(until) &&
    !store.getItem(until)
  )
    throw new Error(`Code can't see “${until}” end. Give in until ${ENDS}.`);
  if (needs(store, until, task))
    throw new Error(
      `${until} waits for ${task.id} itself, so this would never end. Name what has to happen first, or give that work its own task.`,
    );
  const already = until === "owner" ? null : ended(store, task, { until, at: 0 }, jobsEnded);
  if (already) throw new Error(`That has already ended: ${already}. Don't wait for that.`);
  return until;
}

/** Why what a pause waits for won't finish by itself, or null when it can. */
function rests(store: GoalStore, ref: string): string | null {
  const task = store.getTask(ref);
  const goal = store.getGoal(task?.goalId ?? ref);
  if (task?.pause) return `“${task.title}” (${task.id}) is paused itself`;
  return goal?.status === "paused" ? `“${goal.title}” (${goal.id}) is paused itself` : null;
}

/** The end a new pause names. Unlike a hold, it can't name work that already rests. */
export function checkedPauseEnd(
  store: GoalStore,
  task: GoalTask,
  text: string,
  jobsEnded: JobsEnded,
): string {
  const until = checkedEnd(store, task, text, jobsEnded);
  const why = rests(store, until);
  if (why) throw new Error(`${why}, so nothing would end this pause. Resume that first.`);
  return until;
}

type PauseNews = NonNullable<NonNullable<GoalTask["pause"]>["told"]>;
const pauseKey = (task: GoalTask, news: PauseNews) =>
  `${STUCK_WORK}pause:${task.id}:${task.pause!.at}:${news}`;

interface PauseEnd {
  readonly task: GoalTask;
  readonly news: PauseNews | null;
  readonly text: string;
  readonly about: string;
}

/**
 * What changed for each pause that names its end. `news` is what the manager should hear now, and
 * null when what it waits for goes on again, so that the next rest is news.
 */
export const pauseEnds = (
  store: GoalStore,
  views: readonly GoalView[],
  jobsEnded: JobsEnded,
): readonly PauseEnd[] =>
  views
    .flatMap((v) => v.tasks)
    .flatMap((task): readonly PauseEnd[] => {
      const { pause } = task;
      if (over(task) || !pause?.until || pause.told === "ended") return [];
      const { until, at } = pause;
      const done = ended(store, task, { until, at }, jobsEnded);
      const why = done ?? rests(store, until);
      const news = done !== null ? "ended" : why !== null ? "paused" : null;
      if (news === (pause.told ?? null)) return [];
      if (news === null) return [{ task, news, text: "", about: "" }];
      const next =
        news === "ended"
          ? "Resume it, or resume and pause it again until something else."
          : "It won't end by itself. Resume either one, or keep both paused; you hear it when that is over.";
      return [
        {
          ...{ task, news, about: pauseKey(task, news) },
          text: `“${task.title}” (${task.id}) is paused until ${until}, and ${why}. ${next} It was paused for: ${pause.words}`,
        },
      ];
    });

const isHeld = (task: GoalTask) =>
  task.status === "waiting" && task.held !== null && task.pause === null;
const holdKey = (task: GoalTask) =>
  `${STUCK_WORK}hold:${task.id}:${task.progress.hold?.at ?? task.held}`;

/** Holds whose end has come and whose manager hasn't heard it. */
export const endedHolds = (
  store: GoalStore,
  views: readonly GoalView[],
  jobsEnded: JobsEnded,
): ReadonlyArray<{ readonly task: GoalTask; readonly text: string; readonly about: string }> =>
  views
    .flatMap((v) => v.tasks)
    .flatMap((task) => {
      const { hold } = task.progress;
      if (!isHeld(task) || !hold || hold.told) return [];
      const what = ended(store, task, hold, jobsEnded);
      return what === null
        ? []
        : [
            {
              task,
              about: holdKey(task),
              text: `the hold on “${task.title}” (${task.id}) has ended: ${what}. Release it, or hold it again until something else. It was held for: ${task.held}`,
            },
          ];
    });

/** Unfinished tasks and goals that keep this one from starting. */
const openRefs = (store: GoalStore, task: GoalTask) =>
  [...task.after, ...(store.getGoal(task.goalId)?.after ?? [])].filter((ref) => {
    const other = store.getTask(ref);
    if (other)
      return (
        other.status !== "done" &&
        !(other.status === "cancelled" && store.getGoal(other.goalId)?.status === "done")
      );
    const goal = store.getGoal(ref);
    return goal !== null && goal.status !== "done";
  });

/** Why this hold can't end by itself, or null when it can, or when the manager heard it did. */
function endless(store: GoalStore, task: GoalTask): string | null {
  const { hold } = task.progress;
  if (hold) {
    if (hold.told || !needs(store, hold.until, task)) return null;
    return `it is held until ${hold.until}, which waits for this task itself`;
  }
  // Holds from before they named their end. What it still waits for comes first anyway.
  if (openRefs(store, task).length > 0) return null;
  return task.after.length > 0
    ? `all it was after is done (${task.after.join(", ")}) and its hold names nothing else that ends it, so as far as the board shows it waits for its own work`
    : "its hold names nothing that ends it";
}

/** Whether something can still happen to this task without the manager, or the manager knows. */
function moves(store: GoalStore, task: GoalTask): boolean {
  if (over(task)) return false;
  // Running, paused by a word of the owner, waiting for their OK, or reported when it got stuck.
  if (task.status !== "waiting" || task.pause !== null) return true;
  const elsewhere = (ref: string) => {
    const other = store.getTask(ref);
    // Work of this goal is looked at by itself.
    return other
      ? other.goalId !== task.goalId && other.status !== "cancelled"
      : ref !== task.goalId;
  };
  if (task.held !== null) {
    if (endless(store, task) !== null) return true; // Reported as a hold.
    const { hold } = task.progress;
    return hold ? !!hold.told || elsewhere(hold.until) : openRefs(store, task).some(elsewhere);
  }
  const open = openRefs(store, task);
  return open.length === 0 || open.every(elsewhere);
}

/** An active goal in which nothing runs and nothing can start. */
function idle(store: GoalStore, view: GoalView, now: number): boolean {
  if (view.status !== "active" || view.tasks.some((t) => moves(store, t))) return false;
  // Its report just told the manager what is next. Work that started after it is news again.
  const [last] = view.tasks
    .filter((t) => t.status !== "cancelled")
    .toSorted((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  if (last?.status === "done" && last.progress.blocked?.length) return false;
  // The owner has the next word, and sees that on the board.
  return !view.items.some(
    (i) =>
      i.status === "open" &&
      !i.forManager &&
      (i.kind === "question" || (i.kind === "look" && (i.holdUntil ?? 0) > now)),
  );
}

export interface StuckWork {
  readonly key: string;
  readonly goal: Goal;
  readonly text: string;
}

/** Holds that can't end and active goals that can't go on. Each key stays while it is so. */
export const unendedWork = (
  store: GoalStore,
  views: readonly GoalView[],
  now: number,
): readonly StuckWork[] =>
  views.flatMap((goal) => {
    const holds = goal.tasks.filter(isHeld).flatMap((task) => {
      const why = endless(store, task);
      return why === null
        ? []
        : [
            {
              goal,
              key: holdKey(task),
              text: `“${task.title}” (${task.id}) can't start by itself: ${why}. Release it, or hold it again with until: ${ENDS}. It was held for: ${task.held}`,
            },
          ];
    });
    if (!idle(store, goal, now)) return holds;
    const left = goal.tasks
      .filter((t) => !over(t))
      .map((t) => `${t.id} waits for ${[...new Set(waitsOf(store, t))].join(", ") || "nothing"}`);
    return [
      ...holds,
      {
        goal,
        key: `${STUCK_WORK}idle:${goal.id}`,
        text: `it is active, but nothing in it runs and nothing can start. ${
          left.length > 0 ? `${left.join("; ")}.` : "It has no unfinished task."
        } Add or free the next task, pause the goal, or finish it.`,
      },
    ];
  });

/** Whether what a waiting wake is about is still so. */
export function stillNews(store: GoalStore, key: string, now: number): boolean {
  const [kind, id = ""] = key.slice(STUCK_WORK.length).split(":");
  if (kind === "idle") {
    const goal = store.getGoal(id);
    return goal !== null && idle(store, store.view(goal), now);
  }
  const task = store.getTask(id);
  if (kind === "pause") {
    if (!task?.pause || over(task) || !task.pause.told) return false;
    return pauseKey(task, task.pause.told) === key;
  }
  return task !== null && isHeld(task) && holdKey(task) === key;
}
