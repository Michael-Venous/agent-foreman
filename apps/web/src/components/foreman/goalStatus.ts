import {
  blocks,
  isResultWithChanges,
  openNeeds,
  OWNER_WAITS,
  ownerNeeds,
  type GoalNeed,
} from "@t3tools/shared/goalNeeds";
import { gpuName } from "./deviceNames";
import type { Goal, GoalProof, GoalTask } from "./goalsStore";

export { blocks, openNeeds, ownerNeeds };

export type GoalTone =
  | "attention"
  | "working"
  | "waiting"
  | "paused"
  | "draft"
  | "done"
  | "problem";

export const liveTasks = (goal: Goal) => goal.tasks.filter((t) => t.status !== "cancelled");
const running = (task: GoalTask) => task.status === "working" || task.status === "preparing";

/** What a running task says when nothing moves until something else happens. */
const HELD = /^(Waiting for|With manager|Usage limit|Session is frozen)/;

/** One task's state as the owner sees it, before its goal starts or while it runs. */
export function taskTone(goal: Goal, task: GoalTask): GoalTone {
  if (goal.status === "draft") return "draft";
  if (task.status === "done") return "done";
  // Nothing in a paused goal asks for the owner, as in `toCheck`.
  if (goal.status === "paused") return "paused";
  if (task.status === "gate") return "attention";
  if (task.status === "stuck") return task.pause ? "paused" : "problem";
  if (task.pause) return "paused";
  if (!running(task)) return "waiting";
  const asked = goal.items.filter(
    (i) => i.taskId === task.id && i.kind === "question" && i.status === "open",
  );
  if (asked.some((i) => !i.forManager) || (task.wait && OWNER_WAITS.has(task.wait)))
    return "attention";
  // The manager answers it. Only work that failed is a problem.
  return asked.length > 0 || (task.wait && HELD.test(task.wait)) ? "waiting" : "working";
}

/** Assignment and eligibility are different, especially for multi-device jobs. */
export function taskDevice(task: GoalTask): string | null {
  if (
    task.status === "done" ||
    task.status === "cancelled" ||
    task.status === "stuck" ||
    task.pause ||
    task.held
  )
    return null;
  const { devices, has = [] } = task;
  if (has.length && (running(task) || !task.allDevices || has.length === devices?.length)) {
    return `${running(task) ? "Assigned" : "Next on"} ${has.map(gpuName).join(" + ")}`;
  }
  if (!devices?.length) return null;
  if (task.shared && running(task)) return `Shared ${devices.map(gpuName).join(" + ")}`;
  if (task.maxDevices && task.maxDevices > 1 && devices.length > 1)
    return `Needs one of ${devices.map(gpuName).join(", ")} (up to ${Math.min(task.maxDevices, devices.length)})`;
  return `Needs ${devices.map(gpuName).join(task.allDevices ? " + " : " or ")}`;
}

/** Show every current assignment, but never advertise the whole backlog as active hardware. */
export function goalDevices(goal: Goal, first?: GoalTask): string[] {
  if (goal.status !== "active") return [];
  const tasks = liveTasks(goal).filter(
    (t) => t.status !== "done" && t.status !== "stuck" && !t.pause && !t.held,
  );
  const assigned = tasks.filter((t) => t.has?.length || (running(t) && t.shared));
  if (assigned.length) return [...new Set(assigned.map(taskDevice).filter((d) => d !== null))];
  const next = first ?? tasks.find(running) ?? tasks.find((t) => t.status === "waiting");
  const label = next && taskDevice(next);
  return label ? [label] : [];
}

export function taskHardware(task: GoalTask): string | null {
  if (task.status === "done" || task.status === "cancelled" || task.status === "stuck") return null;
  return [taskDevice(task), task.heavy ? "much memory" : null].filter(Boolean).join(", ") || null;
}

/** Work a goal left behind that isn't done yet, with the task that has it or without one. */
export const looseEnds = (goal: Goal) =>
  goal.items.filter((i) => i.kind === "leftover" && i.status === "open");

