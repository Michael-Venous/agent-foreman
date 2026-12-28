import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { applyReport, reopenTask, taskPrompt } from "./GoalEngine.ts";
import { coverageOf, setPlatforms } from "./GoalPlatforms.ts";
import { editRequirements, latestProofs, type Evidence } from "./GoalProof.ts";
import { describeGoals } from "./GoalService.ts";
import { GoalStore, criterion, type GoalTaskPatch } from "./GoalStore.ts";

const RX = "RX 7600";
const M4 = "M4";
const ARC = "Arc 140V";

let dir: string;
let store: GoalStore;
let at: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "platforms-"));
  store = new GoalStore(join(dir, "goals.sqlite"));
  at = 1000;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Five requirements like those of Terraris • release checks (g-5e4dd033). */
const FIVE = [
  "Same package",
  "Fields and images",
  "Suite timings",
  "No regression",
  "Clean install",
];
const goal = (platforms: readonly string[] | null, lines = FIVE, check = false) => {
  const doneWhen = lines.map(criterion);
  return store.createGoal({
    ...{ title: "Release checks", result: "One verified build", status: "active", check },
    doneWhen: platforms ? setPlatforms(doneWhen, platforms) : doneWhen,
  });
};
const start = (goalId: string, threadId: string, more: Partial<GoalTaskPatch> = {}) =>
  store.createTask(goalId, {
    ...{ title: `Task of ${threadId}`, threadId, status: "working", startedAt: at++ },
    ...more,
  });
const report = (
  threadId: string,
  evidence: readonly Evidence[],
  state: "done" | "pass" | "fail" = "done",
) => applyReport(store, threadId, { state, text: "Result", leftovers: [], evidence }, at++);
const view = (goalId: string) => store.view(store.getGoal(goalId)!);
const met = (goalId: string) => view(goalId).doneWhen.map((c) => c.met);
const says = (item: string, platform: string | undefined, ok = true, text = `${platform} ran`) => ({
  ...{ item, text, met: ok },
  ...(ok ? { proof: "run.log" } : {}),
  ...(platform ? { platform } : {}),
});
const states = (goalId: string, id: string) =>
  Object.fromEntries(coverageOf(view(goalId))[id]!.map((s) => [s.name, s.state]));

/** One requirement, shown on both platforms and compared. */
const compared = () => {
  const g = goal([RX, M4], ["Works"]);
  const id = g.doneWhen[0]!.id;
  const rx = start(g.id, "rx");
  report("rx", [says(id, RX)]);
  start(g.id, "m4");
  report("m4", [says(id, M4)]);
  start(g.id, "compare");
  report("compare", [says(id, "all")]);
  expect(met(g.id)).toEqual([true]);
  return { g, id, rx };
};

