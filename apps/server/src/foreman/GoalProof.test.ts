import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { applyReport, needsOwner, taskPrompt, taskReferences } from "./GoalEngine.ts";
import { coverageOf, setPlatforms } from "./GoalPlatforms.ts";
import { editRequirements, latestProofs, noteReworded, unmatched } from "./GoalProof.ts";
import { GoalStore, criterion, getGoalStoreForStateDir, getPrimaryGoalStore } from "./GoalStore.ts";

let dir: string;
let store: GoalStore;
let at: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "proof-"));
  store = new GoalStore(join(dir, "goals.sqlite"));
  at = 1000;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const goal = (lines: readonly string[], check = true) =>
  store.createGoal({
    ...{ title: "Hero shot", result: "A new shot", status: "active", check },
    doneWhen: lines.map(criterion),
  });
const start = (goalId: string, threadId: string, kind: "work" | "check" = "work") =>
  store.createTask(goalId, {
    ...{ title: `Task of ${threadId}`, kind, threadId, status: "working", startedAt: at++ },
  });
const report = (threadId: string, rest: Omit<Parameters<typeof applyReport>[2], "text">) =>
  applyReport(store, threadId, { text: "Result", leftovers: [], ...rest }, at++);
const view = (goalId: string) => store.view(store.getGoal(goalId)!);