/** Whether one button can rest this task or let it go on. */
export const canPause = (goal: Goal, task: GoalTask) =>
  goal.status !== "draft" &&
  goal.status !== "done" &&
  (!!task.pause || running(task) || task.status === "stuck" || task.status === "waiting");

/** "Paused", with who did it and their words where that says more. */
export function pauseText({ pause }: GoalTask): string {
  if (!pause) return "";
  const who = `Paused${pause.by === "manager" ? " by the manager" : ""}`;
  return pause.words === "Paused on the board" ? who : `${who}: “${pause.words}”`;
}

/** What "ask me before …" in a chat keeps back. */
export const heldSteps = (task: GoalTask) =>
  task.status === "done" || task.status === "cancelled"
    ? []
    : (task.words ?? []).filter((w) => w.kind === "before");

/** "1 of 4 paused", or null when all its work may go on. */
export function pausedTasks(goal: Goal): string | null {
  const tasks = liveTasks(goal).filter((t) => t.kind === "work");
  const paused = tasks.filter((t) => t.pause && t.status !== "done").length;
  return paused > 0 && goal.status !== "done" ? `${paused} of ${tasks.length} paused` : null;
}

/** One requirement's proof: what its verdict stands on first, then the newest. */
export const proofOf = (goal: Goal, line: Goal["doneWhen"][number]): readonly GoalProof[] =>
  goal.proofs
    .filter((p) => p.criterionId === line.id)
    .toSorted((a, b) => Number(b.id === line.metBy) - Number(a.id === line.metBy) || b.at - a.at);

/** "0 of 5 met · 5 on some platforms": partial proof shows, but never counts as met. */
export function metCount(goal: Goal): string {
  const met = goal.doneWhen.filter((line) => line.met).length;
  const partly = goal.doneWhen.filter(
    (line) => !line.met && goal.coverage?.[line.id]?.some((p) => p.state === "met"),
  ).length;
  return `${met} of ${goal.doneWhen.length} met${partly > 0 ? ` · ${partly} on some platforms` : ""}`;
}

/** Proof that belongs to no requirement in the list. It is shown apart instead of guessed at. */
export const unmatchedProof = (goal: Goal) =>
  goal.proofs.filter((p) => !goal.doneWhen.some((c) => c.id === p.criterionId));

/** The list as the server reads it: an id in front keeps that requirement when it is reworded. */
export const requirementLines = (
  rows: ReadonlyArray<{ readonly id: string | null; readonly text: string }>,
): readonly string[] =>
  rows.flatMap(({ id, text }) =>
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, index) => (id !== null && index === 0 ? `${id}: ${line}` : line)),
  );

export type OwnerNeed = GoalNeed<Goal>;

export type CheckType = "ready" | "partial" | "blocked" | "decision" | "preview";

