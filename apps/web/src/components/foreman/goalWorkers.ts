import type { Goal, GoalTask } from "./goalsStore";
import { goalProgress, ORDER, taskTone, type GoalTone } from "./goalStatus";

/** A goal's temporary sessions on the graph. They fold into the goal unless the owner opens them. */
export interface GoalWorkers {
  readonly nodes: readonly string[];
  /** The strongest state of any of them. */
  readonly tone: GoalTone;
  /** "2 · 4/10": how many there are, and how far the goal's work is. */
  readonly text: string;
  /** The same in words, with what stands still. */
  readonly title: string;
}

const STATES: Record<GoalTone, string> = {
  attention: "needs you",
  problem: "needs help",
  working: "working",
  waiting: "waiting",
  paused: "paused",
  draft: "not started",
  done: "done",
};

/**
 * The sessions that the board made for one task of an open goal, by goal. One that got more work is
 * a lasting session, so it keeps its card, and so does everything in `keep`.
 */
export function goalWorkers(
  goals: readonly Goal[],
  nodeOf: (threadId: string) => string,
  onGraph: ReadonlySet<string>,
  keep: ReadonlySet<string>,
): ReadonlyMap<string, GoalWorkers> {
  const jobs = new Map<string, Array<{ readonly goal: Goal; readonly task: GoalTask }>>();
  for (const goal of goals)
    for (const task of goal.tasks)
      if (task.threadId)
        jobs.set(task.threadId, [...(jobs.get(task.threadId) ?? []), { goal, task }]);
  const found = new Map<string, Array<{ readonly nodeId: string; readonly tone: GoalTone }>>();
  for (const [threadId, [job, more]] of jobs) {
    if (!job || more || !job.task.temporary || job.goal.status === "done") continue;
    const nodeId = nodeOf(threadId);
    if (!onGraph.has(nodeId) || keep.has(nodeId)) continue;
    const { goal, task } = job;
    const tone = task.status === "cancelled" ? "done" : taskTone(goal, task);
    found.set(goal.id, [...(found.get(goal.id) ?? []), { nodeId, tone }]);
  }
  return new Map(
    goals.flatMap((goal) => {
      const workers = found.get(goal.id)?.toSorted((a, b) => ORDER[a.tone] - ORDER[b.tone]);
      if (!workers) return [];
      const { done, total } = goalProgress(goal);
      const tones = [...new Set(workers.map((w) => w.tone))];
      return [
        [
          goal.id,
          {
            nodes: workers.map((w) => w.nodeId),
            tone: workers[0]!.tone,
            text: `${workers.length} · ${done}/${total}`,
            title: `${workers.length} temporary ${workers.length === 1 ? "session" : "sessions"} (${tones
              .map((tone) => `${workers.filter((w) => w.tone === tone).length} ${STATES[tone]}`)
              .join(", ")}). ${done} of ${total} tasks done`,
          },
        ] as const,
      ];
    }),
  );
}
