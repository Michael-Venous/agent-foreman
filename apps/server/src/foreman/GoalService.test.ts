import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { applyReport, makeGoalEngine } from "./GoalEngine.ts";
import {
  describeGoals,
  goalAction,
  goalsReminder,
  matchSession,
  type GoalActionInput,
  type GoalActor,
  type Goals,
} from "./GoalService.ts";
import { GoalStore } from "./GoalStore.ts";

const owner: GoalActor = { kind: "owner" };
const manager: GoalActor = { kind: "session", threadId: "manager" };
const worker: GoalActor = { kind: "session", threadId: "worker" };

let dir: string;
let store: GoalStore;
let goals: Goals;

const act = (input: GoalActionInput, actor: GoalActor = owner) =>
  Effect.runPromise(goalAction(goals, input, actor));
const only = () => store.listGoals()[0]!;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "goal-service-"));
  store = new GoalStore(join(dir, "goals.sqlite"));
  store.setMeta("manager", "manager");
  const engine = makeGoalEngine(store, {
    now: () => Date.now(),
    bootedAt: 0,
    session: () => Effect.die("unused"),
    send: () => Effect.succeed("run"),
    spawn: () => Effect.die("unused"),
    place: () => Effect.void,
    retire: () => Effect.void,
  });
  goals = {
    store,
    engine,
    kick: Effect.void,
    findSession: (reference) => Effect.succeed(reference),
    startCleanup: () => Effect.die("unused"),
    cleaning: () => false,
  };
  await act({ action: "save_goal", title: "Launch", result: "Live", doneWhen: ["a", " ", "b"] });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("goal actions", () => {
  it("saves goals as drafts and keeps checked lines through an edit", async () => {
    expect(only()).toMatchObject({ status: "draft", title: "Launch" });
    expect(only().doneWhen.map((c) => c.text)).toEqual(["a", "b"]);
    store.updateGoal(only().id, { doneWhen: [{ text: "a", met: true, evidence: "ran it" }] });
    await act({ action: "save_goal", goalId: only().id, doneWhen: ["a", "c"] });
    expect(only().doneWhen.map((c) => c.met)).toEqual([true, false]);
    expect(only().result).toBe("Live");
  });

  it("lets the manager approve only by quoting the owner", async () => {
    const goalId = only().id;
    await expect(act({ action: "approve", goalId }, manager)).rejects.toThrow("Quote");
    await act({ action: "save_goal", title: "Vague", result: "Better" }, manager);
    await expect(
      act({ action: "approve", goalId: store.listGoals()[1]!.id, text: "go" }, manager),
    ).rejects.toThrow("doneWhen");
    await act({ action: "approve", goalId, text: "yes go" }, manager);
    expect(only()).toMatchObject({ status: "active", approval: "“yes go”" });
  });

  it("lets other sessions suggest a goal but not run one", async () => {
    const goalId = only().id;
    await act({ action: "save_goal", title: "Idea", result: "Nice" }, worker);
    expect(store.listGoals()).toHaveLength(2);
    for (const action of ["approve", "pause", "finish", "remove"] as const)
      await expect(act({ action, goalId, text: "ok" }, worker)).rejects.toThrow("manager");
    await expect(act({ action: "manager", sessionId: "worker" }, manager)).rejects.toThrow();
  });

  it("refuses waits that can never end", async () => {
    const goalId = only().id;
    await expect(
      act({ action: "save_task", goalId, title: "x", after: [goalId] }),
    ).rejects.toThrow("cannot wait");
    await expect(
      act({ action: "save_task", goalId, title: "x", after: ["t-missing"] }),
    ).rejects.toThrow("No task or goal");
    await act({ action: "save_task", goalId, title: "one", sessionId: "s" });
    const one = only().tasks[0]!;
    await act({ action: "save_task", goalId, title: "two", after: [one.id] });
    const two = only().tasks[1]!;
    await expect(
      act({ action: "save_task", taskId: one.id, after: [two.id] }),
    ).rejects.toThrow("wait for each other");
  });

  it("refuses goals that would wait for each other", async () => {
    const first = only().id;
    await act({ action: "save_goal", title: "Next", result: "r", after: [first] });
    const second = store.listGoals().find((g) => g.title === "Next")!;
    expect(second.after).toEqual([first]);
    await expect(act({ action: "save_goal", goalId: first, after: [second.id] })).rejects.toThrow(
      "wait for each other",
    );
    await expect(act({ action: "save_goal", goalId: first, after: [first] })).rejects.toThrow();
  });

  it("starts a goal with its session and remembers where the owner put it", async () => {
    await act({ action: "save_goal", title: "Trailer", result: "Cut", sessionId: "film" });
    const trailer = store.listGoals().find((g) => g.title === "Trailer")!;
    expect(trailer.tasks).toMatchObject([{ title: "Trailer", threadId: "film", temporary: false }]);
    await act({ action: "save_goal", goalId: trailer.id, place: { dx: 4, dy: -20 } });
    expect(store.getGoal(trailer.id)!.place).toEqual({ dx: 4, dy: -20 });
  });

  it("ties work to the question it settles, unless that would never end", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "build", sessionId: "s" });
    const build = only().tasks[0]!;
    const question = store.addItem({ goalId, taskId: build.id, kind: "question", text: "Broken" });
    const fix = { action: "save_task", goalId, title: "fix", itemId: question.id } as const;
    await expect(act({ ...fix, sessionId: "s" })).rejects.toThrow("Answer it instead");
    await expect(act({ ...fix, after: [build.id] })).rejects.toThrow("waits for the task");
    await act({ ...fix, sessionId: "dev" });
    expect(store.getItem(question.id)!.fixId).toBe(only().tasks[1]!.id);
  });

  it("shows a manager's question on its board but not as the owner's", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "work", sessionId: "worker" });
    store.updateTask(only().tasks[0]!.id, { status: "working", startedAt: 1 });
    applyReport(store, "worker", { state: "question", text: "Which card?", ask: "manager" });
    expect(only().items[0]).toMatchObject({ forManager: true });
    expect(describeGoals(store.listGoals())).toContain("Which card?");
  });

  it("finds a session by the name the owner uses, and only when it is clear", () => {
    const sessions = [
      { id: "1", title: "fumaris dev" },
      { id: "2", title: "fumaris unreal" },
      { id: "3", title: "Fumaris" },
    ];
    expect(matchSession(sessions, "Fumaris Dev")).toBe("1");
    expect(matchSession(sessions, "unreal")).toBe("2");
    expect(matchSession(sessions, "fumaris")).toBe("3");
    expect(matchSession(sessions, "fumaris ")).toBe("3");
    expect(matchSession(sessions, "fum")).toBeNull();
    expect(matchSession(sessions, "2")).toBe("2");
  });

  it("reminds only the manager", () => {
    expect(goalsReminder(store, "manager")).toContain("1 drafts");
    expect(goalsReminder(store, "worker")).toBe("");
  });
});
