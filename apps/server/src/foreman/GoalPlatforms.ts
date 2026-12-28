import { ALL, decides, platformName, same, type Evidence } from "./GoalProof.ts";
import type { Goal, GoalCriterion, GoalProof, GoalStore, GoalTask, GoalView } from "./GoalStore.ts";

/**
 * What stands for one platform of a requirement. reported: shown, but the check hasn't judged it.
 * redoing: the work it was shown with was reopened.
 */
export interface PlatformState {
  readonly name: string;
  readonly state: "met" | "not met" | "reported" | "redoing" | "open";
}

type Shown = Pick<GoalView, "proofs" | "tasks">;

const settled = (task: GoalTask | undefined) =>
  !task || ["done", "gate", "cancelled"].includes(task.status);

/** The newest verdict on each platform counts. Older ones stay in the list of proofs. */
export function platformStates(
  { proofs, tasks }: Shown,
  criterion: GoalCriterion,
  /** Its own verdicts count while it still works. */
  reporting?: string,
): readonly PlatformState[] {
  return (criterion.platforms ?? []).map((name) => {
    const own = proofs.filter(
      (p) =>
        p.criterionId === criterion.id &&
        p.platform === name &&
        p.wording !== null &&
        same(p.wording, criterion.text),
    );
    const judged = own.filter((p) => p.met !== null);
    const at = Math.max(...judged.map((p) => p.at));
    const last = judged.filter((p) => p.at === at);
    const state =
      last.length === 0
        ? own.length > 0
          ? "reported"
          : "open"
        : last.some((p) => !p.met)
          ? "not met"
          : last.every(
                (p) => p.taskId === reporting || settled(tasks.find((t) => t.id === p.taskId)),
              )
            ? "met"
            : "redoing";
    return { name, state };
  });
}

/** Per requirement with platforms, for the board. */
export const coverageOf = (goal: Pick<Goal, "doneWhen"> & Shown) =>
  Object.fromEntries(
    goal.doneWhen.flatMap((c) => (c.platforms ? [[c.id, platformStates(goal, c)]] : [])),
  );

/** "RX 7600 met, M4 open; not compared across platforms yet" */
export function coverageLine(goal: Shown, criterion: GoalCriterion): string {
  const states = platformStates(goal, criterion);
  const line = states.map((s) => `${s.name} ${s.state}`).join(", ");
  return !criterion.met && states.every((s) => s.state === "met")
    ? `${line}; not compared across platforms yet`
    : line;
}

/** Questions that may still change whether this requirement is met. */
const blockers = (store: GoalStore, goal: Goal, task: GoalTask, criterion: GoalCriterion) => {
  const ids = new Set(goal.doneWhen.map((c) => c.id));
  return store.listItems(goal.id).filter(
    (i) =>
      i.kind === "question" &&
      i.status === "open" &&
      // A final report closes its task's own plain questions.
      (i.taskId !== task.id || i.parts !== null) &&
      // Parts by name can be about anything, so only ids of other requirements exclude it.
      !(i.parts?.length && i.parts.every((p) => ids.has(p) && p !== criterion.id)),
  );
};

const NUDGED = "platform-asked:";

/**
 * Refuses a verdict on more than was shown: one without a platform where platforms are named, or
 * one on all of them before each has its own.
 */
