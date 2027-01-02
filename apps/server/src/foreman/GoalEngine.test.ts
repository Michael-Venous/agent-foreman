import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  applyReport as report,
  expectPause,
  dispatchNotices,
  type GoalReport,
  approveGoal,
  makeGoalEngine,
  type GoalRuntime,
  type SessionState,
} from "./GoalEngine.ts";
import { goalRules } from "./GoalLive.ts";
import { goalDevices, type HardwareState } from "./GoalHardware.ts";
import { goalAction, type GoalActionInput } from "./GoalService.ts";
import { hungRows, type DeviceJob } from "./HungJobs.ts";
import type { PlaceHints } from "./NodePlacement.ts";
import { needsReview, type ReviewRow, type Said } from "./GoalReview.ts";
import { GoalStore, criterion, type Goal, type GoalTaskPatch } from "./GoalStore.ts";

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

let store: GoalStore;
let now: number;
let sessions: Map<string, SessionState>;
let sent: Array<{ threadId: string; text: string; fresh: boolean; key: string }>;
let retired: string[];
let revised: Array<[string, string | null]>;
let stopped: Array<[string, string]>;
let placed: Array<[string, PlaceHints]>;
let failSends: boolean;
let bootedAt: number;
type Device = { held: boolean; user: string | null; queue: string[] } & Pick<
  HardwareState["devices"] extends ReadonlyMap<string, infer D> ? D : never,
  "job" | "use" | "notebook"
>;
let devices: Map<string, Device>;
let computers: Map<
  string,
  {
    at: number;
    memory: number | null;
    freeGiB?: number;
    disk: number | null;
    swapUsedGb?: number | null;
    swapTotalGb?: number | null;
  }
>;
let sheets: string[];
let verdict: string | Error;
/** Most tests are about something else, so their tasks need no review. */
let reviewing: boolean;
let slow: Promise<void> | null;
let log: Array<ReviewRow & { changed: string }>;
let liveJobs: Set<string>;
let engine: ReturnType<typeof makeGoalEngine>;
/** What the owner wrote in the chats. */
let said: Said[];

/** Most tests are about something else, so their results are as agreed. */
const applyReport = (_: GoalStore, id: string, input: GoalReport, at = now) => {
  const goalId = store.taskForThread(id)?.goalId;
  const version = goalId ? store.listAgreed(goalId).at(-1)?.version : undefined;
  return report(
    store,
    id,
    input.state === "done" ? { version, deviations: [], ...input } : input,
    at,
    said,
  );
};
const says = (text: string) => {
  now += MINUTE;
  said.push({ at: new Date(now).toISOString(), where: "film", text });
};

const runtime: GoalRuntime = {
  now: () => now,
  said: (threads, since = 0) =>
    said.filter((m) => threads.includes(m.thread ?? "a") && Date.parse(m.at) > since),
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
  queued: () => Effect.succeed([]),
  revise: (_, key, text) =>
    Effect.sync(() => {
      revised.push([key, text]);
      return false;
    }),
  hurry: () => Effect.void,
  stop: (id, _key, reason) =>
    Effect.sync(() => {
      stopped.push([id, reason]);
      end(id, "interrupted");
    }),
  spawn: (input) =>
    Effect.sync(() => {
      const id = `new-${sessions.size}`;
      sessions.set(id, idle);
      placed.push([id, { near: input.near, beside: input.beside, lead: input.lead }]);
      return id;
    }),
  place: (id, hints) => Effect.sync(() => void placed.push([id, hints])),
  retire: (ids) => Effect.sync(() => void retired.push(...ids)),
  hardware: () => Effect.sync(() => ({ devices, computers })),
  needsReview: (task) => (reviewing ? needsReview(task) : null),
  review: async ({ sheet }) => {
    sheets.push(sheet);
    if (slow) await slow;
    if (verdict instanceof Error) throw verdict;
    return { answer: verdict, tokens: 60_000, minutes: 1 };
  },
  logReview: (row) => Effect.sync(() => void log.push({ ...row, changed: "" })),
  logChanged: (at, taskId, changed) =>
    Effect.sync(() => {
      log.findLast((r) => r.at === at && r.taskId === taskId)!.changed = changed;
    }),
  jobsEnded: (ids) => (ids.some((id) => liveJobs.has(id)) ? null : ids.map((id) => `${id}: done`)),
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
const done = (id: string, text = "did it", files: readonly string[] = []) => {
  applyReport(store, id, { state: "done", text, files }, now);
  end(id);
};
const goal = (title = "Launch", check = false): Goal => {
  const made = store.createGoal({
    title,
    result: `${title} works`,
    check,
    doneWhen: [criterion("tests pass")],
  });
  // Some goals here are films in name only, so the manager needn't hear that they have no story.
  store.setMeta(`story-missing:${made.id}`, "told");
  approveGoal(store, made, "go", "manager");
  return store.getGoal(made.id)!;
};
const task = (g: Goal, title: string, patch: GoalTaskPatch = {}) =>
  store.createTask(g.id, { title, brief: title, ...patch });
const status = (id: string) => store.getTask(id)!.status;
/** A checker's verdict that everything in its goal is met. */
const met = (threadId: string) =>
  store
    .getGoal(store.taskForThread(threadId)!.goalId)!
    .doneWhen.map((c) => ({ item: c.id, text: "ran it", proof: "test.log", met: true }));

beforeEach(() => {
  store = new GoalStore(":memory:");
  store.setMeta("manager", "manager");
  now = Date.now();
  sessions = new Map(["manager", "a", "b", "c"].map((id) => [id, idle]));
  sent = [];
  retired = [];
  revised = [];
  stopped = [];
  placed = [];
  failSends = false;
  bootedAt = 0;
  devices = new Map(goalDevices.map((d) => [d, { held: false, user: null, queue: [] }]));
  computers = new Map();
  sheets = [];
  verdict = "Still improving.\nVERDICT: GO";
  reviewing = false;
  slow = null;
  log = [];
  liveJobs = new Set();
  said = [];
  engine = makeGoalEngine(store, runtime);
});
afterEach(() => {
  store.close();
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
    await Effect.runPromise(engine.finish(store.getGoal(first.id)!, true));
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
    // Its result went on to the work, so its card leaves the graph, once.
    expect(retired).toEqual([checker.threadId]);
    done("a");
    await tick();
    expect(retired).toEqual([checker.threadId]);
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
    const evidence = met(checker);
    applyReport(store, checker, { state: "pass", text: "all good", leftovers: [], evidence }, now);
    const reviewed = store.getGoal(g.id)!;
    expect(reviewed.status).toBe("review");
    expect(reviewed.doneWhen[0]!.met).toBe(true);
    await Effect.runPromise(engine.finish(reviewed, true));
    expect(retired).toEqual([checker]);
  });

  it("does not let a worker mark criteria as met or pass its own check", async () => {
    const g = goal("Strict", true);
    task(g, "work", { threadId: "a" });
    await tick();
    expect(() => applyReport(store, "a", { state: "pass", text: "trust me" })).toThrow();
    const [line] = g.doneWhen;
    applyReport(store, "a", {
      state: "done",
      text: "x",
      evidence: [{ item: line!.id, text: "log", proof: "a.log", met: true }],
    });
    expect(store.getGoal(g.id)!.doneWhen).toEqual([line]);
    expect(store.listProofs(g.id)).toMatchObject([
      { criterionId: line!.id, text: "log", proof: "a.log", met: null },
    ]);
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
    expect(store.getTask(t.id)!.wait).toBe("Rendering");
    store.updateTask(t.id, { holdUntil: null });

    sessions.set("a", { ...sessions.get("a")!, idle: false, busy: "Usage limit" });
    await tick();
    expect(store.getTask(t.id)!.wait).toBe("Usage limit");

    applyReport(store, "a", { state: "question", ask: "owner", text: "A or B?" }, now);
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
    expect(placed).toContainEqual(["a", { near: [], beside: "manager" }]);
    expect(placed.find(([id]) => id.startsWith("new-"))?.[1].near?.[0]).toBe("a");
  });

  it("gives every new worker a lead when its goal has one", async () => {
    const lead = (id: string) => store.getTask(id)!.under;
    const g = goal();
    task(g, "first", { threadId: "a" });
    const b = task(g, "second", { threadId: "b" });
    const any = task(g, "any", { temporary: true });
    await tick();
    expect(lead(any.id)).toBe("a");
    expect(placed.find(([id]) => id === store.getTask(any.id)!.threadId)?.[1].lead).toBe("a");
    store.updateTask(b.id, { status: "done" });
    const after = task(g, "after", { temporary: true, after: [b.id] });
    await tick();
    expect(lead(after.id)).toBe("b");

    const named = store.createGoal({
      title: "N",
      result: "n",
      approach: "Project session: a. Go.",
    });
    approveGoal(store, named, "go", "manager");
    const first = task(named, "named", { temporary: true });
    const own = goal();
    const alone = task(own, "alone", { temporary: true });
    await tick();
    const next = task(own, "next", { temporary: true });
    await tick();
    expect(lead(next.id)).toBe(store.getTask(alone.id)!.threadId);
    expect(lead(first.id)).toBe("a");
    expect(store.getTask(alone.id)!.threadId).not.toBeNull();
    expect(lead(alone.id)).toBeNull();
  });

  it("routes a task timer to the manager once without authorizing a change", async () => {
    const g = goal();
    const a = task(g, "Mac samples", { threadId: "a", judge: { measure: "times", hours: 3 } });
    await tick();
    const timer =
      a.id + " • three-hour limit for completing five alternating pairs per flagged file";
    const report = {
      state: "question" as const,
      parts: [timer],
      text: "May I use 15 additional minutes to finish the same runs?",
    };
    const first = applyReport(store, "a", report, now);
    const again = applyReport(store, "a", report, now);
    const questions = () =>
      store.listItems(g.id).filter((i) => i.kind === "question" && i.status === "open");
    expect(questions()).toHaveLength(1);
    const q = questions()[0]!;
    expect(q.forManager).toBe(true);
    expect(q.parts).toBeNull();
    expect(first).toContain(q.id);
    expect(again).toContain(q.id);
    expect(store.listWakes().filter((w) => w.text.includes(q.id))).toHaveLength(1);
    expect(store.getTask(a.id)?.judge?.hours).toBe(3);
    applyReport(store, "a", { ...report, text: "May I rent a GPU for 15 more minutes?" }, now);
    expect(questions().at(-1)).toMatchObject({ forManager: false, parts: [timer] });
    applyReport(store, "a", { ...report, parts: [timer, "Image quality"] }, now);
    applyReport(
      store,
      "a",
      { ...report, ask: "owner", text: "Extend the owner's hard deadline?" },
      now,
    );
    expect(questions().filter((i) => !i.forManager)).toHaveLength(2);
  });

  it("keeps separate evidence and decisions while deduplicating question retries", async () => {
    const g = goal();
    task(g, "test", { threadId: "a" });
    await tick();
    const q = {
      state: "question" as const,
      ask: "owner" as "owner" | "manager",
      text: "Which picture?",
      files: ["one.png"],
    };
    for (const report of [q, q, { ...q, files: ["two.png"] }, { ...q, ask: "manager" as const }])
      applyReport(store, "a", report, now);
    expect(store.listItems(g.id).filter((i) => i.kind === "question")).toHaveLength(3);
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

/** What the board or the manager does, with the real rules around it. */
const act = (input: Record<string, unknown>, by: "owner" | "manager" = "owner") =>
  Effect.runPromise(
    goalAction(
      {
        store,
        engine,
        kick: Effect.void,
        together: (changes) => changes,
        sessionNames: Effect.succeed(new Map()),
        findSession: Effect.succeed,
        said: () => said,
        startCleanup: () => Effect.void,
        cleaning: () => false,
      },
      input as GoalActionInput,
      by === "owner" ? { kind: "owner" } : { kind: "session", threadId: "manager" },
    ),
  );
const told = (id: string) => sent.filter((m) => m.threadId === id).map((m) => m.text);
const minutes = async (count: number) => {
  for (let i = 0; i < count; i++) {
    now += MINUTE;
    await tick();
  }
};
/** The owner writes in a session's chat, and it answers. */
const chat = (id: string) => {
  now += MINUTE;
  sessions.set(id, { ...sessions.get(id)!, lastOwnerMessageAt: now });
  end(id);
};

describe("a paused goal", () => {
  it("does not resend an unchanged long brief on resume", async () => {
    const g = goal("Cars");
    const brief = "Check this scene. ".repeat(50);
    const film = task(g, "inspect", { threadId: "a", brief });
    await tick();
    expect(told("a")[0]).toContain(brief.trim());
    await act({ action: "pause", goalId: g.id }, "manager");
    end("a");
    await act({ action: "resume", goalId: g.id }, "manager");
    await tick();
    expect(told("a")[1]).not.toContain(brief.trim());
    expect(told("a")[1]).toContain(`taskId="${film.id}", text="brief"`);
  });
  // The cars session on 25 December, 04:20 to 04:24.
  it("stops its session, stays quiet while the owner chats, and goes on with one message", async () => {
    const g = goal("Cars");
    const film = task(g, "ten videos", { threadId: "a", brief: "make ten videos" });
    await tick();
    applyReport(store, "a", { state: "question", ask: "owner", text: "May I rent the box?" }, now);
    await act({ action: "pause", goalId: g.id }, "manager");
    expect(stopped).toEqual([["a", "“Cars” was paused"]]);
    chat("a");
    await minutes(10);
    expect(told("a")).toHaveLength(1);
    expect(told("manager")).toEqual([]);
    expect(store.getTask(film.id)).toMatchObject({ status: "working", wait: "Paused" });
    // They asked something else, so the question is still theirs to answer.
    const [question] = store.listItems(g.id);
    expect(question!.status).toBe("open");

    await act({ action: "answer", itemId: question!.id, text: "Yes, up to $5" });
    await act({ action: "save_task", taskId: film.id, brief: "make three videos" }, "manager");
    says("Make it three videos");
    await act(
      { action: "save_goal", goalId: g.id, result: "Three videos", text: "Make it three videos" },
      "manager",
    );
    // A stop of the server meanwhile changes nothing.
    bootedAt = now;
    sessions.set("a", {
      ...sessions.get("a")!,
      latestRunStatus: "cancelled",
      latestRunCompletedAt: now,
    });
    await minutes(5);
    expect(told("a")).toHaveLength(1);

    await act({ action: "resume", goalId: g.id }, "manager");
    await tick();
    await tick();
    expect(told("a")).toHaveLength(2);
    expect(told("a")[1]).toMatch(
      /goes on now[^]*Three videos[^]*make three videos[^]*rent the box[^]*up to \$5/,
    );
    await minutes(2);
    end("a");
    expect(told("a")).toHaveLength(2);
    // From here its silence counts again.
    await minutes(2);
    expect(told("a")[2]).toContain("ended without a report");
  });

  it("holds back jobs, looks and lost sessions until it goes on", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    const cut = task(g, "cut", { threadId: "b" });
    await tick();
    applyReport(store, "a", { state: "look", text: "Still 9", hold: true }, now);
    applyReport(store, "b", { state: "waiting", text: "Baking", minutes: 30 }, now);
    liveJobs.add("j1");
    store.addJobWait("a", ["j1"]);
    end("a");
    end("b");
    const { note } = await act({ action: "pause", goalId: g.id });
    expect(note).toBeNull();
    expect(stopped).toEqual([]);
    liveJobs.clear();
    sessions.delete("b");
    await minutes(5 * 60);
    expect(sent).toHaveLength(2);
    expect(store.listWakes()).toEqual([]);
    expect([status(film.id), status(cut.id)]).toEqual(["working", "working"]);

    await act({ action: "resume", goalId: g.id });
    await tick();
    expect(told("a")).toHaveLength(2);
    expect(told("a")[1]).toMatch(/j1: done[^]*Still 9[^]*Carry on without it/);
    expect(store.listJobWaits()).toEqual([]);
    expect(status(cut.id)).toBe("stuck");
    now += MINUTE;
    await tick();
    expect(told("a")).toHaveLength(2);
  });

  it("can let a turn end by itself, and never stops the session that pauses", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    task(g, "plan", { threadId: "manager" });
    await tick();
    const { note } = await act({ action: "pause", goalId: g.id, letFinish: true });
    expect(note).toBe("“film”, “plan” still finish their turns.");
    expect(stopped).toEqual([]);
    await tick();
    expect(store.getTask(film.id)!.wait).toBe("Working");
    expect(applyReport(store, "a", { state: "look", text: "Still" }, now)).toContain("is paused");
    done("a");
    expect(status(film.id)).toBe("done");
    await act({ action: "resume", goalId: g.id });
    const again = await act({ action: "pause", goalId: g.id }, "manager");
    expect(again.note).toBe("“plan” still finishes its turn.");
  });

  it("starts a session over that was still saving its notes", async () => {
    sessions.set("a", { ...idle, hasHistory: true, latestRunRequestedAt: now - MINUTE });
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    expect(status(film.id)).toBe("preparing");
    await act({ action: "pause", goalId: g.id });
    expect(status(film.id)).toBe("waiting");
    await minutes(3);
    expect(sent).toHaveLength(1);
    await act({ action: "resume", goalId: g.id });
    await tick();
    expect(status(film.id)).toBe("preparing");
    expect(sent.at(-1)!.text).toContain("about to be cleared");
  });

  it("frees its devices and memory, and gets them back in turn", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a", devices: ["3090"], heavy: true });
    await tick();
    await act({ action: "pause", goalId: g.id });
    const other = task(goal("Other"), "other", { threadId: "b", devices: ["3090"], heavy: true });
    await minutes(2);
    expect(status(other.id)).toBe("working");
    await act({ action: "resume", goalId: g.id });
    await minutes(2);
    // It would load the memory twice, so it waits, and then hears everything at once.
    expect(told("a")).toHaveLength(1);
    expect(store.getTask(film.id)!.wait).toContain("Waiting for");
    done("b");
    await minutes(2);
    expect(store.getTask(film.id)!.has).toEqual(["3090"]);
    expect(told("a")).toHaveLength(2);
    expect(told("a")[1]).toMatch(/goes on now[^]*yours alone/);
  });
});

describe("a paused goal, found in review", () => {
  it("tells a stuck session to go on, with the answer it got meanwhile", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    applyReport(store, "a", { state: "question", ask: "owner", text: "Which card?" }, now);
    store.updateTask(film.id, { status: "stuck", wait: "It ended" });
    await act({ action: "pause", goalId: g.id });
    expect(stopped).toHaveLength(1);
    await act({ action: "answer", itemId: store.listItems(g.id)[0]!.id, text: "3090" }, "manager");
    await minutes(3);
    expect(told("a")).toHaveLength(1);
    await act({ action: "resume", goalId: g.id });
    await minutes(3);
    expect(told("a")).toHaveLength(2);
    expect(told("a")[1]).toMatch(/goes on now[^]*3090/);
    expect(store.getTask(film.id)).toMatchObject({ status: "stuck", wait: "It ended" });
  });

  it("leaves nothing behind that holds back later messages", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    task(g, "cut", { threadId: "b" });
    await tick();
    await act({ action: "pause", goalId: g.id, letFinish: true });
    done("a");
    await act({ action: "resume", goalId: g.id });
    await minutes(2);
    store.addJobWait("a", ["j1"]);
    await minutes(1);
    expect(told("a").at(-1)).toContain("j1: done");
    end("a");
    await act({ action: "redo", taskId: film.id, text: "Brighter" });
    await minutes(1);
    expect(told("a").at(-1)).toContain("Brighter");
    const count = told("a").length;
    await minutes(3);
    expect(told("a")).toHaveLength(count);
  });

  it("passes on what comes in while it sends the message to go on", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a", brief: "old plan" });
    await tick();
    applyReport(store, "a", { state: "question", ask: "owner", text: "Which card?" }, now);
    await act({ action: "pause", goalId: g.id });
    await act({ action: "resume", goalId: g.id });
    const [question] = store.listItems(g.id);
    const { send } = runtime;
    const racing = makeGoalEngine(store, {
      ...runtime,
      send: (input) =>
        Effect.tap(send(input), () =>
          input.key.startsWith("goal-resumed")
            ? Effect.promise(async () => {
                await act({ action: "save_task", taskId: film.id, brief: "new plan" });
                await act({ action: "answer", itemId: question!.id, text: "The 3090" });
              })
            : Effect.void,
        ),
    });
    await Effect.runPromise(racing.tick);
    expect(told("a").at(-1)).toContain("old plan");
    await minutes(3);
    const later = told("a").slice(2).join("\n");
    expect(later).toContain("new plan");
    expect(later).toContain("The 3090");
    const count = told("a").length;
    await minutes(3);
    expect(told("a")).toHaveLength(count);
  });

  it("never loads the memory twice, also after waiting a while", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a", heavy: true });
    await tick();
    await act({ action: "pause", goalId: g.id });
    task(goal("Other"), "other", { threadId: "b", heavy: true });
    await tick();
    await act({ action: "resume", goalId: g.id });
    await minutes(4);
    expect(told("a")).toHaveLength(1);
    expect(store.getTask(film.id)!.wait).toContain("memory");
    done("b");
    await minutes(1);
    expect(told("a")).toHaveLength(2);
  });

  it("asks for notes again before it clears what the owner said meanwhile", async () => {
    sessions.set("a", { ...idle, hasHistory: true, latestRunRequestedAt: now - MINUTE });
    const g = goal();
    task(g, "film", { threadId: "a" });
    await tick();
    await act({ action: "pause", goalId: g.id, letFinish: true });
    end("a");
    chat("a");
    await act({ action: "resume", goalId: g.id });
    await tick();
    expect(sent).toHaveLength(1);
    await minutes(11);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.fresh).toBe(false);
    expect(sent[1]!.text).toContain("about to be cleared");
  });
});