export function checkType({ kind, task, text, goal }: OwnerNeed): CheckType {
  // A closed handoff can have open follow-ups. Acknowledgement is not a decision.
  if (kind === "result" && goal.status === "done") return "ready";
  if (kind === "look") return "preview";
  if (kind === "session") return text === "Stopped in its chat" ? "blocked" : "decision";
  if (kind === "question") {
    if (isResultWithChanges(text)) return "partial";
    if (
      task?.status === "stuck" ||
      /\b(?:blocked|cannot (?:continue|proceed|start)|can['’]t (?:continue|proceed|start)|crashed|out of memory|access denied)\b/i.test(
        text,
      )
    )
      return "blocked";
    return "decision";
  }
  const missed = (t: GoalTask) => /below the minimum|target missed/i.test(t.standing ?? "");
  return (
    task ? missed(task) : goal.doneWhen.some((line) => !line.met) || liveTasks(goal).some(missed)
  )
    ? "partial"
    : "ready";
}

/** The one list of what the owner has to check: active goals first (paused goals stay quiet), what holds up work first, then oldest first. */
export function toCheck(goals: readonly Goal[]): readonly OwnerNeed[] {
  const since = (need: OwnerNeed) =>
    need.item?.createdAt ?? need.task?.startedAt ?? need.goal.finishedAt ?? 0;
  const priority = (need: OwnerNeed) => (checkType(need) === "blocked" ? 2 : Number(blocks(need)));
  return goals
    .flatMap(openNeeds)
    .toSorted((a, b) => priority(b) - priority(a) || since(a) - since(b));
}

/** Open checks on paused goals, kept quiet so pausing a goal stops nagging at the top. */
export function pausedToCheck(goals: readonly Goal[]): readonly OwnerNeed[] {
  const since = (need: OwnerNeed) =>
    need.item?.createdAt ?? need.task?.startedAt ?? need.goal.finishedAt ?? 0;
  return goals
    .filter((goal) => goal.status === "paused")
    .flatMap(ownerNeeds)
    .toSorted((a, b) => Number(blocks(b)) - Number(blocks(a)) || since(a) - since(b));
}

/** Follow both explicit dependencies and the task answering a question. A cycle
 * or a dependency outside this goal cannot by itself establish a hold. */
function heldWork(goal: Goal): GoalTask | undefined {
  const first = goal.tasks.find((t) => t.held && t.status === "waiting");
  if (!first) return;
  const remaining = liveTasks(goal).filter((t) => t.status !== "done");
  const held = new Set(remaining.filter((t) => t.held).map((t) => t.id));
  const finished = new Set(goal.tasks.filter((t) => t.status === "done").map((t) => t.id));
  const questions = goal.items.filter((i) => i.kind === "question" && i.status === "open");
  let previous = 0;
  while (previous < held.size) {
    previous = held.size;
    for (const task of remaining) {
      if (held.has(task.id) || task.pause) continue;
      const fixes = questions.filter((i) => i.taskId === task.id).map((i) => i.fixId);
      if (task.status !== "waiting" && !(running(task) && fixes.length)) continue;
      const refs = [...task.after.filter((id) => !finished.has(id)), ...fixes];
      if (refs.length && refs.every((id) => id && held.has(id))) held.add(task.id);
    }
  }
  return held.size === remaining.length ? first : undefined;
}

export function goalStatus(
  goal: Goal,
  goals: readonly Goal[] = [goal],
): { readonly tone: GoalTone; readonly label: string } {
  if (goal.status === "draft") return { tone: "draft", label: "Draft" };
  if (goal.status === "done") return { tone: "done", label: "Done" };
  if (goal.managerReview && goal.status === "review" && !ownerNeeds(goal).some(blocks))
    return { tone: "waiting", label: "With manager" };
  if (goal.status === "review")
    return goal.accepted
      ? { tone: "waiting", label: "Settling loose ends" }
      : { tone: "attention", label: "Ready for you" };
  if (goal.status === "paused") return { tone: "paused", label: "Paused" };
  if (ownerNeeds(goal).some(blocks)) return { tone: "attention", label: "Needs you" };
  const tasks = liveTasks(goal);
  const tones = tasks.map((t) => taskTone(goal, t));
  if (tones.includes("problem")) return { tone: "problem", label: "Manager is on it" };
  const now = tasks[tones.indexOf("working")];
  if (now) return { tone: "working", label: now.kind === "check" ? "Being checked" : "Working" };
  if (
    goal.items.some(
      (i) =>
        i.kind === "question" &&
        i.status === "open" &&
        i.forManager &&
        !goals.some((g) =>
          g.tasks.some((t) => t.id === i.fixId && t.status !== "done" && t.status !== "cancelled"),
        ),
    )
  )
    return { tone: "waiting", label: "With manager" };
  if (heldWork(goal)) return { tone: "paused", label: "On hold" };
  const paused = pausedTasks(goal);
  if (paused && !tones.includes("waiting")) return { tone: "paused", label: paused };
  return {
    tone: "waiting",
    label: paused ?? (tasks.length === 0 ? "Being planned" : "Waiting"),
  };
}

/** One line on what is happening now, for a closed card. */
export function goalNow(goal: Goal, first?: GoalTask): string {
  if (goal.status === "draft") return goal.result;
  if (goal.managerReview) return "Preparing the handoff";
  if (goal.status === "done" || goal.status === "review")
    return (
      goal.summary ||
      liveTasks(goal).findLast((t) => t.status === "done" && !!t.summary)?.summary ||
      "Outcome pending"
    );
  const need = openNeeds(goal).find(blocks);
  if (need) return need.text;
  const held = goal.status === "active" && heldWork(goal);
  if (held) return `${held.title}: ${held.held}`;
  const tasks = liveTasks(goal);
  const current =
    tasks.find((t) => t.status === "stuck" && !t.pause) ??
    first ??
    tasks.find((t) => running(t) && !t.pause) ??
    tasks.find((t) => t.pause) ??
    tasks.find((t) => t.status === "waiting");
  if (!current) return goal.result;
  return current.wait ? `${current.title}: ${current.wait}` : current.title;
}

export function goalProgress(goal: Goal): { readonly done: number; readonly total: number } {
  const work = liveTasks(goal).filter((t) => t.kind === "work");
  return { done: work.filter((t) => t.status === "done").length, total: work.length };
}

/** Goals that have to finish before this one, or one of its tasks, can start. */
export function goalsBefore(goal: Goal, goals: readonly Goal[]): readonly Goal[] {
  const refs = new Set([...goal.after, ...liveTasks(goal).flatMap((t) => t.after)]);
  return goals.filter(
    (g) =>
      g.id !== goal.id &&
      g.status !== "done" &&
      (refs.has(g.id) || g.tasks.some((t) => refs.has(t.id) && t.status !== "done")),
  );
}

export const ORDER: Record<GoalTone, number> = {
  attention: 0,
  problem: 1,
  working: 2,
  waiting: 3,
  paused: 4,
  draft: 5,
  done: 6,
};

/** What an unloaded session's card says about its task, because no live record can. */
const UNLOADED: Record<GoalTone, string> = {
  attention: "Needs you",
  working: "Working",
  waiting: "Waiting",
  paused: "Paused",
  draft: "Draft",
  done: "Done",
  problem: "Needs help",
};
/** The task and goal to name a session by while its live record is missing: its job, or its last one. */
export function unloadedSession(
  goals: readonly Goal[],
  threadId: string,
): { readonly title: string; readonly goal: string; readonly label: string } | null {
  const work =
    taskOfSession(goals, threadId) ??
    goals
      .flatMap((goal) => liveTasks(goal).map((task) => ({ goal, task })))
      .filter(({ task }) => task.threadId === threadId)
      .toSorted((a, b) => (b.task.startedAt ?? 0) - (a.task.startedAt ?? 0))[0];
  return work
    ? {
        title: work.task.title,
        goal: work.goal.title,
        label: UNLOADED[taskTone(work.goal, work.task)],
      }
    : null;
}

/** What a session is working on now, or was paused in, or waits to start, for its node. */
export function taskOfSession(
  goals: readonly Goal[],
  threadId: string,
): { readonly goal: Goal; readonly task: GoalTask; readonly paused: boolean } | null {
  const own = goals.flatMap((goal) =>
    goal.status === "done"
      ? []
      : goal.tasks.filter((t) => t.threadId === threadId).map((task) => ({ goal, task })),
  );
  // A session may also have older work in a paused goal. Show its current job first.
  const current =
    own.find(({ goal, task }) => goal.status === "active" && !task.pause && running(task)) ??
    own.find(({ task: t }) => running(t) || t.status === "stuck" || t.status === "gate") ??
    own.find(({ task: t }) => t.pause && t.status === "waiting") ??
    own.find(({ goal: g, task: t }) => g.status === "active" && t.status === "waiting") ??
    own.find(({ goal, task }) => goal.status === "paused" && task.status === "waiting");
  return current ? { ...current, paused: taskTone(current.goal, current.task) === "paused" } : null;
}