export function checkPlatforms(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  evidence: readonly Evidence[] | undefined,
  now: number,
): void {
  const entries = (evidence ?? []).map((e) => {
    const target = goal.doneWhen.find((c) => c.id === String(e.item).trim());
    return { ...e, target, on: platformName(target, e.platform) };
  });
  const deciding = decides(goal, task);
  for (const { target, platform, on, met } of entries) {
    const named = target?.platforms?.join(", ");
    if (platform !== undefined && !named)
      throw new Error(
        `Nothing was saved. ${target ? `${target.id} names no platforms` : "platform needs the id of a requirement as item"}. Leave platform out. If this proof covers only part of a requirement, leave met out too, say in text what it covers and ask the manager to set platforms on it.`,
      );
    if (named && platform !== undefined && on === null)
      throw new Error(
        `Nothing was saved. ${target!.id} has no platform “${platform}”. Use one of: ${named}, or ${ALL} for the comparison across them.`,
      );
    if (named && platform === undefined && met !== undefined)
      throw new Error(
        `Nothing was saved. ${target!.id} is judged on each platform. Add platform to each verdict: ${named}. Only ${ALL}, after comparing them, meets the whole requirement.`,
      );
  }
  if (!deciding) return;

  const tasks = store.listTasks(goal.id);
  const before = store
    .listProofs(goal.id)
    // An independent check sees every platform for itself.
    .filter((p) => task.kind !== "check" || p.taskId === task.id);
  const proofs: readonly GoalProof[] = [
    ...before,
    ...entries.flatMap(({ target, on, met, text }) =>
      target && on !== null
        ? [
            {
              ...{ id: "", goalId: goal.id, criterionId: target.id, taskId: task.id, text },
              ...{ proof: null, met: met ?? null, platform: on, wording: target.text },
              at: Math.max(now, ...before.map((p) => p.at + 1)),
            },
          ]
        : [],
    ),
  ];
  for (const { target, on, met } of entries) {
    if (!target || on !== ALL || !met) continue;
    const lacks = platformStates({ proofs, tasks }, target, task.id).filter(
      (s) => s.state !== "met",
    );
    if (lacks.length > 0)
      throw new Error(
        `Nothing was saved. ${target.id} can't be met on ${ALL} platforms: ${lacks.map((s) => `${s.name} is ${s.state}`).join(", ")}. ${task.kind === "check" ? "Judge each platform yourself in this report" : "Each needs its own proof first"}, or say met: false with what is missing.`,
      );
    const open = blockers(store, goal, task, target);
    if (open.length > 0)
      throw new Error(
        `Nothing was saved. ${target.id} can't be met on ${ALL} platforms while these are open: ${open.map((i) => `${i.id} “${i.text.slice(0, 100)}”`).join("; ")}. Say met: false until they are settled.`,
      );
  }

  // Goals from before platforms, or where nobody named them: the planned devices show the risk.
  const claimed = entries.filter((e) => e.met && e.target && !e.target.platforms);
  if (task.kind === "check" || claimed.length === 0 || !task.devices?.length) return;
  const elsewhere = tasks.filter(
    (t) =>
      t.id !== task.id &&
      t.kind === "work" &&
      !["done", "cancelled"].includes(t.status) &&
      !!t.devices?.length &&
      !t.devices.some((d) => task.devices!.includes(d)),
  );
  if (elsewhere.length === 0 || store.getMeta(NUDGED + task.id)) return;
  store.setMeta(NUDGED + task.id, "yes");
  throw new Error(
    `Nothing was saved. Met counts for the whole goal, and work on other devices isn't finished: ${elsewhere.map((t) => `“${t.title}” (${t.id})`).join("; ")}. Where your proof covers only your device, leave met out, say so in text and ask the manager to set platforms. Where it covers the whole requirement, report the same again.`,
  );
}

/** Work that is redone can change what its platforms showed, so they are compared again after it. */
export function reopenPlatforms(store: GoalStore, task: GoalTask): void {
  const goal = store.getGoal(task.goalId)!;
  const shown = new Set(
    store.listProofs(goal.id).flatMap((p) => (p.taskId === task.id ? [p.criterionId] : [])),
  );
  const hit = (c: GoalCriterion) => !!c.platforms && c.met && shown.has(c.id);
  if (goal.doneWhen.some(hit))
    store.updateGoal(goal.id, {
      doneWhen: goal.doneWhen.map((c) => (hit(c) ? { ...c, met: false, metBy: null } : c)),
    });
}

/**
 * Names the platforms of these requirements, or of all. A verdict from before was not about each of
 * them, so it is open again; its proof stays. An empty list makes it a plain requirement.
 */
export function setPlatforms(
  doneWhen: readonly GoalCriterion[],
  names: readonly string[],
  ids?: readonly string[],
): readonly GoalCriterion[] {
  const platforms = names.map((n) => n.replace(/\s+/g, " ").trim()).filter(Boolean);
  const keys = platforms.map((n) => n.toLowerCase());
  if (platforms.length === 1)
    throw new Error("One platform needs no list. Name at least two, or [] for none.");
  if (new Set(keys).size !== keys.length) throw new Error("A platform is in the list twice.");
  if (keys.includes(ALL)) throw new Error(`“${ALL}” is the word for the comparison across them.`);
  const lost = (ids ?? []).filter((id) => !doneWhen.some((c) => c.id === id));
  if (lost.length > 0) throw new Error(`This goal has no requirement ${lost.join(", ")}.`);
  const key = (list: readonly string[] = []) =>
    list
      .map((n) => n.toLowerCase())
      .sort()
      .join("\n");
  return doneWhen.map((c) => {
    if ((ids && !ids.includes(c.id)) || key(c.platforms) === key(platforms)) return c;
    const { platforms: _, ...plain } = c;
    return {
      ...{ ...plain, met: false, metBy: null },
      ...(platforms.length > 0 ? { platforms } : {}),
    };
  });
}