describe("a question and the session's own chat", () => {
  it("stays open until its session says that the owner answered it", async () => {
    const g = goal();
    task(g, "film", { threadId: "a" });
    await tick();
    const said = applyReport(
      store,
      "a",
      { state: "question", ask: "owner", text: "May I rent it?" },
      now,
    );
    const { id } = store.listItems(g.id)[0]!;
    expect(said).toContain(id);
    end("a");
    chat("a");
    await tick();
    expect(told("a")).toHaveLength(1);
    // The owner may still be talking with it.
    await minutes(5);
    expect(told("a")).toHaveLength(1);
    await minutes(6);
    expect(told("a")).toHaveLength(2);
    expect(told("a")[1]).toMatch(/wrote here since you asked[^]*May I rent it/);
    // It was about something else, so nothing more is asked about that message.
    end("a");
    await minutes(5);
    expect(told("a")).toHaveLength(2);
    expect(store.getItem(id)!.status).toBe("open");

    chat("a");
    await minutes(11);
    expect(told("a")).toHaveLength(3);
    applyReport(store, "a", { state: "question", ask: "owner", text: "Which song?" }, now);
    says("Yes, up to $5");
    says("The slow one");
    const answered = { state: "answered", text: "Yes, up to $5" } as const;
    expect(() => applyReport(store, "a", answered, now)).toThrow(/Which song/);
    applyReport(store, "a", { ...answered, about: id }, now);
    expect(store.getItem(id)).toMatchObject({ status: "closed", answer: "Yes, up to $5" });
    applyReport(store, "a", { state: "answered", text: "The slow one" }, now);
    expect(() => applyReport(store, "a", answered, now)).toThrow(/no open question/);
  });
});

describe("the owner's approval", () => {
  const checks = (g: Goal) => store.listTasks(g.id).filter((t) => t.kind === "check");
  const open = (g: Goal, kind: string) =>
    store.listItems(g.id).filter((i) => i.kind === kind && i.status === "open");

  // The drift film on 25 December, with its real loose ends.
  it("of the last work finishes the goal and hands out what waited for it", async () => {
    const g = goal("Drift film", true);
    const film = task(g, "film", { threadId: "a", ownerGate: true });
    await tick();
    applyReport(
      store,
      "a",
      {
        state: "done",
        text: "Film ready",
        leftovers: [
          "Clear the 67 GB smoke bake once the owner accepts the film.",
          "Delete this task's scratch; it holds renders, so it needs the owner's OK or a manual delete.",
          "After a separate OK to publish: upload the video to YouTube.",
          "Owner: approve the video, or name what to change.",
        ],
      },
      now,
    );
    // As the board had it, before the check went ahead of the owner.
    store.updateTask(film.id, { status: "gate" });
    end("a");
    await minutes(2);
    expect(told("manager")).toEqual([]);
    await act({ action: "accept", taskId: film.id });
    await minutes(5);
    expect(store.getGoal(g.id)!.status).toBe("done");
    expect(checks(g)).toEqual([]);
    expect(told("a")).toHaveLength(2);
    expect(told("a")[1]).toMatch(/67 GB smoke bake[^]*this task's scratch/);
    expect(told("a")[1]).not.toMatch(/YouTube|name what to change/);
    expect(open(g, "leftover").map((i) => i.text)).toEqual([
      expect.stringContaining("upload the video to YouTube"),
    ]);
    expect(open(g, "question")).toEqual([]);
    expect(told("manager")).toEqual([expect.stringContaining("upload the video to YouTube")]);
  });

  // The Aquaris film the same day.
  it("ends a running check, which can't reopen the work", async () => {
    const g = goal("Aquaris", true);
    const film = task(g, "film", { threadId: "a" });
    await tick();
    done("a");
    await tick();
    const [check] = checks(g);
    expect(check!.status).toBe("working");
    await act({ action: "finish", goalId: g.id, text: "i marked it done" }, "manager");
    expect(stopped).toEqual([[check!.threadId, "The owner approved “Aquaris”"]]);
    expect(retired).toContain(check!.threadId);
    expect(() =>
      applyReport(store, check!.threadId!, { state: "fail", text: "Too dark" }, now),
    ).toThrow();
    await minutes(3);
    expect(store.getGoal(g.id)!.status).toBe("done");
    expect([status(film.id), status(check!.id)]).toEqual(["done", "cancelled"]);
    expect(told("a")).toHaveLength(1);
    await expect(
      act({ action: "save_task", goalId: g.id, title: "More" }, "manager"),
    ).rejects.toThrow(/is done/);
  });

  it("ends work that still runs, and what never started", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    const next = task(g, "next", { threadId: "b", after: [film.id] });
    await tick();
    applyReport(store, "a", { state: "question", ask: "owner", text: "Which card?" }, now);
    await act({ action: "finish", goalId: g.id });
    await minutes(3);
    expect([status(film.id), status(next.id)]).toEqual(["done", "cancelled"]);
    expect(told("a")).toHaveLength(2);
    expect(told("a")[1]).toContain("Start nothing more for it");
    expect(told("b")).toEqual([]);
    expect(open(g, "question")).toEqual([]);
  });

  it("lets other goals go on that waited for work it made needless", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    const cut = task(g, "cut", { threadId: "a", after: [film.id] });
    const other = task(goal("Other"), "other", { threadId: "b", after: [cut.id] });
    await tick();
    expect(status(other.id)).toBe("waiting");
    await act({ action: "finish", goalId: g.id });
    await tick();
    expect(status(other.id)).toBe("working");
  });

  it("gives loose ends to the manager when the session can't take them", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    const leftovers = ["Clear the bake once the owner accepts."];
    applyReport(store, "a", { state: "done", text: "Ready", leftovers }, now);
    end("a");
    // It works on something the owner paused, so it stays quiet.
    const other = goal("Other");
    task(other, "other", { threadId: "a" });
    await tick();
    await act({ action: "pause", goalId: other.id });
    const before = told("a").length;
    await act({ action: "finish", goalId: g.id });
    await minutes(3);
    expect(status(film.id)).toBe("done");
    expect(told("a")).toHaveLength(before);
    const [item] = open(g, "leftover");
    expect(told("manager")).toEqual([expect.stringContaining(`${item!.id}: Clear the bake`)]);
  });

  it("in the middle of a goal only lets the next work start", async () => {
    const g = goal();
    const design = task(g, "design", { threadId: "a", ownerGate: true });
    const build = task(g, "build", { threadId: "b", after: [design.id] });
    await tick();
    done("a");
    await tick();
    expect([status(design.id), status(build.id)]).toEqual(["gate", "waiting"]);
    await act({ action: "accept", taskId: design.id });
    await tick();
    expect(store.getGoal(g.id)!.status).toBe("active");
    expect(status(build.id)).toBe("working");
  });
});

describe("the independent check", () => {
  it("still sees work that ended after an approved step", async () => {
    const g = goal("Launch", true);
    const design = task(g, "design", { threadId: "a", ownerGate: true });
    task(g, "build", { threadId: "b" });
    await tick();
    done("a");
    done("b");
    await tick();
    await act({ action: "accept", taskId: design.id });
    await tick();
    expect(store.getGoal(g.id)!.status).toBe("active");
    expect(store.listTasks(g.id).at(-1)!.kind).toBe("check");
  });

  it("keeps the owner's OK in place when work is added after it passed", async () => {
    const g = goal("Launch", true);
    const film = task(g, "film", { threadId: "a", ownerGate: true });
    const publish = task(goal("Publish"), "publish", { threadId: "c", after: [film.id] });
    await tick();
    done("a");
    await tick();
    const { threadId } = store.listTasks(g.id).find((t) => t.kind === "check")!;
    const passed = { state: "pass", text: "Fine", leftovers: ["Tidy up"] } as const;
    applyReport(store, threadId!, { ...passed, evidence: met(threadId!) }, now);
    const itemId = store.listItems(g.id).find((i) => i.kind === "leftover")!.id;
    await act({ action: "save_task", goalId: g.id, title: "Tidy", sessionId: "b", itemId });
    await minutes(2);
    expect(status(publish.id)).toBe("waiting");
    expect(store.getTask(publish.id)!.wait).toBe("Waiting for your OK on “film”");
    await act({ action: "accept", taskId: film.id });
    expect(store.getGoal(g.id)!.status).toBe("active");
  });

  it("runs only when the owner turned it on, and then before their approval", async () => {
    const plain = store.createGoal({ title: "Plain", result: "It works" });
    expect(plain.check).toBe(false);
    const { goalId } = await act({ action: "save_goal", title: "New", result: "Works" });
    expect(store.getGoal(goalId!)!.check).toBe(false);
    approveGoal(store, plain, "go", "manager");
    task(plain, "work", { threadId: "a" });
    await tick();
    done("a");
    await tick();
    expect(store.getGoal(plain.id)!.status).toBe("review");
    expect(store.listTasks(plain.id)).toHaveLength(1);

    const g = goal("Checked", true);
    const film = task(g, "film", { threadId: "b", ownerGate: true });
    const later = task(goal("Later"), "later", { threadId: "c", after: [film.id] });
    await tick();
    done("b");
    await tick();
    const check = store.listTasks(g.id).find((t) => t.kind === "check")!;
    expect(check.status).toBe("working");
    expect(store.getTask(later.id)!.wait).toContain("the check of");
    applyReport(
      store,
      check.threadId!,
      { state: "pass", text: "Fine", evidence: met(check.threadId!), leftovers: [] },
      now,
    );
    await tick();
    expect(store.getGoal(g.id)!.status).toBe("review");
    expect(store.getTask(later.id)!.wait).toContain("your OK on");
    await act({ action: "finish", goalId: g.id });
    await tick();
    expect(status(later.id)).toBe("working");
  });
});

describe("messages about changes", () => {
  const news = (id: string) =>
    sent.filter(
      (m) => m.threadId === id && /Your part of “[^”]+” changed|goal changed/.test(m.text),
    );
  const edit = (taskId: string, brief: string) => {
    store.updateTask(taskId, { brief });
    engine.announcePart(store.getTask(taskId)!);
  };
  const later = async () => {
    now += MINUTE;
    await tick();
    await tick();
  };

  // t-779e4eee was edited hours before it started on 25 December, t-7ad6ac9d seconds before.
  it("sends none for a change made before the task started, also from marks stored earlier", async () => {
    const g = goal();
    const first = task(g, "first", { threadId: "b" });
    const cars = task(g, "ten videos", { threadId: "a", after: [first.id] });
    // As the board stored them until 25 December.
    store.setMeta(`changed-part:${cars.id}`, "0:1798175001074");
    store.setMeta(`changed-goal:${cars.id}`, "0:1798170478669");
    edit(cars.id, "make them on the rented box");
    engine.announce(g);
    await tick();
    done("b");
    await tick();
    expect(sent.at(-1)!.text).toContain("make them on the rented box");
    await later();
    await later();
    expect(news("a")).toEqual([]);
  });

  it("passes a real change on once, also one made while the session is prepared or started", async () => {
    sessions.set("a", { ...idle, hasHistory: true, latestRunRequestedAt: now - MINUTE });
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    expect(status(film.id)).toBe("preparing");
    edit(film.id, "the prepared plan");
    end("a");
    await tick();
    expect(sent.at(-1)!.text).toContain("the prepared plan");
    await later();
    expect(news("a")).toEqual([]);
    edit(film.id, "the third plan");
    await later();
    await later();
    expect(news("a")).toHaveLength(1);
    expect(news("a")[0]!.text).toContain("the third plan");

    // A change that comes in while the start message is on its way isn't in that message.
    const late = task(g, "late", { threadId: "b", brief: "old plan" });
    const { send } = runtime;
    const racing = makeGoalEngine(store, {
      ...runtime,
      send: (input) =>
        Effect.tap(send(input), () =>
          Effect.sync(() => input.key.includes(":start:") && edit(late.id, "new plan")),
        ),
    });
    await Effect.runPromise(racing.tick);
    expect(sent.at(-1)!.text).toContain("old plan");
    await later();
    await later();
    expect(news("b")).toHaveLength(1);
    expect(news("b")[0]!.text).toContain("new plan");
  });

  // Two saves at 03:45:26 and 03:45:31 on 25 December arrived together, each with the whole goal.
  it("sends several saves in one go as one message with the latest text", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    for (const result of ["one card", "two cards"]) {
      store.updateGoal(g.id, { result });
      engine.announce(store.getGoal(g.id)!);
      now += 5_000;
      await tick();
    }
    edit(film.id, "split the frames");
    await tick();
    expect(news("a")).toEqual([]);
    await later();
    await later();
    expect(news("a")).toHaveLength(1);
    expect(news("a")[0]!.text).toContain("two cards");
    expect(news("a")[0]!.text).toContain("split the frames");
    expect(news("a")[0]!.text).not.toContain("one card");
  });

  // The wake at 05:05:55 on 25 December listed two reviews and a look that were settled.
  it("leaves out of a wake what was settled before it is delivered", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    const ask = (text: string) => {
      applyReport(store, "a", { state: "question", text, ask: "manager" }, now);
      return store.listItems(g.id).findLast((i) => i.kind === "question")!.id;
    };
    const card = ask("Which card?");
    ask("Which song?");
    applyReport(store, "a", { state: "look", text: "Still 9" }, now);
    const look = store.listItems(g.id).findLast((i) => i.kind === "look")!.id;
    store.updateTask(film.id, { status: "stuck" });
    const answer = (id: string, said: string) =>
      Effect.runPromise(engine.answer(id, said, undefined, "manager"));
    await answer(card, "The 3090");
    sessions.delete("a");
    await answer(look, "The owner likes it");
    now += 2 * MINUTE;
    await tick();
    const woken = sent.filter((m) => m.threadId === "manager");
    expect(woken).toHaveLength(1);
    expect(woken[0]!.text).toContain("Which song?");
    expect(woken[0]!.text).not.toMatch(/Which card|likes it/);
    expect(store.listWakes()).toEqual([]);

    const [one, two] = ["Pack it", "Move it"].map((text) =>
      store.addItem({ goalId: g.id, taskId: null, kind: "leftover", text }),
    );
    store.updateGoal(g.id, { status: "review", accepted: true });
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    await tick();
    expect(store.listWakes()).toHaveLength(1);
    end("manager");
    store.closeItem(one!.id, "Dropped: done already");
    now += 2 * MINUTE;
    await tick();
    expect(sent.at(-1)!.text).toContain(`${two!.id}: Move it`);
    expect(sent.at(-1)!.text).not.toContain("Pack it");
  });
});

describe("background work", () => {
  const background = (id: string, patch: Partial<SessionState> = {}) =>
    sessions.set(id, {
      ...sessions.get(id)!,
      idle: false,
      busy: "Background work",
      background: true,
      ...patch,
    });

  it("holds back no next task once the last one was reported", async () => {
    const first = goal("Deploy");
    const one = task(first, "ship", { threadId: "a" });
    await tick();
    done("a");
    background("a");
    await tick();
    expect(status(one.id)).toBe("done");
    const more = task(store.getGoal(first.id)!, "more", { threadId: "a" });
    store.updateGoal(first.id, { status: "active" });
    await tick();
    expect(status(more.id)).toBe("working");
    // Before its conversation is cleared, it gets a turn to end what still runs.
    done("a");
    background("a");
    const next = task(goal("Next"), "next", { threadId: "a" });
    await tick();
    expect(status(next.id)).toBe("preparing");
    expect(sent.at(-1)!.text).toContain("Leave no jobs running");
    end("a");
    background("a");
    await tick();
    expect(status(next.id)).toBe("working");
    expect(sent.at(-1)!.fresh).toBe(true);
  });

  it("asks a session that never reported once whether its next task has to wait", async () => {
    background("a", { hasHistory: true, latestRunRequestedAt: now, latestRunCompletedAt: now });
    const next = task(goal("Next"), "next", { threadId: "a", context: "keep" });
    await tick();
    expect(sent).toEqual([]);
    now += 3 * MINUTE;
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Only your background work holds it back");
    end("a");
    background("a");
    now += 10 * MINUTE;
    await tick();
    expect(sent).toHaveLength(1);
    expect(store.getTask(next.id)).toMatchObject({ status: "waiting", wait: "Background work" });
    end("a");
    await tick();
    expect(status(next.id)).toBe("working");
  });

  it("keeps no wake from the manager", async () => {
    background("manager");
    store.addWake("manager", "look at this");
    now += 2 * MINUTE;
    await tick();
    expect(sent.at(-1)).toMatchObject({ threadId: "manager", fresh: false });
  });
});

describe("checks", () => {
  it("holds other goals' tasks until the check passed, but not after a part of the work", async () => {
    const film = goal("Film", true);
    const look = task(film, "look", { threadId: "a" });
    const render = task(film, "render", { threadId: "a", after: [look.id] });
    const bake = task(goal("Bake"), "bake", { threadId: "b", after: [look.id] });
    const cut = task(goal("Cut"), "cut", { threadId: "c", after: [render.id] });
    await tick();
    expect(sent.at(-1)!.text).toContain("don't send it to them");
    done("a");
    await tick();
    expect(status(bake.id)).toBe("working");
    const reply = applyReport(store, "a", { state: "done", text: "rendered" }, now);
    expect(reply).toContain("gives them your result by itself");
    end("a");
    await tick();
    expect(store.getTask(cut.id)).toMatchObject({
      status: "waiting",
      wait: "Waiting for the check of “Film”",
    });
    const checker = () => store.listTasks(film.id).findLast((t) => t.kind === "check")!.threadId!;
    applyReport(store, checker(), { state: "fail", text: "flicker" }, now);
    end(checker());
    await tick();
    expect(status(render.id)).toBe("working");
    // The repairs count as part of the check, also for what builds on an earlier task.
    const late = task(goal("Late"), "late", { after: [look.id] });
    await tick();
    expect(store.getTask(late.id)!.wait).toBe("Waiting for the check of “Film”");
    done("a", "rendered again");
    await tick();
    const evidence = met(checker());
    applyReport(store, checker(), { state: "pass", text: "good", leftovers: [], evidence }, now);
    await tick();
    expect([status(cut.id), status(late.id)]).toEqual(["working", "working"]);
    expect(sent.find((m) => m.threadId === "c")!.text).toContain("rendered again");
  });

  it("passes on a checker's first failure once, and reopens only on the verdict", async () => {
    const film = goal("Film", true);
    const work = task(film, "work", { threadId: "a" });
    await tick();
    done("a");
    await tick();
    const id = store.listTasks(film.id)[1]!.threadId!;
    expect(sent.at(-1)!.text).toContain("compare it with the full suite");
    sent = [];
    applyReport(store, id, { state: "failing", text: "3 of 40 tests fail" }, now);
    expect(applyReport(store, id, { state: "failing", text: "more" }, now)).toContain("already");
    await tick();
    await tick();
    expect(sent).toMatchObject([{ threadId: "a" }]);
    expect(sent[0]!.text).toContain("3 of 40 tests fail");
    expect(status(work.id)).toBe("done");
    end("a");
    applyReport(store, id, { state: "fail", text: "4 tests fail" }, now);
    await tick();
    expect(status(work.id)).toBe("working");
    expect(() => applyReport(store, "a", { state: "failing", text: "x" }, now)).toThrow("checkers");
  });

  it("closes a goal that passed, unless something in it is the owner's to decide", async () => {
    const pass = async (g: Goal, before: () => void = () => {}) => {
      const work = task(g, "work", { threadId: "a" });
      await tick();
      before();
      done("a");
      await tick();
      const check = store.listTasks(g.id).find((t) => t.kind === "check");
      if (check)
        applyReport(
          store,
          check.threadId!,
          { state: "pass", text: "good", leftovers: [], evidence: met(check.threadId!) },
          now,
        );
      await tick();
      void work;
      return store.getGoal(g.id)!;
    };
    expect(await pass(goal("Film", true))).toMatchObject({ status: "done", seen: false });
    expect(retired).toHaveLength(1);
    expect(store.listWakes()).toEqual([]);
    expect(await pass(goal("Upload the film", true))).toMatchObject({ status: "review" });
    expect(await pass(goal("Unchecked"))).toMatchObject({ status: "review" });
    const asks = goal("Asks", true);
    const open = await pass(asks, () => {
      store.addItem({ goalId: asks.id, taskId: null, kind: "question", text: "Which title?" });
    });
    expect(open.status).toBe("review");
  });
});

