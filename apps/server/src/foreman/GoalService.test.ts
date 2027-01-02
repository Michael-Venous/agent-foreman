import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatAttachmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { applyReport, makeGoalEngine, taskReferences, wakeManager } from "./GoalEngine.ts";
import {
  describeChange,
  describeGoals,
  goalAction,
  goalBatch,
  goalsReminder,
  installing,
  matchSession,
  finishedWorkerIdle,
  sessionState,
  type GoalActionInput,
  type GoalActor,
  type Goals,
} from "./GoalService.ts";
import { unknownHardware } from "./GoalHardware.ts";
import { GoalStore } from "./GoalStore.ts";

const owner: GoalActor = { kind: "owner" };
const manager: GoalActor = { kind: "session", threadId: "manager" };
const worker: GoalActor = { kind: "session", threadId: "worker" };

let dir: string;
let store: GoalStore;
let goals: Goals;
let kicks = 0;
let sent: string[] = [];
let sentAttachments: Array<readonly unknown[] | undefined> = [];
let ahead = 0;
let delivery: Effect.Effect<void>;

const act = (input: GoalActionInput, actor: GoalActor = owner) =>
  Effect.runPromise(goalAction(goals, input, actor));
const only = () => store.listGoals()[0]!;
const verdicts = () => {
  const db = new DatabaseSync(join(dir, "goals.sqlite"), { readOnly: true });
  const rows = db.prepare("SELECT subject, kind, accepted, by_whom, text FROM goal_verdicts").all();
  db.close();
  return rows.map((row) => Object.values(row));
};

