// Run in each checkout with Node 26.14. No app or user state is needed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { GoalStore } = await import(
  pathToFileURL(join(process.cwd(), "apps/server/src/foreman/GoalStore.ts"))
);
const dir = mkdtempSync(join(tmpdir(), "goal-open-"));
const percentile = (samples, q) =>
  Number(samples.toSorted((a, b) => a - b)[Math.floor(q * samples.length)].toFixed(3));
const time = (fn) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};
const measure = (fn) => {
  for (let i = 0; i < 15; i++) fn();
  const samples = Array.from({ length: 150 }, () => time(fn));
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) };
};

try {
  const startup = Array.from({ length: 10 }, (_, i) =>
    time(() => new GoalStore(join(dir, i + ".sqlite")).close()),
  );
  const db = new GoalStore(":memory:");
  // Synthetic records match counts observed on 26 December, with no owner content.
  for (let i = 0; i < 25; i++) {
    const g = db.createGoal({ title: "G" + i, result: "output".repeat(50) });
    const tasks = Array.from({ length: 4 + Number(i < 5) }, (_, j) =>
      db.createTask(g.id, { title: "Task" + j, brief: "b".repeat(1000) }),
    );
    for (let j = 0; j < 18 + Number(i < 4); j++)
      db.addItem({
        goalId: g.id,
        taskId: tasks[j % 4].id,
        kind: "question",
        text: "a".repeat(350),
        status: j ? "closed" : "open",
      });
    for (let j = 0; j < 13 + Number(i < 6); j++)
      db.addProof({
        goalId: g.id,
        taskId: tasks[j % 4].id,
        criterionId: null,
        text: "x".repeat(250),
        wording: "ok",
        at: j,
      });
    db.updateGoal(g.id, { status: i < 9 ? "active" : "done", finishedAt: i < 9 ? null : i });
  }
  const goals = db.listGoals();
  const goalId = goals[0].id;
  const single = process.argv.includes("--legacy")
    ? () => db.listGoals().filter((g) => g.id === goalId)
    : () => db.listGoals({ goalId });
  assert.deepEqual(single(), [goals[0]]);
  console.log(
    JSON.stringify({
      freshOpenCloseMs: percentile(startup, 0.5),
      boardMs: measure(() => db.listGoals()),
      activeMs: measure(() => db.listGoals({ finished: 0 })),
      singleMs: measure(single),
      maxRssKiB: process.resourceUsage().maxRSS,
    }),
  );
  db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