describe("loose ends", () => {
  /** A goal that Terraris 1.2.1 went through: it passed, and its submission had no owner. */
  const passed = async (title: string, leftovers: string[]) => {
    const g = goal(title, true);
    task(g, "work", { threadId: "a" });
    await tick();
    done("a");
    await tick();
    const checker = store.listTasks(g.id).find((t) => t.kind === "check")!.threadId!;
    expect(() => applyReport(store, checker, { state: "pass", text: "good" }, now)).toThrow(
      "Add leftovers",
    );
    applyReport(
      store,
      checker,
      { state: "pass", text: "good", leftovers, evidence: met(checker) },
      now,
    );
    end(checker);
    await tick();
    return store.getGoal(g.id)!;
  };
  const open = (g: Goal) =>
    store.listItems(g.id).filter((i) => i.kind === "leftover" && i.status === "open");

  it("keep a passed goal open until each is settled, and tell the manager once", async () => {
    const g = await passed("Build", ["Send 1.2.1 to the store", "Rename the folder"]);
    expect(g).toMatchObject({ status: "review", accepted: true });
    // Only its check is over; the work's session may still be needed.
    expect(retired).toHaveLength(1);
    const later = task(goal("Next"), "next", { threadId: "b", after: [g.id] });
    now += 2 * MINUTE;
    await tick();
    await tick();
    expect(store.getTask(later.id)!.wait).toBe("Waiting for the loose ends of “Build”");
    const told = sent.filter((m) => m.threadId === "manager");
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("Send 1.2.1 to the store");
    store.closeItem(open(g)[0]!.id, "Taken by “Submit” (t-1)");
    await tick();
    expect(store.getGoal(g.id)!.status).toBe("review");
    store.closeItem(open(g)[0]!.id, "Dropped: not worth it");
    await tick();
    expect(store.getGoal(g.id)).toMatchObject({ status: "done", seen: false });
    expect(retired).toHaveLength(1);
    await tick();
    expect(status(later.id)).toBe("working");
    expect(sent.filter((m) => m.threadId === "manager")).toHaveLength(1);
  });

  it("routes managed approval outward loose ends to the manager and filters harmless release notes/preconditions", async () => {
    const g = await passed("Verify", [
      "T3 dev owns installation and post-restart validation.",
      "Release-note line about rock stacks",
      "Full release suite on M4, Arc and RX 7600 with alpha.20, mandatory before publishing",
      "Before publishing: set version numbers from 1.2 to 1.3 in the docs",
      "Post the video",
    ]);
    await Effect.runPromise(engine.approve(g, true));
    const questions = store
      .listItems(g.id)
      .filter((i) => i.kind === "question" && i.status === "open");
    expect(questions).toEqual([]);
    const wakes = store.listWakes().map((w) => w.text);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain("Post the video");
    expect(wakes[0]).not.toContain("Release-note");
    expect(wakes[0]).not.toContain("Before publishing:");
    expect(wakes[0]).not.toContain("Full release suite");
    const workerMail = sent.findLast((m) => m.threadId === "a")!.text;
    expect(workerMail).not.toContain("Post the video");
    expect(workerMail).toContain("Release-note line about rock stacks");
  });

  it("still asks the owner directly on unmanaged goals for outward loose ends while filtering harmless wording", async () => {
    const g = await passed("Verify unmanaged", [
      "T3 dev owns installation and post-restart validation.",
      "Release-note line about rock stacks",
      "Before publishing: hands-on session by a person",
      "Post the video",
    ]);
    store.updateGoal(g.id, { managerId: null });
    store.setMeta("manager", "");
    await Effect.runPromise(engine.approve(store.getGoal(g.id)!, true));
    const questions = store
      .listItems(g.id)
      .filter((i) => i.kind === "question" && i.status === "open");
    expect(questions.map((i) => i.text)).toEqual([
      "This is left, and needs your word: Post the video",
    ]);
  });

  it("wait for the manager after the owner accepted, without asking the owner again", async () => {
    const g = await passed("Upload the film", ["Post the link"]);
    expect(g).toMatchObject({ status: "review", accepted: false });
    await Effect.runPromise(engine.finish(g, true));
    expect(store.getGoal(g.id)).toMatchObject({ status: "review", accepted: true });
    store.closeItem(open(g)[0]!.id, "Dropped: posted already");
    await tick();
    expect(store.getGoal(g.id)).toMatchObject({ status: "done", seen: true });
  });

  it("count from the worker too, and need a new pass after a change", async () => {
    const g = goal("Site", true);
    task(g, "work", { threadId: "a" });
    await tick();
    applyReport(
      store,
      "a",
      { state: "done", text: "x", leftovers: ["Renew the domain", " "] },
      now,
    );
    expect(applyReport(store, "a", { state: "done", text: "x", leftovers: ["Again"] }, now)).toBe(
      "Already recorded.",
    );
    end("a");
    await tick();
    expect(open(g).map((i) => i.text)).toEqual(["Renew the domain"]);
    expect(sent.at(-1)!.text).toContain("Renew the domain");
    store.updateGoal(g.id, { status: "review", accepted: true });
    store.updateGoal(g.id, { status: "active" });
    expect(store.getGoal(g.id)!.accepted).toBe(false);
  });
});

describe("hardware", () => {
  const wakes = () => store.listWakes().map((w) => w.text);
  const wait = (id: string) => store.getTask(id)!.wait;
  const has = (id: string) => store.getTask(id)!.has;
  const use = (device: string, user: string | null) => void (devices.get(device)!.user = user);
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      now += MINUTE;
      await tick();
    }
  };
  /** A question that the work of `fix` answers. */
  const ask = (asking: string, fix: string) => {
    const task = store.getTask(asking)!;
    const item = store.addItem({
      goalId: task.goalId,
      taskId: asking,
      kind: "question",
      text: "blocked",
      forManager: true,
    });
    store.setFix(item.id, fix);
    end(task.threadId!);
  };

  it("gives each device to one task and starts the rest in rank order", async () => {
    const film = goal("Film");
    const one = task(film, "bake", { threadId: "a", devices: ["3090"] });
    const next = task(goal("Next"), "render", { threadId: "b", devices: ["3090", "3080"] });
    const last = task(goal("Last"), "train", { threadId: "c", devices: ["3090"] });
    const notes = task(film, "notes", { devices: [] });
    const old = task(goal("Old"), "unplanned");
    await tick();
    expect([has(one.id), has(next.id), has(last.id)]).toEqual([["3090"], ["3080"], []]);
    expect([one, next, last, notes, old].map((t) => status(t.id))).toEqual([
      "working",
      "working",
      "waiting",
      "working",
      "working",
    ]);
    expect(wait(last.id)).toBe("Waiting for the 3090, after Film");
    expect(told("a")[0]).toContain("the 3090 is yours alone until this task is done");
    expect(told(store.getTask(notes.id)!.threadId!)[0]).toContain("has no device");
    expect(told(store.getTask(old.id)!.threadId!)[0]).not.toContain("Hardware");
    done("a");
    await tick();
    expect(has(last.id)).toEqual(["3090"]);
  });

  it("frees a device whenever its task finishes, fails, waits for the owner or is paused", async () => {
    const film = goal("Film");
    const first = task(film, "bake", { threadId: "a", devices: ["3090"] });
    const next = task(goal("Next"), "render", { threadId: "b", devices: ["3090"] });
    for (const stop of ["done", "stuck", "gate", "cancelled", "waiting"] as const) {
      store.updateTask(first.id, { status: "working", has: ["3090"] });
      store.updateTask(first.id, { status: stop });
      expect(has(first.id)).toEqual([]);
    }
    await tick();
    store.updateGoal(film.id, { status: "paused" });
    expect(has(first.id)).toEqual([]);
    end("a");
    await tick();
    expect(has(next.id)).toEqual(["3090"]);
    store.updateGoal(film.id, { status: "active" });
    await tick();
    expect(has(first.id)).toEqual([]);
    done("b");
    sent = [];
    await tick();
    expect(has(first.id)).toEqual(["3090"]);
    expect(told("a").filter((t) => t.includes("yours alone"))).toHaveLength(1);
  });

  it("reports pending tasks in scheduling order, excluding active, dependent and held work", async () => {
    const first = task(goal("Film"), "render", { threadId: "a", devices: ["3090"] });
    const second = task(goal("Document"), "cover", { threadId: "b", devices: ["3090"] });
    const last = task(goal("Load"), "load", { threadId: "c", devices: ["3090"] });
    task(goal("Hold"), "later", { devices: ["3090"], held: "later" });
    task(goal("After"), "finish", { after: [last.id] });
    await tick();
    expect(status(first.id)).toBe("working");
    expect(engine.queueOrder()).toEqual([second.id, last.id]);
    done("a");
    await tick();
    expect(engine.queueOrder()).toEqual([last.id]);
  });

  it("starts a task only when the last session's running job is over", async () => {
    use("3090", "someone");
    const one = task(goal(), "bake", { threadId: "a", devices: ["3090"] });
    const later = task(goal("Next"), "render", { threadId: "b", devices: ["3090"] });
    await tick();
    expect(wait(one.id)).toBe("Next on the 3090, after a job still running there");
    // Kept for it, so `gpu` refuses new jobs of anyone else meanwhile.
    expect([has(one.id), has(later.id)]).toEqual([["3090"], []]);
    use("3090", null);
    await tick();
    expect([status(one.id), status(later.id)]).toEqual(["working", "waiting"]);
  });

  it("starts on one, adds free cards up to the cap and honors a partial gpu drop", async () => {
    devices.get("3080")!.held = true;
    use("7600", "other");
    const film = task(goal(), "film", {
      threadId: "a",
      devices: ["mac", "3080", "7600"],
      maxDevices: 2,
    });
    await tick();
    expect(status(film.id)).toBe("working");
    expect(has(film.id)).toEqual(["mac"]);
    devices.get("3080")!.held = false;
    use("7600", null);
    await tick();
    expect(has(film.id)).toEqual(["mac", "3080"]);
    expect(told("a").at(-1)).toContain("Mac and 3080");
    const count = told("a").length;
    await tick();
    expect(told("a")).toHaveLength(count);
    // A partial drop removes only the returned card from the plan, including across restart.
    store.updateTask(film.id, {
      devices: ["3080", "7600"],
      has: ["3080"],
      told: ["3080"],
      dropped: film.devices,
    });
    await tick();
    expect(has(film.id)).toEqual(["3080", "7600"]);
    expect(store.getTask(film.id)?.dropped).toEqual(film.devices);
    engine = makeGoalEngine(store, runtime);
    await tick();
    expect(has(film.id)).toEqual(["3080", "7600"]);
    expect(told("a")).toHaveLength(count + 1);
    done("a");
    expect(store.getTask(film.id)?.devices).toEqual(film.devices);
  });

  it("protects a running extra across restart then yields it to a higher rank between jobs", async () => {
    const urgent = goal("Urgent");
    const film = task(goal("Film"), "film", {
      threadId: "a",
      devices: ["mac", "3080"],
      maxDevices: 4,
    });
    await tick();
    expect(has(film.id)).toEqual(["mac", "3080"]);
    use("3080", "a");
    const rush = task(urgent, "rush", { threadId: "b", devices: ["3080"] });
    engine = makeGoalEngine(store, runtime);
    await tick();
    expect(has(rush.id)).toEqual([]);
    expect(has(film.id)).toEqual(["mac", "3080"]);
    use("3080", null);
    await tick();
    expect(has(rush.id)).toEqual(["3080"]);
    expect(has(film.id)).toEqual(["mac"]);
    expect(store.getTask(film.id)?.told).toEqual(["mac"]);
    done("b");
    await tick();
    expect(has(film.id)).toEqual(["mac", "3080"]);
  });

  it("keeps active grants ordered, protects notebooks and waits out active jobs on a cap change", async () => {
    const film = task(goal(), "film", {
      threadId: "a",
      devices: ["colab", "3080", "7600"],
      maxDevices: 3,
    });
    await tick();
    expect(has(film.id)).toEqual(["colab", "3080", "7600"]);
    const count = told("a").length;
    use("7600", "a");
    await tick();
    expect(told("a")).toHaveLength(count);
    store.updateTask(film.id, { maxDevices: 1 });
    await tick();
    expect(has(film.id)).toEqual(["colab", "7600"]);
    use("7600", null);
    await tick();
    expect(has(film.id)).toEqual(["colab"]);
  });

  it("leaves a live Colab controller alone and never grants an extra on missing telemetry", async () => {
    devices.get("colab")!.held = true;
    const a = task(goal(), "a", {
      threadId: "a",
      devices: ["mac", "colab", "3080"],
      maxDevices: 3,
    });
    devices.delete("3080");
    await tick();
    expect(has(a.id)).toEqual(["mac"]);
    devices.get("colab")!.held = false;
    await tick();
    expect(has(a.id)).toEqual(["mac", "colab"]);
    devices.set("colab", { ...devices.get("colab")!, notebook: "active" });
    const b = task(goal("next"), "b", { threadId: "b", devices: ["colab"] });
    await tick();
    expect(has(b.id)).toEqual([]);
    devices.set("colab", { ...devices.get("colab")!, notebook: "closed" });
    await tick();
    expect(has(b.id)).toEqual(["colab"]);
  });

  it("allocates first cards before extras, including lower ranked work", async () => {
    const a = task(goal(), "a", { threadId: "a", devices: ["mac", "3080", "7600"], maxDevices: 3 });
    const b = task(goal("Other"), "b", { threadId: "b", devices: ["3080", "7600"] });
    await tick();
    expect(has(b.id)).toEqual(["3080"]);
    expect(has(a.id)).toEqual(["mac", "7600"]);
    const c = task(goal("Last"), "c", { threadId: "c", devices: ["7600"] });
    await tick();
    expect(has(c.id)).toEqual(["7600"]);
    expect(has(a.id)).toEqual(["mac"]);
  });

  it("gives a task all the devices it needs at once, and keeps what is free until then", async () => {
    const film = task(goal("Film"), "bake", { threadId: "a", devices: ["3090"] });
    await tick();
    const both = task(goal("Release"), "release", {
      threadId: "b",
      devices: ["3090", "mac"],
      allDevices: true,
    });
    const small = task(goal("Small"), "test", { threadId: "c", devices: ["mac"] });
    await tick();
    expect(wait(both.id)).toBe("Waiting for the 3090, after Film");
    expect(has(both.id)).toEqual(["mac"]);
    expect(wait(small.id)).toBe("Waiting for the Mac, after Release");
    done("a");
    await tick();
    expect(status(film.id)).toBe("done");
    expect(has(both.id)).toEqual(["3090", "mac"]);
    expect(told("b")[0]).toContain("the 3090 and Mac are yours alone");
    done("b");
    await tick();
    expect(status(small.id)).toBe("working");
  });

  it("leaves a device to a later task that can use nothing else", async () => {
    const g = goal();
    const any = task(g, "any", { threadId: "a", devices: ["3090", "3080"] });
    const only = task(g, "only", { threadId: "b", devices: ["3090"] });
    await tick();
    expect([has(any.id), has(only.id)]).toEqual([["3080"], ["3090"]]);
  });

  it("respects owner holds and the manager's hold", async () => {
    const g = goal();
    devices.get("3090")!.held = true;
    const held = task(g, "held", { threadId: "a", devices: ["3090"] });
    const both = task(g, "both", { threadId: "b", devices: ["3090", "mac"], allDevices: true });
    const back = task(g, "back", { threadId: "c", held: "after the holidays" });
    await tick();
    expect(wait(held.id)).toBe("Waiting for the 3090, reserved by its owner");
    expect(has(both.id)).toEqual([]);
    expect(wait(back.id)).toBe("On hold: after the holidays");
    devices.get("3090")!.held = false;
    store.updateTask(back.id, { held: null });
    await tick();
    expect([status(held.id), status(back.id)]).toEqual(["working", "working"]);
  });

  it("lets a task share a device only where the manager said so", async () => {
    const one = task(goal(), "tests", { threadId: "a", devices: ["3080"] });
    const two = task(goal("Next"), "looks", { threadId: "b", devices: ["3080"], shared: true });
    await tick();
    expect([status(one.id), status(two.id)]).toEqual(["working", "working"]);
    expect([has(one.id), has(two.id)]).toEqual([["3080"], []]);
    expect(told("b")[0]).toContain("share the 3080");
    sent = [];
    store.updateTask(two.id, { shared: false });
    await tick();
    expect(told("b")).toEqual([expect.stringContaining("waiting for the 3080")]);
  });

  it("runs one heavy task at a time on the main PC", async () => {
    const g = goal();
    const sim = task(g, "sim", { threadId: "a", heavy: true, devices: [] });
    const card = task(g, "bake", { threadId: "b", heavy: true, devices: ["3090"] });
    const away = task(g, "remote", { threadId: "c", heavy: true, devices: ["3090", "3080"] });
    const light = task(g, "light", { devices: ["3090"] });
    await tick();
    expect([sim, card, away, light].map((t) => status(t.id))).toEqual([
      "working",
      "waiting",
      "working",
      "working",
    ]);
    expect(has(away.id)).toEqual(["3080"]);
    done("a");
    done(store.getTask(light.id)!.threadId!);
    await tick();
    expect(status(card.id)).toBe("working");
  });

  it("serializes heavy tasks on the render PC without blocking main PC heavy tasks", async () => {
    const g = goal();
    const mainHeavy = task(g, "main bake", { threadId: "a", heavy: true, devices: ["3090"] });
    const renderOne = task(g, "render 3080", { threadId: "b", heavy: true, devices: ["3080"] });
    const renderTwo = task(g, "render 7600", { threadId: "c", heavy: true, devices: ["7600"] });
    const renderLight = task(g, "render light", { devices: ["7600"] });
    await tick();
    expect([mainHeavy, renderOne, renderTwo, renderLight].map((t) => status(t.id))).toEqual([
      "working",
      "working",
      "waiting",
      "working",
    ]);
    expect(store.getTask(renderTwo.id)!.wait).toBe(
      "Waiting for memory on the render PC, after “render 3080”",
    );
    done("b");
    done(store.getTask(renderLight.id)!.threadId!);
    await tick();
    expect(status(renderTwo.id)).toBe("working");
    expect(has(renderTwo.id)).toEqual(["7600"]);
  });

  it("messages a session only when its access changes", async () => {
    const g = goal();
    const one = task(g, "one", { threadId: "a", devices: [] });
    const two = task(g, "two", { threadId: "b", devices: ["3080"] });
    await tick();
    sent = [];
    await tick();
    store.updateTask(two.id, { devices: ["3080", "mac"], heavy: true });
    store.updateTask(one.id, { devices: ["3080"] });
    await tick();
    expect(sent).toEqual([]);
    store.updateTask(two.id, { devices: [] });
    await tick();
    await tick();
    expect(has(one.id)).toEqual(["3080"]);
    expect(told("a")).toEqual([expect.stringContaining("the 3080 is yours alone")]);
    expect(told("b")).toEqual([expect.stringContaining("has no device")]);
  });

  it.each([false, true])(
    "respects a file-only recheck unless the repair used hardware (GPU repair %s)",
    async (usedGpu) => {
      const film = goal("Film", true);
      const render = task(film, "render", {
        threadId: "a",
        devices: ["3090", "4060"],
        allDevices: true,
      });
      task(film, "archive", { threadId: "b", devices: [], after: [render.id] });
      await tick();
      done("a");
      await tick();
      done("b");
      devices.get("3090")!.held = true;
      await tick();
      const first = store.listTasks(film.id).find((t) => t.kind === "check")!;
      await act(
        { action: "save_task", goalId: film.id, taskId: first.id, devices: [], allDevices: false },
        "manager",
      );
      await tick();
      const reviewer = store.getTask(first.id)!.threadId!;
      applyReport(store, reviewer, { state: "fail", text: "flicker" }, now);
      end(reviewer);
      await tick();
      if (usedGpu) store.updateTask(store.taskForThread("b")!.id, { devices: ["4060"] });
      done("b", "repaired archive");
      await tick();
      const repeat = store.listTasks(film.id).findLast((t) => t.kind === "check")!;
      expect(repeat.id).not.toBe(first.id);
      expect(repeat.devices).toEqual(usedGpu ? ["4060"] : []);
      expect(repeat.status).toBe("working");
      expect(repeat.has).toEqual(usedGpu ? ["4060"] : []);
    },
  );

  it("checks on the hardware of the work, before any other waiting task", async () => {
    const next = task(goal("Next"), "render", { threadId: "b", devices: ["3090"], held: "later" });
    const film = goal("Film", true);
    task(film, "bake", { threadId: "a", devices: ["3090"] });
    await tick();
    store.updateTask(next.id, { held: null });
    done("a");
    await tick();
    const check = store.listTasks(film.id).find((t) => t.kind === "check")!;
    expect(has(check.id)).toEqual(["3090"]);
    expect(told(check.threadId!)[0]).toContain("the 3090 is yours alone");
    expect(status(next.id)).toBe("waiting");
  });

  it("lends a blocked task's device to the work it waits for, and to nobody else", async () => {
    const one = task(goal("Film"), "bake", { threadId: "a", devices: ["3090"], heavy: true });
    await tick();
    task(goal("Greedy"), "render", { threadId: "c", devices: ["3090"] });
    const fix = task(goal("Tools"), "fix", { threadId: "b", devices: ["3090"], heavy: true });
    ask(one.id, fix.id);
    await tick();
    expect([has(one.id), has(fix.id)]).toEqual([[], ["3090"]]);
    sent = [];
    done("b", "fixed");
    await tick();
    expect(has(one.id)).toEqual(["3090"]);
    expect(told("a")).toEqual([expect.stringContaining("“fix” is done")]);
  });

  it("solves two blocked tasks that hold each other's device", async () => {
    const one = task(goal("One"), "one", { threadId: "a", devices: ["3090"] });
    const two = task(goal("Two"), "two", { threadId: "b", devices: ["mac"] });
    await tick();
    const fixOne = task(goal("Fix one"), "x", { devices: ["mac"] });
    const fixTwo = task(goal("Fix two"), "y", { devices: ["3090"] });
    ask(one.id, fixOne.id);
    ask(two.id, fixTwo.id);
    await tick();
    expect([status(fixOne.id), status(fixTwo.id)]).toEqual(["working", "working"]);
    done(store.getTask(fixOne.id)!.threadId!);
    done(store.getTask(fixTwo.id)!.threadId!);
    await tick();
    expect([has(one.id), has(two.id)]).toEqual([["3090"], ["mac"]]);
  });

  it("always finishes, and never gives a device to two tasks, whatever the plan", async () => {
    let seed = Number(process.env.SIM_SEED ?? 7);
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const chance = (p: number) => random() < p;
    const some = () => goalDevices.filter(() => chance(0.35));
    const inTurn = { idle: false, busy: "In a turn" };
    const waking = { ...idle, idle: false, busy: "Working" };
    for (let round = 0; round < Number(process.env.SIM_ROUNDS ?? 10); round++) {
      sessions = new Map([["manager", waking]]);
      const left = new Map<string, number>();
      const jobs = new Map<string, { user: string; left: number }>();
      const goals = Array.from({ length: 5 }, (_, i) => goal(`G${round}.${i}`, chance(0.5)));
      const made: string[] = [];
      const add = (g: Goal) => {
        const list = some();
        const t = task(g, `t${made.length}`, {
          devices: chance(0.1) ? null : list,
          allDevices: list.length > 1 && chance(0.4),
          shared: list.length > 0 && chance(0.1),
          heavy: chance(0.3),
          after: made.length > 0 && chance(0.4) ? [made[Math.floor(random() * made.length)]!] : [],
        });
        // Only earlier goals are waited for, so the plan itself has no loops.
        if (t.after.some((ref) => store.getTask(ref)!.goalId > g.id && g !== goals.at(-1)))
          store.updateTask(t.id, { after: [] });
        return t;
      };
      for (const g of goals) for (let i = 0; i < 2; i++) made.push(add(g).id);
      let fixes = 0;
      const views = () => store.listGoals().filter((g) => goals.some((x) => x.id === g.id));
      const finished = () => views().every((g) => g.status === "done" || g.status === "review");
      for (let step = 0; step < 900 && !finished(); step++) {
        now += 10_000;
        await tick();
        const holders = views()
          .flatMap((g) => g.tasks)
          .flatMap((t) => t.has.map((d) => [d, t] as const));
        expect(new Set(holders.map(([d]) => d)).size).toBe(holders.length);
        for (const [, t] of holders)
          expect(["waiting", "preparing", "working"]).toContain(t.status);
        for (const [device, job] of jobs)
          if (--job.left < 0) {
            jobs.delete(device);
            use(device, null);
          }
        for (const t of views().flatMap((g) => g.tasks)) {
          // Now and then a session is still in a turn when its next task, or a redo, is due.
          if (t.status === "waiting" && t.threadId !== null) {
            const session = sessions.get(t.threadId)!;
            if (session.idle && chance(0.1)) sessions.set(t.threadId, { ...session, ...inTurn });
            else if (!session.idle && session.busy === inTurn.busy && chance(0.2)) end(t.threadId);
            continue;
          }
          if (t.status === "preparing") {
            if (!sessions.get(t.threadId!)!.idle) end(t.threadId!);
            continue;
          }
          if (t.status !== "working" || store.getGoal(t.goalId)!.status !== "active") continue;
          const id = t.threadId!;
          const blocked = store
            .listItems(t.goalId)
            .some((i) => i.taskId === t.id && i.status === "open" && i.kind === "question");
          if (blocked) continue;
          const lacks =
            !t.shared &&
            (t.devices?.length ?? 0) > 0 &&
            (t.allDevices ? t.devices!.some((d) => !t.has.includes(d)) : t.has.length === 0);
          for (const d of t.has)
            if (!jobs.has(d) && chance(0.5)) {
              jobs.set(d, { user: id, left: Math.floor(random() * 5) });
              use(d, id);
            }
          if (lacks) {
            // Told to end its turn meanwhile. The message about its device continues it.
            if (!sessions.get(id)!.idle && chance(0.2)) end(id);
            continue;
          }
          const steps = left.get(t.id) ?? Math.floor(random() * 6);
          left.set(t.id, steps - 1);
          if (steps > 0) {
            if (t.kind === "work" && fixes < 8 && chance(0.15)) {
              fixes++;
              // The manager plans the fix in the goal of the task that asked, or in a new one.
              const list = some();
              const home = chance(0.5) ? goal(`F${round}.${fixes}`, chance(0.5)) : null;
              if (home) goals.push(home);
              const fix = task(home ?? store.getGoal(t.goalId)!, `fix${fixes}`, {
                devices: list,
                allDevices: list.length > 1 && chance(0.5),
                heavy: chance(0.4),
              });
              ask(t.id, fix.id);
            }
            continue;
          }
          left.delete(t.id);
          if (t.kind === "check") {
            const g = store.getGoal(t.goalId)!;
            const fail = g.checkFailures === 0 && chance(0.4);
            applyReport(
              store,
              id,
              {
                state: fail ? "fail" : "pass",
                text: "checked",
                leftovers: [],
                evidence: fail ? [] : met(id),
              },
              now,
            );
            end(id);
          } else done(id);
        }
      }
      const open = views()
        .filter((g) => g.status !== "done" && g.status !== "review")
        .flatMap((g) => g.tasks)
        .filter((t) => t.status !== "done")
        .map((t) => `${round}: ${t.title} ${t.status} ${t.has.join("+")} ${t.wait}`);
      expect(open).toEqual([]);
      for (const g of views()) store.deleteGoal(g.id);
      for (const d of goalDevices) use(d, null);
    }
  }, 120_000);

  it("keeps the device of a task that only waits for its own session's turn", async () => {
    const build = task(goal("Build"), "build", { threadId: "a", devices: ["3080"] });
    const film = task(goal("Film"), "film", { threadId: "b", devices: ["3080", "7600"] });
    const last = task(goal("Last"), "last", { threadId: "c", devices: ["3080"] });
    sessions.set("a", { ...idle, idle: false, busy: "Working" });
    await tick();
    expect([has(build.id), has(film.id), has(last.id)]).toEqual([["3080"], ["7600"], []]);
    expect([status(build.id), wait(build.id)]).toEqual(["waiting", "Working"]);
    end("a");
    await tick();
    expect(status(build.id)).toBe("working");
    done("a");
    await tick();
    expect(has(last.id)).toEqual(["3080"]);
  });

  it("lets no check take the device of a task whose session is already at work", async () => {
    const checked = goal("Checked", true);
    const work = task(checked, "work", { threadId: "b", devices: ["3080"] });
    const build = task(goal("Build"), "build", { threadId: "a", devices: ["3080"] });
    sessions.set("a", { ...idle, idle: false, busy: "Working" });
    store.updateTask(work.id, { status: "working", startedAt: now, shared: true });
    await tick();
    expect(has(build.id)).toEqual(["3080"]);
    done("b");
    await tick();
    await tick();
    const check = store.listTasks(checked.id).find((t) => t.kind === "check")!;
    expect([has(build.id), has(check.id)]).toEqual([["3080"], []]);
    // Not in the moment between that turn and the start either.
    end("a");
    await tick();
    expect(status(build.id)).toBe("working");
    done("a");
    await tick();
    expect(has(check.id)).toEqual(["3080"]);
  });

  it("starts a task while others that share its device still run jobs there", async () => {
    const guest = task(goal("Guest"), "guest", {
      threadId: "b",
      devices: ["3080"],
      shared: true,
    });
    await tick();
    use("3080", "b");
    const build = task(goal("Build"), "build", { threadId: "a", devices: ["3080"] });
    await tick();
    expect(status(build.id)).toBe("working");
    expect(told("a").at(-1)).toContain("the 3080 is yours alone");
    expect(status(guest.id)).toBe("working");
  });

  it("goes by goal rank when a task at work needs a device too", async () => {
    const build = task(goal("Build"), "build", { threadId: "a", devices: ["3080"] });
    const film = task(goal("Film"), "film", { threadId: "b", devices: [] });
    sessions.set("a", { ...idle, idle: false, busy: "Working" });
    await tick();
    store.updateTask(film.id, { devices: ["3080"] });
    await tick();
    expect([has(build.id), has(film.id)]).toEqual([["3080"], []]);
    end("a");
    await tick();
    expect(status(build.id)).toBe("working");
    done("a");
    await tick();
    expect(has(film.id)).toEqual(["3080"]);
    expect(told("b").at(-1)).toContain("3080");
  });

  it("says what a session that stopped for its device waits for, and wakes the manager once", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    task(goal("Build"), "build", { threadId: "a", devices: ["3080"] });
    const film = task(goal("Film"), "film", { threadId: "b", devices: [] });
    await tick();
    use("3080", "a");
    store.updateTask(film.id, { devices: ["3080"] });
    await minutes(20);
    expect(wait(film.id)).toBe("Working");
    expect(applyReport(store, "b", { state: "waiting", text: "no card" }, now)).toContain("3080");
    await tick();
    expect(wait(film.id)).toBe("Working");
    end("b");
    await tick();
    expect(wait(film.id)).toBe("Waiting for the 3080, after Build");
    await minutes(8);
    expect(wakes()).toEqual([]);
    await minutes(230);
    // So far it is only next in line.
    expect(wakes()).toEqual([]);
    await minutes(70);
    expect(wakes()).toEqual([expect.stringMatching(/“film”.*Waiting for the 3080, after Build/)]);
    // It was told to stop, so nobody asks it for a report.
    expect(told("b")).toHaveLength(1);
    expect(status(film.id)).toBe("working");
    done("a");
    await tick();
    expect([has(film.id), wait(film.id)]).toEqual([
      ["3080"],
      "Waiting for a job still running on the 3080",
    ]);
    use("3080", null);
    await tick();
    expect(told("b").at(-1)).toContain("the 3080 is yours alone");
    await tick();
    expect(wait(film.id)).toBe("Working");
    // From here its silence counts again.
    end("b");
    await minutes(2);
    expect(told("b").at(-1)).toContain("ended without a report");
    // A later pause is a new one.
    task(goal("Last"), "last", { threadId: "c", devices: ["mac"] });
    await tick();
    store.updateTask(film.id, { devices: ["mac"] });
    await tick();
    end("b");
    await minutes(241);
    expect(wakes().filter((w) => w.includes("has stopped"))).toHaveLength(2);
  });

  it("wakes the manager after ten minutes when no other work has the device it waits for", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const film = task(goal("Film"), "film", { threadId: "b", devices: [] });
    await tick();
    devices.get("3080")!.held = true;
    store.updateTask(film.id, { devices: ["3080"] });
    await tick();
    end("b");
    await minutes(8);
    expect(wakes()).toEqual([]);
    await minutes(4);
    expect(wakes()).toEqual([expect.stringMatching(/“film”.*3080, reserved by its owner/)]);
  });

  it("keeps an announced time while a device is missing, and a planned wait to itself", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    task(goal("Build"), "build", { threadId: "a", devices: ["3080"] });
    const film = task(goal("Film"), "film", { threadId: "b", devices: [] });
    await tick();
    use("3080", "a");
    store.updateTask(film.id, { devices: ["3080"] });
    expectPause(store, film.id, now);
    await tick();
    applyReport(store, "b", { state: "waiting", text: "a download", minutes: 60 }, now);
    end("b");
    await minutes(50);
    expect(told("b")).toHaveLength(1);
    await minutes(15);
    expect(told("b")).toHaveLength(2);
    end("b");
    await minutes(60);
    expect(told("b")).toHaveLength(2);
    expect(wait(film.id)).toBe("Waiting for the 3080, after Build");
    expect([status(film.id), wakes()]).toEqual(["working", []]);
    // A turn that failed did not stop for the device.
    end("b", "failed");
    await minutes(3);
    expect(status(film.id)).toBe("stuck");
  });

  it("wakes the manager once about a device that nobody uses and a waiting task could", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const bake = task(goal("Film"), "bake", { threadId: "a", devices: ["3090"] });
    task(goal("Next"), "render", { threadId: "b", devices: ["3090"] });
    await tick();
    // Sixty minutes in a turn without a job, then its question to the owner is open.
    await minutes(60);
    expect(wakes()).toEqual([]);
    applyReport(store, "a", { state: "question", ask: "owner", text: "Which?" }, now);
    end("a");
    await minutes(4);
    expect(wakes()).toEqual([]);
    await minutes(3);
    expect(wakes()).toEqual([
      expect.stringMatching(/“bake”.*waits for the owner's answer to i-.*“render”.*devices: \[\]/),
    ]);
    await minutes(300);
    expect(wakes()).toHaveLength(1);
    // Another task starts to wait in the same idle spell, then after a new job.
    task(goal("Last"), "train", { threadId: "c", devices: ["3090"] });
    await minutes(60);
    expect(wakes()).toHaveLength(1);
    use("3090", "a");
    await minutes(5);
    use("3090", null);
    await minutes(40);
    expect(wakes()).toHaveLength(2);
    expect(wakes()[1]).toContain("“train”");
    expect(wakes()[1]).not.toContain("“render”");
    expect(status(bake.id)).toBe("working");
  });

  it("puts several unused devices into one message, and none that would start nothing", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    task(goal("One"), "one", { threadId: "a", devices: ["3090"] });
    task(goal("Two"), "two", { threadId: "b", devices: ["3080"] });
    const all = { devices: ["3090", "3080", "mac"], allDevices: true } as const;
    task(goal("Next"), "release", { threadId: "c", ...all });
    await tick();
    for (const id of ["a", "b"]) {
      applyReport(store, id, { state: "question", ask: "owner", text: "Which?" }, now);
      end(id);
    }
    devices.get("mac")!.held = true;
    await minutes(40);
    expect(wakes()).toEqual([]);
    devices.get("mac")!.held = false;
    await minutes(2);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toMatch(/“one”.*on the 3090.*“two”.*on the 3080/);
  });

  it("waits the full time when the manager has the question, or a job is still queued", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    task(goal("Film"), "bake", { threadId: "a", devices: ["3090"] });
    task(goal("Next"), "render", { threadId: "b", devices: ["3090"] });
    await tick();
    applyReport(store, "a", { state: "question", text: "More time?", ask: "manager" }, now);
    end("a");
    await minutes(20);
    expect(wakes().filter((w) => w.includes("3090"))).toEqual([]);
    applyReport(store, "a", { state: "question", ask: "owner", text: "Which?" }, now);
    devices.get("3090")!.queue = ["a"];
    await minutes(20);
    expect(wakes().filter((w) => w.includes("3090"))).toEqual([]);
  });

  it("asks for a closed notebook before Colab is handed over, and keeps an open one", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const film = task(goal("Film"), "bake", { threadId: "a", devices: ["colab"] });
    task(goal("Next"), "render", { threadId: "b", devices: ["colab"] });
    await tick();
    devices.set("colab", { ...devices.get("colab")!, notebook: "active" });
    const reply = applyReport(store, "a", { state: "question", ask: "owner", text: "Which?" }, now);
    expect(reply).toMatch(/still have the Colab.*gpu notebook closed.*gpu drop colab/);
    // An announced wait doesn't hide it, because only the owner can end the pause.
    applyReport(store, "a", { state: "waiting", text: "the owner", minutes: 600 }, now);
    end("a");
    await minutes(7);
    expect(wakes()).toEqual([
      expect.stringMatching(/First have its session confirm.*last report is “active”/),
    ]);
    expect(store.getTask(film.id)!.has).toEqual(["colab"]);
  });

  it("keeps some of several devices for half an hour at a time", async () => {
    const all = { devices: ["3090", "3080"], allDevices: true } as const;
    task(goal("Bake"), "bake", { threadId: "a", devices: ["3080"] });
    await tick();
    const both = task(goal("Both"), "both", { threadId: "b", ...all });
    const small = task(goal("Small"), "small", { threadId: "c", devices: ["3090"] });
    await tick();
    expect(store.getTask(both.id)!.has).toEqual(["3090"]);
    use("3080", "a");
    await minutes(29);
    expect(status(small.id)).toBe("waiting");
    await minutes(2);
    expect(status(small.id)).toBe("working");
    expect(store.getTask(both.id)!.has).toEqual([]);
    // It still goes first once both are free.
    use("3080", null);
    done("a");
    done("c");
    await tick();
    expect(store.getTask(both.id)).toMatchObject({ status: "working", has: ["3090", "3080"] });
  });

  it("stays quiet through ordinary gaps between jobs and announced waits", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    task(goal("Film"), "bake", { threadId: "a", devices: ["3090"] });
    task(goal("Next"), "render", { threadId: "b", devices: ["3090"] });
    await tick();
    // The gaps of a busy day, in minutes.
    for (const gap of [1, 4, 0, 21, 3, 12, 28, 2, 8]) {
      use("3090", "a");
      await minutes(3);
      use("3090", null);
      applyReport(store, "a", { state: "waiting", text: "bake", minutes: 1 }, now);
      end("a");
      await minutes(gap);
    }
    use("3090", "a");
    await tick();
    use("3090", null);
    applyReport(store, "a", { state: "waiting", text: "a long upload", minutes: 120 }, now);
    end("a");
    await minutes(110);
    expect(wakes().filter((w) => w.includes("no job"))).toEqual([]);
  });

  it("wakes the manager when a computer runs low, and again only after it recovered", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const read = async (
      memory: number,
      disk: number,
      host = "main",
      swap?: { used: number; total?: number },
    ) => {
      now += MINUTE;
      computers.set(host, {
        at: now,
        memory,
        disk,
        swapUsedGb: swap?.used ?? null,
        swapTotalGb: swap?.total ?? null,
      });
      await tick();
      await tick();
    };
    await read(0.14, 0.5);
    expect(wakes()).toEqual([]);
    // 14% is above main PC's 12% backstop, so disk cleanup handles it without waking the manager.
    await read(0.5, 0.14);
    expect(wakes()).toEqual([]);
    await read(0.14, 0.11);
    await read(0.14, 0.11);
    expect(wakes()).toEqual([
      expect.stringContaining("main PC is low on disk: 11% free"),
      expect.stringContaining("main PC is low on memory: 14% free"),
    ]);
    await read(0.5, 0.09);
    await read(0.5, 0.05);
    expect(wakes()).toHaveLength(2);
    await read(0.5, 0.5);
    await read(0.5, 0.05);
    expect(wakes()).toHaveLength(3);
    // Severe swap pressure on the render PC also wakes the manager after two readings.
    await read(0.25, 0.5, "render", { used: 14.5, total: 32 });
    expect(wakes()).toHaveLength(3);
    await read(0.25, 0.5, "render", { used: 14.5, total: 32 });
    expect(wakes()).toHaveLength(4);
    expect(wakes().at(-1)).toContain("render PC is under swap pressure: 14.5/32 GiB swap used");
  });
});