describe("the RX-only 5/5 of 28 December", () => {
  it("stays 0 of 5 with the RX part visible, until every platform is shown and compared", () => {
    const g = goal([RX, M4, ARC]);
    const ids = g.doneWhen.map((c) => c.id);
    const rx = start(g.id, "rx", { devices: ["7600"] });
    start(g.id, "m4", { devices: ["mac"] });
    start(g.id, "arc", { devices: ["laptop"] });
    start(g.id, "compare", { devices: [] });

    // What it sent that day: met, without saying where.
    expect(() =>
      report(
        "rx",
        ids.map((id) => says(id, undefined)),
      ),
    ).toThrow(/judged on each platform/);
    // Nor can it speak for the others.
    expect(() => report("rx", [says(ids[0]!, RX), says(ids[0]!, "all")])).toThrow(
      /M4 is open, Arc 140V is open/,
    );
    expect(store.listProofs(g.id)).toEqual([]);
    expect(store.getTask(rx.id)!.status).toBe("working");

    report("rx", [
      ...ids.map((id) => says(id, RX, id !== ids[3])),
      { item: ids[3]!, text: "River timing not repeated" },
    ]);
    expect(met(g.id)).toEqual([false, false, false, false, false]);
    expect(states(g.id, ids[0]!)).toEqual({ [RX]: "met", [M4]: "open", [ARC]: "open" });
    expect(states(g.id, ids[3]!)[RX]).toBe("not met");
    expect(describeGoals([view(g.id)])).toContain("0/5 done-when met, 4 on some platforms");
    expect(describeGoals([view(g.id)], new Map(), true)).toContain(
      "Platforms: RX 7600 met, M4 open, Arc 140V open",
    );

    report(
      "m4",
      ids.map((id) => says(id, M4)),
    );
    report(
      "arc",
      ids.map((id) => says(id, ARC)),
    );
    expect(met(g.id)).toEqual([false, false, false, false, false]);
    expect(describeGoals([view(g.id)], new Map(), true)).toContain(
      "not compared across platforms yet",
    );
    // The open RAM and timing problem keeps its requirement open.
    expect(() =>
      report(
        "compare",
        ids.map((id) => says(id, "all")),
      ),
    ).toThrow(`${ids[3]} can't be met on all platforms: RX 7600 is not met`);
    report(
      "compare",
      ids.map((id) => says(id, "all", id !== ids[3])),
    );
    expect(met(g.id)).toEqual([true, true, true, false, true]);
  });

  it("asks once in a goal that names no platforms while other devices still work", () => {
    const g = goal(null);
    const evidence = g.doneWhen.map((c) => says(c.id, undefined));
    start(g.id, "rx", { devices: ["7600"] });
    start(g.id, "m4", { devices: ["mac"] });
    expect(() => report("rx", evidence)).toThrow(/work on other devices isn't finished/);
    expect(met(g.id)).not.toContain(true);
    report("rx", evidence);
    expect(met(g.id)).not.toContain(false);
  });
});

describe("one target", () => {
  it("is met by its own work, with the same prompt as before", () => {
    const g = goal(null, ["Works"]);
    const t = start(g.id, "a", { devices: ["7600"] });
    expect(taskPrompt(store, g, t, true)).not.toContain("platform");
    start(g.id, "b", { devices: ["7600"] });
    report("a", [says(g.doneWhen[0]!.id, undefined)]);
    expect(met(g.id)).toEqual([true]);
    expect(coverageOf(view(g.id))).toEqual({});
  });

  it("refuses a platform its requirement doesn't name, or an unknown one", () => {
    const g = goal(null, ["Works"]);
    start(g.id, "a");
    expect(() => report("a", [says(g.doneWhen[0]!.id, RX)])).toThrow(/names no platforms/);
    const many = goal([RX, M4], ["Works"]);
    start(many.id, "b");
    expect(() => report("b", [says(many.doneWhen[0]!.id, "M5")])).toThrow(/RX 7600, M4, or all/);
    report("b", [says(many.doneWhen[0]!.id, " rx  7600 ")]);
    expect(states(many.id, many.doneWhen[0]!.id)[RX]).toBe("met");
  });
});

describe("late and repeated reports", () => {
  it("opens a compared requirement on a late failure and keeps every proof", () => {
    const { g, id } = compared();
    expect(report("rx", [says(id, RX)])).toBe("Already recorded.");
    expect(met(g.id)).toEqual([true]);

    report("rx", [says(id, RX, false, "Peak RAM 342 MiB higher")]);
    expect(met(g.id)).toEqual([false]);
    expect(states(g.id, id)).toEqual({ [RX]: "not met", [M4]: "met" });
    // Neither old message brings it back.
    report("rx", [says(id, RX)]);
    expect(report("compare", [says(id, "all")])).toContain("still open");
    expect(() => report("compare", [says(id, "all", true, "Compared again")])).toThrow(
      /RX 7600 is not met/,
    );
    expect(met(g.id)).toEqual([false]);

    report("rx", [says(id, RX, true, "RAM fixed")]);
    expect(met(g.id)).toEqual([false]);
    report("compare", [says(id, "all", true, "Compared with the fix")]);
    expect(met(g.id)).toEqual([true]);
    expect(view(g.id).proofs.map((p) => p.text)).toContain("Peak RAM 342 MiB higher");
    expect(view(g.id).proofs).toHaveLength(6);
  });

  it("keeps one task's words on each platform apart", () => {
    const g = goal([RX, M4], ["Works"]);
    const id = g.doneWhen[0]!.id;
    start(g.id, "both");
    report("both", [says(id, RX)]);
    report("both", [says(id, M4, false)]);
    expect(latestProofs(view(g.id)).map((p) => p.platform)).toEqual([RX, M4]);
    // A single failure counts when one report says both.
    report("both", [says(id, M4, true, "a"), says(id, M4, false, "b")]);
    expect(states(g.id, id)[M4]).toBe("not met");
  });
});

describe("reopening", () => {
  it("compares again after work a platform stood on was redone", () => {
    const { g, id, rx } = compared();
    reopenTask(store, store.getTask(rx.id)!, "Repeat River");
    expect(met(g.id)).toEqual([false]);
    expect(states(g.id, id)[RX]).toBe("redoing");
    expect(() => report("compare", [says(id, "all", true, "Again")])).toThrow(/RX 7600 is redoing/);
    store.updateTask(rx.id, { status: "working" });
    report("rx", [says(id, RX, true, "River repeated")]);
    report("compare", [says(id, "all", true, "Again")]);
    expect(met(g.id)).toEqual([true]);
  });

  it("doesn't count proof of an earlier wording", () => {
    const { g, id } = compared();
    const { doneWhen } = editRequirements(view(g.id), store.listProofs(g.id), [`${id}: Faster`]);
    expect(doneWhen[0]).toMatchObject({ met: false, platforms: [RX, M4] });
    store.updateGoal(g.id, { doneWhen });
    expect(states(g.id, id)).toEqual({ [RX]: "open", [M4]: "open" });
    // Taken out and brought back, it still needs them.
    const back = editRequirements({ doneWhen: [] }, store.listProofs(g.id), [id]);
    expect(back.doneWhen[0]!.platforms).toEqual([RX, M4]);
  });

  it("waits for open questions, except those about other requirements", () => {
    const g = goal([RX, M4], ["Works", "Other"]);
    const [id, other] = g.doneWhen.map((c) => c.id) as [string, string];
    const both = start(g.id, "both");
    report("both", [says(id, RX), says(id, M4)]);
    start(g.id, "compare");
    const ask = (parts: readonly string[] | null) =>
      store.addItem({
        ...{ goalId: g.id, taskId: both.id, kind: "question", text: "RAM cause unknown", parts },
        ...{ files: [], forManager: true },
      });
    const item = ask(null);
    expect(() => report("compare", [says(id, "all")])).toThrow(/RAM cause unknown/);
    store.closeItem(item.id, "Fixed");
    ask([other]);
    report("compare", [says(id, "all")]);
    expect(met(g.id)).toEqual([true, false]);
  });
});

describe("independent checks", () => {
  it("need their own verdict on every platform", () => {
    const g = goal([RX, M4], ["Works"], true);
    const id = g.doneWhen[0]!.id;
    start(g.id, "rx");
    report("rx", [says(id, RX), says(id, M4, false)]);
    // The work only reports. Its failure stands until someone judges it.
    expect(states(g.id, id)).toEqual({ [RX]: "reported", [M4]: "not met" });
    const check = start(g.id, "check", { kind: "check" });
    expect(taskPrompt(store, g, check, true)).toContain(`For ${id} on M4, not met`);
    expect(() => report("check", [says(id, RX), says(id, M4)], "pass")).toThrow(/platform: all/);
    expect(() => report("check", [says(id, RX), says(id, "all")], "pass")).toThrow(
      /M4 is open. Judge each platform yourself/,
    );
    report("check", [says(id, RX), says(id, M4), says(id, "all")], "pass");
    expect(met(g.id)).toEqual([true]);
  });

  it("can pass with a platform nobody can show yet, and a failed one opens all again", () => {
    const g = goal([RX, M4], ["Works"], true);
    const id = g.doneWhen[0]!.id;
    start(g.id, "work");
    report("work", []);
    start(g.id, "check", { kind: "check" });
    report("check", [says(id, RX), says(id, M4, false), says(id, "all", false)], "pass");
    expect(view(g.id).status).toBe("review");
    expect(met(g.id)).toEqual([false]);
    start(g.id, "second", { kind: "check" });
    report("second", [says(id, RX, false)], "fail");
    expect(met(g.id)).toEqual([false]);
    expect(states(g.id, id)[RX]).toBe("not met");
  });
});

it("keeps verdicts and proof of a board from before platforms, then opens what gets them", () => {
  const g = goal(null, ["Works", "Fast"]);
  start(g.id, "old");
  report(
    "old",
    g.doneWhen.map((c) => says(c.id, undefined)),
  );
  store.close();
  const path = join(dir, "goals.sqlite");
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE goal_proofs DROP COLUMN platform");
  db.close();
  store = new GoalStore(path);
  expect(met(g.id)).toEqual([true, true]);
  expect(view(g.id).proofs.map((p) => p.platform)).toEqual([null, null]);

  const before = view(g.id);
  const first = before.doneWhen[0]!.id;
  store.updateGoal(g.id, { doneWhen: setPlatforms(before.doneWhen, [RX, M4], [first]) });
  expect(met(g.id)).toEqual([false, true]);
  expect(view(g.id).proofs).toEqual(before.proofs);
  expect(states(g.id, first)).toEqual({ [RX]: "open", [M4]: "open" });
  // The finished session can still say where its proof was from.
  report("old", [says(first, RX)]);
  expect(states(g.id, first)[RX]).toBe("met");
  expect(met(g.id)).toEqual([false, true]);
});
