import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  applyReport,
  approveGoal,
  makeGoalEngine,
  type GoalRuntime,
  type SessionState,
} from "./GoalEngine.ts";
import { goalDevices, type GoalDevice } from "./GoalHardware.ts";
import { loanLog, loansOf } from "./GoalLoans.ts";
import { GoalStore, type GoalTaskPatch } from "./GoalStore.ts";

const MINUTE = 60_000;
const idle: SessionState = {
  ...{ exists: true, idle: true, busy: null, hasHistory: true, latestRunStatus: null },
  ...{ latestRunRequestedAt: null, latestRunCompletedAt: null, lastOwnerMessageAt: null },
};

let store: GoalStore;
let now: number;
let sessions: Map<string, SessionState>;
let sent: Array<{ readonly threadId: string; readonly text: string; readonly key: string }>;
let held: Set<string>;
let users: Map<string, string>;
/** What `gpu lend` answers, or does besides. */
let refuse: string | null;
let during: () => void;
let calls: Array<readonly [string, string]>;
let failSends: boolean;
let engine: ReturnType<typeof makeGoalEngine>;

/** The change that `gpu lend` makes to the board's file. */
const dropIt = (id: string) => {
  const { devices } = store.getTask(id)!;
  store.updateTask(id, { devices: [], has: [], told: [] });
  store.updateTask(id, { dropped: devices });
};
const runtime: GoalRuntime = {
  now: () => now,
  said: () => [],
  bootedAt: 0,
  session: (id) => Effect.sync(() => sessions.get(id) ?? { ...idle, exists: false }),
  send: ({ threadId, text, key }) =>
    Effect.suspend(() => {
      if (failSends) return Effect.fail(new Error("offline"));
      sent.push({ threadId, text, key });
      sessions.set(threadId, { ...idle, idle: false, busy: "Working", working: true });
      return Effect.succeed("run");
    }),
  queued: () => Effect.succeed([]),
  revise: () => Effect.succeed(false),
  hurry: () => Effect.void,
  stop: () => Effect.void,
  spawn: () => Effect.succeed("new"),
  place: () => Effect.void,
  retire: () => Effect.void,
  hardware: () =>
    Effect.sync(() => ({
      devices: new Map(
        goalDevices.map((d) => [d, { held: held.has(d), user: users.get(d) ?? null, queue: [] }]),
      ),
      computers: new Map(),
    })),
  needsReview: () => null,
  review: async () => ({ answer: "VERDICT: GO", tokens: 1, minutes: 1 }),
  logReview: () => Effect.void,
  logChanged: () => Effect.void,
  jobsEnded: () => null,
  lend: (task, device) =>
    Effect.suspend(() => {
      calls.push([task.id, device]);
      during();
      if (refuse) return Effect.fail(new Error(refuse));
      dropIt(task.id);
      return Effect.void;
    }),
};
const tick = () => Effect.runPromise(engine.tick);
const minutes = async (count: number) => {
  for (let i = 0; i < count; i++) {
    now += MINUTE;
    await tick();
  }
};
const wakes = () =>
  store
    .listWakes()
    .map((w) => w.text)
    .filter((text) => text.includes("waits for the owner's answer to"));
const told = (id: string) => sent.filter((m) => m.threadId === id).map((m) => m.text);
const add = (title: string, threadId: string, patch: GoalTaskPatch = {}) => {
  const goal = store.createGoal({ title, result: title, check: false });
  approveGoal(store, goal, "go", "manager");
  return store.createTask(goal.id, {
    ...{ title, brief: title, threadId, devices: ["3090"] },
    ...patch,
  }).id;
};
const askOwner = (threadId: string) => {
  applyReport(store, threadId, { state: "question", ask: "owner", text: "Which one?" }, now);
  sessions.set(threadId, idle);
  const task = store.taskForThread(threadId)!;
  return store.listItems(task.goalId).findLast((i) => i.taskId === task.id)!.id;
};
const answer = (item: string) => Effect.runPromise(engine.answer(item, "The second one"));

