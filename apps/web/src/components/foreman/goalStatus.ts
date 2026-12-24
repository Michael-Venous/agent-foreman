import type { Goal, GoalItem, GoalTask } from "./goalsStore";

export type GoalTone = "attention" | "working" | "waiting" | "draft" | "done" | "problem";

/** Set by the server when only the owner can move a session on. */
const OWNER_WAITS = new Set(["Waiting for your answer in its chat", "Stopped in its chat"]);

export const liveTasks = (goal: Goal) => goal.tasks.filter((t) => t.status !== "cancelled");
const running = (task: GoalTask) => task.status === "working" || task.status === "preparing";

/** What a running task says when nothing moves until something else happens. */
const HELD = /^(Waiting for|Usage limit|Session is frozen)/;

/** One task's state as the owner sees it, before its goal starts or while it runs. */
export function taskTone(goal: Goal, task: GoalTask): GoalTone {
  if (goal.status === "draft") return "draft";
  if (task.status === "done") return "done";
  if (task.status === "gate") return "attention";
  if (task.status === "stuck") return "problem";
  if (!running(task)) return "waiting";
  const asked = goal.items.filter(
    (i) => i.taskId === task.id && i.kind === "question" && i.status === "open",
  );
  if (asked.some((i) => !i.forManager) || (task.wait && OWNER_WAITS.has(task.wait)))
    return "attention";
  if (asked.some((i) => i.fixId === null)) return "problem";
  return asked.length > 0 || (task.wait && HELD.test(task.wait)) ? "waiting" : "working";
}

const deviceName = (id: string) => (id === "mac" ? "Mac" : id);

/** The hardware a task has or needs, or null when there is nothing to say. */
export function taskHardware(task: GoalTask): string | null {
  if (task.status === "done" || task.status === "cancelled") return null;
  const names = (devices: readonly string[], word: string) =>
    devices.map(deviceName).join(` ${word} `);
  const { devices, has = [] } = task;
  const device = !devices?.length
    ? null
    : task.shared
      ? `Shares the ${names(devices, "and")}`
      : has.length > 0 && (running(task) || !task.allDevices)
        ? `${running(task) ? "Has" : "Next on"} the ${names(has, "and")}`
        : `Needs the ${names(devices, task.allDevices ? "and" : "or")}`;
  return [device, task.heavy ? "much memory" : null].filter(Boolean).join(", ") || null;
}

/** Work a goal left behind that the manager still has to give to someone or drop. */
export const looseEnds = (goal: Goal) =>
  goal.items.filter((i) => i.kind === "leftover" && i.status === "open");

export interface OwnerNeed {
  readonly key: string;
  readonly kind: "review" | "gate" | "question" | "session";
  readonly text: string;
  readonly task: GoalTask | null;
  readonly item: GoalItem | null;
}

/** Everything in a goal that waits for the owner, and nothing else. It drives the badge. */
export function ownerNeeds(goal: Goal): readonly OwnerNeed[] {
  if (goal.status === "draft" || goal.status === "done") return [];
  const needs: OwnerNeed[] = [];
  for (const item of goal.items)
    if (item.kind === "question" && item.status === "open" && !item.forManager)
      needs.push({
        key: item.id,
        kind: "question",
        text: item.text,
        task: goal.tasks.find((t) => t.id === item.taskId) ?? null,
        item,
      });
  for (const task of goal.tasks) {
    if (task.status === "gate")
      needs.push({
        key: task.id,
        kind: "gate",
        text: task.summary ?? `“${task.title}” is ready`,
        task,
        item: null,
      });
    else if (running(task) && task.wait && OWNER_WAITS.has(task.wait))
      needs.push({ key: task.id, kind: "session", text: task.wait, task, item: null });
  }
  if (goal.status === "review" && !goal.accepted)
    needs.push({
      key: goal.id,
      kind: "review",
      text: goal.summary ?? "Finished and checked",
      task: null,
      item: null,
    });
  return needs;
}

export function goalStatus(goal: Goal): { readonly tone: GoalTone; readonly label: string } {
  if (goal.status === "draft") return { tone: "draft", label: "Draft" };
  if (goal.status === "done")
    return { tone: "done", label: goal.seen === false ? "Done, new" : "Done" };
  if (goal.status === "review")
    return goal.accepted
      ? { tone: "waiting", label: "Settling loose ends" }
      : { tone: "attention", label: "Ready for you" };
  if (ownerNeeds(goal).length > 0) return { tone: "attention", label: "Needs you" };
  if (goal.status === "paused") return { tone: "waiting", label: "Paused" };
  const tasks = liveTasks(goal);
  const tones = tasks.map((t) => taskTone(goal, t));
  if (tones.includes("problem")) return { tone: "problem", label: "Manager is on it" };
  const now = tasks[tones.indexOf("working")];
  if (now) return { tone: "working", label: now.kind === "check" ? "Being checked" : "Working" };
  return { tone: "waiting", label: tasks.length === 0 ? "Being planned" : "Waiting" };
}

/** One line on what is happening now, for a closed card. */
export function goalNow(goal: Goal): string {
  if (goal.status === "draft") return goal.result;
  if (goal.status === "done" || goal.status === "review") return goal.summary ?? goal.result;
  const need = ownerNeeds(goal)[0];
  if (need) return need.text;
  const tasks = liveTasks(goal);
  const current =
    tasks.find((t) => t.status === "stuck") ??
    tasks.find(running) ??
    tasks.find((t) => t.status === "waiting");
  if (!current) return goal.result;
  return current.wait ? `${current.title}: ${current.wait}` : current.title;
}

export function goalProgress(goal: Goal): { readonly done: number; readonly total: number } {
  const work = liveTasks(goal).filter((t) => t.kind === "work");
  return { done: work.filter((t) => t.status === "done").length, total: work.length };
}

export const ORDER: Record<GoalTone, number> = {
  attention: 0,
  problem: 1,
  working: 2,
  waiting: 3,
  draft: 4,
  done: 5,
};

/** Sections in reading order: what needs the owner, what runs, what is planned, what is finished. */
export function goalSections(goals: readonly Goal[]) {
  const of = (test: (goal: Goal) => boolean) => goals.filter(test);
  const tone = (goal: Goal) => goalStatus(goal).tone;
  return [
    { name: "Needs you", goals: of((g) => tone(g) === "attention") },
    { name: "New results", goals: of((g) => g.status === "done" && g.seen === false) },
    {
      name: "In progress",
      goals: of((g) => ["problem", "working", "waiting"].includes(tone(g))).toSorted(
        (a, b) => ORDER[tone(a)] - ORDER[tone(b)] || a.rank - b.rank,
      ),
    },
    { name: "Drafts", goals: of((g) => g.status === "draft") },
    { name: "Done", goals: of((g) => g.status === "done" && g.seen !== false) },
  ].filter((section) => section.goals.length > 0);
}

/** The goal a session is working on now, for its node. */
export function goalOfSession(goals: readonly Goal[], threadId: string): Goal | null {
  return (
    goals.find((g) =>
      g.tasks.some(
        (t) => t.threadId === threadId && (running(t) || t.status === "stuck" || t.status === "gate"),
      ),
    ) ?? null
  );
}
