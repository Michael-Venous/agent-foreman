import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  applyReport,
  approveGoal,
  makeGoalEngine,
  type GoalRuntime,
  type SessionState,
} from "./GoalEngine.ts";
import { goalDevices } from "./GoalHardware.ts";
import { GoalStore, type Goal, type GoalTaskPatch } from "./GoalStore.ts";

const MINUTE = 60_000;
const idle: SessionState = {
  exists: true,
  idle: true,
  busy: null,
  hasHistory: false,
  latestRunStatus: null,
  latestRunRequestedAt: null,
  latestRunCompletedAt: null,
  lastOwnerMessageAt: null,
};

let dir: string;
let store: GoalStore;
let now: number;
let sessions: Map<string, SessionState>;
let sent: Array<{ threadId: string; text: string; fresh: boolean; key: string }>;
let retired: string[];
let placed: Array<[string, string]>;
let failSends: boolean;
let bootedAt: number;
let devices: Map<string, { held: boolean; user: string | null; queue: string[] }>;
let computers: Map<string, { at: number; memory: number | null; disk: number | null }>;
let pins: Map<string, string[]>;
let engine: ReturnType<typeof makeGoalEngine>;

const runtime: GoalRuntime = {
  now: () => now,
  get bootedAt() {
    return bootedAt;
  },
  session: (id) => Effect.sync(() => sessions.get(id) ?? { ...idle, exists: false }),
  send: (input) =>
    Effect.suspend(() => {
      if (failSends) return Effect.fail(new Error("provider offline"));
      sent.push({ ...input, fresh: input.fresh === true });
      sessions.set(input.threadId, {
        ...sessions.get(input.threadId)!,
        idle: false,
        busy: "Working",
        hasHistory: true,
        latestRunRequestedAt: now,
        latestRunStatus: "running",
      });
      return Effect.succeed(`run-${sent.length}`);
    }),
  spawn: (input) =>
    Effect.sync(() => {
      const id = `new-${sessions.size}`;
      sessions.set(id, idle);
      void input;
      return id;
    }),
  place: (id, under) => Effect.sync(() => void placed.push([id, under])),
  retire: (ids) => Effect.sync(() => void retired.push(...ids)),
  hardware: () => Effect.sync(() => ({ devices, computers })),
  pins: (id) => pins.get(id) ?? null,
};

const tick = () => Effect.runPromise(engine.tick);
const end = (id: string, status = "completed") => {
  now += MINUTE;
  sessions.set(id, {
    ...sessions.get(id)!,
    idle: true,
    busy: null,
    latestRunStatus: status,
    latestRunCompletedAt: now,
  });
};
const done = (id: string, text = "did it") => {
  applyReport(store, id, { state: "done", text }, now);
  end(id);
};
const goal = (title = "Launch", check = false): Goal => {
  const made = store.createGoal({
    title,
    result: `${title} works`,
    check,
    doneWhen: [{ text: "tests pass", met: false, evidence: null }],
  });
  approveGoal(store, made, "go", "manager");
  return store.getGoal(made.id)!;
};
const task = (g: Goal, title: string, patch: GoalTaskPatch = {}) =>
  store.createTask(g.id, { title, brief: title, ...patch });