describe("measured rounds", () => {
  const judge = { measure: "realism score", now: "4.5", target: "9", minimum: "8", hours: 10 };
  const score = (value: number, text = "critic") =>
    applyReport(store, "a", { state: "round", value, text }, now);
  const wakes = () => store.listWakes().map((w) => w.text);
  /** Works for some minutes in one turn, looking every half minute. */
  const work = async (minutes: number) => {
    sessions.set("a", { ...sessions.get("a")!, idle: false, busy: "Working", working: true });
    for (let i = 0; i < minutes * 2; i++) {
      now += MINUTE / 2;
      await tick();
    }
  };
  const begin = async (patch: GoalTaskPatch = { judge }) => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const made = task(goal(), "shot", { threadId: "a", ...patch });
    await tick();
    return made.id;
  };

  it("asks the reviewer after two rounds without a new best", async () => {
    const id = await begin();
    for (const value of [6, 6.5, 6.5]) score(value);
    await work(1);
    expect(sheets).toEqual([]);
    expect(score(6.4)).toBe("Recorded. Round 2 is still the best, with 6.5.");
    verdict = "Flat at 6.5.\nVERDICT: CHANGE";
    await work(1);
    expect(sheets).toHaveLength(1);
    expect(sheets[0]).toContain("target: 9; minimum: 8; time limit: 10 h of work");
    expect(sheets[0]).toMatch(/6: critic\n.*6.5: critic\n.*6.5: critic\n.*6.4: critic/);
    expect(told("a").at(-1)).toContain("says to change the approach:\n\nFlat at 6.5.\n\n");
    expect(status(id)).toBe("working");
    // It is asked once, and reminded until it answers.
    expect(score(6.3)).toContain("still waits for your answer");
    await work(5);
    expect(sheets).toHaveLength(1);
    end("a");
    now += 2 * MINUTE;
    await tick();
    expect(told("a").at(-1)).toContain('goal_report "plan"');
    applyReport(store, "a", { state: "plan", text: "a new eruption" }, now);
    score(6.2);
    await work(2);
    expect(log).toMatchObject([
      { trigger: "stalled", verdict: "change", found: "Flat at 6.5.", changed: "a new eruption" },
    ]);
    expect(sheets).toHaveLength(1);
    score(6.1);
    await work(2);
    expect(sheets).toHaveLength(2);
    expect(sheets[1]).toContain("New plan: a new eruption");
  });

  it("lets a new best answer the reviewer, even one that comes in while it reads", async () => {
    const id = await begin();
    for (const value of [6, 6, 6]) score(value);
    verdict = "Flat.\nVERDICT: CHANGE";
    await tick();
    expect(sheets).toHaveLength(1);
    score(7);
    const before = told("a").length;
    await work(1);
    expect(told("a")).toHaveLength(before);
    for (const value of [6, 6]) score(value);
    await work(1);
    expect(store.getTask(id)!.progress.due).toBe(true);
    expect(score(7.5)).toBe("Recorded. The best so far.");
    expect(store.getTask(id)!.progress.due).toBe(false);
  });

  it("sends what only the owner can decide to the manager, and stops nothing", async () => {
    const id = await begin();
    for (const value of [9, 9, 9]) score(value);
    verdict = "Is 9 enough?\nVERDICT: ASK OWNER";
    const before = told("a").length;
    await work(1);
    expect(told("a")).toHaveLength(before);
    expect(status(id)).toBe("working");
    expect(wakes()).toEqual([expect.stringContaining("Is 9 enough?")]);
    const [item] = store.listItems(store.getTask(id)!.goalId);
    expect(wakes()[0]).toContain(item!.id);
    await Effect.runPromise(engine.answer(item!.id, "The owner says 9 is fine"));
    await work(30);
    expect(told("a")).toHaveLength(before);
    expect(wakes()).toEqual([]);
    expect(log).toMatchObject([{ verdict: "ask owner", changed: "The owner says 9 is fine" }]);
  });

  it("asks for a measure at half time when there is none, and counts only work", async () => {
    await begin({ judge: { ...judge, hours: 2 }, devices: ["3090"] });
    // Neither an idle session nor one queueing for a device works.
    const working = sessions.get("a")!;
    applyReport(store, "a", { state: "question", ask: "owner", text: "Which?" }, now);
    end("a");
    for (let i = 0; i < 180; i++) {
      now += MINUTE;
      await tick();
    }
    sessions.set("a", { ...working, lastOwnerMessageAt: now });
    devices.get("3090")!.queue.push("a");
    await work(90);
    expect(told("a").filter((t) => t.includes("Half the time"))).toEqual([]);
    devices.get("3090")!.queue.pop();
    await work(62);
    expect(told("a").filter((t) => t.includes("Half the time"))).toHaveLength(1);
    expect(sheets).toEqual([]);
    applyReport(store, "a", { state: "round", text: "all 14 presets pass" }, now);
    await work(2);
    expect(sheets).toHaveLength(1);
    await work(70);
    expect(sheets).toHaveLength(1);
    expect(wakes()).toEqual([expect.stringContaining("used its 2 hours of work")]);
  });

  it("sends nothing to a session its owner froze or stopped, and tells it later", async () => {
    const id = await begin();
    for (const value of [6, 5, 5]) score(value);
    const before = told("a").length;
    sessions.set("a", { ...idle, idle: false, busy: "Session is frozen", frozen: true });
    await work(0);
    await tick();
    expect(sheets).toEqual([]);
    sessions.set("a", {
      ...idle,
      hasHistory: true,
      latestRunStatus: "interrupted",
      latestRunRequestedAt: now,
    });
    const g = store.getGoal(store.getTask(id)!.goalId)!;
    store.updateTask(id, { brief: "a new brief" });
    engine.announcePart(store.getTask(id)!);
    engine.announce(g);
    now += MINUTE;
    await tick();
    expect(told("a")).toHaveLength(before);
    sessions.set("a", { ...idle, idle: false, busy: "Working", latestRunStatus: "running" });
    await tick();
    await tick();
    const news = told("a").slice(before);
    expect(news).toHaveLength(1);
    expect(news[0]).toMatch(/Your part of “[^”]+” changed[^]*a new brief[^]*The goal changed/);
  });

  it("drops a review of an earlier round of the task", async () => {
    const id = await begin();
    verdict = "Flat.\nVERDICT: CHANGE";
    for (const value of [6, 5, 5]) score(value);
    await tick();
    expect(sheets).toHaveLength(1);
    store.updateTask(id, {
      round: store.getTask(id)!.round + 1,
      progress: { ...store.getTask(id)!.progress, read: 3 },
    });
    await tick();
    await tick();
    expect(told("a").join()).not.toContain("says to change");
  });

  it("learns from a round that lower is better when the task doesn't say", async () => {
    const id = await begin({ judge: { measure: "seconds a frame" } });
    const time = (value: number) =>
      applyReport(store, "a", { state: "round", value, text: "timed", lower: true }, now);
    time(90);
    expect(time(80)).toBe("Recorded. The best so far.");
    expect(store.getTask(id)!.judge).toEqual({ measure: "seconds a frame", lower: true });
  });

  it("goes on without a reviewer that can't be reached", async () => {
    const id = await begin();
    for (const value of [6, 6, 6]) score(value);
    verdict = new Error("offline");
    await work(10);
    expect(sheets).toHaveLength(3);
    expect(store.getTask(id)!.progress).toMatchObject({ read: 3, due: false });
  });

  it("wants the final number and says what ships when it misses the minimum", async () => {
    const g = goal("Film", true);
    const made = task(g, "shot", { threadId: "a", judge: { ...judge, fallback: "the 2.2 clip" } });
    await tick();
    const report = { state: "done", text: "did it" } as const;
    expect(() => applyReport(store, "a", report, now)).toThrow("final value");
    expect(applyReport(store, "a", { ...report, value: 7, build: "abc123" }, now)).toContain(
      "below the minimum, so this ships instead: the 2.2 clip",
    );
    expect(store.getTask(made.id)!.progress.final).toBe(7);
    end("a");
    await tick();
    const check = store.listTasks(g.id).find((t) => t.kind === "check")!;
    const prompt = told(check.threadId!)[0];
    expect(prompt).toContain("Reported: 7, below the minimum");
    expect(prompt).toContain("Build: abc123");
  });
});