describe("concise work assignments", () => {
  it("fits a routine assignment inline without mandatory lookups", () => {
    const g = goal(["No dropped frames", "Match the approved cut"], false);
    const t = start(g.id, "lead");
    store.updateTask(t.id, {
      brief: "Verify the new master against cuts.json and report frame count and timing errors.",
      judge: { measure: "dropped frames", target: "0", minimum: "0" },
    });
    const prompt = taskPrompt(store, g, store.getTask(t.id)!, true, false, true);
    expect(prompt.length).toBeLessThan(1500);
    expect(prompt).toContain("cuts.json");
    expect(prompt).toContain("Match the approved cut");
    expect(prompt).not.toContain("goals(");
  });

  it("keeps hard limits and corrections, and scopes each optional lookup to the assignee", () => {
    const g = goal(["quality ".repeat(120), "all approved platforms"]);
    const before = start(g.id, "prior");
    store.updateTask(before.id, {
      status: "done",
      summary: "previous ".repeat(120),
      files: ["/proof.exr"],
      build: "build42",
    });
    store.updateGoal(g.id, { boundaries: "Do not publish", approach: "Optional path" });
    const current = store.getGoal(g.id)!;
    const t = start(g.id, "lead");
    store.updateTask(t.id, {
      after: [before.id],
      brief: "Verify output",
      note: "Use revision B",
      judge: { measure: "frames", target: "100", minimum: "90" },
    });
    const work = store.getTask(t.id)!;
    const prompt = taskPrompt(store, current, work, true, false, true);
    for (const word of ["Verify output", "Use revision B", "Do not publish", "minimum: 90", t.id])
      expect(prompt).toContain(word);
    for (const word of ["Optional path", "/proof.exr", "or scope, history"])
      expect(prompt).not.toContain(word);
    expect(prompt).toContain("all approved platforms");
    expect(prompt).toContain('text="history"');
    expect(prompt.match(/goals\(/g)).toHaveLength(1);
    expect(taskReferences(store, "wrong", t.id)).toBeNull();
    expect(taskReferences(store, "wrong", t.id, "scope")).toBeNull();
    // Only the manager reads the tasks of others, also finished ones its board leaves out.
    store.setMeta("manager", "boss");
    expect(taskReferences(store, "boss", t.id)).toContain(`${t.id} [`);
    expect(taskReferences(store, "boss", t.id, "scope")).toContain(current.result);
    expect(taskReferences(store, "lead", t.id, "scope")).toContain(current.result);
    const criteria = taskReferences(store, "lead", t.id)!;
    expect(criteria).toContain("all approved platforms");
    expect(criteria).not.toContain("previous");
    expect(taskReferences(store, "lead", t.id, "history")).toContain("/proof.exr");
    expect(taskReferences(store, "lead", t.id, "history")).toContain("build42");
    expect(taskReferences(store, "lead", t.id, "approach")).toBe("Optional path");
    expect(taskReferences(store, "lead", t.id, "brief")).toContain("Verify output");
    for (const full of [
      taskPrompt(store, current, work, true),
      taskPrompt(store, current, work, true, true, true),
      taskPrompt(store, current, { ...work, title: "Publish film" }, true, false, true),
    ]) {
      expect(full).toContain("all approved platforms");
      expect(full).toContain("/proof.exr");
    }
  });

  it("summarizes already-met criteria on concise work prompts while keeping open ones in full", () => {
    const g = goal(
      ["Already finished phase 1 requirement", "Still open phase 2 requirement"],
      false,
    );
    const [doneCrit, openCrit] = g.doneWhen;
    start(g.id, "phase1");
    report("phase1", {
      state: "done",
      evidence: [{ item: doneCrit!.id, text: "Verified", proof: "p1.log", met: true }],
    });
    const phase2 = start(g.id, "phase2");
    const concise = taskPrompt(store, store.getGoal(g.id)!, phase2, true, false, true);
    expect(concise).toContain(`${openCrit!.id}: Still open phase 2 requirement`);
    expect(concise).toContain(
      `Already met, so don't break these:\n- ${doneCrit!.id}: Already finished phase 1 requirement`,
    );
    // Checkers and non-concise prompts still see every criterion in full.
    const check = start(g.id, "checker", "check");
    expect(taskPrompt(store, store.getGoal(g.id)!, check, true)).toContain(
      "Already finished phase 1 requirement",
    );
  });
});

describe("proof on the board", () => {
  it("keeps the memory figure when the water shader is reported (Aquaris, 24 December)", () => {
    const g = goal(["The simulation uses more than 16 GB of GPU memory", "Rated 9/10"]);
    const [memory] = g.doneWhen;
    start(g.id, "design");
    report("design", { state: "done", evidence: [{ item: memory!.id, text: "Peak 20.1 GiB" }] });
    const water = start(g.id, "water");

    // What it sent that day: points of its own brief, by number.
    const byNumber = [{ item: 1, text: "Cause: the material was opaque" }];
    expect(() => report("water", { state: "done", evidence: byNumber })).toThrow(memory!.id);
    expect(store.getTask(water.id)!.status).toBe("working");

    report("water", { state: "done", evidence: [{ text: "Cause: the material was opaque" }] });
    const now = view(g.id);
    expect(now.proofs.filter((p) => p.criterionId === memory!.id).map((p) => p.text)).toEqual([
      "Peak 20.1 GiB",
    ]);
    expect(unmatched(now)).toMatchObject([
      { taskId: water.id, text: "Cause: the material was opaque" },
    ]);
  });

  it("does not show cleanup notes under accuracy (Fumaris, 24 December)", () => {
    const g = goal(["At least 30% faster", "Within 10% of the burner tests", "No growing errors"]);
    const task = start(g.id, "stop");
    // A follow-up in the same session is told the ids too, so it has something to name.
    const prompt = taskPrompt(store, g, task, false);
    for (const line of g.doneWhen) expect(prompt).toContain(`${line.id}: ${line.text}`);

    report("stop", {
      state: "done",
      evidence: [
        { text: "Handoff in physical-handoff.md" },
        { item: g.doneWhen[0]!.id, text: "1 to 11% less GPU time" },
        { text: "No jobs running, scratch deleted" },
      ],
    });
    const { proofs } = view(g.id);
    expect(proofs.filter((p) => p.criterionId === g.doneWhen[1]!.id)).toEqual([]);
    expect(proofs.find((p) => p.criterionId === g.doneWhen[0]!.id)!.text).toContain("less GPU");
  });

  it("adds a later task's proof and shows only the last word of each task", () => {
    const g = goal(["Fast"]);
    const item = g.doneWhen[0]!.id;
    const first = start(g.id, "a");
    report("a", { state: "done", evidence: [{ item, text: "10 ms" }] });
    start(g.id, "b");
    report("b", { state: "done", evidence: [{ item, text: "8 ms" }] });
    store.updateTask(first.id, { status: "working" });
    report("a", { state: "done", evidence: [{ item, text: "9 ms" }] });
    const now = view(g.id);
    expect(now.proofs.map((p) => p.text)).toEqual(["10 ms", "8 ms", "9 ms"]);
    expect(latestProofs(now).map((p) => p.text)).toEqual(["8 ms", "9 ms"]);
  });
});

describe("verdicts", () => {
  it("points each verdict to its own proof and leaves the rest open after a pass", () => {
    const g = goal(["Works", "Step-ins fall over weeks"]);
    const [works, weeks] = g.doneWhen;
    start(g.id, "check", "check");
    const met = { item: works!.id, text: "Ran it", proof: "tests.log", met: true };

    expect(() => report("check", { state: "pass", evidence: [met] })).toThrow(weeks!.id);
    expect(() => report("check", { state: "pass", evidence: [{ ...met, proof: " " }] })).toThrow(
      "proof",
    );
    expect(store.listProofs(g.id)).toEqual([]);

    report("check", {
      state: "pass",
      evidence: [met, { item: weeks!.id, text: "Needs weeks", met: false }],
    });
    const now = view(g.id);
    expect(now.status).toBe("review");
    expect(now.doneWhen.map((c) => c.met)).toEqual([true, false]);
    expect(now.proofs.find((p) => p.id === now.doneWhen[0]!.metBy)).toMatchObject({
      proof: "tests.log",
    });
    // It doesn't close by itself with something open.
    expect(needsOwner(now)).toBe(true);
  });

  it("keeps what a failed check did confirm, and one 'not met' outweighs a 'met'", () => {
    const g = goal(["Legal", "Tests"]);
    const [legal, tests] = g.doneWhen.map((c) => c.id);
    start(g.id, "check", "check");
    report("check", {
      state: "fail",
      evidence: [
        { item: legal, text: "Nothing high", proof: "screen.md", met: true },
        { item: tests, text: "3 of 107 fail", met: false },
        { item: tests, text: "104 pass", proof: "run.log", met: true },
      ],
    });
    expect(view(g.id).doneWhen.map((c) => c.met)).toEqual([true, false]);
  });

  it("takes the work's own verdict only when nobody checks the goal", () => {
    for (const check of [true, false]) {
      const g = goal(["Live"], check);
      start(g.id, `w-${check}`);
      const evidence = [{ item: g.doneWhen[0]!.id, text: "Seen", proof: "f4c9eec", met: true }];
      report(`w-${check}`, { state: "done", evidence });
      expect(view(g.id).doneWhen[0]!.met).toBe(!check);
    }
  });

  it("keeps showing the proof a verdict stands on when its task reports again without one", () => {
    const g = goal(["Live"], false);
    const item = g.doneWhen[0]!.id;
    const task = start(g.id, "a");
    report("a", {
      state: "done",
      evidence: [{ item, text: "Seen", proof: "f4c9eec", met: true }, { text: "Own point" }],
    });
    store.updateTask(task.id, { status: "working" });
    report("a", { state: "done", evidence: [{ item, text: "Tidied" }, { text: "Another" }] });
    const now = view(g.id);
    expect(now.doneWhen[0]!.met).toBe(true);
    expect(latestProofs(now).map((p) => p.text)).toEqual([
      ...["Seen", "Own point", "Tidied", "Another"],
    ]);
  });
});

describe("editing the list", () => {
  it("keeps a requirement through reordering, rewording and adding", () => {
    const g = goal(["Both loops run", "Tests pass."]);
    const [loops, tests] = g.doneWhen;
    start(g.id, "check", "check");
    report("check", {
      state: "fail",
      evidence: [loops, tests].map((c) => ({ item: c!.id, text: "ok", proof: "log", met: true })),
    });
    const { doneWhen, note } = editRequirements(store.getGoal(g.id)!, store.listProofs(g.id), [
      "New one",
      `${tests!.id}: tests pass`,
      `${loops!.id}: The reviewer runs`,
    ]);
    expect(doneWhen.map((c) => [c.id, c.text, c.met])).toEqual([
      [doneWhen[0]!.id, "New one", false],
      // Only the punctuation changed.
      [tests!.id, "tests pass", true],
      // The verdict was for other words.
      [loops!.id, "The reviewer runs", false],
    ]);
    expect(note).toBeNull();
  });
  it("takes a changed sign or number for a new demand", () => {
    const g = goal(["Under 1.5 ms (< 5% noise)", "Works on A, B"]);
    const [speed, cards] = g.doneWhen;
    start(g.id, "check", "check");
    const evidence = [speed, cards].map((c) => ({
      ...{ item: c!.id, text: "ok", proof: "log", met: true },
    }));
    report("check", { state: "fail", evidence });
    const met = (a: string, b: string) =>
      editRequirements(
        store.getGoal(g.id)!,
        [],
        [`${speed!.id}: ${a}`, `${cards!.id}: ${b}`],
      ).doneWhen.map((c) => c.met);
    expect(met("under 1.5 ms (< 5% noise).", "Works on A B")).toEqual([true, true]);
    expect(met("Under 15 ms (< 5% noise)", "Works on A")).toEqual([false, false]);
    expect(met("Under 1.5 ms (> 5% noise)", "Works on A, B")).toEqual([false, true]);
  });

  it("never guesses that a line is a reworded one, and can bring it back", () => {
    const g = goal(["Fast on all cards"]);
    const [fast] = g.doneWhen;
    start(g.id, "a");
    report("a", { state: "done", evidence: [{ item: fast!.id, text: "8 ms" }] });
    const proofs = store.listProofs(g.id);
    const edited = editRequirements(g, proofs, ["Fast on every card"]);
    expect(edited.doneWhen[0]!.id).not.toBe(fast!.id);
    expect(edited.note).toContain(`"${fast!.id}: new words"`);
    expect(unmatched({ ...edited, proofs })).toHaveLength(1);
    const back = editRequirements(edited, proofs, [`${fast!.id}: Fast on every card`]);
    expect(unmatched({ ...back, proofs })).toEqual([]);
    expect(() => editRequirements(g, proofs, ["r-000000: x"])).toThrow("r-000000");
    expect(() => editRequirements(g, proofs, [`${fast!.id}: x`, `${fast!.id}: y`])).toThrow(
      "twice",
    );
  });
});

it("carries old goals over once, with their proof unmatched and nothing met without proof", () => {
  const path = join(dir, "old.sqlite");
  new GoalStore(path).close();
  const db = new DatabaseSync(path);
  db.prepare(
    "INSERT INTO goals (id, title, result, rank, created_at, updated_at, done_when) VALUES ('g-1', 'x', 'y', 1, 5, 7, ?)",
  ).run(
    JSON.stringify([
      { text: "Fast", met: true, evidence: "8 ms" },
      { text: "Legal", met: false, evidence: null },
    ]),
  );
  db.close();
  const read = () => {
    const old = new GoalStore(path);
    const seen = old.view(old.getGoal("g-1")!);
    old.close();
    return seen;
  };
  const once = read();
  expect(once.doneWhen).toMatchObject([
    { text: "Fast", met: false, metBy: null },
    { text: "Legal", met: false, metBy: null },
  ]);
  expect(once.proofs).toMatchObject([
    { criterionId: null, taskId: null, text: "8 ms", wording: "Fast", at: 7 },
  ]);
  expect(once.updatedAt).toBe(7);
  expect(read()).toEqual(once);
});

describe("what a fresh review found", () => {
  const passed = (lines: readonly string[]) => {
    const g = goal(lines);
    start(g.id, "check", "check");
    const evidence = g.doneWhen.map((c) => ({
      ...{ item: c.id, text: `${c.text} ok`, proof: "log", met: true },
    }));
    report("check", { state: "pass", evidence });
    return view(g.id);
  };
  const edit = (g: ReturnType<typeof view>, lines: readonly string[]) =>
    editRequirements(g, g.proofs, lines);

  it("opens what a failed check does not confirm, also when it passed before", () => {
    const g = passed(["Fast", "Small"]);
    start(g.id, "again", "check");
    const small = { item: g.doneWhen[1]!.id, text: "Small", proof: "log 2", met: true };
    report("again", { state: "fail", evidence: [small] });
    expect(view(g.id).doneWhen.map((c) => c.met)).toEqual([false, true]);
  });

  it("follows the words when the page's boxes are swapped or a line is put on top", () => {
    const g = passed(["Fast", "Small"]);
    const [fast, small] = g.doneWhen;
    const swapped = edit(g, [`${fast!.id}: Small`, `${small!.id}: Fast`]);
    expect(swapped.doneWhen).toEqual([small, fast]);
    const above = edit(g, [`${fast!.id}: Works offline`, "Fast", `${small!.id}: Small`]);
    expect(above.doneWhen.slice(1)).toEqual([fast, small]);
    expect(above.doneWhen[0]).toMatchObject({ text: "Works offline", met: false });
    expect(above.doneWhen[0]!.id).not.toBe(fast!.id);
  });

  it("reads an id alone, or a line copied from a prompt", () => {
    const g = passed(["Fast"]);
    const { id } = g.doneWhen[0]!;
    for (const line of [id, `${id}:`, `- ${id}: Fast`, `\`${id}\`: Fast`, `${id} Fast`])
      expect(edit(g, [line]).doneWhen, line).toEqual(g.doneWhen);
  });

  it("keeps proof that follows in a second report, once", () => {
    const g = goal(["Fast"], false);
    const item = g.doneWhen[0]!.id;
    start(g.id, "a");
    report("a", { state: "done" });
    const evidence = [{ item, text: "8 ms", proof: "log", met: true }];
    expect(report("a", { state: "done", evidence })).toContain("proof is added");
    expect(report("a", { state: "done", evidence })).toBe("Already recorded.");
    expect(view(g.id).doneWhen[0]!.met).toBe(true);
    expect(view(g.id).proofs).toHaveLength(1);
  });

  it("asks once whether proof fits words that changed while its task ran", () => {
    const g = goal(["Fast", "Small"]);
    start(g.id, "check", "check");
    const { doneWhen } = editRequirements(
      g,
      [],
      [`${g.doneWhen[0]!.id}: Fast on all three GPUs`, g.doneWhen[1]!.id],
    );
    store.updateGoal(g.id, { doneWhen });
    noteReworded(store, g, store.getGoal(g.id)!);
    const evidence = doneWhen.map((c) => ({ item: c.id, text: "ok", proof: "log", met: true }));
    expect(() => report("check", { state: "pass", evidence })).toThrow("Fast on all three GPUs");
    expect(view(g.id).proofs).toEqual([]);
    report("check", { state: "pass", evidence });
    expect(view(g.id).doneWhen.every((c) => c.met)).toBe(true);
  });

  it("takes a leading decimal point or another unit for a new demand", () => {
    const g = passed(["Under .5 s at < 5 mW"]);
    const { id } = g.doneWhen[0]!;
    const met = (text: string) => edit(g, [`${id}: ${text}`]).doneWhen[0]!.met;
    expect(met("under .5 s at < 5 mW.")).toBe(true);
    expect(met("Under 5 s at < 5 mW")).toBe(false);
    expect(met("Under .5 s at < 5 MW")).toBe(false);
  });
});

it("keeps old verdicts and evidence when adding per-platform coverage", () => {
  const g = goal(["Works", "Fast"], false);
  start(g.id, "old");
  report("old", {
    state: "done",
    evidence: g.doneWhen.map((c) => ({ item: c.id, text: "Checked", met: true, proof: "run.log" })),
  });
  store.close();
  const path = join(dir, "goals.sqlite");
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE goal_proofs DROP COLUMN platform");
  db.close();
  store = new GoalStore(path);
  const before = view(g.id);
  expect(before.doneWhen.map((c) => c.met)).toEqual([true, true]);
  expect(before.proofs.map((p) => p.platform)).toEqual([null, null]);

  const first = before.doneWhen[0]!.id;
  store.updateGoal(g.id, { doneWhen: setPlatforms(before.doneWhen, ["RX 7600", "M4"], [first]) });
  expect(view(g.id).doneWhen.map((c) => c.met)).toEqual([false, true]);
  expect(view(g.id).proofs).toEqual(before.proofs);
  const states = () => coverageOf(view(g.id))[first]!.map((s) => s.state);
  expect(states()).toEqual(["open", "open"]);
  report("old", {
    state: "done",
    evidence: [{ item: first, platform: "RX 7600", text: "Checked", met: true, proof: "run.log" }],
  });
  expect(states()).toEqual(["met", "open"]);
  expect(view(g.id).doneWhen[0]!.met).toBe(false);
});

it("rolls back a failed proof migration and can retry on the same database", () => {
  const path = join(dir, "interrupted.sqlite");
  new GoalStore(path).close();
  const db = new DatabaseSync(path);
  const legacy = JSON.stringify([{ text: "Timing", evidence: "8 ms" }]);
  try {
    for (const id of ["g-a", "g-b"])
      db.prepare(
        "INSERT INTO goals (id,title,result,rank,created_at,updated_at,done_when) VALUES (?, 'A','B',1,1,1,?)",
      ).run(id, legacy);
    db.exec(
      "CREATE TRIGGER fail_second BEFORE UPDATE ON goals WHEN OLD.id='g-b' BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    expect(() => new GoalStore(path)).toThrow(/interrupted/);
    expect(db.prepare("SELECT count(*) AS n FROM goal_proofs").get()?.n).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM goals WHERE done_when=?").get(legacy)?.n).toBe(2);
    db.exec("DROP TRIGGER fail_second");
    const recovered = new GoalStore(path);
    try {
      expect(recovered.listGoals().map((g) => g.proofs.length)).toEqual([1, 1]);
    } finally {
      recovered.close();
    }
  } finally {
    db.close();
  }
});

it("reads an older goal by ID outside the board history window and sees later edits", () => {
  const first = store.createGoal({ title: "First", result: "first" });
  store.updateGoal(first.id, { status: "done", finishedAt: 1 });
  for (let i = 0; i < 21; i++) {
    const recent = store.createGoal({ title: "Recent", result: "more" });
    store.updateGoal(recent.id, { status: "done", finishedAt: i + 2 });
  }
  expect(store.listGoals().some((g) => g.id === first.id)).toBe(false);
  expect(store.listGoals({ goalId: first.id })).toEqual([store.view(store.getGoal(first.id)!)]);
  store.updateGoal(first.id, { title: "Edited" });
  expect(store.listGoals({ goalId: first.id })[0]?.title).toBe("Edited");
  expect(store.listGoals({ goalId: "missing" })).toEqual([]);
});

it("removes a closed state directory from the primary store cache", () => {
  const cached = getGoalStoreForStateDir(dir);
  cached.setMeta("saved", "proof");
  expect(getPrimaryGoalStore()).toBe(cached);
  cached.close();
  expect(getPrimaryGoalStore()).toBeNull();
  const fresh = getGoalStoreForStateDir(dir);
  try {
    expect(fresh !== cached).toBe(true);
    expect(fresh.getMeta("saved")).toBe("proof");
  } finally {
    fresh.close();
  }
});
