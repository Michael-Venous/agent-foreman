/**
 * What in a goal waits for the owner. The board shows it and the server sends notifications from
 * it, so both read this one rule.
 */

interface NeedItem {
  readonly id: string;
  readonly taskId: string | null;
  readonly kind: string;
  readonly text: string;
  readonly files: readonly string[];
  /** The manager answers it. */
  readonly forManager: boolean;
  readonly reference?: string | null;
  readonly build?: string | null;
  /** The next task waits for the owner until then. */
  readonly holdUntil?: number | null;
  readonly status: "open" | "closed";
  readonly createdAt: number;
}

interface NeedTask {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly status: string;
  readonly wait: string | null;
  readonly summary: string | null;
  readonly files: readonly string[];
  readonly build?: string | null;
  readonly judge?: { readonly reference?: string | null | undefined } | null;
}

export interface NeedGoal {
  readonly id: string;
  readonly status: string;
  readonly summary: string | null;
  readonly accepted?: boolean;
  readonly managerReview?: boolean;
  readonly seen?: boolean;
  readonly tasks: readonly NeedTask[];
  readonly items: readonly NeedItem[];
}

export interface GoalNeed<G extends NeedGoal> {
  readonly key: string;
  readonly previews?: readonly G["items"][number][];
  readonly kind: "review" | "gate" | "question" | "session" | "look" | "result";
  readonly goal: G;
  readonly text: string;
  readonly task: G["tasks"][number] | null;
  readonly item: G["items"][number] | null;
  readonly files: readonly string[];
  readonly reference: string | null;
  /** The version the claim is about, and where it is installed. */
  readonly build: string | null;
}

/** Set by the server when only the owner can move a session on. */
export const OWNER_WAITS: ReadonlySet<string> = new Set([
  "Waiting for your answer in its chat",
  "Stopped in its chat",
]);

export const DEVIATION_PREFIX = /^Made differently from what you agreed:\s*/i;
export const isResultWithChanges = (text: string) => DEVIATION_PREFIX.test(text.trim());

const running = (task: NeedTask) => task.status === "working" || task.status === "preparing";

/** Everything in a goal that waits for the owner's eyes or word. It drives the badge. */
export function ownerNeeds<G extends NeedGoal>(goal: G): readonly GoalNeed<G>[] {
  type Item = G["items"][number];
  type Task = G["tasks"][number];
  type OwnerNeed = GoalNeed<G>;
  const tasks: readonly Task[] = goal.tasks;
  const items: readonly Item[] = goal.items;
  if (goal.status === "draft") return [];
  const needs: OwnerNeed[] = [];
  const open = goal.status !== "done";
  const passed = goal.status === "review" && !goal.accepted && !goal.managerReview;
  const add = (kind: OwnerNeed["kind"], text: string, task: Task | null, item?: Item) =>
    needs.push({
      key: item?.id ?? task?.id ?? goal.id,
      kind,
      goal,
      text,
      task,
      item: item ?? null,
      files: (item ?? task)?.files ?? [],
      reference: item?.reference ?? task?.judge?.reference ?? null,
      build: (item ? item.build : task?.build) ?? null,
    });
  for (const item of items) {
    if (item.status !== "open" || item.forManager) continue;
    // A question on a finished goal is about what is left after the owner's approval.
    if (item.kind === "look" || item.kind === "question")
      add(item.kind, item.text, tasks.find((t) => t.id === item.taskId) ?? null, item);
  }
  if (open)
    for (const task of tasks) {
      // Once the check has passed, the owner approves the goal as a whole.
      if (task.status === "gate" && passed) continue;
      if (task.status === "gate") add("gate", task.summary ?? `“${task.title}” is ready`, task);
      else if (running(task) && task.wait && OWNER_WAITS.has(task.wait))
        add("session", task.wait, task);
    }
  if (passed || (!open && goal.seen === false && !goal.managerReview)) {
    const work = tasks.filter((t) => t.status !== "cancelled" && t.kind === "work");
    needs.push({
      key: goal.id,
      kind: passed ? "review" : "result",
      goal,
      text: goal.summary ?? "Finished and checked",
      task: null,
      item: null,
      files: work.findLast((t) => t.files.length > 0)?.files ?? [],
      reference: null,
      build: work.findLast((t) => t.build)?.build ?? null,
    });
  }
  // A final submission supersedes optional progress looks on the same task.
  // Closed submissions still count so answering one never revives old previews.
  // Never merge held looks, unrelated tasks or independent decisions.
  if (!needs.some((need) => need.kind === "look")) return needs;
  const latest = new Map<string, Item>();
  for (const item of items) {
    if (
      item.kind !== "question" ||
      item.forManager ||
      !item.taskId ||
      !isResultWithChanges(item.text)
    )
      continue;
    const previous = latest.get(item.taskId);
    if (!previous || previous.createdAt < item.createdAt) latest.set(item.taskId, item);
  }
  const previews = new Map<string, Item[]>();
  const cards = needs.filter((need) => {
    if (need.kind !== "look" || !need.task || !need.item || need.item.holdUntil != null)
      return true;
    const result = latest.get(need.task.id);
    let destination: string | undefined;
    if (result && result.createdAt >= need.item.createdAt && result.status === "open")
      destination = result.id;
    else if (need.task.status === "gate") destination = passed ? goal.id : need.task.id;
    else if (need.task.status === "done" && (passed || !open)) destination = goal.id;
    else if (result && result.createdAt >= need.item.createdAt) return false;
    if (!destination) return true;
    const earlier = previews.get(destination) ?? [];
    earlier.push(need.item);
    previews.set(destination, earlier);
    return false;
  });
  return cards.map((card) => {
    const earlier = previews.get(card.key);
    return earlier ? { ...card, previews: earlier } : card;
  });
}

/** What the owner is asked now. A paused goal asks nothing until it goes on. */
export const openNeeds = <G extends NeedGoal>(goal: G): readonly GoalNeed<G>[] =>
  goal.status === "paused" ? [] : ownerNeeds(goal);

/** Work stands still until the owner answers. An early look or a finished result can wait. */
export const blocks = (need: GoalNeed<NeedGoal>) =>
  need.kind === "look" ? !!need.item?.holdUntil : need.kind !== "result";