describe("reviews before a start", () => {
  const long = { judge: { measure: "score", hours: 4 } };
  const wakes = () => store.listWakes().map((w) => w.text);
  const items = (g: Goal) => store.listItems(g.id).filter((i) => i.kind === "review");
  const wait = (id: string) => store.getTask(id)!.wait;
  const settle = async () => {
    await tick();
    await tick();
  };
  beforeEach(() => {
    reviewing = true;
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
  });

  it("looks at costly work while it waits, so a good plan loses no time", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a", devices: ["3090"], ...long });
    task(g, "small fix", { threadId: "b", judge: { measure: "tests", hours: 1 } });
    devices.set("3090", { held: true, user: "other", queue: [] });
    await settle();
    expect(sent.map((s) => s.threadId)).toEqual(["b"]);
    expect(sheets).toHaveLength(1);
    expect(sheets[0]).toContain("[Goal task " + film.id);
    expect(log).toMatchObject([{ trigger: "before start", verdict: "go", tokens: 60_000 }]);
    devices.set("3090", { held: false, user: null, queue: [] });
    await tick();
    expect(status(film.id)).toBe("working");
    expect(wakes()).toEqual([]);
  });

  it("waits for the work it builds on, and is left alone when held", async () => {
    const g = goal();
    const first = task(g, "one", { threadId: "a", judge: { measure: "x", hours: 1 } });
    task(g, "two", { threadId: "b", after: [first.id], ...long });
    task(g, "three", { threadId: "c", held: "not yet", ...long });
    await settle();
    expect(sheets).toEqual([]);
    done("a", "did it", ["x"]);
    await settle();
    expect(sheets).toHaveLength(1);
  });

  it("starts after 15 minutes when the review isn't back, and passes it on later", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    verdict = "Test the cause first.\nVERDICT: CHANGE";
    const film = task(goal(), "film", { threadId: "a", devices: ["3090"], ...long });
    await tick();
    expect(wait(film.id)).toBe("Being reviewed first");
    // Nothing else needs the device, but it is free for whoever does.
    expect(store.getTask(film.id)!.has).toEqual([]);
    now += 14 * MINUTE;
    await tick();
    expect(status(film.id)).toBe("waiting");
    now += MINUTE;
    await tick();
    expect(status(film.id)).toBe("working");
    finish();
    await settle();
    expect(wakes()).toEqual([]);
    expect(sent.map((s) => s.threadId)).toEqual(["a", "a"]);
    expect(sent[1]!.text).toMatch(/would change it[^]*Test the cause first/);
    await tick();
    expect(sent).toHaveLength(2);
  });

  it("gives a change to the session that does the work, and logs its answer", async () => {
    verdict = "Test the cause first.\nVERDICT: CHANGE";
    const g = goal();
    const film = task(g, "film", { threadId: "a", ...long });
    await settle();
    expect(status(film.id)).toBe("working");
    expect([wakes(), items(g)]).toEqual([[], []]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/would change it[^]*Test the cause first/);
    expect(log).toMatchObject([{ verdict: "change", changed: "" }]);
    const reply = applyReport(store, "a", { state: "plan", text: "The cause first now" }, now);
    expect(reply).toBe("Recorded. Carry on.");
    await settle();
    expect(log).toMatchObject([{ changed: "The cause first now" }]);
    expect(sheets).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("keeps a change for the next message when it can't be sent", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    verdict = "Test the cause first.\nVERDICT: CHANGE";
    task(goal(), "film", { threadId: "a", ...long });
    await tick();
    now += 15 * MINUTE;
    await tick();
    failSends = true;
    finish();
    await settle();
    failSends = false;
    expect(sent).toHaveLength(1);
    const reply = applyReport(store, "a", { state: "done", text: "did it", files: ["x"] }, now);
    expect(reply).toMatch(/Not saved yet[^]*Test the cause first/);
  });

  it("reviews a plan again that changed before its session saw the review", async () => {
    verdict = "Test the cause first.\nVERDICT: CHANGE";
    const film = task(goal(), "film", { threadId: "a", devices: ["3090"], ...long });
    devices.set("3090", { held: true, user: "other", queue: [] });
    await settle();
    verdict = "Fine.\nVERDICT: GO";
    store.updateTask(film.id, { brief: "The cause, then film" });
    await settle();
    devices.set("3090", { held: false, user: null, queue: [] });
    await settle();
    expect(status(film.id)).toBe("working");
    expect(sent[0]!.text).not.toContain("would change it");
    expect(log).toMatchObject([
      { verdict: "change", changed: "The plan changed first" },
      { verdict: "go" },
    ]);
  });

  it("gives the manager time to change the plan, and doesn't review that answer again", async () => {
    verdict = "Test the cause first.\nVERDICT: ASK OWNER";
    const g = goal();
    const film = task(g, "film", { threadId: "a", ...long });
    await settle();
    expect(wait(film.id)).toBe("Reviewed, and waiting for the manager's answer");
    expect(wakes()).toEqual([expect.stringMatching(/for the owner to decide[^]*Test the cause/)]);
    expect(items(g)).toMatchObject([{ status: "open", forManager: true }]);
    store.updateTask(film.id, { brief: "Test the cause, then film" });
    await tick();
    expect(status(film.id)).toBe("working");
    expect(sheets).toHaveLength(1);
    expect(log).toMatchObject([{ verdict: "ask owner", changed: "The manager changed the plan" }]);
    expect(items(g)).toMatchObject([{ status: "closed" }]);
  });

  it("starts on the manager's answer, or without one", async () => {
    verdict = "Hm.\nVERDICT: ASK OWNER";
    const g = goal();
    const one = task(g, "one", { threadId: "a", ...long });
    const two = task(g, "two", { threadId: "b", ...long });
    await settle();
    const mine = items(g).find((i) => i.taskId === one.id)!;
    await Effect.runPromise(
      engine.answer(mine.id, "Checked: it already does that", undefined, "manager"),
    );
    expect(sent).toEqual([]);
    await tick();
    expect(status(one.id)).toBe("working");
    expect(status(two.id)).toBe("waiting");
    now += 15 * MINUTE;
    await tick();
    expect(status(two.id)).toBe("working");
    expect(sent.map((s) => s.threadId)).toEqual(["a", "b"]);
    expect(sent[0]!.text).toContain(
      "The manager's answer to the independent review of this plan, which adds to your part:\n\nChecked: it already does that",
    );
    done("b", "did it", ["x"]);
    await tick();
    expect(log.map((r) => r.changed)).toEqual([
      "Checked: it already does that",
      "Not answered before the work ended",
    ]);
  });

  it("gives the manager's answer to a session that started without it, or once it goes on", async () => {
    verdict = "Hm.\nVERDICT: ASK OWNER";
    const g = goal();
    const film = task(g, "film", { threadId: "a", ...long });
    const cut = task(g, "cut", { threadId: "b", ...long });
    await settle();
    now += 15 * MINUTE;
    await tick();
    expect([status(film.id), status(cut.id)]).toEqual(["working", "working"]);
    const answer = (id: string, text: string) =>
      Effect.runPromise(
        engine.answer(items(g).find((i) => i.taskId === id)!.id, text, undefined, "manager"),
      );
    failSends = true;
    await expect(answer(film.id, "Test the cause")).rejects.toThrow("offline");
    failSends = false;
    await answer(film.id, "Test the cause");
    expect(sent.at(-1)).toMatchObject({ threadId: "a", mode: "auto" });
    expect(sent.at(-1)!.text).toMatch(/review of this plan[^]*Test the cause/);
    await expect(answer(film.id, "And more")).rejects.toThrow("doesn't get this");
    await Effect.runPromise(engine.pause(store.getGoal(g.id)!, true, null));
    const before = sent.length;
    await answer(cut.id, "Shorter");
    expect(sent).toHaveLength(before);
    end("b");
    store.updateGoal(g.id, { status: "active" });
    await tick();
    expect(sent.filter((s) => s.text.includes("Shorter"))).toMatchObject([{ threadId: "b" }]);
  });

  it("keeps the answer and a changed goal for the next try when a start fails", async () => {
    verdict = "Hm.\nVERDICT: CHANGE";
    const g = goal();
    task(g, "one", { threadId: "a", judge: { measure: "x", hours: 1 } });
    await tick();
    done("a", "did it", ["x"]);
    const post = task(g, "Publish it", { threadId: "a", ...long });
    store.updateGoal(g.id, { result: "It flies" });
    engine.announce(store.getGoal(g.id)!);
    await settle();
    await Effect.runPromise(engine.answer(items(g)[0]!.id, "Only the text", undefined, "manager"));
    failSends = true;
    await tick();
    expect(status(post.id)).toBe("waiting");
    failSends = false;
    await tick();
    expect(status(post.id)).toBe("working");
    expect(sent.at(-1)!.text).toMatch(/Result: It flies[^]*Only the text/);
    now += MINUTE;
    await tick();
    expect(sent).toHaveLength(2);
  });

  it("reviews a plan again when it changed after a go", async () => {
    const film = task(goal(), "film", { threadId: "a", devices: ["3090"], ...long });
    devices.set("3090", { held: true, user: "other", queue: [] });
    await settle();
    store.updateTask(film.id, { brief: "Something else" });
    await settle();
    expect(sheets).toHaveLength(2);
    expect(sheets[1]).toContain("Something else");
  });

  it("logs a review whose plan changed while it ran, and doesn't use it", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    verdict = "Old point.\nVERDICT: CHANGE";
    const film = task(goal(), "film", { threadId: "a", ...long });
    await tick();
    store.updateTask(film.id, { brief: "Something else" });
    await tick();
    verdict = "Fine.\nVERDICT: GO";
    finish();
    await settle();
    await tick();
    expect(status(film.id)).toBe("working");
    expect(log.some((r) => r.changed.startsWith("Not used"))).toBe(true);
    expect(wakes()).toEqual([]);
  });

  it("never starts what publishes without a review of its newest state", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    const g = goal();
    const build = task(g, "build", { threadId: "b", judge: { measure: "x", hours: 1 } });
    const small = { judge: { measure: "live", hours: 0.5 } };
    const post = task(g, "Publish it", { threadId: "a", after: [build.id], ...small });
    await tick();
    applyReport(store, "b", { state: "done", text: "built", files: ["x"], build: "abc123" }, now);
    end("b");
    await tick();
    expect(sheets).toHaveLength(1);
    expect(sheets[0]).toContain("abc123");
    expect(sheets[0]).toContain("exact build");
    now += 120 * MINUTE;
    await tick();
    expect(wait(post.id)).toBe("Being reviewed first");
    verdict = "Is it public?\nVERDICT: ASK OWNER";
    finish();
    await settle();
    now += 120 * MINUTE;
    await tick();
    expect(wait(post.id)).toBe("Reviewed, and waiting for the manager's answer");
    // The owner's answer in its chat is newer than the review.
    slow = null;
    verdict = "Both match.\nVERDICT: GO";
    sessions.set("a", { ...idle, lastOwnerMessageAt: now });
    now += MINUTE;
    await settle();
    expect(sheets).toHaveLength(2);
    expect(status(post.id)).toBe("working");
    expect(log.map((r) => r.changed)).toEqual(["The owner spoke since", ""]);
  });

  const post = (g: Goal, patch: GoalTaskPatch = {}) =>
    task(g, "Publish it", { threadId: "a", judge: { measure: "live", hours: 0.5 }, ...patch });
  const owner = (id: string) => sessions.set(id, { ...sessions.get(id)!, lastOwnerMessageAt: now });

  it("reviews a publish again when the owner spoke during or after the review, also to the manager", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    const it = post(goal());
    await tick();
    now += 2 * MINUTE;
    owner("a");
    now += 3 * MINUTE;
    finish();
    // This takes the old answer and asks again.
    await settle();
    expect(status(it.id)).toBe("waiting");
    expect(sheets).toHaveLength(2);
    now += MINUTE;
    owner("manager");
    await tick();
    expect(status(it.id)).toBe("waiting");
    expect(sheets).toHaveLength(3);
    await tick();
    expect(status(it.id)).toBe("working");
  });

  it("reviews a publish again when its title or a goal it waits for changed", async () => {
    const first = goal("Build");
    const build = task(first, "build", { threadId: "b", judge: { measure: "x", hours: 1 } });
    await tick();
    const made = (name: string) => {
      applyReport(store, "b", { state: "done", text: name, files: ["x"], build: name }, now);
      end("b");
      store.updateGoal(first.id, { status: "done", finishedAt: now });
    };
    made("abc");
    verdict = "Hm.\nVERDICT: CHANGE";
    const g = goal("Out");
    const it = post(g, { after: [first.id] });
    await settle();
    expect(sheets).toHaveLength(1);
    store.updateTask(build.id, { build: "def" });
    await Effect.runPromise(engine.answer(items(g)[0]!.id, "Go on"));
    await tick();
    expect(status(it.id)).toBe("waiting");
    expect(sheets).toHaveLength(2);
    verdict = "Fine.\nVERDICT: GO";
    store.updateTask(it.id, { title: "Publish it in both stores" });
    await settle();
    expect(sheets).toHaveLength(3);
    expect(status(it.id)).toBe("working");
  });

  it("reviews the replacement file even when the release label and summary stayed the same", async () => {
    const g = goal();
    const build = task(g, "build", { threadId: "b", judge: { measure: "x", hours: 1 } });
    await tick();
    applyReport(
      store,
      "b",
      { state: "done", text: "built", files: ["old.zip"], build: "1.0" },
      now,
    );
    end("b");
    verdict = "Check the release.\nVERDICT: CHANGE";
    const release = post(g, { after: [build.id] });
    await settle();
    expect(sheets[0]).toContain("old.zip");
    store.updateTask(build.id, { files: ["new.zip"] });
    await Effect.runPromise(engine.answer(items(g)[0]!.id, "Checked old.zip"));
    await tick();
    expect(status(release.id)).toBe("waiting");
    expect(sheets[1]).toContain("new.zip");
    expect(sheets[1]).not.toContain("Checked old.zip");
    expect(told("a")).toEqual([]);
  });

  it("doesn't publish a brief that changed while the session saved its notes", async () => {
    sessions.set("a", { ...idle, hasHistory: true, latestRunRequestedAt: now - MINUTE });
    const it = post(goal("New"));
    await settle();
    expect(status(it.id)).toBe("preparing");
    store.updateTask(it.id, { brief: "Publish the other zip" });
    end("a");
    await tick();
    expect(sheets).toHaveLength(2);
    expect(sheets[1]).toContain("the other zip");
    expect(sent.some((s) => s.text.includes("the other zip"))).toBe(false);
    // Its notes are saved, so it isn't asked for them again.
    await settle();
    expect(status(it.id)).toBe("working");
    expect(sent.filter((s) => s.text.includes("about to be cleared"))).toHaveLength(1);
  });

  it("starts at once when its device comes free after the 15 minutes", async () => {
    slow = new Promise(() => {});
    const film = task(goal(), "film", { threadId: "a", devices: ["3090"], ...long });
    devices.get("3090")!.user = "someone";
    for (let i = 0; i < 40; i++) {
      await tick();
      now += MINUTE;
    }
    expect(wait(film.id)).toContain("after a job still running there");
    devices.get("3090")!.user = null;
    await tick();
    expect(status(film.id)).toBe("working");
  });

  it("starts the 15 minutes again after a hold", async () => {
    slow = new Promise(() => {});
    const film = task(goal(), "film", { threadId: "a", ...long });
    await tick();
    store.updateTask(film.id, { held: "later" });
    now += 300 * MINUTE;
    await tick();
    store.updateTask(film.id, { held: null });
    await tick();
    expect(wait(film.id)).toBe("Being reviewed first");
    now += 15 * MINUTE;
    await tick();
    expect(status(film.id)).toBe("working");
  });

  it("runs one reviewer for a task, however often its brief changes", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    const film = task(goal(), "film", { threadId: "a", ...long });
    for (let i = 0; i < 6; i++) {
      store.updateTask(film.id, { brief: `try ${i}` });
      await tick();
    }
    expect(sheets).toHaveLength(1);
    finish();
    await settle();
    expect(sheets).toHaveLength(2);
    expect(sheets[1]).toContain("try 5");
  });

  it("lets others use the device while a publish is reviewed", async () => {
    slow = new Promise(() => {});
    const g = goal();
    const it = post(g, { devices: ["3090"] });
    const small = { threadId: "b", devices: ["3090" as const], judge: { measure: "x", hours: 1 } };
    const other = task(g, "small fix", small);
    await tick();
    expect([status(it.id), status(other.id)]).toEqual(["waiting", "working"]);
  });

  it("lets others use the device during an ordinary review, and is next with its time running", async () => {
    slow = new Promise(() => {});
    const film = task(goal("Film"), "film", { threadId: "a", devices: ["3090"], ...long });
    const judge = { measure: "x", hours: 1 };
    const small = task(goal("Fix"), "fix", { threadId: "b", devices: ["3090"], judge });
    await tick();
    expect([status(film.id), status(small.id)]).toEqual(["waiting", "working"]);
    const last = task(goal("Last"), "last", { threadId: "c", devices: ["3090"], judge });
    for (let i = 0; i < 16; i++) {
      now += MINUTE;
      await tick();
    }
    expect(wait(film.id)).toBe("Waiting for the 3090, after Fix");
    done("b", "did it", ["x"]);
    await tick();
    // The 15 minutes passed while the other one worked, so it starts at once and before the last.
    expect([film, last].map((t) => status(t.id))).toEqual(["working", "waiting"]);
  });

  it("doesn't review again for layout, a time estimate or an administrative line", async () => {
    const film = task(goal(), "film", {
      ...{ threadId: "a", held: "later", brief: "Bake the smoke.\n- Use the dec27 edit." },
      ...long,
    });
    store.updateTask(film.id, { held: null, devices: ["3090"] });
    devices.set("3090", { held: true, user: null, queue: [] });
    await settle();
    expect(sheets).toHaveLength(1);
    store.updateTask(film.id, {
      brief: "Admin: moved here from Film 49\n**Bake** the smoke.\n\n- Use the dec27 edit.",
      judge: { hours: 5, measure: "score" },
    });
    await settle();
    expect(sheets).toHaveLength(1);
    store.updateTask(film.id, { brief: "Bake the smoke.\n- Use the dec28 edit." });
    await settle();
    expect(sheets).toHaveLength(2);
  });

  it("puts the small points of a go into the start, without a wake", async () => {
    verdict = "Good plan.\n\n**1. Turn the switch on.** Step 4 forgets it.\nVERDICT: GO";
    const film = task(goal(), "film", { threadId: "a", ...long });
    await settle();
    expect(status(film.id)).toBe("working");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Turn the switch on");
    expect(sent[0]!.text).not.toContain("Good plan");
    expect(store.getTask(film.id)!.progress.advice).toBeNull();
    expect(wakes()).toEqual([]);
    done("a", "did it", ["x"]);
    expect(status(film.id)).toBe("done");
  });

  it("hands the points of a late go over with the next report, before done is saved", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    verdict = "Fine.\n1. Fix sdk_native_definitions.\nVERDICT: GO";
    const g = goal();
    const film = task(g, "film", { threadId: "a", ...long });
    const other = task(g, "other", { threadId: "b", ...long });
    await tick();
    now += 15 * MINUTE;
    await tick();
    finish();
    await settle();
    const messages = sent.length;
    const round = applyReport(store, "b", { state: "round", text: "one", value: 3 }, now);
    expect(round).toContain("sdk_native_definitions");
    const report = { state: "done", text: "did it", files: ["x"] } as const;
    expect(applyReport(store, "a", report, now)).toMatch(/Not saved yet.*sdk_native_definitions/s);
    expect(status(film.id)).toBe("working");
    expect(applyReport(store, "a", report, now)).toBe("Recorded.");
    expect(applyReport(store, "b", report, now)).toBe("Recorded.");
    expect(status(other.id)).toBe("done");
    expect(sent).toHaveLength(messages);
  });

  it("logs a review of work that ended or was removed meanwhile", async () => {
    let finish = () => {};
    slow = new Promise((resolve) => void (finish = resolve));
    const film = task(goal(), "film", { threadId: "a", ...long });
    await tick();
    store.updateTask(film.id, { status: "cancelled" });
    finish();
    await settle();
    expect(log).toMatchObject([{ trigger: "outdated", tokens: 60_000 }]);
  });

  it("notes a brief that changed after a late start as the manager's answer", async () => {
    verdict = "Hm.\nVERDICT: ASK OWNER";
    const g = goal();
    const film = task(g, "film", { threadId: "a", ...long });
    await settle();
    now += 15 * MINUTE;
    await tick();
    expect(status(film.id)).toBe("working");
    store.updateTask(film.id, { brief: "Cause first" });
    engine.announcePart(store.getTask(film.id)!);
    now += MINUTE;
    await tick();
    expect(log).toMatchObject([{ changed: "The manager changed the plan" }]);
  });

  it("goes on without a reviewer that fails, except to publish", async () => {
    verdict = new Error("usage limit");
    const g = goal();
    const film = task(g, "film", { threadId: "a", ...long });
    const post = task(g, "Upload the film", { threadId: "b" });
    for (let i = 0; i < 5; i++) await tick();
    expect(status(film.id)).toBe("working");
    expect(status(post.id)).toBe("waiting");
    expect(wakes()).toEqual([expect.stringMatching(/“Upload the film”.*could not be reviewed/)]);
    expect(log).toHaveLength(2);
    await Effect.runPromise(engine.answer(items(g)[0]!.id, "Checked it myself"));
    await tick();
    expect(status(post.id)).toBe("working");
  });
});