const status = (id: string) => store.getTask(id)!.status;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "goals-"));
  store = new GoalStore(join(dir, "goals.sqlite"));
  store.setMeta("manager", "manager");
  now = Date.now();
  sessions = new Map(["manager", "a", "b", "c"].map((id) => [id, idle]));
  sent = [];
  retired = [];
  placed = [];
  failSends = false;
  bootedAt = 0;
  devices = new Map(goalDevices.map((d) => [d, { held: false, user: null, queue: [] }]));
  computers = new Map();
  pins = new Map();
  engine = makeGoalEngine(store, runtime);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("goal engine", () => {
  it("starts nothing until the owner approves", async () => {
    const draft = store.createGoal({ title: "Idea", result: "x" });
    task(draft, "work", { threadId: "a" });
    await tick();
    expect(sent).toEqual([]);
  });

  it("holds a task until the one before it is reported done, then passes its result on", async () => {
    const g = goal();
    const fix = task(g, "fix", { threadId: "b" });
    const build = task(g, "build", { threadId: "a", after: [fix.id] });
    await tick();
    expect(sent.map((s) => s.threadId)).toEqual(["b"]);
    expect(store.getTask(build.id)!.wait).toBe("Waiting for “fix”");
    // Ending the turn is not finishing the task.
    end("b");
    await tick();
    expect(status(build.id)).toBe("waiting");
    done("b", "merged abc123");
    await tick();
    expect(status(build.id)).toBe("working");
    expect(sent.at(-1)!.text).toContain("merged abc123");
  });

  it("waits for the owner's OK where asked, and sends a note back instead of moving on", async () => {
    const g = goal();
    const look = task(g, "stills", { threadId: "c", ownerGate: true });
    const next = task(g, "render", { threadId: "a", after: [look.id] });
    await tick();
    done("c");
    await tick();
    expect(status(look.id)).toBe("gate");
    expect(store.getTask(next.id)!.wait).toBe("Waiting for your OK on “stills”");
    store.updateTask(look.id, { status: "done" });
    await tick();
    expect(status(next.id)).toBe("working");
  });

  it("depends on whole goals too", async () => {
    const first = goal("First");
    task(first, "one", { threadId: "a" });
    const second = goal("Second");
    const later = task(second, "two", { threadId: "b", after: [first.id] });
    await tick();
    done("a");
    await tick();
    expect(store.getGoal(first.id)!.status).toBe("review");
    await tick();
    expect(store.getTask(later.id)!.wait).toBe("Waiting for your OK on “First”");
    await Effect.runPromise(engine.finish(store.getGoal(first.id)!));
    await tick();
    expect(status(later.id)).toBe("working");
  });

  it("saves notes before clearing an old conversation, and never clears if that failed", async () => {
    sessions.set("a", { ...idle, hasHistory: true, latestRunRequestedAt: now - MINUTE });
    const g = goal();
    const t = task(g, "work", { threadId: "a" });
    await tick();
    expect(status(t.id)).toBe("preparing");
    expect(sent[0]!.fresh).toBe(false);
    expect(sent[0]!.text).toContain("about to be cleared");
    end("a", "failed");
    await tick();
    expect(status(t.id)).toBe("stuck");
    expect(sent).toHaveLength(1);

    store.updateTask(t.id, { status: "waiting", round: 1 });
    await tick();
    end("a");
    await tick();
    expect(sent.findLast((s) => s.threadId === "a")!.fresh).toBe(true);
    expect(status(t.id)).toBe("working");
  });

  it("keeps the conversation inside a goal and clears it directly for the next one", async () => {
    const g = goal("One");
    const first = task(g, "first", { threadId: "a" });
    task(g, "second", { threadId: "a", after: [first.id] });
    await tick();
    done("a");
    await tick();
    expect(sent.at(-1)!.fresh).toBe(false);
    done("a");
    const other = goal("Two");
    task(other, "third", { threadId: "a" });
    await tick();
    // The done report already saved the notes, so no extra turn is spent.
    expect(sent).toHaveLength(3);
    expect(sent.at(-1)!.fresh).toBe(true);
  });

  it("never gives a session two tasks at once", async () => {
    const g = goal();
    task(g, "one", { threadId: "a" });
    const two = task(g, "two", { threadId: "a" });
    await tick();
    expect(sent).toHaveLength(1);
    expect(store.getTask(two.id)!.wait).toBe("Next for its session");
  });

  it("checks finished work with a fresh session, returns one failure, then asks the manager", async () => {
    const g = goal("Checked", true);
    const work = task(g, "work", { threadId: "a" });
    await tick();
    done("a");
    await tick();
    const checker = sent.at(-1)!;
    expect(checker.threadId).toMatch(/^new-/);
    expect(checker.text).toContain("You did not do this work");
    applyReport(store, checker.threadId, { state: "fail", text: "out of focus" }, now);
    end(checker.threadId);
    await tick();
    expect(status(work.id)).toBe("working");
    expect(sent.at(-1)!.text).toContain("out of focus");
    done("a");
    await tick();
    const second = sent.at(-1)!;
    expect(second.threadId).not.toBe(checker.threadId);
    applyReport(store, second.threadId, { state: "fail", text: "still soft" }, now);
    end(second.threadId);
    await tick();
    expect(status(work.id)).toBe("stuck");
    expect(sent.at(-1)!.threadId).toBe("manager");
    expect(sent.at(-1)!.text).toContain("failed its check twice");
  });

  it("puts passed work in review with its criteria met, and clears helpers when accepted", async () => {
    const g = goal("Good", true);
    task(g, "work", { threadId: "a" });
    await tick();
    done("a");
    await tick();
    const checker = sent.at(-1)!.threadId;
    applyReport(store, checker, { state: "pass", text: "all good" }, now);
    const reviewed = store.getGoal(g.id)!;
    expect(reviewed.status).toBe("review");
    expect(reviewed.doneWhen[0]!.met).toBe(true);
    await Effect.runPromise(engine.finish(reviewed));
    expect(retired).toEqual([checker]);
  });

  it("does not let a worker mark criteria as met or pass its own check", async () => {
    const g = goal("Strict", true);
    task(g, "work", { threadId: "a" });
    await tick();
    expect(() => applyReport(store, "a", { state: "pass", text: "trust me" })).toThrow();
    applyReport(store, "a", { state: "done", text: "x", evidence: [{ item: 1, text: "log" }] });
    expect(store.getGoal(g.id)!.doneWhen[0]).toEqual({
      text: "tests pass",
      met: false,
      evidence: "log",
    });
  });

  it("reminds a silent session once, then hands it to the manager", async () => {
    const g = goal();
    const t = task(g, "work", { threadId: "a" });
    await tick();
    end("a");
    await tick();
    expect(sent).toHaveLength(1);
    now += 2 * MINUTE;
    await tick();
    expect(sent.at(-1)!.text).toContain("ended without a report");
    end("a");
    now += 2 * MINUTE;
    await tick();
    expect(status(t.id)).toBe("stuck");
  });

  it("leaves sessions alone when they wait on a job, a limit, an answer or the owner's stop", async () => {
    const g = goal();
    const t = task(g, "work", { threadId: "a" });
    await tick();
    applyReport(store, "a", { state: "waiting", text: "Rendering", minutes: 60 }, now);
    end("a");
    now += 30 * MINUTE;
    await tick();
    expect(sent).toHaveLength(1);
    store.updateTask(t.id, { holdUntil: null });

    sessions.set("a", { ...sessions.get("a")!, idle: false, busy: "Usage limit" });
    await tick();
    expect(store.getTask(t.id)!.wait).toBe("Usage limit");

    applyReport(store, "a", { state: "question", text: "A or B?" }, now);
    end("a");
    now += 30 * MINUTE;
    await tick();
    expect(sent).toHaveLength(1);
    const item = store.listItems(g.id).find((i) => i.kind === "question")!;
    await Effect.runPromise(engine.answer(item.id, "B"));
    expect(sent.at(-1)!.text).toContain("B");

    end("a", "interrupted");
    now += 30 * MINUTE;
    await tick();
    expect(sent).toHaveLength(2);
    expect(status(t.id)).toBe("working");
  });

  it("wakes the manager once for several events, and only when it is free", async () => {
    const g = goal();
    store.addWake("manager", "one");
    store.addWake("manager", "two");
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    now = Date.now() + 5 * MINUTE;
    await tick();
    expect(sent).toEqual([]);
    sessions.set("manager", idle);
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("one");
    expect(sent[0]!.text).toContain("two");
    expect(store.listWakes()).toEqual([]);
    void g;
  });

  it("asks the manager to plan a goal approved on the board, but not one it approved itself", () => {
    const planned = store.createGoal({ title: "A", result: "a" });
    approveGoal(store, planned, "go", "manager");
    expect(store.listWakes()).toEqual([]);
    approveGoal(store, store.createGoal({ title: "B", result: "b" }), "go", "board");
    expect(store.listWakes()).toHaveLength(1);
  });

  it("continues work a restart of the server stopped", async () => {
    const g = goal();
    task(g, "work", { threadId: "a" });
    await tick();
    end("a", "cancelled");
    bootedAt = now + 5_000;
    await tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("restart");
  });

  it("gives up on a send that keeps failing", async () => {
    const g = goal();
    const t = task(g, "work", { threadId: "a" });
    failSends = true;
    for (let i = 0; i < 4; i++) await tick();
    expect(status(t.id)).toBe("stuck");
    expect(store.getTask(t.id)!.wait).toContain("provider offline");
  });

  it("shows new sessions under the session they help", async () => {
    const g = goal();
    task(g, "main", { threadId: "a" });
    task(g, "helper", { temporary: true, under: "a" });
    await tick();
    expect(placed).toContainEqual(["a", "manager"]);
    expect(placed.some(([id, under]) => id.startsWith("new-") && under === "a")).toBe(true);
  });

  it("continues a blocked session when the work it needs is done", async () => {
    const g = goal();
    const blocked = task(g, "Final build", { threadId: "a" });
    await tick();
    applyReport(store, "a", { state: "question", text: "Trails crash", ask: "manager" }, now);
    end("a");
    const question = store.listItems(g.id).find((i) => i.kind === "question")!;
    const fix = task(g, "Fix trails", { threadId: "b" });
    store.setFix(question.id, fix.id);
    await tick();
    await tick();
    expect(status(fix.id)).toBe("working");
    expect(store.getTask(blocked.id)!.wait).toBe("Waiting for “Fix trails”");

    done("b", "Trails fixed in 2f1");
    await tick();
    expect(sent.filter((m) => m.threadId === "a").at(-1)!.text).toContain("Trails fixed in 2f1");
    expect(store.getItem(question.id)!.status).toBe("closed");
  });

  it("starts every ready task, however many already run", async () => {
    const g = goal();
    const tasks = Array.from({ length: 12 }, (_, i) => {
      sessions.set(`s${i}`, idle);
      return task(g, `job ${i}`, { threadId: `s${i}` });
    });
    await tick();
    expect(tasks.map((t) => status(t.id))).toEqual(tasks.map(() => "working"));
  });

  it("tells the manager when the work a session needs is removed", async () => {
    const g = goal();
    task(g, "Final build", { threadId: "a" });
    await tick();
    applyReport(store, "a", { state: "question", text: "Trails crash", ask: "manager" }, now);
    end("a");
    const question = store.listItems(g.id).find((i) => i.kind === "question")!;
    store.setFix(question.id, "t-gone");
    await tick();
    now += MINUTE;
    await tick();
    expect(store.getItem(question.id)).toMatchObject({ status: "open", fixId: null });
    expect(sent.at(-1)).toMatchObject({ threadId: "manager" });
    expect(sent.at(-1)!.text).toContain("was removed");
  });

  it("holds every task of a goal until the goals before it are done", async () => {
    const first = goal("Build");
    task(first, "build", { threadId: "a" });
    const second = goal("Launch");
    store.updateGoal(second.id, { after: [first.id] });
    const launch = task(second, "launch", { threadId: "b" });
    await tick();
    expect(status(launch.id)).toBe("waiting");
    done("a");
    await tick();
    store.updateGoal(first.id, { status: "done" });
    await tick();
    expect(status(launch.id)).not.toBe("waiting");
  });
});

