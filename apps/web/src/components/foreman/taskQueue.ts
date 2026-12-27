import { liveTasks, taskTone, type GoalTone } from "./goalStatus";
import type { Goal, GoalBoard, GoalTask } from "./goalsStore";

export interface QueueEntry {
  goal: Goal;
  task: GoalTask;
  tone: GoalTone;
}

export function taskQueue({ goals, queueOrder }: Pick<GoalBoard, "goals" | "queueOrder">) {
  const positions = new Map(queueOrder?.map((id, index) => [id, index]));
  const active: QueueEntry[] = [];
  const queued: QueueEntry[] = [];
  const waiting: QueueEntry[] = [];
  const attention: QueueEntry[] = [];
  const paused: QueueEntry[] = [];
  const done: QueueEntry[] = [];
  const unplanned: Goal[] = [];
  // Older servers send goals by rank and tasks in creation order. Never put a
  // dependent task ahead of the work it needs just because its goal ranks higher.
  const unfinished = new Set(
    goals
      .filter((g) => g.status !== "done")
      .flatMap((g) => [
        g.id,
        ...liveTasks(g)
          .filter((t) => t.status !== "done")
          .map((t) => t.id),
      ]),
  );
  for (const goal of goals) {
    const tasks = liveTasks(goal);
    if (
      goal.status !== "done" &&
      (goal.status === "draft" || tasks.every((t) => t.status === "done"))
    ) {
      unplanned.push(goal);
    }
    for (const task of tasks) {
      const tone = taskTone(goal, task);
      const entry = { goal, task, tone };
      if (task.status === "done") done.push(entry);
      else if (goal.status === "done" || goal.status === "draft") continue;
      else if (goal.status === "paused" || task.pause || task.held) paused.push(entry);
      else if (tone === "attention" || tone === "problem") attention.push(entry);
      else if (positions.has(task.id)) queued.push(entry);
      else if (
        tone === "working" ||
        (task.status === "working" &&
          task.has?.length &&
          !task.wait?.startsWith("Waiting for a job still running"))
      )
        active.push(entry);
      else if (
        queueOrder === undefined &&
        goal.status === "active" &&
        task.wait !== "Next for its session" &&
        ![...goal.after, ...task.after].some((id) => unfinished.has(id)) &&
        (task.status === "waiting" || (!!task.devices?.length && !task.has?.length))
      )
        queued.push(entry);
      else waiting.push(entry);
    }
  }
  if (queueOrder) queued.sort((a, b) => positions.get(a.task.id)! - positions.get(b.task.id)!);
  return { active, queued, waiting, attention, paused, done, unplanned };
}