describe("looks", () => {
  const open = (g: Goal) => store.listItems(g.id).filter((i) => i.status === "open");

  it("keeps same-batch named looks together while superseding older rounds, builds, and whole-task looks", async () => {
    const g = goal();
    task(g, "film", { threadId: "a" });
    task(g, "other", { threadId: "b" });
    await tick();
    const look = (text: string, about?: string, build?: string, thread = "a") =>
      applyReport(store, thread, { state: "look", text, about, build, files: ["/x.png"] }, now);

    // Another task's look is never touched.
    look("other task look", "hero", "b1", "b");

    // Same-turn multi-shot batch stays open together; case-insensitive about replaces only its match.
    look("shot 5 v1", "Shot 5", "b1");
    now += MINUTE;
    look("shot 6 v1", "Shot 6", "b1");
    now += MINUTE;
    look("shot 5 v2", "shot 5", "b1");
    expect(open(g).map((i) => i.text)).toEqual(["other task look", "shot 6 v1", "shot 5 v2"]);

    // Whole-task look (about: null) supersedes all older looks on the same task.
    now += MINUTE;
    look("whole pass");
    expect(open(g).map((i) => i.text)).toEqual(["other task look", "whole pass"]);

    // A named look also supersedes an older whole-task look.
    now += MINUTE;
    look("body panels", "body panels", "b1");
    expect(open(g).map((i) => i.text)).toEqual(["other task look", "body panels"]);

    // A different build supersedes earlier looks on the same task even within 10 minutes.
    now += 2 * MINUTE;
    look("n8 pass", "n8 pass", "b2");
    expect(open(g).map((i) => i.text)).toEqual(["other task look", "n8 pass"]);

    // A new named look after 10 minutes supersedes earlier-round looks on the same build.
    now += 11 * MINUTE;
    look("n8 final", "n8 final", "b2");
    expect(open(g).map((i) => i.text)).toEqual(["other task look", "n8 final"]);
  });

  it("supersedes older looks on the same task when the owner answers a newer look", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    // Simulate two legacy older looks already open in the DB alongside a same-batch pair.
    const oldRound = store.addItem({
      goalId: g.id,
      taskId: film.id,
      kind: "look",
      text: "body panels",
      about: "body panels",
      createdAt: now - 20 * MINUTE,
    });
    const batchA = store.addItem({
      goalId: g.id,
      taskId: film.id,
      kind: "look",
      text: "shot 5",
      about: "Shot 5",
      createdAt: now - 2 * MINUTE,
    });
    const batchB = store.addItem({
      goalId: g.id,
      taskId: film.id,
      kind: "look",
      text: "shot 6",
      about: "Shot 6",
      createdAt: now,
    });
    await Effect.runPromise(engine.answer(batchB.id, "", true, "owner"));
    expect(store.getItem(oldRound.id)).toMatchObject({
      status: "closed",
      answer: "Superseded by answer on newer check",
    });
    // Distinct named look from the same 10-minute batch stays open for the owner.
    expect(store.getItem(batchA.id)?.status).toBe("open");
    expect(store.getItem(batchB.id)?.status).toBe("closed");
  });

  it("keeps unrelated checks and permission gates when the owner steers a running session", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    const lookItem = store.addItem({
      goalId: g.id,
      taskId: film.id,
      kind: "look",
      text: "Early lighting pass",
      createdAt: now,
    });
    const holdItem = store.addItem({
      goalId: g.id,
      taskId: film.id,
      kind: "question",
      text: "Made differently from what you agreed: Smoke motion blur: kept on.",
      parts: ["Smoke motion blur"],
      createdAt: now,
    });

    const permission = store.addItem({
      goalId: g.id,
      taskId: film.id,
      kind: "question",
      text: "May I rent a box?",
      createdAt: now,
    });
    const steer = async (text: string) => {
      says(text);
      sessions.set("a", {
        ...idle,
        idle: false,
        working: true,
        busy: "Working",
        lastOwnerMessageAt: now,
        latestRunRequestedAt: now,
      });
      await tick();
    };
    await steer("what sample count did you use?");
    await steer("remove the credits from the intro");
    expect(store.getItem(lookItem.id)?.status).toBe("open");
    expect(store.getItem(holdItem.id)?.status).toBe("open");
    expect(store.getItem(permission.id)?.status).toBe("open");
    await steer("make the early lighting pass darker");
    expect(store.getItem(lookItem.id)).toMatchObject({
      status: "closed",
      answer: expect.stringContaining("early lighting pass"),
    });
    await steer("keep smoke motion blur and render 4K");
    // The worker can still quote the feedback. A scheduler tick must not discard it.
    expect(store.getItem(holdItem.id)?.status).toBe("open");
    applyReport(store, "a", { state: "answered", about: holdItem.id, text: said.at(-1)!.text });
    expect(store.getItem(holdItem.id)?.answer).toContain("keep smoke motion blur");
    expect(store.getItem(permission.id)?.status).toBe("open");
  });

  it("holds the session and the next task until the owner answers", async () => {
    const g = goal();
    const film = task(g, "stills", { threadId: "a" });
    const render = task(g, "render", { threadId: "b", after: [film.id] });
    await tick();
    applyReport(store, "a", { state: "look", text: "the light", hold: true }, now);
    end("a");
    now += 30 * MINUTE;
    await tick();
    expect(store.getTask(film.id)).toMatchObject({
      status: "working",
      wait: "Waiting for your look",
    });
    expect(told("a")).toHaveLength(1);
    done("a");
    await tick();
    expect(store.getTask(render.id)!.wait).toBe("Waiting for your look at “stills”");
    await Effect.runPromise(engine.answer(open(g)[0]!.id, ""));
    await tick();
    expect(status(render.id)).toBe("working");
  });

  it("reopens a finished task whose held look isn't right yet, before the next one starts", async () => {
    const g = goal();
    const film = task(g, "stills", { threadId: "a" });
    const render = task(g, "render", { threadId: "b", after: [film.id] });
    await tick();
    applyReport(store, "a", { state: "look", text: "the light", hold: true }, now);
    done("a");
    await Effect.runPromise(engine.answer(open(g)[0]!.id, "Not yet. darker", false));
    await tick();
    expect([status(film.id), status(render.id)]).toEqual(["working", "waiting"]);
    expect(told("a").at(-1)).toContain("“the light”: Not yet. darker");
  });

  it("finishes no goal while the owner still has a held look to answer", async () => {
    const g = goal();
    task(g, "stills", { threadId: "a" });
    await tick();
    applyReport(store, "a", { state: "look", text: "the light", hold: true }, now);
    done("a");
    await tick();
    expect(store.getGoal(g.id)!.status).toBe("active");
    await Effect.runPromise(engine.answer(open(g)[0]!.id, "", true));
    await tick();
    expect(store.getGoal(g.id)!.status).not.toBe("active");
  });

  it("gives the manager the owner's word on a look when its session is gone", async () => {
    const g = goal();
    task(g, "film", { threadId: "a" });
    await tick();
    applyReport(store, "a", { state: "look", text: "the light" }, now);
    failSends = true;
    const id = open(g)[0]!.id;
    await expect(Effect.runPromise(engine.answer(id, "Not yet. darker"))).rejects.toThrow(
      "offline",
    );
    expect(open(g)).toHaveLength(1);
    expect(store.listWakes()).toHaveLength(0);
    sessions.delete("a");
    await Effect.runPromise(engine.answer(id, "Not yet. darker"));
    expect(open(g)).toEqual([]);
    expect(store.listWakes().map((w) => w.text)).toEqual([
      expect.stringContaining("the owner on look “the light”: Not yet. darker"),
    ]);
  });

  it("carries on after four hours, and passes an acceptance on", async () => {
    const g = goal();
    const film = task(g, "film", { threadId: "a" });
    await tick();
    applyReport(store, "a", { state: "look", text: "the light", hold: true }, now);
    end("a");
    now += 241 * MINUTE;
    await tick();
    expect(told("a").at(-1)).toContain("in 4 hours. Carry on without it");
    // The owner can still answer it.
    expect(open(g)).toHaveLength(1);
    applyReport(store, "a", { state: "look", text: "new light", hold: true }, now);
    expect(open(g)).toHaveLength(1);
    await Effect.runPromise(engine.answer(open(g)[0]!.id, ""));
    expect(told("a").at(-1)).toContain("“new light”: accepted. Carry on.");
    expect(status(film.id)).toBe("working");
  });

  describe("don't stall a session", () => {
    const look = (about: string, thread = "a") =>
      applyReport(
        store,
        thread,
        { state: "look", text: `${about} is ready`, about, hold: true },
        now,
      );
    const answer = (g: Goal, words = "", accepted = true) =>
      Effect.runPromise(engine.answer(open(g)[0]!.id, words, accepted));

    it("starts the next independent task at once, and comes back with the owner's answer", async () => {
      const g = goal();
      const a = task(g, "Film A preview", { threadId: "a" });
      const b = task(g, "Film B preview", { threadId: "a" });
      await tick();
      expect([status(a.id), status(b.id)]).toEqual(["working", "waiting"]);
      expect(look("Film A")).toContain("your next task starts");
      end("a");
      await tick();
      expect([status(a.id), status(b.id)]).toEqual(["waiting", "working"]);
      expect(store.getTask(a.id)!.wait).toBe("Waiting for your look");
      expect(told("a")).toHaveLength(2);

      // The answer doesn't break into the other film. It comes with the task.
      await answer(g, "Darker sky", false);
      await tick();
      expect(told("a")).toHaveLength(2);
      expect(store.getTask(a.id)!.wait).toBe("Next for its session");
      done("a");
      await tick();
      expect([status(a.id), status(b.id)]).toEqual(["working", "done"]);
      expect(told("a").at(-1)).toContain("don't start over");
      expect(told("a").at(-1)).toContain("“Film A is ready”: Darker sky");
      // It is told once.
      end("a");
      await minutes(5);
      expect(told("a").at(-1)).not.toContain("Darker sky");
    });

    it("goes on to work of another goal, and saves its notes first", async () => {
      const [g, h] = [goal("Rain"), goal("Snow")];
      const a = task(g, "stills", { threadId: "a" });
      const b = task(h, "sound", { threadId: "a" });
      await tick();
      look("the light");
      end("a");
      await tick();
      expect([status(a.id), status(b.id)]).toEqual(["waiting", "preparing"]);
      end("a");
      await tick();
      expect(status(b.id)).toBe("working");
    });

    it("comes back after four hours without an answer, also after a restart of the server", async () => {
      const g = goal();
      const a = task(g, "Film A preview", { threadId: "a" });
      const b = task(g, "Film B preview", { threadId: "a" });
      await tick();
      look("Film A");
      end("a");
      await tick();
      engine = makeGoalEngine(store, runtime);
      done("a");
      await tick();
      expect([status(a.id), status(b.id)]).toEqual(["waiting", "done"]);
      now += 241 * MINUTE;
      await tick();
      expect(status(a.id)).toBe("working");
      expect(told("a").at(-1)).toContain("in 4 hours. Carry on without it");
      expect(open(g)).toHaveLength(1);
      const sentSoFar = told("a").length;
      end("a");
      await tick();
      expect(told("a")).toHaveLength(sentSoFar);
    });

    it("takes the look's approval in the chat back to the task it is about", async () => {
      const g = goal();
      const a = task(g, "Film A preview", { threadId: "a" });
      task(g, "Film B preview", { threadId: "a" });
      await tick();
      look("Film A");
      end("a");
      await tick();
      const hear = async (text: string) => {
        says(text);
        sessions.set("a", { ...sessions.get("a")!, lastOwnerMessageAt: now });
        await tick();
      };
      await hear("Approved, Film B");
      expect(open(g)).toHaveLength(1);
      await hear("Approved, Film A");
      expect(open(g)).toEqual([]);
      done("a");
      await minutes(30);
      expect(status(a.id)).toBe("working");
      expect(told("a").join()).toContain("Approved, Film A");
    });

    it("still takes a bare approval in the chat", async () => {
      const g = goal();
      task(g, "stills", { threadId: "a" });
      await tick();
      look("the light");
      end("a");
      says("Approved");
      sessions.set("a", { ...sessions.get("a")!, lastOwnerMessageAt: now });
      await tick();
      expect(open(g)).toEqual([]);
    });

    it("keeps the long render of that film waiting, and not that of another film", async () => {
      const g = goal();
      const a = task(g, "Film A preview", { threadId: "a" });
      const long = task(g, "Film A 4K render", { threadId: "a" });
      const after = task(g, "Film A sound", { threadId: "a", after: [a.id] });
      const other = task(g, "Film B 4K render", { threadId: "a" });
      await tick();
      look("Film A");
      end("a");
      await tick();
      expect([a, long, after, other].map((t) => status(t.id))).toEqual([
        ...["waiting", "waiting", "waiting", "working"],
      ]);
      expect(store.getTask(long.id)!.wait).toBe("Waiting for your look at “Film A preview”");
      expect(store.getTask(after.id)!.wait).toBe("Waiting for “Film A preview”");
      done("a");
      await tick();
      expect(status(long.id)).toBe("waiting");
      await answer(g);
      await tick();
      expect(status(a.id)).toBe("working");
      done("a");
      await tick();
      expect(status(long.id)).toBe("working");
    });

    it.each([
      ["a story change", { parts: ["the rooftop ending"], change: "outcome" as const }],
      ["publishing", { ask: "owner" as const }],
      ["spending", { ask: "owner" as const }],
    ])("still stops for %s", async (what, extra) => {
      const g = goal();
      const a = task(g, "Film A preview", { threadId: "a" });
      const b = task(g, "Film B preview", { threadId: "a" });
      await tick();
      look("Film A");
      const text = `May I go on with ${what}?`;
      applyReport(store, "a", { state: "question", text, ...extra }, now);
      end("a");
      await minutes(300);
      expect([status(a.id), status(b.id)]).toEqual(["working", "waiting"]);
      expect(store.getTask(a.id)!.wait).toBe("Waiting for an answer");
      expect(told("a")).toHaveLength(1);
    });

    it("stays while a job of its own still runs", async () => {
      const g = goal();
      const a = task(g, "Film A preview", { threadId: "a", devices: ["4060"] });
      const b = task(g, "Film B preview", { threadId: "a" });
      await tick();
      look("Film A");
      devices.get("4060")!.user = "a";
      end("a");
      await tick();
      expect([status(a.id), status(b.id)]).toEqual(["working", "waiting"]);
      devices.get("4060")!.user = null;
      await tick();
      expect([status(a.id), status(b.id)]).toEqual(["waiting", "working"]);
      expect(store.getTask(a.id)!.has).toEqual([]);
    });

    it("lets a task with several films ask for the next film's batch", async () => {
      const g = goal();
      const films = task(g, "Previews of eight films", { threadId: "a", devices: [] });
      const batchGrant = { devices: ["4060"], minutes: 30, scope: "previews" } as const;
      await act({ action: "save_task", taskId: films.id, batchGrant }, "manager");
      await tick();
      const ready = (about?: string, text = "next preview") =>
        applyReport(store, "a", { state: "ready", text, about, minutes: 20 }, now);
      look("Film A");
      expect(() => ready("Film A 4K render")).toThrow(/for the same thing/);
      expect(() => ready()).toThrow(/say in about which film/);
      look("the wet road");
      expect(() => ready()).toThrow(/say in about which film/);
      look("Film A");
      expect(store.getTask(films.id)!.devices).toEqual([]);
      expect(ready("Film B")).toContain("Queued");
      end("a");
      await tick();
      expect(store.getTask(films.id)).toMatchObject({ status: "working", has: ["4060"] });
      expect(told("a").at(-1)).toContain("4060");
      // Its device isn't idle for want of an answer, so no notice offers it to others.
      const drop = () =>
        store.updateTask(films.id, { devices: [], has: [], told: [], dropped: ["4060"] });
      drop();
      expect(ready(undefined, "Film C preview")).toContain("Queued");
      drop();
      applyReport(store, "a", { state: "question", text: "Which ending?", ask: "owner" }, now);
      expect(() => ready("Film D")).toThrow(/is unanswered/);
    });
  });

  it.each([
    ["Film 65", "Film 66 preview", false],
    ["Film 65", "film 65 4K render", true],
    ["Films 65-67", "Film 66", true],
    ["Films 65 and 67", "Film 66", false],
    ["Film 65, scene 3", "Film 65, scene 4", false],
    ["Film 65", "the wet road", null],
    ["Scene 3", "Film 66 scene 3", null],
    ["Film A", "Film B", false],
    ["wet road", "Film 66 preview", false],
    ["body panels", "wheel optics", false],
    ["body panels", "body panels at 4K", true],
  ])("a look at “%s” and work on “%s”: %s", (about, words, same) => {
    expect(goalRules.sameSubject({ about, text: "It is ready" }, words)).toBe(same);
  });
});

describe("facts and waits", () => {
  it("gives the next task the files and build of the one before it", async () => {
    const g = goal();
    const fix = task(g, "fix", { threadId: "a" });
    task(g, "ship", { threadId: "b", after: [fix.id] });
    await tick();
    const files = ["/a.png", "/b.md"];
    applyReport(
      store,
      "a",
      { state: "done", text: "fixed", files, build: "f416bf3 in Blender" },
      now,
    );
    end("a");
    await tick();
    expect(sent.at(-1)!.text).toContain(
      "- fix: fixed\n  Build: f416bf3 in Blender\n  Files: /a.png, /b.md",
    );
  });

  it("continues a session when its submitted jobs end, also after a restart", async () => {
    store.addJobWait("c", ["one"]);
    store.addJobWait("c", ["two"]);
    liveJobs = new Set(["one", "two"]);
    await tick();
    liveJobs.delete("one");
    engine = makeGoalEngine(store, runtime);
    await tick();
    expect(sent).toEqual([]);
    liveJobs.delete("two");
    sessions.set("c", { ...idle, idle: false, busy: "Session is frozen", frozen: true });
    await tick();
    expect(sent).toEqual([]);
    sessions.set("c", idle);
    await tick();
    await tick();
    expect(sent.map((s) => s.text)).toEqual([
      "[Jobs] What you waited for has ended:\n- one: done\n- two: done",
    ]);
  });

  it("keeps a stable delivery key after a lost acknowledgement and duplicate registration", async () => {
    store.addJobWait("c", ["one"]);
    const keys = new Set<string>();
    const replay = () =>
      makeGoalEngine(store, {
        ...runtime,
        send: (input) => {
          if (keys.has(input.key)) return Effect.succeed("accepted");
          keys.add(input.key);
          failSends = true;
          return runtime.send(input);
        },
      });
    await Effect.runPromise(replay().tick);
    expect(store.jobWaitsOf("c")).toEqual(["one"]);
    failSends = false;
    store.addJobWait("c", ["one"]);
    await Effect.runPromise(replay().tick);
    expect(keys.size).toBe(1);
    expect(store.jobWaitsOf("c")).toEqual([]);
  });

  it("sends a failed job once after a goal resumes", async () => {
    const g = goal();
    task(g, "wait", { threadId: "c", startedAt: now, status: "working" });
    store.addJobWait("c", ["one"]);
    const ready = makeGoalEngine(store, {
      ...runtime,
      jobsEnded: () => ["one: failed with exit code 143"],
    });
    store.updateGoal(g.id, { status: "paused" });
    await Effect.runPromise(ready.tick);
    expect(store.jobWaitsOf("c")).toEqual(["one"]);
    store.updateGoal(g.id, { status: "active" });
    await Effect.runPromise(ready.tick);
    await Effect.runPromise(ready.tick);
    expect(sent.filter((s) => s.text.includes("exit code 143"))).toHaveLength(1);
    expect(store.jobWaitsOf("c")).toEqual([]);
  });

  it("does not deliver a wait cleared while the session was being checked", async () => {
    store.addJobWait("c", ["one"]);
    const changed = makeGoalEngine(store, {
      ...runtime,
      session: (id) =>
        Effect.tap(runtime.session(id), () => Effect.sync(() => store.dropJobWaits(id))),
    });
    await Effect.runPromise(changed.tick);
    expect(sent).toEqual([]);
  });

  it("keeps a wait for a job that was added while the message went out", async () => {
    store.addJobWait("c", ["one"]);
    const send = runtime.send;
    const adding = makeGoalEngine(store, {
      ...runtime,
      send: (input) =>
        Effect.tap(send(input), () => Effect.sync(() => store.addJobWait("c", ["two"]))),
    });
    liveJobs = new Set(["two"]);
    await Effect.runPromise(adding.tick);
    expect(store.jobWaitsOf("c")).toEqual(["two"]);
  });

  it("wakes the manager once about a long queue behind one session", async () => {
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    const film = task(goal("Film"), "film", { threadId: "a", devices: ["3090"] });
    await tick();
    devices.get("3090")!.user = "a";
    task(goal("Two"), "two", { threadId: "b", devices: ["3090"] });
    const wakes = () => store.listWakes().map((w) => w.text);
    const wait = async (minutes: number) => {
      for (let i = 0; i < minutes; i++) {
        now += MINUTE;
        await tick();
      }
    };
    await wait(250);
    expect(wakes()).toEqual([]);
    task(goal("Three"), "three", { threadId: "c", devices: ["3090"] });
    await wait(239);
    expect(wakes()).toEqual([]);
    await wait(5);
    expect(wakes()).toEqual([expect.stringContaining(`the 3090 of “film” (${film.id})`)]);
    engine = makeGoalEngine(store, runtime);
    await wait(300);
    expect(wakes()).toHaveLength(1);
  });
});