describe("hardware", () => {
  const wait = (id: string) => store.getTask(id)!.wait;
  const wakes = () => store.listWakes().map((w) => w.text);

  it("gives each running task its own device and starts the rest in rank order", async () => {
    const film = goal("Film");
    const one = task(film, "bake", { threadId: "a", devices: ["3090"] });
    const next = task(goal("Next"), "render", { threadId: "b", devices: ["3090", "3080"] });
    const last = task(goal("Last"), "train", { threadId: "c", devices: ["3090"] });
    const notes = task(goal("Notes"), "write", { devices: [] });
    const old = task(goal("Old"), "unplanned");
    await tick();
    expect(store.getTask(one.id)).toMatchObject({ status: "working", device: "3090" });
    expect(store.getTask(next.id)).toMatchObject({ status: "working", device: "3080" });
    expect([status(last.id), status(notes.id), status(old.id)]).toEqual([
      "waiting",
      "working",
      "working",
    ]);
    expect(wait(last.id)).toBe("Waiting for the 3090, after Film");
    const told = (id: string) => sent.find((m) => m.threadId === id)!.text;
    expect(told("a")).toContain("the 3090 is planned for you");
    expect(told("b")).toContain(
      "the 3080 is this task's main device. You may also use the 3090 when free",
    );
    expect(told("b")).toContain("don't change your pins");
    expect(told(store.getTask(notes.id)!.threadId!)).toContain("no device is planned");
    expect(told(store.getTask(old.id)!.threadId!)).not.toContain("Hardware");
    done("a");
    await tick();
    expect(store.getTask(last.id)).toMatchObject({ status: "working", device: "3090" });
  });

  it("leaves a device to a later task that can use nothing else", async () => {
    const g = goal();
    const any = task(g, "any", { threadId: "a", devices: ["3090", "3080"] });
    const only = task(g, "only", { threadId: "b", devices: ["3090"] });
    await tick();
    expect(store.getTask(any.id)!.device).toBe("3080");
    expect(store.getTask(only.id)!.device).toBe("3090");
  });

  it("respects owner holds, pins and the manager's hold", async () => {
    const g = goal();
    devices.get("3090")!.held = true;
    pins.set("b", ["7600"]);
    const held = task(g, "held", { threadId: "a", devices: ["3090"] });
    const pinned = task(g, "pinned", { threadId: "b", devices: ["3080"] });
    const back = task(g, "back", { threadId: "c", held: "after the holidays" });
    await tick();
    await tick();
    expect(wait(held.id)).toBe("Waiting for the 3090, reserved by its owner");
    expect(wait(pinned.id)).toContain("pins rule out the 3080");
    expect(wait(back.id)).toBe("On hold: after the holidays");
    expect(wakes().filter((w) => w.includes("pins"))).toHaveLength(1);
    devices.get("3090")!.held = false;
    store.updateTask(back.id, { held: null });
    await tick();
    expect([status(held.id), status(back.id)]).toEqual(["working", "working"]);
  });

  it("runs one heavy task at a time on the main PC", async () => {
    const g = goal();
    const cpu = task(g, "sim", { threadId: "a", heavy: true, devices: [] });
    const card = task(g, "bake", { threadId: "b", heavy: true, devices: ["3090"] });
    const away = task(g, "remote", { threadId: "c", heavy: true, devices: ["3090", "3080"] });
    await tick();
    expect([status(cpu.id), status(card.id), status(away.id)]).toEqual([
      "working",
      "waiting",
      "working",
    ]);
    expect(store.getTask(away.id)!.device).toBe("3080");
    expect(wait(card.id)).toBe("Waiting for the 3090, after “sim”");
    done("a");
    await tick();
    expect(status(card.id)).toBe("working");
  });

  it("moves a running task to other hardware when the manager changes it", async () => {
    const g = goal();
    const one = task(g, "one", { threadId: "a" });
    const two = task(g, "two", { threadId: "b", devices: ["3080"] });
    await tick();
    sent = [];
    await tick();
    expect(sent).toEqual([]);
    store.updateTask(one.id, { devices: ["3080"] });
    await tick();
    expect(store.getTask(one.id)!.device).toBeNull();
    store.updateTask(two.id, { devices: [] });
    await tick();
    await tick();
    expect(store.getTask(one.id)!.device).toBe("3080");
    expect(sent.map((m) => m.threadId).toSorted()).toEqual(["a", "b"]);
  });

  it("wakes the manager once about an unused device that another task waits for", async () => {
    task(goal("Film"), "bake", { threadId: "a", devices: ["3090"] });
    task(goal("Next"), "render", { threadId: "b", devices: ["3090"] });
    const minutes = async (n: number) => {
      for (let i = 0; i < n; i++) {
        now += MINUTE;
        await tick();
      }
    };
    await tick();
    devices.get("3090")!.user = "a";
    await minutes(20);
    expect(wakes()).toEqual([]);
    devices.get("3090")!.user = null;
    // The manager is busy, so the wake stays listed.
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    await minutes(14);
    expect(wakes()).toEqual([]);
    await minutes(10);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain("sat unused");
  });

  it("counts a device that was never used, and tells the manager once for all who wait", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    task(goal("Film"), "bake", { threadId: "a", devices: ["3090"] });
    task(goal("Next"), "render", { threadId: "b", devices: ["3090"] });
    task(goal("Last"), "train", { threadId: "c", devices: ["3090"] });
    for (let i = 0; i < 20; i++) {
      await tick();
      now += MINUTE;
    }
    expect(wakes()).toHaveLength(1);
  });

  it("wakes the manager once when tasks queue for one device and another is free", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const g = goal();
    task(g, "one", { threadId: "a", devices: ["3090"] });
    task(g, "two", { threadId: "b", devices: ["3080", "3090"] });
    await tick();
    devices.set("3090", { held: false, user: "a", queue: ["b"] });
    for (let i = 0; i < 15; i++) {
      now += MINUTE;
      await tick();
    }
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain("while the 3080 is free and suits “two”");
  });

  it("wakes the manager when a computer runs low, and again only after it recovered", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const read = async (memory: number, disk: number) => {
      now += MINUTE;
      computers.set("main", { at: now, memory, disk });
      await tick();
      await tick();
    };
    await read(0.05, 0.5);
    expect(wakes()).toEqual([]);
    await read(0.05, 0.14);
    await read(0.05, 0.14);
    expect(wakes()).toEqual([
      expect.stringContaining("main PC is low on disk: 14% free"),
      expect.stringContaining("main PC is low on memory"),
    ]);
    await read(0.5, 0.09);
    await read(0.5, 0.05);
    expect(wakes()).toHaveLength(2);
    await read(0.5, 0.5);
    await read(0.5, 0.05);
    expect(wakes()).toHaveLength(3);
  });
});