beforeEach(() => {
  store = new GoalStore(":memory:");
  store.setMeta("manager", "manager");
  now = Date.now();
  sessions = new Map(["manager", "a", "b", "c"].map((id) => [id, idle]));
  // Its messages stay in the list while it works.
  sessions.set("manager", { ...idle, idle: false, busy: "Working" });
  [sent, calls] = [[], []];
  [held, users] = [new Set(), new Map()];
  [refuse, failSends, during] = [null, false, () => {}];
  engine = makeGoalEngine(store, runtime);
});

/** “bake” has the 3090 and asks the owner; “render” is next for it. */
const waiting = async (lender: GoalTaskPatch = {}, borrower: GoalTaskPatch = {}) => {
  const bake = add("bake", "a", lender);
  await tick();
  const render = add("render", "b", borrower);
  await tick();
  return { bake, render, item: askOwner("a") };
};

describe("a device whose task waits for the owner", () => {
  it("goes to the next task after five minutes, and its place comes back with the answer", async () => {
    const { bake, render, item } = await waiting();
    await minutes(4);
    expect(calls).toEqual([]);
    await minutes(3);
    expect(calls).toEqual([[bake, "3090"]]);
    expect(loansOf(store)[bake]).toMatchObject({ device: "3090", borrower: render, item });
    expect(told("a").at(-1)).toContain("lent to “render” while you wait");
    expect(store.getTask(render)).toMatchObject({ status: "working", has: ["3090"] });
    // The manager isn't asked about what is settled.
    expect(wakes()).toEqual([]);

    const before = told("a").length;
    await answer(item);
    await minutes(2);
    expect(loansOf(store)).toEqual({});
    // It queues. The borrower goes on.
    expect(store.getTask(bake)).toMatchObject({ devices: ["3090"], has: [], dropped: null });
    expect(store.getTask(render)).toMatchObject({ status: "working", has: ["3090"] });
    sessions.set("a", idle);
    expect(told("a").slice(before).join()).not.toContain("yours alone");

    applyReport(store, "b", { state: "done", text: "Rendered", version: 1, deviations: [] }, now);
    await minutes(2);
    expect(store.getTask(bake)!.has).toEqual(["3090"]);
    expect(told("a").at(-1)).toContain("the 3090 is yours alone");
    expect(loanLog(store).map((l) => l.text)).toEqual([
      `Lent the 3090 of ${bake} to ${render}, until the owner answers ${item}`,
      `${bake} queues for the 3090 again`,
    ]);
  });

  it("stays out when the borrower finishes first, and is there again after the answer", async () => {
    const { bake, item } = await waiting();
    await minutes(7);
    applyReport(store, "b", { state: "done", text: "Rendered", version: 1, deviations: [] }, now);
    await minutes(10);
    expect(store.getTask(bake)!.has).toEqual([]);
    // Lent once, told once.
    expect(calls).toHaveLength(1);
    expect(told("a").filter((t) => t.includes("lent to"))).toHaveLength(1);
    await answer(item);
    await minutes(1);
    expect(store.getTask(bake)!.has).toEqual(["3090"]);
  });

  it("comes back when the owner answers while it is being lent", async () => {
    const { bake, render, item } = await waiting();
    during = () => store.closeItem(item, "The second one");
    await minutes(7);
    expect(loansOf(store)).toEqual({});
    expect(store.getTask(bake)!.devices).toEqual(["3090"]);
    expect(store.getTask(render)!.has.length + store.getTask(bake)!.has.length).toBe(1);
  });

  it("goes on after a restart in the middle of a loan", async () => {
    const { bake, item } = await waiting();
    failSends = true;
    await minutes(7);
    expect(loansOf(store)[bake]!.told).toBe(false);
    failSends = false;
    engine = makeGoalEngine(store, runtime);
    await minutes(2);
    expect(told("a").filter((t) => t.includes("lent to"))).toHaveLength(1);
    await answer(item);
    await minutes(1);
    expect(store.getTask(bake)!.devices).toEqual(["3090"]);
  });

  it("forgets a loan that a restart cut off before `gpu lend` ran", async () => {
    const { bake, render, item } = await waiting();
    const loan = { device: "3090", borrower: render, item, at: now, told: false };
    store.setMeta("loans", JSON.stringify({ [bake]: loan }));
    await tick();
    expect(loansOf(store)).toEqual({});
    expect(store.getTask(bake)!.has).toEqual(["3090"]);
    expect(told("a").join()).not.toContain("lent to");
  });

  it("leaves a refused loan to the manager, once", async () => {
    refuse = "gpu: a job runs on the 3090; nothing was lent";
    const { bake } = await waiting();
    await minutes(30);
    expect(calls).toHaveLength(1);
    expect(loansOf(store)).toEqual({});
    expect(store.getTask(bake)).toMatchObject({ devices: ["3090"], has: ["3090"] });
    expect(wakes()).toHaveLength(1);
    expect(loanLog(store)[0]!.text).toContain("Not lent");
  });

  it("isn't lent with the switch off, with a stored job, or without anyone to use it", async () => {
    store.setMeta("lending", "off");
    await waiting();
    await minutes(30);
    expect([calls, wakes().length]).toEqual([[], 1]);
  });

  it("isn't lent while the session waits for a stored job", async () => {
    await waiting();
    store.addJobWait("a", ["0123456789abcdef"]);
    await minutes(30);
    expect(calls).toEqual([]);
  });

  it.each([
    ["Colab", { devices: ["colab"] }, { devices: ["colab"] }],
    ["one of several", { devices: ["3090", "4060"] }, {}],
    ["heavy work", { heavy: true }, {}],
    ["a borrower that needs all", {}, { devices: ["3090", "mac"], allDevices: true }],
    ["a heavy borrower", {}, { heavy: true }],
  ] as ReadonlyArray<[string, GoalTaskPatch, GoalTaskPatch]>)(
    "leaves %s to the manager",
    async (_, lender, borrower) => {
      await waiting(lender, borrower);
      await minutes(30);
      expect(calls).toEqual([]);
    },
  );

  it("is kept for a paused task, a turn under way and the owner's own hold", async () => {
    const { bake } = await waiting();
    sessions.set("a", { ...idle, idle: false, busy: "Working", working: true });
    await minutes(10);
    expect(calls).toEqual([]);
    sessions.set("a", { ...idle, latestRunCompletedAt: now });
    held.add("3090");
    await minutes(10);
    expect(calls).toEqual([]);
    held.clear();
    store.updateTask(bake, {
      pause: { kind: "pause", words: "wait", at: now, by: "owner", thread: null, link: null },
    });
    await minutes(10);
    expect(calls).toEqual([]);
  });

  it("lends each of two devices once when two tasks wait at the same time", async () => {
    const bake = add("bake", "a");
    const film = add("film", "c", { devices: ["3080" as GoalDevice] });
    await tick();
    const render = add("render", "b");
    await tick();
    askOwner("a");
    askOwner("c");
    await minutes(10);
    // Nobody waits for the 3080.
    expect(calls).toEqual([[bake, "3090"]]);
    expect(store.getTask(film)!.has).toEqual(["3080"]);
    sessions.set("d", idle);
    const cut = add("cut", "d", { devices: ["3080"] });
    await minutes(10);
    expect(calls).toEqual([
      [bake, "3090"],
      [film, "3080"],
    ]);
    expect(Object.keys(loansOf(store)).toSorted()).toEqual([bake, film].toSorted());
    expect([store.getTask(render)!.has, store.getTask(cut)!.has]).toEqual([["3090"], ["3080"]]);
  });

  it("ends the loan when the manager plans the lender's hardware anew", async () => {
    const { bake, item } = await waiting();
    await minutes(7);
    store.updateTask(bake, { devices: ["mac"] });
    await minutes(1);
    expect(loansOf(store)).toEqual({});
    await answer(item);
    await minutes(1);
    expect(store.getTask(bake)!.devices).toEqual(["mac"]);
  });
});