/**
 * 25 December 2026: a job of 5 minutes began at 16:45:02, printed its last line at 16:47:19 and held
 * the 3090 at 0% until 17:36, while a release check and another goal's task waited.
 */
describe("jobs that hang", () => {
  const SECOND = 1000;
  const TICK = 10 * SECOND;
  const sleeping = { ...idle, idle: false, background: true, busy: "Waiting for “film frames”" };
  let began: number;
  let quiet: number;
  let hung: DeviceJob;
  const on = (patch: Partial<Device>, device = "3090") =>
    devices.set(device, { ...devices.get(device)!, ...patch });
  const start = (patch: Partial<DeviceJob> = {}, device = "3090") => {
    began = now;
    quiet = began + 137 * SECOND;
    hung = {
      lease: "2311747-31594839-1798235102.28",
      id: "5a7d433ad297b740",
      label: "film frames",
      session: "fumaris unreal",
      startedAt: began,
      estimate: 5 * MINUTE,
      output: () => ({ at: quiet, line: "PASS film, 1 frame", log: "/jobs/5a7d/output.log" }),
      ...patch,
    };
    on({ user: "c", job: hung }, device);
  };
  /** Runs the board every 10 seconds, with the card as `read` says, until someone is told. */
  const minutesUntil = async (
    told: () => boolean,
    limit = 50,
    read: (at: number) => Partial<Device> = (at) => ({
      use: { at, percent: at < quiet ? 97 : 0 },
    }),
    device = "3090",
  ) => {
    for (const end = now + limit * MINUTE; now < end; now += TICK) {
      on(read(now), device);
      await tick();
      if (told()) return (now - quiet) / MINUTE;
    }
    return null;
  };
  const toC = () => sent.filter((s) => s.threadId === "c" && s.text.includes("may hang"));
  const toManager = () =>
    sent.filter((s) => s.threadId === "manager" && s.text.includes("a job may hang"));

  beforeEach(() => {
    sessions.set("c", sleeping);
  });

  it("tells its session within 12 minutes when a job waits in the queue", async () => {
    start();
    on({ queue: ["c"] });
    const took = await minutesUntil(() => toC().length > 0);
    expect(took).toBeLessThanOrEqual(12);
    const { text } = toC()[0]!;
    expect(text).toContain("“film frames” (5a7d433ad297b740) on the 3090 has run 13 min of an");
    expect(text).toContain("PASS film, 1 frame. Log: /jobs/5a7d/output.log");
    expect(text).toContain("Waiting for that card: 1 queued job.");
    expect(text).toContain("kill 2311747");
  });

  it("tells it when a board task lacks the card", async () => {
    // The card belongs to nobody that asks for it: the job's own session has it.
    const mine = task(goal("Unreal"), "film", { threadId: "c", devices: ["3090"] });
    store.updateTask(mine.id, { status: "working", startedAt: now, has: ["3090"], told: ["3090"] });
    task(goal("Release"), "release check", { threadId: "a", devices: ["3090"] });
    start();
    const took = await minutesUntil(() => toC().length > 0);
    expect(took).toBeLessThanOrEqual(12);
    expect(toC()[0]!.text).toContain("Waiting for that card: “release check”.");
  });

  it("tells it when the card's own task waits outside every list for a sharer's job", async () => {
    const film = task(goal("Incursion"), "Incursion film", { threadId: "a", devices: ["3090"] });
    store.updateTask(film.id, { status: "working", startedAt: now, has: ["3090"], told: ["3090"] });
    const guest = task(goal("Unreal"), "frames", {
      threadId: "c",
      devices: ["3090"],
      shared: true,
    });
    store.updateTask(guest.id, { status: "working", startedAt: now, told: ["shared 3090"] });
    start();
    const took = await minutesUntil(() => toC().length > 0);
    expect(took).toBeLessThanOrEqual(12);
    expect(toC()[0]!.text).toContain("Waiting for that card: “Incursion film”.");
  });

  it("tells the manager instead when the session's own turn waits for the job", async () => {
    start({ id: null, output: () => null });
    sessions.set("c", { ...idle, idle: false, working: true, busy: "Working" });
    on({ queue: ["b"] });
    const took = await minutesUntil(() => toManager().length > 0);
    expect(took).toBeLessThanOrEqual(12);
    expect(toC()).toEqual([]);
    expect(toManager()[0]!.text).toContain("Its session fumaris unreal can't be woken now");
    expect(await minutesUntil(() => toManager().length > 1)).toBeNull();
  });

  it("wakes the manager when the session hasn't settled it ten minutes later", async () => {
    start();
    on({ queue: ["b"] });
    await minutesUntil(() => toC().length > 0);
    const asked = now;
    await minutesUntil(() => toManager().length > 0);
    expect((now - asked) / MINUTE).toBeGreaterThanOrEqual(10);
    expect((now - asked) / MINUTE).toBeLessThanOrEqual(12);
    expect(toManager()[0]!.text).toContain("hasn't settled it");
    end("manager");
    await minutesUntil(() => false);
    expect([toC().length, toManager().length]).toEqual([1, 1]);
    expect(stopped).toEqual([]);
  });

  it("asks nothing more once the session looked and let the job run", async () => {
    start();
    on({ queue: ["b"] });
    await minutesUntil(() => toC().length > 0);
    end("c");
    expect(await minutesUntil(() => toManager().length > 0)).toBeNull();
    expect(toC()).toHaveLength(1);
    expect(hungRows(store)[0]).toMatchObject({ left: expect.any(Number), managerTold: null });
  });

  it("notes a false alarm, and takes back what nobody read yet", async () => {
    start({ id: null });
    sessions.set("c", { ...idle, idle: false, working: true, busy: "Working" });
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    on({ queue: ["b"] });
    await minutesUntil(() => store.listWakes().length > 0);
    now += TICK;
    on({ use: { at: now, percent: 80 } });
    await tick();
    expect(store.listWakes()).toEqual([]);
    now += TICK;
    on({ user: null, job: null });
    await tick();
    expect(hungRows(store)[0]).toMatchObject({
      usedAgain: expect.any(Number),
      ended: expect.any(Number),
    });
  });

  it("takes the message back when the job ends before the session reads it", async () => {
    start();
    on({ queue: ["b"] });
    await minutesUntil(() => toC().length > 0);
    on({ user: "b", job: { ...hung, lease: "9-9-9" } });
    await tick();
    expect(revised).toContainEqual([`hung-job:${hung.lease}`, null]);
  });

  it("tells once, also across a restart of the server", async () => {
    start();
    on({ queue: ["b"] });
    await minutesUntil(() => toC().length > 0);
    end("c");
    engine = makeGoalEngine(store, runtime);
    await minutesUntil(() => false);
    expect(toC()).toHaveLength(1);
  });

  it("says nothing while nobody wants the card, it works, or nobody can read it", async () => {
    const quietly = async (read?: (at: number) => Partial<Device>) => {
      engine = makeGoalEngine(store, runtime);
      start({ lease: `1-1-${now}` });
      return await minutesUntil(() => toC().length + toManager().length > 0, 50, read);
    };
    expect(await quietly()).toBeNull();
    on({ queue: ["b"] });
    // One look at a working card in ten minutes is enough.
    expect(
      await quietly((at) => ({
        use: { at, percent: (at - began) % (9 * MINUTE) < TICK ? 60 : 0 },
      })),
    ).toBeNull();
    expect(await quietly(() => ({ use: null }))).toBeNull();
    // The same old reading again and again is no new look.
    expect(await quietly(() => ({ use: { at: quiet, percent: 0 } }))).toBeNull();
    // An unread stretch may have been work.
    expect(
      await quietly((at) => ({
        use: (at - began) % (9 * MINUTE) < 4 * MINUTE ? null : { at, percent: 0 },
      })),
    ).toBeNull();
    start({ lease: "2-2-2", estimate: null });
    expect(await minutesUntil(() => toC().length > 0)).toBeNull();
  });

  it("waits for half an hour at most after a long estimate", async () => {
    start({ estimate: 120 * MINUTE });
    on({ queue: ["b"] });
    await minutesUntil(() => toC().length > 0, 200);
    expect((now - began) / MINUTE).toBeGreaterThan(150);
    expect((now - began) / MINUTE).toBeLessThan(151);
  });

  it("tells it from the render PC's readings, a minute apart once the job is late", async () => {
    start({}, "3080");
    on({ queue: ["b"] }, "3080");
    let at = began - MINUTE;
    const took = await minutesUntil(
      () => toC().length > 0,
      50,
      (time) => {
        if (time - at >= (time > began + 5 * MINUTE ? MINUTE : 5 * MINUTE)) at = time;
        return { use: { at, percent: at < quiet ? 97 : 0 } };
      },
      "3080",
    );
    expect(took).toBeLessThanOrEqual(20);
  });
});

describe("dispatch contradictions", () => {
  it("does not reserve the laptop or wake its task until the RAM floor is met", async () => {
    const g = goal();
    const t = task(g, "Arc verification", { threadId: "a", devices: ["laptop"] });
    await act({ action: "save_task", taskId: t.id, minFreeGiB: 9.2 }, "manager");
    await tick();
    expect(store.getTask(t.id)!.wait).toContain("fresh reading");
    computers.set("laptop", { at: now - 10 * MINUTE, memory: 0.8, freeGiB: 12, disk: 0.4 });
    await tick();
    expect(store.getTask(t.id)!.has).toEqual([]);
    computers.set("laptop", { at: now, memory: 0.51, freeGiB: 8.13, disk: 0.4 });
    await tick();
    expect(told("a")).toHaveLength(0);
    computers.set("laptop", { at: now, memory: 0.65, freeGiB: 9.21, disk: 0.4 });
    await tick();
    expect(store.getTask(t.id)!.has).toEqual(["laptop"]);
  });
  it("identifies portable work and stale task status without taking a lock", () => {
    const g = goal();
    const t = task(g, "preview", {
      threadId: "a",
      devices: ["4060"],
      brief: "Prefer the paid Colab L4 for portable batches.",
    });
    const u = task(g, "maintenance", { threadId: "b", devices: [], brief: "Do not use Colab." });
    store.updateTask(u.id, { status: "stuck" });
    devices.get("mac")!.user = "b";
    const list = () => dispatchNotices([store.view(g)], { devices, computers }, now);
    expect(list().map((n) => n.key)).toEqual([`outside:${u.id}:0`, `portable:${t.id}`]);
    expect(store.getTask(t.id)!.has).toEqual([]);
    devices.get("colab")!.held = true;
    expect(list()).toHaveLength(1);
    store.updateTask(u.id, { held: "manual" });
    expect(list()).toEqual([]);
  });
});

describe("approved follow-up batches", () => {
  const policy = {
    devices: ["4060", "colab"],
    minutes: 5,
    scope: "RainFlow optics",
    portable: { runner: "optics.ipynb", inputs: "stripped mesh", output: "proof/" },
  };
  it("surfaces an expired portable route without renewing it or retrying blocked access", async () => {
    const g = goal();
    const t = task(g, "preview", {
      threadId: "a",
      devices: [],
      brief: "Prefer the paid Colab L4 for this preview.",
    });
    const list = () => dispatchNotices([store.view(g)], { devices, computers }, now);
    const first = list()[0]!.key;
    await act({ action: "save_task", taskId: t.id, batchGrant: policy }, "manager");
    expect(list()).toEqual([]);
    const batch = store.getTask(t.id)!.progress.batch!;
    expect(batch.until).toBeUndefined();
    now += 100 * 60 * MINUTE;
    expect(list()).toEqual([]);
    // A grant saved before they lasted as long as the task keeps the end it had.
    store.setProgress(t.id, { batch: { ...batch, until: now } });
    expect(list()).toHaveLength(1);
    expect(list()[0]!.key).not.toBe(first);
    expect(store.getTask(t.id)!.has).toEqual([]);
    store.setProgress(t.id, { batch: { ...batch, until: now, unavailable: "sign in" } });
    expect(list()).toEqual([]);
  });
  async function localBatch() {
    const t = task(goal("Product"), "build", { threadId: "a", devices: [] });
    const hosts = ["mac", "3080", "5060", "7600", "laptop"] as const;
    await act(
      {
        action: "save_task",
        taskId: t.id,
        batchGrant: { devices: hosts, minutes: 5, scope: "builds" },
      },
      "manager",
    );
    await tick();
    applyReport(
      store,
      "a",
      { state: "ready", devices: [...hosts], text: "builds", minutes: 3 },
      now,
    );
    await tick();
    return t.id;
  }

  it("grants independent batch hosts together and keeps a partial return across restart", async () => {
    devices.get("laptop")!.held = true;
    const id = await localBatch();
    const initial = store.getTask(id)!;
    expect(initial.has).toEqual(["mac", "3080", "5060", "7600"]);
    expect(initial.told).toEqual(initial.has);
    // Same board write for job completion and gpu drop. Don't reacquire the returned host.
    const has = initial.has.slice(1);
    store.updateTask(id, { devices: [...has, "laptop"], has, told: has, dropped: initial.devices });
    devices.get("laptop")!.held = false;
    engine = makeGoalEngine(store, runtime);
    await tick();
    expect(store.getTask(id)!.has).toEqual([...has, "laptop"]);
    devices.get("3080")!.user = "a";
    await minutes(4);
    expect(store.getTask(id)!.has).toEqual(["3080"]);
    devices.get("3080")!.user = null;
    await tick();
    expect(store.getTask(id)!.has).toEqual([]);
  });

  it("yields only idle batch extras to a higher ranked task", async () => {
    const urgent = goal("Urgent");
    const id = await localBatch();
    devices.get("5060")!.user = "a";
    const rush = task(urgent, "rush", { threadId: "b", devices: ["5060", "3080"] });
    await tick();
    expect(store.getTask(rush.id)!.has).toEqual(["3080"]);
    expect(store.getTask(id)!.has).toEqual(["mac", "5060", "7600", "laptop"]);
  });
  async function configure() {
    const g = goal();
    const t = task(g, "preview", { threadId: "a", devices: [] });
    await act({ action: "save_task", taskId: t.id, batchGrant: policy }, "manager");
    await tick();
    return t.id;
  }
  const ready = (minutes = 3) =>
    applyReport(store, "a", { state: "ready", text: "optics", minutes }, now);
  it("offers a prepared portable batch one L4, then only approved local fallback after release", async () => {
    const id = await configure();
    expect(told("a").join(" ")).toContain("optics.ipynb");
    expect(ready()).toContain("Queued");
    await tick();
    expect(store.getTask(id)!.has).toEqual(["colab"]);
    expect(() => ready()).toThrow();
    const failed = () =>
      applyReport(store, "a", { state: "unavailable", text: "Signed out before allocation" }, now);
    expect(failed).toThrow();
    store.updateTask(id, { devices: [], has: [], told: [], dropped: ["4060", "colab"] });
    expect(failed()).toContain("4060");
    await tick();
    expect(store.getTask(id)!.has).toEqual(["4060"]);
    expect(store.getTask(id)!.progress.batch?.unavailable).toContain("Signed out");
  });
  it("says exactly why it refuses, and takes the next batch right after a drop", async () => {
    const id = await configure();
    const other = () =>
      applyReport(store, "a", { state: "ready", text: "x", minutes: 1, devices: ["3090"] }, now);
    expect(other).toThrow(
      /3090 is not in your grant\. It covers RainFlow optics, on the 4060 or Colab/,
    );
    ready();
    expect(() => ready()).toThrow(/already wait for the 4060 or Colab for “optics”/);
    await tick();
    expect(() => ready()).toThrow(/still have the Colab for “optics”.*gpu drop colab/);
    // What `gpu drop` does.
    store.updateTask(id, { devices: [], has: [], told: [], dropped: ["colab", "4060"] });
    expect(ready()).toContain("Queued");
    await tick();
    expect(store.getTask(id)!.has).toEqual(["colab"]);
    const grant = { ...policy, scope: "caustics" };
    const change = { action: "save_task", taskId: id, batchGrant: grant } as const;
    await expect(act(change, "manager")).rejects.toThrow(/“optics” still has the Colab/);
    await act({ ...change, devices: [] }, "manager");
    expect(store.getTask(id)!.progress.batch).toMatchObject({ scope: "caustics" });
    expect(ready()).toContain("Queued");
  });
  it("doesn't take Colab back by the clock while its notebook may still run", async () => {
    const id = await configure();
    ready();
    await tick();
    devices.set("colab", { ...devices.get("colab")!, notebook: "active" });
    await minutes(10);
    expect(store.getTask(id)!.has).toEqual(["colab"]);
    devices.set("colab", { ...devices.get("colab")!, notebook: "closed" });
    await tick();
    expect(store.getTask(id)!.has).toEqual([]);
  });
  it("respects holds, earlier grants, limits and expiration", async () => {
    const id = await configure();
    expect(() => ready(6)).toThrow();
    expect(() =>
      applyReport(
        store,
        "a",
        { state: "ready", text: "unexpected", minutes: 1, devices: ["3090"] },
        now,
      ),
    ).toThrow();
    devices.get("colab")!.held = true;
    ready();
    await tick();
    expect(store.getTask(id)!.has).toEqual(["4060"]);
    devices.get("4060")!.user = "a";
    await minutes(6);
    expect(store.getTask(id)!.has).toEqual(["4060"]);
    devices.get("4060")!.user = null;
    await tick();
    expect(store.getTask(id)!.has).toEqual([]);
    expect(store.getTask(id)!.devices).toEqual([]);
    // The next day it still counts, unless it was saved with an end.
    now += 26 * 60 * MINUTE;
    const { batch } = store.getTask(id)!.progress;
    store.setProgress(id, { batch: { ...batch!, until: now, validMinutes: 60 } });
    expect(() => ready()).toThrow();
    store.setProgress(id, { batch: batch! });
    expect(ready()).toContain("Queued");
    await tick();
    expect(store.getTask(id)!.has).toEqual(["4060"]);
  });
  it("retries a stuck Mac task with its standing grant and no static assignment", async () => {
    const t = task(goal(), "Cars", { threadId: "a", devices: [] });
    const batchGrant = { devices: ["mac"], minutes: 25, scope: "inspect cars" } as const;
    await act({ action: "save_task", taskId: t.id, batchGrant }, "manager");
    await tick();
    ready(8);
    await tick();
    expect(store.getTask(t.id)!.has).toEqual(["mac"]);
    store.updateTask(t.id, { status: "stuck", wait: "send failed" });
    await act({ action: "redo", taskId: t.id, text: "Retry inspection" }, "manager");
    expect(store.getTask(t.id)).toMatchObject({
      devices: [],
      has: [],
      told: [],
      progress: { batch: { ...batchGrant, request: null } },
    });
    end("a");
    await tick();
    expect(store.getTask(t.id)!.has).toEqual([]);
    expect(() => ready(26)).toThrow();
    expect(ready(8)).toContain("Queued");
    await tick();
    expect(store.getTask(t.id)!.has).toEqual(["mac"]);
  });
  it("ends on completion or pause and cannot be revived by redoing finished work", async () => {
    const id = await configure();
    const grant = () => store.getTask(id)!.progress.batch;
    const renew = () => act({ action: "save_task", taskId: id, batchGrant: policy }, "manager");
    ready();
    await act({ action: "pause", taskId: id });
    expect(store.getTask(id)).toMatchObject({ devices: [], has: [] });
    expect(grant()).toBeNull();
    await act({ action: "resume", taskId: id });
    end("a");
    await tick();
    expect(() => ready()).toThrow(/grant/);
    await renew();
    await act({ action: "pause", goalId: store.getTask(id)!.goalId });
    expect(grant()).toBeNull();
    await act({ action: "resume", goalId: store.getTask(id)!.goalId });
    end("a");
    await tick();
    await renew();
    ready();
    applyReport(store, "a", { state: "done", text: "made" });
    expect(() => ready()).toThrow();
    await act({ action: "redo", taskId: id, text: "again" });
    expect(store.getTask(id)).toMatchObject({ devices: [], has: [] });
    expect(grant()).toBeNull();
  });
  it("isn't blocked by an open question of another goal", async () => {
    const id = await configure();
    const other = task(goal("Other"), "film", { threadId: "b", devices: [] });
    await tick();
    report(store, "b", { state: "question", text: "Day or night?", parts: ["Film"] }, now);
    report(store, "b", { state: "question", text: "Which cut?", ask: "manager" }, now);
    expect(store.listItems(other.goalId).filter((i) => i.status === "open")).toHaveLength(2);
    expect(ready()).toContain("Queued");
    await tick();
    expect(store.getTask(id)!.has).toEqual(["colab"]);
  });
  it("does not infer upload authority, accept holds or reuse revoked grants", async () => {
    const id = await configure();
    await expect(
      act(
        { action: "save_task", taskId: id, batchGrant: { ...policy, portable: undefined } },
        "manager",
      ),
    ).rejects.toThrow(/portable/);
    await act({ action: "pause", taskId: id });
    expect(() => ready()).toThrow();
    await act({ action: "resume", taskId: id });
    await tick();
    await act({ action: "save_task", taskId: id, batchGrant: null }, "manager");
    expect(() => ready()).toThrow();
  });
  it("keeps a rejected or unrelated measurement in evidence and out of the ranking", async () => {
    const g = goal();
    const t = task(g, "check load", { threadId: "a", judge: { measure: "time", lower: true } });
    await tick();
    applyReport(store, "a", { state: "round", text: "control", value: 1.714 });
    applyReport(store, "a", { state: "round", text: "water", measure: "volume", value: 1e-16 });
    applyReport(store, "a", {
      state: "round",
      text: "lost coverage",
      diagnostic: true,
      value: 0.1,
    });
    expect(store.getTask(t.id)!.progress.rounds.map((r) => r.value)).toEqual([1.714, null, null]);
    expect(store.getTask(t.id)!.progress.rounds[2]?.diagnostic).toBe(0.1);
    await act(
      { action: "save_task", taskId: t.id, judge: { measure: "coverage", lower: false } },
      "manager",
    );
    expect(store.getTask(t.id)!.progress.scoreFrom).toBe(3);
    expect(store.getTask(t.id)!.progress.rounds.length).toBe(3);
  });
});

