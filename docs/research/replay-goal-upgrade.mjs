// Run from the candidate checkout. Only a new temporary database is opened.
import { GoalStore as Current } from "../../apps/server/src/foreman/GoalStore.ts";
import { applyReport } from "../../apps/server/src/foreman/GoalEngine.ts";
import { strict as assert } from "node:assert";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
if (!process.argv[2])
  throw new Error("Supply the path to the previous checkout with dependencies installed.");
const { GoalStore: Previous } = await import(
  pathToFileURL(resolve(process.argv[2], "apps/server/src/foreman/GoalStore.ts"))
);
const root = mkdtempSync(join(tmpdir(), "rollback-"));
const path = join(root, "copy.sqlite");
try {
  const old = new Previous(path);
  old.setMeta("manager", "manager");
  const { id: goalId } = old.createGoal({ title: "Revamp", result: "17 cuts", status: "active" });
  const { id: taskId } = old.createTask(goalId, {
    title: "preview",
    status: "working",
    threadId: "worker",
    startedAt: 1,
    ownerGate: true,
  });
  const { id: about } = old.addItem({
    kind: "question",
    goalId,
    taskId,
    text: "old preview",
    parts: ["Motion", "Score"],
    files: ["preview.mp4"],
  });
  old.addItem({ kind: "question", goalId, taskId, text: "audio", parts: ["Audio"] });
  old.addAgreed({
    goalId,
    words: "17 cuts",
    parts: null,
    files: [{ path: "notes.md", text: "minimum 8.5" }],
  });
  old.addProof({
    goalId,
    taskId,
    criterionId: null,
    at: 2,
    wording: "quality",
    text: "7.05",
    proof: "saved.log",
  });
  const read = (s) => [s.listGoals(), s.listAgreed(goalId), s.listWakes()];
  const before = read(old);
  old.close();
  const next = new Current(path);
  assert.deepEqual(read(next), before);
  const report = { state: "withdraw", about, text: "Replaced with 17 cuts" };
  applyReport(next, "worker", report);
  const expected = read(next);
  assert.equal(expected[0][0].items[1].status, "open");
  assert.equal(expected[0][0].items[0].status, "closed");
  assert.deepEqual(expected[1], before[1]);
  assert.deepEqual(expected[0][0].proofs, before[0][0].proofs);
  assert.equal(expected[0][0].tasks[0].ownerGate, true);
  assert.equal(expected[2].length, 1);
  next.close();
  const back = new Previous(path);
  assert.deepEqual(read(back), expected);
  back.close();
  const again = new Current(path);
  assert.match(applyReport(again, "worker", report), /Already withdrawn/);
  assert.deepEqual(read(again), expected);
  again.close();
  console.log(
    "Upgrade, rollback and retry preserved the agreement, proof, gate, distinct hold and one wake.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