beforeEach(async () => {
  sent = [];
  sentAttachments = [];
  ahead = 0;
  delivery = Effect.void;
  dir = mkdtempSync(join(tmpdir(), "goal-service-"));
  store = new GoalStore(join(dir, "goals.sqlite"));
  store.setMeta("manager", "manager");
  const engine = makeGoalEngine(store, {
    now: () => Date.now() + ahead,
    bootedAt: 0,
    said: () => [],
    session: () =>
      Effect.succeed({
        exists: true,
        idle: false,
        busy: "Working",
        hasHistory: true,
        latestRunStatus: "running",
        latestRunRequestedAt: null,
        latestRunCompletedAt: null,
        lastOwnerMessageAt: null,
      }),
    send: ({ text, attachments }) =>
      Effect.map(delivery, () => (sent.push(text), sentAttachments.push(attachments), "run")),
    queued: () => Effect.succeed([]),
    revise: () => Effect.succeed(false),
    hurry: () => Effect.void,
    stop: () => Effect.void,
    spawn: () => Effect.die("unused"),
    place: () => Effect.void,
    retire: () => Effect.void,
    hardware: () => Effect.succeed(unknownHardware),
    needsReview: () => null,
    review: () => Promise.reject(new Error("unused")),
    logReview: () => Effect.void,
    logChanged: () => Effect.void,
    jobsEnded: () => null,
  });
  goals = {
    store,
    engine,
    kick: Effect.sync(() => void kicks++),
    together: (changes) => changes,
    sessionNames: Effect.succeed(new Map([["s", "film"]])),
    findSession: (reference) => Effect.succeed(reference),
    said: () => [],
    startCleanup: () => Effect.die("unused"),
    cleaning: () => false,
  };
  await act({ action: "save_goal", title: "Launch", result: "Live", doneWhen: ["a", " ", "b"] });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it("reopens a submitted-job wait without minting a second delivery key", () => {
  store.addJobWait("worker", ["a", "b"]);
  const first = store.listJobWaits();
  store.close();
  store = new GoalStore(join(dir, "goals.sqlite"));
  store.addJobWait("worker", ["b", "a", "a"]);
  expect(store.listJobWaits()).toEqual(first);
  store.dropJobWaits("worker", ["a", "b"]);
  store.close();
  store = new GoalStore(join(dir, "goals.sqlite"));
  expect(store.listJobWaits()).toEqual([]);
});

describe("usage limits", () => {
  const now = Date.parse("2026-12-24T10:00:00Z");
  const past = "2026-12-23T15:40:00.000Z";
  const future = "2026-12-24T12:00:00.000Z";
  const busy = (shell: object) =>
    sessionState(
      {
        deletedAt: null,
        archivedAt: null,
        pendingRuntimeRequest: null,
        activeRunId: null,
        latestRunId: "run-30",
        ...shell,
      } as unknown as Parameters<typeof sessionState>[0],
      false,
      now,
    ).busy;
  const failed = (resetAt: string) => ({
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: resetAt,
  });
  const recovery = (runId: string, resetAt: string, autoResume = true) => ({
    limitRecovery: { runId, resetAt, autoResume },
  });

  it("tells a wait for something outside from work of its own", () => {
    const at = (shell: object) => {
      const state = sessionState(
        {
          deletedAt: null,
          archivedAt: null,
          pendingRuntimeRequest: null,
          activeRunId: null,
          latestRunId: "run-30",
          status: "completed",
          ...shell,
        } as unknown as Parameters<typeof sessionState>[0],
        false,
        now,
      );
      return [state.busy, state.background];
    };
    const waiter = { kind: "command", awaited: true };
    expect(at({})).toEqual([null, false]);
    expect(at({ pendingBackgroundTasks: [waiter] })).toEqual(["Background work", true]);
    expect(at({ pendingBackgroundTasks: [waiter, { kind: "subagent" }] })).toEqual([
      "Background work",
      false,
    ]);
    expect(at({ pendingBackgroundTasks: [waiter], runningSubagentCount: 1 })[1]).toBe(false);
    expect(at({ status: "running", pendingBackgroundTasks: [waiter] })).toEqual(["Working", false]);
  });

  it("ignores the record an earlier limit left behind", () => {
    expect(busy({ status: "completed", ...recovery("run-29", past) })).toBeNull();
    expect(busy({ status: "completed", ...recovery("run-29", future) })).toBeNull();
    expect(busy({ status: "running", ...recovery("run-29", past, false) })).toBe("Working");
  });

  it("holds until the reset, and until the armed resume has been sent", () => {
    expect(busy(failed(future))).toContain("Usage limit");
    expect(busy({ ...failed(future), ...recovery("run-30", future) })).toContain("Usage limit");
    expect(busy({ ...failed(past), ...recovery("run-30", past) })).toContain("Usage limit");
    expect(busy({ ...failed(past), ...recovery("run-30", past, false) })).toBeNull();
    expect(busy({ ...failed(past), ...recovery("run-29", past) })).toBeNull();
  });
});

describe("goal actions", () => {
  it("limits withdrawal to the actual goal manager and never grants an exception", async () => {
    const goalId = only().id;
    const taskId = store.createTask(goalId, { title: "Preview", threadId: "s" }).id;
    const itemId = store.addItem({
      goalId,
      taskId,
      kind: "question",
      text: "Accept 720p?",
      parts: ["Resolution"],
    }).id;
    const input = { action: "withdraw", itemId, text: "Retired preview" } as const;
    await expect(act(input, worker)).rejects.toThrow(/manager/);
    const other = store.createGoal({ title: "Other goal", result: "Other" });
    await expect(act({ ...input, goalId: other.id }, manager)).rejects.toThrow(/different goal/);
    await expect(act({ ...input, text: " " }, manager)).rejects.toThrow(/replaces/);
    expect(store.getItem(itemId)?.status).toBe("open");
    await act(input, manager);
    expect(store.getItem(itemId)?.answer).toContain("No exception granted");
    expect(verdicts()).toEqual([]);
  });

  it("files any task under a phase without starting, reopening or announcing anything", async () => {
    const g = only();
    await act(
      { action: "save_task", goalId: g.id, title: "Store page", phase: " Release " },
      manager,
    );
    const task = store.listTasks(g.id).at(-1)!;
    expect(task.phase).toBe("Release");
    store.updateTask(task.id, { status: "done", summary: "Written" });
    store.updateGoal(g.id, { status: "review" });
    const before = store.getTask(task.id)!;
    const phase = "Release and store prep";
    await act({ action: "save_task", taskId: task.id, phase }, manager);
    expect(store.getTask(task.id)).toEqual({ ...before, phase });
    expect(only().status).toBe("review");
    // It doesn't open the door to other changes.
    await expect(
      act({ action: "save_task", taskId: task.id, phase: "Late", brief: "More" }, manager),
    ).rejects.toThrow(/already started/);
    expect(store.getTask(task.id)?.phase).toBe(phase);
    await act({ action: "save_task", taskId: task.id, phase: "" }, manager);
    expect(store.getTask(task.id)?.phase).toBeNull();
  });

  it("refuses inert hardware changes on a stuck task even with a running turn", async () => {
    const g = only();
    const taskId = store.createTask(g.id, {
      title: "Films 47 and 52",
      threadId: "s",
      devices: ["7600"],
      shared: true,
    }).id;
    store.updateTask(taskId, { status: "working", has: ["7600"], told: ["7600"] });
    store.updateTask(taskId, { status: "stuck", wait: "could not start" });
    const before = store.getTask(taskId);
    expect(before).toMatchObject({ has: [], told: [] });
    expect(describeGoals(store.listGoals(), new Map())).not.toContain("shares");
    for (const edit of [
      { devices: ["7600", "3080"] as const },
      { allDevices: true },
      { shared: false },
      { heavy: true },
    ])
      await expect(act({ action: "save_task", taskId, ...edit }, manager)).rejects.toThrow(/stuck/);
    expect(store.getTask(taskId)).toEqual(before);
    await act({ action: "save_task", taskId, brief: "Recover starting failure" }, manager);
    expect(store.getTask(taskId)?.status).toBe("stuck");
  });

  it("says when the answer to a review doesn't reach the session", async () => {
    const goalId = only().id;
    const work = store.createTask(goalId, { title: "Publish it", threadId: "s" });
    const answer = async (plan: boolean, patch: Parameters<GoalStore["updateTask"]>[1]) => {
      store.updateTask(work.id, patch);
      const item = store.addItem({
        ...{ goalId, taskId: work.id, kind: "review" as const, text: "Misses the manual" },
        ...{ files: [], forManager: true },
      });
      store.setProgress(work.id, {
        start: {
          at: 1,
          asked: 1,
          plan: "plan 1",
          verdict: "change",
          itemId: plan ? item.id : null,
        },
      });
      return JSON.stringify(
        await act({ action: "answer", itemId: item.id, text: "Correct it" }, manager),
      );
    };
    const silent = /session|log/;
    expect(await answer(true, { status: "waiting" })).not.toMatch(silent);
    expect(store.getMeta(`news:${work.id}`)).toContain("Correct it");
    expect(await answer(true, { status: "gate" })).toContain("only if it goes on");
    expect(await answer(false, { status: "working" })).toContain("only goes in the log");
    expect(await answer(true, { status: "done" })).toContain("work has ended");
  });

  it("saves goals as drafts and keeps checked lines through an edit", async () => {
    expect(only()).toMatchObject({ status: "draft", title: "Launch" });
    expect(only().doneWhen.map((c) => c.text)).toEqual(["a", "b"]);
    const [a] = only().doneWhen;
    store.updateGoal(only().id, { doneWhen: [{ ...a!, met: true, metBy: "p-1" }] });
    await act({ action: "save_goal", goalId: only().id, doneWhen: ["c", "a"] });
    expect(only().doneWhen.map((c) => c.met)).toEqual([false, true]);
    expect(only().doneWhen[1]!.id).toBe(a!.id);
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
    await expect(act({ action: "save_task", goalId, title: "x", after: [goalId] })).rejects.toThrow(
      "cannot wait",
    );
    await expect(
      act({ action: "save_task", goalId, title: "x", after: ["t-missing"] }),
    ).rejects.toThrow("No task or goal");
    await act({ action: "save_task", goalId, title: "one", sessionId: "s" });
    const one = only().tasks[0]!;
    await act({ action: "save_task", goalId, title: "two", after: [one.id] });
    const two = only().tasks[1]!;
    await expect(act({ action: "save_task", taskId: one.id, after: [two.id] })).rejects.toThrow(
      "wait for each other",
    );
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

  it("lets a loose end go only to a task or with a reason", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "build", sessionId: "s" });
    const [build] = only().tasks;
    const loose = (text: string) =>
      store.addItem({ goalId, taskId: build!.id, kind: "leftover", text }).id;
    const [submit, rename, post] = [loose("Submit it"), loose("Rename it"), loose("Post it")];
    expect(describeGoals(store.listGoals())).toContain(`${submit} loose end: Submit it`);
    await expect(act({ action: "answer", itemId: submit }, manager)).rejects.toThrow("reason");
    await expect(act({ action: "remove", goalId }, manager)).rejects.toThrow("loose ends");
    await act({ action: "save_task", goalId, title: "submit", itemId: submit }, manager);
    expect(store.getItem(submit)).toMatchObject({
      status: "open",
      fixId: only().tasks[1]!.id,
    });
    await act({ action: "answer", itemId: rename, taskId: build!.id }, manager);
    expect(store.getItem(rename)).toMatchObject({ status: "open", fixId: build!.id });
    store.updateTask(build!.id, { status: "done" });
    await Effect.runPromise(goals.engine.tick);
    expect(store.getItem(rename)!.status).toBe("closed");
    expect(store.getItem(submit)!.status).toBe("open");
    await expect(
      act({ action: "answer", itemId: post, taskId: build!.id }, manager),
    ).rejects.toThrow("finished");
    await act({ action: "answer", itemId: post, text: "the store does it" }, manager);
    expect(store.getItem(post)!.answer).toBe("Dropped: the store does it");
  });

  it("shows a manager's question on its board but not as the owner's", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "work", sessionId: "worker" });
    store.updateTask(only().tasks[0]!.id, { status: "working", startedAt: 1 });
    applyReport(store, "worker", { state: "question", text: "Which card?", ask: "manager" });
    expect(only().items[0]).toMatchObject({ forManager: true });
    expect(describeGoals(store.listGoals())).toContain("Which card?");
  });

  it("saves several changes at once, with nothing starting in between", async () => {
    kicks = 0;
    const batch = (changes: ReadonlyArray<Record<string, unknown>>) =>
      Effect.runPromise(goalBatch(goals, changes, manager));
    const made = await batch([
      { action: "save_goal", title: "Film", result: "Cut" },
      { action: "save_task", goalId: "#1", title: "Bake", devices: ["3090", "3080"], heavy: true },
      { action: "save_task", goalId: "#1", title: "Edit", after: ["#2"], devices: [] },
      { action: "hold", taskId: "#3", text: "until the bake is reviewed", until: "#2" },
    ]);
    expect(kicks).toBe(1);
    const film = store.listGoals().find((g) => g.title === "Film")!;
    expect(film.tasks).toMatchObject([
      { title: "Bake", devices: ["3090", "3080"], heavy: true, held: null },
      {
        title: "Edit",
        devices: [],
        after: [film.tasks[0]!.id],
        held: "until the bake is reviewed",
      },
    ]);
    expect(describeChange(store, made[1]!)).toContain("devices 3090 or 3080 · heavy");
    await expect(
      batch([
        { action: "save_goal", goalId: film.id, rank: 3 },
        { action: "save_task", goalId: film.id, title: "x", device: "3090" },
      ]),
    ).rejects.toThrow("Change 2 failed, 1 to 1 were saved");
    expect(store.getGoal(film.id)!.rank).toBe(3);
    expect(store.getGoal(film.id) && store.listTasks(film.id)).toHaveLength(2);
  });

  it("holds a waiting task until it is released", async () => {
    await act({ action: "save_task", goalId: only().id, title: "one" });
    const taskId = only().tasks[0]!.id;
    await expect(act({ action: "hold", taskId })).rejects.toThrow("reason");
    await expect(act({ action: "hold", taskId, text: "x" }, worker)).rejects.toThrow("manager");
    const hold = { action: "hold", taskId, text: "disk is full" } as const;
    await expect(act(hold, manager)).rejects.toThrow("Say in until what ends it");
    await expect(act({ ...hold, until: "when it fits" }, manager)).rejects.toThrow("can't see");
    await expect(act({ ...hold, until: taskId }, manager)).rejects.toThrow("never end");
    await act({ ...hold, until: "owner" }, manager);
    expect(describeGoals(store.listGoals())).toContain("On hold until owner: disk is full");
    await act({ action: "release", taskId }, manager);
    expect(store.getTask(taskId)!.held).toBeNull();
    expect(store.getTask(taskId)!.progress.hold).toBeNull();
  });

  it("accepts a Colab alternative but prevents shared notebook reservations", async () => {
    const goalId = only().id;
    await act(
      { action: "save_task", goalId, title: "Stills", devices: ["4060", "colab"] },
      manager,
    );
    const task = only().tasks[0]!;
    expect(task.devices).toEqual(["4060", "colab"]);
    await expect(
      act({ action: "save_task", taskId: task.id, shared: true }, manager),
    ).rejects.toThrow("exclusive reservation");
  });

  it("lets one task at a time share a device, and names the one that does", async () => {
    const goalId = only().id;
    const share = (title: string, devices: readonly "3080"[] | readonly ["3090"], more = {}) =>
      act({ action: "save_task", goalId, title, devices, shared: true, ...more }, manager);
    await share("Stills", ["3080"]);
    const stills = only().tasks[0]!;
    await expect(share("Tests", ["3080"])).rejects.toThrow(
      `“Stills” (${stills.id}) already shares the 3080`,
    );
    expect(only().tasks).toHaveLength(1);
    await share("Elsewhere", ["3090"]);
    const elsewhere = only().tasks[1]!.id;
    await expect(
      act({ action: "save_task", taskId: elsewhere, devices: ["3080"] }, manager),
    ).rejects.toThrow("already shares");
    await share("Afterwards", ["3080"], { after: [stills.id] });
    // Its own plan can still change, and it makes room when it is done.
    await act({ action: "save_task", taskId: stills.id, brief: "short ones", shared: true });
    store.updateTask(stills.id, { status: "done" });
    store.deleteTask(only().tasks[2]!.id);
    await share("Tests", ["3080"]);
  });

  it("changes only the hardware and brief of a task that started", async () => {
    await act({ action: "save_task", goalId: only().id, title: "one", sessionId: "s" });
    const taskId = only().tasks[0]!.id;
    store.updateTask(taskId, { status: "working", startedAt: 1 });
    await act({ action: "save_task", taskId, devices: ["mac"], heavy: true });
    expect(store.getTask(taskId)).toMatchObject({ devices: ["mac"], heavy: true });
    store.updateTask(taskId, { note: "make it blue" });
    await act({ action: "save_task", taskId, brief: "make it red" });
    await act({ action: "save_task", taskId, brief: "make it green" });
    expect(store.getTask(taskId)).toMatchObject({
      brief: "make it green",
      note: "(asked before your part above was updated, which counts first) make it blue",
    });
    await expect(act({ action: "save_task", taskId, title: "new" })).rejects.toThrow("started");
    store.updateTask(taskId, { status: "done" });
    await expect(act({ action: "save_task", taskId, devices: [] })).rejects.toThrow("started");
  });

  it("validates maxDevices against the saved plan and reports the cap", async () => {
    const goalId = only().id;
    await act({
      action: "save_task",
      goalId,
      title: "parallel",
      sessionId: "s",
      devices: ["mac", "3080"],
      maxDevices: 2,
    });
    const taskId = only().tasks[0]!.id;
    expect(only().tasks[0]?.maxDevices).toBe(2);
    expect(describeGoals(store.listGoals())).toContain("up to 2");
    const edit = { action: "save_task", taskId } as const;
    for (const patch of [
      { allDevices: true },
      { shared: true },
      { maxDevices: 0 },
      { maxDevices: 1.5 },
    ]) {
      await expect(act({ ...edit, ...patch })).rejects.toThrow("maxDevices");
    }
    await expect(
      act({ ...edit, batchGrant: { devices: ["mac"], minutes: 5, scope: "shots" } }),
    ).rejects.toThrow("maxDevices");
    store.updateTask(taskId, { status: "working" });
    await act({ ...edit, maxDevices: 1 });
    expect(only().tasks[0]?.maxDevices).toBe(1);
    await act({ ...edit, allDevices: true });
    await expect(act({ ...edit, maxDevices: 2 })).rejects.toThrow("maxDevices");
  });

  it("never lets a running task wait for a device while it keeps another", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "one", sessionId: "s" });
    await act({ action: "save_task", goalId, title: "two", sessionId: "worker" });
    const [one, two] = only().tasks;
    store.updateTask(one!.id, { status: "working", devices: ["mac"], has: ["mac"] });
    store.updateTask(two!.id, { status: "working", devices: ["3090"], has: ["3090"] });
    const grow = { action: "save_task", taskId: one!.id, allDevices: true } as const;
    await expect(act({ ...grow, devices: ["mac", "3090"] })).rejects.toThrow("Free that first");
    await act({ ...grow, devices: ["mac", "laptop"] });
    expect(describeGoals(store.listGoals())).toContain("has the Mac · devices Mac and laptop");
    await expect(
      act({ action: "save_task", goalId, title: "x", devices: [], shared: true }),
    ).rejects.toThrow("Name the devices");
  });

  it("tells the manager when a running task has to wait for another one's device", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "one", sessionId: "s" });
    await act({ action: "save_task", goalId, title: "two", sessionId: "worker" });
    const [one, two] = only().tasks;
    store.updateTask(one!.id, { status: "working", devices: [] });
    store.updateTask(two!.id, { status: "working", devices: ["3090"], has: ["3090"] });
    const move = async (devices: readonly ["3090", ..."mac"[]], shared = false) =>
      describeChange(
        store,
        await act({ action: "save_task", taskId: one!.id, devices: [...devices], shared }),
      );
    expect(await move(["3090", "mac"])).not.toContain("waits for");
    expect(await move(["3090"], true)).not.toContain("waits for");
    expect(store.getMeta("notices")).toBeNull();
    expect(await move(["3090"])).toContain("waits for the 3090, which belongs to “two”");
    expect(store.getMeta("notices")).toContain(`paused:${one!.id}`);
  });

  it("plans a task again with the devices that its session gave back early", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "one", sessionId: "s", devices: ["mac"] });
    const id = only().tasks[0]!.id;
    // What `gpu drop` writes.
    store.updateTask(id, { status: "working", has: [] });
    store.updateTask(id, { devices: [] });
    store.updateTask(id, { dropped: ["mac"] });
    store.updateTask(id, { wait: "x" });
    expect(store.getTask(id)!.devices).toEqual([]);
    store.updateTask(id, { status: "done" });
    expect(store.getTask(id)).toMatchObject({ devices: ["mac"], dropped: null });
  });

  it("reopens a goal that closed by itself, and records that the owner saw it", async () => {
    const goalId = only().id;
    await act({ action: "save_task", goalId, title: "one", sessionId: "s" });
    store.updateTask(only().tasks[0]!.id, { status: "done", startedAt: 1 });
    store.updateGoal(goalId, { status: "done", finishedAt: 5, seen: false });
    await expect(act({ action: "seen", goalId }, manager)).rejects.toThrow();
    await act({ action: "seen", goalId });
    expect(store.getGoal(goalId)!.seen).toBe(true);
    expect(verdicts()).toEqual([[goalId, "goal", 1, "owner", ""]]);
    await act({ action: "redo", goalId, text: "brighter" });
    expect(store.getGoal(goalId)).toMatchObject({ status: "active", finishedAt: null });
    expect(only().tasks[0]).toMatchObject({
      status: "waiting",
      note: expect.stringMatching(/^The owner, on the board at .*: brighter$/),
    });
  });

  it("keeps the device of tasks at work when the server moves to the new board", () => {
    store.close();
    const path = join(dir, "goals.sqlite");
    const db = new DatabaseSync(path);
    db.exec(`ALTER TABLE goal_tasks DROP COLUMN has_json; ALTER TABLE goal_tasks ADD COLUMN device TEXT;
      INSERT INTO goal_tasks (id, goal_id, title, brief, status, device, created_at, updated_at)
      SELECT 't-old', id, 'old', '', 'working', '3090', 1, 1 FROM goals;`);
    db.close();
    store = new GoalStore(path);
    expect(store.getTask("t-old")).toMatchObject({ has: ["3090"], told: ["3090"] });
  });

  it("tells a running session about a changed brief or judge, and says when a judge is missing", async () => {
    const goalId = only().id;
    const plain = await act({
      action: "save_task",
      goalId,
      title: "one",
      brief: "Do it",
      sessionId: "worker",
    });
    expect(describeChange(store, plain)).toContain("No judge yet");
    const taskId = only().tasks[0]!.id;
    await act({
      action: "save_task",
      taskId,
      judge: { measure: "seconds", target: "10", now: "40" },
    });
    expect(sent).toEqual([]);
    store.updateTask(taskId, { status: "working", startedAt: 1 });
    store.setProgress(taskId, { over: true });
    await act({ action: "approve", goalId });
    const later = () => Effect.runPromise(((ahead += 60_000), goals.engine.tick));
    await act({ action: "save_task", taskId, brief: "Do it well" });
    await later();
    await act({ action: "save_task", taskId, brief: "Do it well" });
    // The same words again are no change.
    await act({ action: "save_goal", goalId, result: "Live", doneWhen: ["a", "b"] });
    await later();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Do it well");
    await act({
      action: "save_task",
      taskId,
      judge: { measure: "seconds", target: "5", now: "40", hours: 2 },
    });
    await later();
    expect(sent[1]).toContain("target: 5");
    expect(store.getTask(taskId)!.progress.over).toBe(false);
    applyReport(store, "worker", { state: "round", text: "first", value: 12 });
    expect(describeGoals(store.listGoals(), new Map(), true)).toMatch(
      /best 12 after 1 round[^]*Judged on: seconds \(lower is better\)/,
    );
  });

  it("passes the owner's answer to a look on, and counts only the owner's own", async () => {
    await act({ action: "save_task", goalId: only().id, title: "one", sessionId: "worker" });
    const taskId = only().tasks[0]!.id;
    store.updateTask(taskId, { status: "working", startedAt: 1 });
    const look = () => {
      applyReport(store, "worker", { state: "look", text: "Smoke", about: "smoke" });
      return only().items.findLast((i) => i.kind === "look" && i.status === "open")!.id;
    };
    await act({ action: "answer", itemId: look(), text: "darker", accepted: false });
    await act({ action: "answer", itemId: look(), accepted: true });
    await act({ action: "answer", itemId: look(), text: "The owner said: nice" }, manager);
    await act({ action: "answer", itemId: look(), text: "dimmer", accepted: false }, manager);
    expect(sent.map((text) => text.split(": ").slice(1).join(": "))).toEqual([
      "Not yet. darker",
      "accepted. Carry on.",
      "The owner said: nice",
      "Not yet. dimmer",
    ]);
    expect(verdicts()).toEqual([
      [`${taskId}:smoke`, "look", 0, "owner", "darker"],
      [`${taskId}:smoke`, "look", 1, "owner", ""],
    ]);
  });

  it("lets the owner dismiss a look or non-blocking question without messaging or accepting, and refuses holds", async () => {
    await act({ action: "save_task", goalId: only().id, title: "one", sessionId: "worker" });
    const taskId = only().tasks[0]!.id;
    store.updateTask(taskId, { status: "working", startedAt: 1 });
    applyReport(store, "worker", { state: "look", text: "Old still", about: "still", hold: true });
    const lookItem = only().items.findLast((i) => i.kind === "look" && i.status === "open")!;
    applyReport(store, "worker", {
      state: "question",
      ask: "owner",
      text: "Any color preference?",
    });
    const plainQuestion = only().items.findLast(
      (i) => i.kind === "question" && i.status === "open",
    )!;
    const holdItem = store.addItem({
      goalId: only().id,
      taskId,
      kind: "question",
      text: "Replace body mesh?",
      parts: ["Body mesh"],
    });
    sent = [];

    // Non-owner cannot dismiss.
    await expect(act({ action: "dismiss", itemId: lookItem.id }, manager)).rejects.toThrow(
      /Only the owner/,
    );
    // Blocking agreed-part hold cannot be dismissed.
    await expect(act({ action: "dismiss", itemId: holdItem.id })).rejects.toThrow(/agreed parts/);

    // Owner dismisses look and non-blocking question silently with no verdict or session message.
    await act({ action: "dismiss", itemId: lookItem.id });
    await act({ action: "dismiss", itemId: plainQuestion.id });
    expect(store.getItem(lookItem.id)).toMatchObject({
      status: "closed",
      answer: "Dismissed by owner",
    });
    expect(store.getItem(plainQuestion.id)).toMatchObject({
      status: "closed",
      answer: "Dismissed by owner",
    });
    expect(sent).toEqual([]);
    expect(verdicts()).toEqual([]);
  });

  it("delivers uploaded image attachments with owner To check answers", async () => {
    await act({ action: "save_task", goalId: only().id, title: "one", sessionId: "worker" });
    const taskId = only().tasks[0]!.id;
    store.updateTask(taskId, { status: "working", startedAt: 1 });
    applyReport(store, "worker", { state: "question", ask: "owner", text: "Which paint finish?" });
    const item = only().items.findLast((i) => i.kind === "question" && i.status === "open")!;
    sent = [];
    sentAttachments = [];
    const attachments = [
      {
        type: "image" as const,
        id: ChatAttachmentId.make("pending-ref-1"),
        name: "ref.png",
        mimeType: "image/png",
        sizeBytes: 128,
      },
    ];
    store.updateGoal(only().id, { status: "paused" });
    await expect(
      act({ action: "answer", itemId: item.id, text: "Match this", attachments }),
    ).rejects.toThrow(/Resume/);
    expect(store.getItem(item.id)?.status).toBe("open");
    expect(sentAttachments).toEqual([]);
    store.updateGoal(only().id, { status: "active" });
    await act({ action: "answer", itemId: item.id, text: "Match this", attachments });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Match this");
    expect(sentAttachments.at(-1)).toEqual(attachments);
  });

  it("puts a draft aside without approving it", async () => {
    const goalId = only().id;
    await act({ action: "pause", goalId });
    expect(only().status).toBe("paused");
    await act({ action: "resume", goalId });
    expect(only().status).toBe("draft");
    await act({ action: "pause", goalId });
    await act({ action: "approve", goalId });
    await act({ action: "pause", goalId });
    await act({ action: "resume", goalId });
    expect(only().status).toBe("active");
  });

  it("shows names and saves words, and one goal in full", async () => {
    const goalId = only().id;
    await act({ action: "save_goal", goalId, boundaries: "No spending" });
    const result = await act({
      action: "save_task",
      goalId,
      title: "work",
      sessionId: "s",
      brief: "Film the car",
      ownerGate: true,
      provider: "claudeAgent",
      model: "claude-opus-5-6",
    });
    const names = new Map([["s", "film"]]);
    const board = describeGoals(store.listGoals(), names);
    expect(result.note).toContain("keeps its current provider and model");
    expect(board).toContain("@ “film” · owner gate");
    expect(board).not.toContain("claude-opus-5-6");
    await act({
      action: "save_task",
      goalId,
      title: "New session",
      provider: "claudeAgent",
      model: "claude-opus-5-6",
    });
    expect(describeGoals(store.listGoals(), names)).toContain("claudeAgent/claude-opus-5-6");
    expect(board).not.toContain("No spending");
    const full = describeGoals(store.listGoals(), names, true);
    expect(full).toContain("“film” (s)");
    expect(full).toContain("Brief: Film the car");
    expect(full).toContain("No spending");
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

it("starts nothing while an install waits for the last turns, but never for long", () => {
  expect(installing(dir, 1_000)).toBe(false);
  writeFileSync(join(dir, "installing"), "31000");
  expect(installing(dir, 1_000)).toBe(true);
  expect(installing(dir, 31_000)).toBe(false);
  writeFileSync(join(dir, "installing"), "9000000");
  expect(installing(dir, 1_000)).toBe(false);
  writeFileSync(join(dir, "installing"), "");
  expect(installing(dir, 1_000)).toBe(false);
});

it("resolves item actions against the item's own goal for a delegated manager", async () => {
  const own = only();
  store.updateGoal(own.id, { managerId: "worker" });
  const another = store.createGoal({ title: "Elsewhere", result: "No changes" });
  const question = (goalId: string) =>
    store.addItem({
      goalId,
      taskId: null,
      kind: "question",
      text: "Which format?",
      forManager: true,
    });
  const local = question(own.id);
  const other = question(another.id);
  for (const action of ["withdraw", "answer"] as const)
    await expect(
      act({ action, goalId: own.id, itemId: other.id, text: "PDF" }, worker),
    ).rejects.toThrow(/different goal/);
  expect(store.getItem(other.id)?.status).toBe("open");
  await act({ action: "answer", itemId: local.id, text: "PDF" }, worker);
  expect(store.getItem(local.id)?.answer).toBe("PDF");
});

it("keeps an owner answer that was already being delivered when the manager withdrew", async () => {
  const goalId = only().id;
  store.updateGoal(goalId, { status: "active" });
  const task = store.createTask(goalId, {
    title: "Preview",
    threadId: "worker",
    status: "working",
  });
  const { id: itemId } = store.addItem({
    goalId,
    taskId: task.id,
    kind: "question",
    parts: ["Motion"],
    text: "Skip motion?",
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  delivery = Effect.promise(() => {
    started.resolve();
    return finish.promise;
  });
  const turn = Semaphore.makeUnsafe(1);
  goals = { ...goals, together: turn.withPermits(1) };
  const first = act({ action: "answer", itemId, text: "Keep as agreed", allParts: true });
  await started.promise;
  const late = act({ action: "withdraw", itemId, text: "Preview retired" }, manager);
  finish.resolve();
  await first;
  await expect(late).rejects.toThrow(/already settled/);
  expect(store.getItem(itemId)?.answer).toBe("Keep as agreed");
  expect(sent).toHaveLength(1);
});

describe("platforms of requirements", () => {
  const save = (platforms: readonly string[], more: Partial<GoalActionInput> = {}) =>
    act({ action: "save_goal", goalId: only().id, platforms, ...more }, manager);
  const names = () => only().doneWhen.map((c) => c.platforms);

  it("are set for all lines or some, and only as a list", async () => {
    await expect(save(["M4"])).rejects.toThrow("at least two");
    await expect(save(["M4", "m4"])).rejects.toThrow("twice");
    await expect(save(["M4", "all"])).rejects.toThrow("all");
    await expect(save(["M4", "RX 7600"], { requirements: ["r-none"] })).rejects.toThrow("r-none");
    await save(["M4", "RX 7600"], { requirements: [only().doneWhen[0]!.id] });
    expect(names()).toEqual([["M4", "RX 7600"], undefined]);
    // An edit from the board's form says nothing about them.
    await act({ action: "save_goal", goalId: only().id, doneWhen: ["b", "a"] });
    expect(names()).toEqual([undefined, ["M4", "RX 7600"]]);
  });

  it("can be added by the manager after the approval, but only dropped in the owner's words", async () => {
    await act({ action: "approve", goalId: only().id });
    await save(["M4", "RX 7600", "Arc 140V"]);
    await expect(save(["M4", "RX 7600"])).rejects.toThrow(/The owner agreed the platforms of/);
    await expect(save([])).rejects.toThrow(/The owner agreed the platforms of/);
    expect(names()[0]).toHaveLength(3);
    const words = "Drop the Arc 140V from these checks";
    (goals as { said: Goals["said"] }).said = () => [
      {
        ...{ id: "m-1", thread: "manager", link: "t3://manager", where: "manager" },
        ...{ at: "2099-01-01T00:00:00.000Z", text: words },
      },
    ];
    await save(["M4", "RX 7600"], { text: `The owner: "${words}"` });
    expect(names()).toEqual([
      ["M4", "RX 7600"],
      ["M4", "RX 7600"],
    ]);
  });
});

it("waits for the final report and keeps pinned, busy and repurposed sessions", () => {
  const done = Date.now();
  const at = (delta: number) => DateTime.makeUnsafe(done + delta);
  const idle = (changes: object, elapsed = 90_000) =>
    finishedWorkerIdle(
      {
        deletedAt: null,
        archivedAt: null,
        pendingRuntimeRequest: null,
        activeRunId: null,
        latestRunId: "run",
        status: "completed",
        latestRunRequestedAt: at(-10000),
        latestRunCompletedAt: at(1000),
        ...changes,
      } as unknown as Parameters<typeof sessionState>[0],
      done,
      done + elapsed,
    );
  expect(idle({})).toBe(true);
  expect(idle({}, 60_000)).toBe(false);
  for (const changes of [
    { pinnedAt: at(0) },
    { pendingBackgroundTasks: [{ kind: "command" }] },
    { latestUserAuthoredMessageAt: at(-11000) },
    { latestRunRequestedAt: at(500) },
    { status: "running" },
    { pendingRuntimeRequest: {} },
    { latestRunCompletedAt: null },
  ])
    expect(idle(changes)).toBe(false);
});

it("caps older completed tasks and overview leftovers in describeGoals while keeping active work", () => {
  const dir = mkdtempSync(join(tmpdir(), "goals-cap-"));
  const s = new GoalStore(join(dir, "goals.sqlite"));
  try {
    const g = s.createGoal({ title: "Long goal", result: "Ship it", status: "active" });
    const created: string[] = [];
    for (let i = 1; i <= 7; i++) {
      const t = s.createTask(g.id, {
        title: `Done task ${i}`,
        status: "done",
        summary: `Summary for task ${i}`,
      });
      s.updateTask(t.id, { summary: `Summary for task ${i}` });
      created.push(t.id);
    }
    s.createTask(g.id, { title: "Active task", status: "working" });
    for (let i = 1; i <= 7; i++) {
      s.addItem({ goalId: g.id, taskId: created[0]!, kind: "leftover", text: `Loose end ${i}` });
    }
    s.addItem({ goalId: g.id, taskId: created[0]!, kind: "question", text: "Urgent question" });
    const overview = describeGoals(s.listGoals(), new Map(), false);
    expect(overview).toContain("Active task");
    expect(overview).toContain("Urgent question");
    expect(overview).toContain("+4 earlier done tasks");
    expect(overview).toContain("+2 earlier loose ends (inspect via goalId)");
    const full = describeGoals(s.listGoals(), new Map(), true);
    expect(full).toContain("Active task");
    expect(full).toContain("+2 earlier done tasks (inspect via taskId)");
    expect(full).toContain("Loose end 1");
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps managerNote private to the owner and goals manager and hidden from worker sessions", async () => {
  const secret = "Stretch goal: accept once compression plateaus even below 10x.";
  const created = await act(
    {
      action: "save_goal",
      title: "FWC compression",
      result: "10x compression minimum",
      doneWhen: ["10x smaller than VDB"],
      managerNote: secret,
    },
    owner,
  );
  const goalId = created.goalId!;
  await act({ action: "approve", goalId, text: "Approved" }, owner);
  const task = await act(
    { action: "save_task", goalId, title: "Build codec", sessionId: "worker" },
    manager,
  );
  store.updateTask(task.taskId!, { status: "working" });
  sent = [];

  // Manager can update managerNote on an active approved goal without quoting owner or announcing to workers.
  const updatedSecret = `${secret} Do not tell worker.`;
  await act({ action: "save_goal", goalId, managerNote: updatedSecret }, manager);
  expect(store.getGoal(goalId)!.managerNote).toBe(updatedSecret);
  expect(sent).toEqual([]);

  // Worker cannot set or overwrite managerNote.
  await expect(
    act({ action: "save_goal", goalId, managerNote: "hacked" }, worker),
  ).rejects.toThrow();

  // Board output hides managerNote by default (non-manager) and shows it when forManager is true.
  const list = store.listGoals({ goalId });
  expect(describeGoals(list, new Map(), false)).not.toContain(updatedSecret);
  expect(describeGoals(list, new Map(), true)).not.toContain(updatedSecret);
  expect(describeGoals(list, new Map(), false, {}, true)).toContain(
    `Manager note (private): ${updatedSecret}`,
  );
  expect(describeGoals(list, new Map(), true, {}, true)).toContain(
    `Manager note (private): ${updatedSecret}`,
  );

  // Worker task reference lookup never exposes managerNote.
  for (const section of [undefined, "requirements", "scope", "history", "approach", "brief"]) {
    const ref = taskReferences(store, "worker", task.taskId!, section);
    expect(ref ?? "").not.toContain(updatedSecret);
  }

  // Manager wakes include the private note so Manager sees it even on cold wakeups.
  wakeManager(store, store.getGoal(goalId)!, "Task plateaued.");
  const wakes = store.listWakes();
  expect(wakes.at(-1)?.text).toContain(`Manager note (private): ${updatedSecret}`);
});