describe("a qualification that blocks the release", () => {
  const wakes = () => store.listWakes().map((w) => w.text);
  const setup = async (check = false) => {
    const g = goal("Launch", check);
    const qa = task(g, "test the candidate", { threadId: "a" });
    await act({ action: "save_task", taskId: qa.id, qualification: true }, "manager");
    await tick();
    return { g, qa, item: g.doneWhen[0]!.id };
  };
  const failed = (item: string, more: Partial<GoalReport> = {}): GoalReport => ({
    ...{ state: "done", text: "The suite ran. Three tests fail.", releaseBlocked: true },
    evidence: [{ item, text: "3 of 231 fail", proof: "suite.log", met: false }],
    leftovers: ["Repair the three tests"],
    deviations: [{ part: "tests pass", text: "three fail", kind: "unmet" }],
    ...more,
  });
  const send = (input: GoalReport) => applyReport(store, "a", input, now);

  it("closes in one report, keeps the requirement unmet and tracks the blockers", async () => {
    const { g, qa, item } = await setup();
    expect(told("a").join()).toContain("releaseBlocked: true");
    expect(send(failed(item))).toContain("The release stays blocked");
    expect(wakes()).toEqual([expect.stringContaining("needs no answer")]);
    expect(status(qa.id)).toBe("done");
    expect(store.getGoal(g.id)!.doneWhen[0]!.met).toBe(false);
    const items = store.listItems(g.id);
    expect(items.filter((i) => i.kind === "leftover")).toMatchObject([
      { text: "Repair the three tests", status: "open" },
    ]);
    expect(items.filter((i) => i.kind === "question")).toEqual([]);
    end("a");
    await tick();
    expect(store.getGoal(g.id)!.status).toBe("active");
    // One message to the manager was enough, until the repair is in too.
    const about = () => sent.filter((m) => m.threadId === "manager").map((m) => m.text);
    await minutes(5);
    expect(about().join()).not.toContain("nothing can start");
    task(g, "repair", { threadId: "c" });
    await tick();
    done("c");
    end("c");
    await minutes(5);
    expect([...about(), ...wakes()].join()).toContain("nothing can start");
    expect(store.getTask(qa.id)!.summary).toContain("Still missing, tests pass: three fail");
  });

  it("refuses anything less than a finished suite with proof and tracked blockers", async () => {
    const { g, qa, item } = await setup();
    const no = (more: Partial<GoalReport>, why: RegExp) =>
      expect(() => send(failed(item, more))).toThrow(why);
    no({ evidence: [] }, /which requirement failed/);
    no({ evidence: [{ item, text: "3 fail", met: false }] }, /needs proof/);
    no({ leftovers: [" "] }, /in leftovers/);
    no({ deviations: [{ part: "tests", text: "skip them", kind: "proposed" }] }, /no change/);
    no({ deviations: [{ part: "tests", text: "three fail" }] }, /no change/);
    no({ version: 99 }, /version/);
    store.setProgress(qa.id, { qualification: false });
    no({}, /manager marked/);
    expect(status(qa.id)).toBe("working");
    expect(store.listItems(g.id)).toEqual([]);
  });

  it("still goes to the manager without the flag, and to the owner where a gate is set", async () => {
    const { qa, item } = await setup();
    store.updateTask(qa.id, { ownerGate: true });
    expect(send(failed(item, { releaseBlocked: false }))).toContain("Not done yet");
    expect(status(qa.id)).toBe("working");
    send(failed(item));
    expect(status(qa.id)).toBe("gate");
  });

  it("keeps a release from starting until a later run passes", async () => {
    const { g, qa, item } = await setup();
    const ship = task(g, "Publish the update", { threadId: "b" });
    const repair = task(goal("Repair"), "repair", { threadId: "c", after: [qa.id] });
    const also = task(goal("Site"), "Post it to the site", { threadId: "b", after: [repair.id] });
    store.updateTask(ship.id, { after: [qa.id] });
    send(failed(item));
    end("a");
    await tick();
    expect(status(repair.id)).toBe("working");
    done("c");
    // Its own goal isn't what blocks it here.
    store.updateGoal(store.getTask(repair.id)!.goalId, { status: "done" });
    await tick();
    for (const { id } of [ship, also]) {
      expect(status(id)).toBe("waiting");
      expect(store.getTask(id)!.wait).toContain(`“Launch” to pass its qualification: ${item}`);
    }
    await act({ action: "redo", taskId: qa.id, text: "Test the repaired build" });
    await tick();
    expect(status(ship.id)).toBe("waiting");
    const evidence = [{ item, text: "231 of 231", proof: "suite2.log", met: true }];
    send({ state: "done", text: "All pass", evidence });
    end("a");
    await tick();
    expect(status(ship.id)).toBe("working");
  });

  it("starts no check that could only fail again, and one after a pass", async () => {
    const { g, qa, item } = await setup(true);
    const checks = () => store.listTasks(g.id).filter((t) => t.kind === "check");
    store.updateGoal(g.id, { doneWhen: [{ ...g.doneWhen[0]!, met: true, metBy: "p-1" }] });
    send(failed(item));
    end("a");
    await tick();
    expect(store.getGoal(g.id)!.doneWhen[0]!.met).toBe(false);
    expect(checks()).toEqual([]);
    expect(status(qa.id)).toBe("done");
    await act({ action: "redo", taskId: qa.id, text: "again" });
    await tick();
    const evidence = [{ item, text: "all pass", proof: "suite2.log", met: true }];
    send({ state: "done", text: "All pass", evidence });
    end("a");
    await tick();
    expect(checks()).toHaveLength(1);
  });

  it("can't be a release or a check", async () => {
    const g = goal();
    const ship = task(g, "Publish the update", { threadId: "a" });
    const mark = { action: "save_task", taskId: ship.id, qualification: true } as const;
    await expect(act(mark, "manager")).rejects.toThrow(/tests a release/);
  });
});

describe("Blender project handoff", () => {
  const cleanup = {
    removed: "No safe deletions, 0 bytes",
    kept: "Packed scene, earlier owner versions, sources, credits and review set",
    verified: "Reopened final.blend and checked dependencies. No bake required.",
  };
  it("requires a fresh receipt before review and keeps review read-only", async () => {
    const g = goal("Car", true);
    const w = task(g, "finish the car", { threadId: "a" });
    await act({ action: "save_task", taskId: w.id, projectCleanup: true }, "manager");
    await tick();
    expect(sent.at(-1)!.text).toContain("blender-projects/cleanup.md");
    const report = {
      state: "done" as const,
      text: "delivered",
      files: ["/project/"],
      leftovers: ["follow-up"],
    };
    expect(() => applyReport(store, "a", report)).toThrow(/cleanup/);
    expect(() =>
      applyReport(store, "a", { ...report, cleanup: { ...cleanup, verified: " " } }),
    ).toThrow(/cleanup/);
    expect(status(w.id)).toBe("working");
    expect(store.listItems(g.id).filter((i) => i.kind === "leftover")).toHaveLength(0);
    applyReport(store, "a", { ...report, cleanup, leftovers: [] });
    expect(applyReport(store, "a", report)).toContain("Already recorded");
    end("a");
    await tick();
    const review = sent.at(-1)!;
    expect(review.text).toContain(cleanup.verified);
    expect(review.text).toContain("Verify retained files");
    await expect(
      act(
        {
          action: "save_task",
          taskId: store.taskForThread(review.threadId)!.id,
          projectCleanup: true,
        },
        "manager",
      ),
    ).rejects.toThrow(/read-only/);
    expect(() =>
      applyReport(store, review.threadId, { state: "pass", text: "ok", leftovers: [], cleanup }),
    ).toThrow(/Only production/);
    expect(review.text).toContain("Change nothing");
    applyReport(store, review.threadId, { state: "fail", text: "broken link" });
    end(review.threadId);
    await tick();
    expect(() => applyReport(store, "a", report)).toThrow(/cleanup/);
  });
  it("catches a final .blend without tagging, leaving intermediate files and unrelated work alone", async () => {
    const g = goal();
    const w = task(g, "draft", { threadId: "a" });
    task(g, "final", { threadId: "b", after: [w.id] });
    await tick();
    done("a", "draft", ["/test.blend"]);
    await tick();
    expect(() => done("b", "final", ["/project/final.BLEND"])).toThrow(/cleanup/);
    applyReport(store, "b", {
      state: "done",
      text: "final",
      files: ["/project/final.BLEND"],
      cleanup,
    });
    expect(store.listTasks(g.id).at(-1)!.summary).toContain(cleanup.removed);
  });
  it("respects an explicit non-delivery assignment", async () => {
    const g = goal();
    const w = task(g, "Inspect only", { threadId: "a" });
    await act({ action: "save_task", taskId: w.id, projectCleanup: false }, "manager");
    await tick();
    done("a", "read only", ["/source.blend"]);
    expect(status(w.id)).toBe("done");
  });
});

describe("owner outcomes", () => {
  it("requests missing outcomes once, without accepting the goal or repeating the original request", async () => {
    const g = goal("Report");
    store.updateGoal(g.id, { status: "review", summary: g.result });
    await tick();
    await minutes(3);
    expect(store.view(store.getGoal(g.id)!).managerReview).toBe(true);
    expect(told("manager").filter((t) => t.includes("Write a short outcome"))).toHaveLength(1);
    await expect(
      act({ action: "save_goal", goalId: g.id, outcome: g.result }, "manager"),
    ).rejects.toThrow(/actual result/);
    await act(
      { action: "save_goal", goalId: g.id, outcome: "Two builds passed. One Mac test remains." },
      "manager",
    );
    expect(store.view(store.getGoal(g.id)!).managerReview).toBeFalsy();
    expect(store.getGoal(g.id)?.status).toBe("review");
  });
  it("keeps an administrative handoff off the owner list until the manager routes it", async () => {
    const g = goal("Add-on test audit");
    await act({ action: "save_goal", goalId: g.id, handoff: true }, "manager");
    task(g, "test", { threadId: "a" });
    await tick();
    done("a", "Mac took 12.2 s vs 6.6 s.");
    await tick();
    await tick();
    expect(store.view(store.getGoal(g.id)!)).toMatchObject({
      status: "review",
      managerReview: true,
    });
    await act(
      {
        action: "save_goal",
        goalId: g.id,
        handoff: false,
        outcome: "The Mac slowdown went to Terraris release checks.",
      },
      "manager",
    );
    expect(store.view(store.getGoal(g.id)!).managerReview).toBeFalsy();
    expect(store.getGoal(g.id)?.doneWhen[0]?.met).toBe(false);
    await minutes(2);
    expect(told("manager")).toHaveLength(0);
  });
});

describe("work that nothing will move", () => {
  const wakes = () => store.listWakes().map((w) => w.text);
  const hold = (taskId: string, until: string) =>
    act({ action: "hold", taskId, text: "needs the cut", until }, "manager");
  /** Holds as they were saved before they named their end. */
  const oldHold = (id: string, held: string) => store.updateTask(id, { held });

  it("wakes the manager once when what a hold names has happened", async () => {
    const g = goal();
    const cut = task(g, "cut", { threadId: "b" });
    const film = task(g, "film", { threadId: "a" });
    await hold(film.id, cut.id);
    await tick();
    expect(wakes()).toEqual([]);
    applyReport(store, "b", { state: "done", text: "cut" });
    for (let i = 0; i < 3; i++) await tick();
    expect(wakes().filter((w) => w.includes("has ended"))).toHaveLength(1);
    expect(wakes().join()).toContain(`“cut” (${cut.id}) is done`);
    // Only the manager releases it, and a restart doesn't repeat it.
    engine = makeGoalEngine(store, runtime);
    await minutes(10);
    expect(told("manager")).toHaveLength(1);
    expect(status(film.id)).toBe("waiting");
  });

  it("hears items, goals, submitted jobs and the owner's next word", async () => {
    const g = goal();
    const other = goal("Other");
    task(other, "busy", { threadId: "c" });
    const run = task(g, "run", { threadId: "b" });
    await tick();
    report(store, "b", { state: "question", text: "Which cut?", ask: "manager" }, now);
    const [question] = store.listItems(g.id);
    const job = "0123456789abcdef";
    liveJobs.add(job);
    const ends = [question!.id, other.id, `job:${job}`, "owner"];
    const held = ends.map((_, i) => task(g, `held ${i}`));
    for (const [i, end] of ends.entries()) await hold(held[i]!.id, end);
    await tick();
    const ended = () =>
      held.filter((t) => wakes().some((w) => w.includes(`${t.id}) has ended`))).length;
    expect(ended()).toBe(0);
    store.closeItem(question!.id, "The second");
    await tick();
    expect(ended()).toBe(1);
    store.updateGoal(other.id, { status: "done" });
    await tick();
    expect(ended()).toBe(2);
    liveJobs.clear();
    await tick();
    expect(ended()).toBe(3);
    now += MINUTE;
    report(store, "b", { state: "question", ask: "owner", text: "Day or night?" }, now);
    const asked = store.listItems(g.id).find((i) => i.text === "Day or night?")!;
    await act({ action: "answer", itemId: asked.id, text: "Night" });
    await tick();
    expect(ended()).toBe(4);
    expect(status(run.id)).toBe("working");
  });

  const pauseUntil = (taskId: string, until: string) =>
    act({ action: "pause", taskId, text: "needs the cut", until }, "manager");
  const heard = (what: string) => [...wakes(), ...told("manager")].filter((w) => w.includes(what));

  it("wakes the manager once when what a pause waits for is done", async () => {
    const g = goal();
    const cut = task(g, "cut", { threadId: "b" });
    const film = task(g, "film", { threadId: "a" });
    await tick();
    expect(status(film.id)).toBe("working");
    await pauseUntil(film.id, cut.id);
    await tick();
    expect(heard("is paused until")).toEqual([]);
    applyReport(store, "b", { state: "done", text: "cut" });
    for (let i = 0; i < 3; i++) await tick();
    expect(heard(`paused until ${cut.id}, and “cut” (${cut.id}) is done`)).toHaveLength(1);
    engine = makeGoalEngine(store, runtime);
    await minutes(10);
    expect(told("manager").filter((t) => t.includes("is paused until"))).toHaveLength(1);
    // It stays paused until the manager resumes it.
    expect(store.getTask(film.id)!.pause).not.toBeNull();
    await act({ action: "resume", taskId: film.id }, "manager");
    expect(store.getTask(film.id)!.pause).toBeNull();
  });

  it("wakes the manager when what a pause waits for is paused itself, and again at its end", async () => {
    const g = goal();
    const cut = task(g, "cut", { threadId: "b" });
    const film = task(g, "film", { threadId: "a" });
    await tick();
    await pauseUntil(film.id, cut.id);
    const rest = () => act({ action: "pause", taskId: cut.id, text: "later" }, "manager");
    await rest();
    for (let i = 0; i < 3; i++) await tick();
    expect(heard(`“cut” (${cut.id}) is paused itself`)).toHaveLength(1);
    engine = makeGoalEngine(store, runtime);
    await minutes(10);
    expect(told("manager").filter((t) => t.includes("is paused itself"))).toHaveLength(1);
    // Going on isn't news, but resting again is, and so is the end.
    await act({ action: "resume", taskId: cut.id }, "manager");
    await tick();
    expect(store.getTask(film.id)!.pause!.told).toBeUndefined();
    sessions.set("manager", idle);
    await rest();
    await minutes(10);
    expect(told("manager").filter((t) => t.includes("is paused itself"))).toHaveLength(2);
    store.updateTask(cut.id, { status: "done", pause: null });
    sessions.set("manager", idle);
    await minutes(10);
    expect(told("manager").filter((t) => t.includes(`(${cut.id}) is done`))).toHaveLength(1);
  });

  it("hears a goal that a pause waits for, both paused and done", async () => {
    const g = goal();
    const other = goal("Other");
    task(other, "busy", { threadId: "c" });
    const film = task(g, "film", { threadId: "a" });
    await tick();
    await pauseUntil(film.id, other.id);
    await act({ action: "pause", goalId: other.id, text: "later" }, "manager");
    await tick();
    expect(heard(`“Other” (${other.id}) is paused itself`)).toHaveLength(1);
    store.updateGoal(other.id, { status: "done" });
    await tick();
    expect(heard(`paused until ${other.id}`).some((w) => w.includes("is done"))).toBe(true);
  });

  it("drops the news of a pause that was lifted meanwhile", async () => {
    const g = goal();
    const cut = task(g, "cut", { threadId: "b" });
    const film = task(g, "film", { threadId: "a" });
    await tick();
    await pauseUntil(film.id, cut.id);
    applyReport(store, "b", { state: "done", text: "cut" });
    sessions.set("manager", { ...idle, idle: false, busy: "Working" });
    await tick();
    expect(heard("is paused until")).toHaveLength(1);
    await act({ action: "resume", taskId: film.id }, "manager");
    sessions.set("manager", idle);
    await minutes(10);
    expect(told("manager").filter((t) => t.includes("is paused until"))).toEqual([]);
  });

  it("refuses a pause until something that is over, rests, waits for it or can't be seen", async () => {
    const g = goal();
    const cut = task(g, "cut", { threadId: "b" });
    const film = task(g, "film", { threadId: "a" });
    const later = task(g, "later", { after: [film.id] });
    await tick();
    for (const end of [film.id, g.id, later.id])
      await expect(pauseUntil(film.id, end)).rejects.toThrow("never end");
    await expect(pauseUntil(film.id, "a good preview")).rejects.toThrow("can't see");
    await pauseUntil(cut.id, "owner");
    await expect(pauseUntil(film.id, cut.id)).rejects.toThrow("is paused itself");
    store.updateTask(cut.id, { status: "done", pause: null });
    await expect(pauseUntil(film.id, cut.id)).rejects.toThrow("already ended");
    await expect(
      act({ action: "pause", goalId: g.id, text: "x", until: "owner" }, "manager"),
    ).rejects.toThrow("one task's pause");
    expect(store.getTask(film.id)!.pause).toBeNull();
    // Two pauses can't wait for each other.
    const other = task(g, "other", { threadId: "c" });
    await tick();
    await pauseUntil(film.id, other.id);
    await expect(pauseUntil(other.id, film.id)).rejects.toThrow("never end");
  });

  it("refuses an end that code can't see, that is over, or that waits for the task", async () => {
    const g = goal();
    const first = task(g, "first", { threadId: "b" });
    const film = task(g, "film");
    const later = task(g, "later", { after: [film.id] });
    const next = store.createGoal({ title: "Next", result: "x", after: [g.id] } as never);
    for (const end of [film.id, g.id, later.id, next.id])
      await expect(hold(film.id, end)).rejects.toThrow("never end");
    await expect(hold(film.id, "a good preview")).rejects.toThrow("can't see");
    store.updateTask(first.id, { status: "done" });
    await expect(hold(film.id, first.id)).rejects.toThrow("already ended");
    expect(store.getTask(film.id)!.held).toBeNull();
  });

  it("finds the film that was held until its own preview was approved", async () => {
    // Cars: the hold waited for a prepared cut that only this task would make.
    const g = goal("Cars");
    const plan = task(g, "plan", { threadId: "c" });
    store.updateTask(plan.id, { status: "done" });
    task(g, "other film", { threadId: "b" });
    const film = task(g, "film", { threadId: "a", after: [plan.id], devices: ["3080"] });
    oldHold(film.id, "Wait for a verified, preview-approved cut. No blanket booking.");
    for (let i = 0; i < 3; i++) await tick();
    const found = () => wakes().filter((w) => w.includes(film.id));
    expect(found()).toHaveLength(1);
    expect(found()[0]).toContain("it waits for its own work");
    expect(found()[0]).toContain(plan.id);
    await minutes(60);
    expect(told("manager").filter((t) => t.includes(film.id))).toHaveLength(1);
    // Solved, then held in a circle that only closed afterwards.
    await act({ action: "release", taskId: film.id }, "manager");
    const cut = task(g, "cut", { after: [task(g, "slow", { threadId: "b" }).id] });
    store.updateTask(film.id, { status: "waiting" });
    await hold(film.id, cut.id);
    await tick();
    expect(found()).toEqual([]);
    store.updateTask(cut.id, { after: [film.id] });
    await tick();
    expect(found().join()).toContain("waits for this task itself");
  });

  it("leaves an old hold alone while the work before it goes on", async () => {
    const g = goal();
    const first = task(g, "first", { threadId: "b" });
    const film = task(g, "film", { after: [first.id] });
    oldHold(film.id, "after the review");
    await tick();
    expect(wakes()).toEqual([]);
  });

  it("wakes the manager once for an active goal that can't go on, and drops it when solved", async () => {
    const g = goal();
    const gone = task(g, "gone");
    const film = task(g, "film", { threadId: "a", after: [gone.id] });
    store.updateTask(gone.id, { status: "cancelled" });
    for (let i = 0; i < 3; i++) await tick();
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain(`${film.id} waits for ${gone.id}`);
    // Freed before the wake was delivered.
    store.updateTask(film.id, { after: [] });
    await minutes(5);
    expect(told("manager")).toEqual([]);
    expect(status(film.id)).toBe("working");
    // The same trouble later is news again.
    store.updateTask(film.id, { status: "cancelled" });
    await minutes(3);
    expect(told("manager")).toHaveLength(1);
    expect(told("manager")[0]).toContain("no unfinished task");
  });

  it("says nothing about a goal that waits for a device, the owner or other work", async () => {
    devices.get("3090")!.held = true;
    task(goal("Device"), "bake", { threadId: "a", devices: ["3090"] });
    const paused = task(goal("Paused"), "film", { threadId: "b" });
    await act({ action: "pause", taskId: paused.id });
    const gate = task(goal("Gate"), "stills", { threadId: "c" });
    store.updateTask(gate.id, { status: "gate" });
    const other = goal("Later");
    task(other, "next", { after: [gate.id] });
    const asked = goal("Asked");
    const ask = task(asked, "choose");
    store.updateTask(ask.id, { status: "cancelled" });
    store.addItem({ goalId: asked.id, taskId: null, kind: "question", text: "Which?" });
    for (let i = 0; i < 3; i++) await tick();
    expect(wakes()).toEqual([]);
  });
});
