import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNeeds } from "@t3tools/shared/goalNeeds";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { GoalAudit } from "./GoalAudit.ts";
import { allowed, openHolds } from "./GoalAgreed.ts";
import {
  applyReport,
  makeGoalEngine,
  type GoalReport,
  type GoalRuntime,
  type SessionState,
} from "./GoalEngine.ts";
import { unknownHardware } from "./GoalHardware.ts";
import { lacksStory, needsReview } from "./GoalReview.ts";
import { routeQuestion } from "./GoalRouting.ts";
import { goalAction, type GoalActionInput } from "./GoalService.ts";
import { GoalStore, type GoalItem } from "./GoalStore.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const idle: SessionState = {
  ...{ exists: true, idle: true, busy: null, hasHistory: false, latestRunStatus: null },
  ...{ latestRunRequestedAt: null, latestRunCompletedAt: null, lastOwnerMessageAt: null },
};

let dir: string;
let store: GoalStore;
let now: number;
let sessions: Map<string, SessionState>;
let sent: Array<{ readonly threadId: string; readonly text: string }>;
let verdict: string | Error;
let reviews: number;
let engine: ReturnType<typeof makeGoalEngine>;
let goalId: string;

const runtime: GoalRuntime = {
  now: () => now,
  said: () => [],
  bootedAt: 0,
  session: (id) => Effect.sync(() => sessions.get(id) ?? { ...idle, exists: false }),
  send: ({ threadId, text }) => Effect.sync(() => (sent.push({ threadId, text }), "run")),
  queued: () => Effect.succeed([]),
  revise: () => Effect.succeed(false),
  hurry: () => Effect.void,
  stop: () => Effect.void,
  spawn: () => Effect.succeed("new"),
  place: () => Effect.void,
  retire: () => Effect.void,
  hardware: () => Effect.succeed(unknownHardware),
  needsReview: (task) => {
    const reason = needsReview(task, store.listAgreed(task.goalId).at(-1)?.files);
    return reason === "unknown" ? null : reason;
  },
  review: async () => {
    reviews++;
    if (verdict instanceof Error) throw verdict;
    return { answer: verdict, tokens: 1, minutes: 1 };
  },
  logReview: () => Effect.void,
  logChanged: () => Effect.void,
  jobsEnded: () => null,
};
const act = (input: Partial<GoalActionInput>, by: "owner" | "manager" = "manager") =>
  Effect.runPromise(
    goalAction(
      {
        ...{ store, engine, kick: Effect.void, together: (changes) => changes },
        sessionNames: Effect.succeed(new Map()),
        findSession: Effect.succeed,
        said: () => [],
        startCleanup: () => Effect.void,
        cleaning: () => false,
      },
      input as GoalActionInput,
      by === "owner" ? { kind: "owner" } : { kind: "session", threadId: "manager" },
    ),
  );
const question = (input: Partial<GoalReport>, id = "a") =>
  applyReport(store, id, { state: "question", text: "Which font?", ...input }, now);
const tick = () => Effect.runPromise(engine.tick);
const wait = async (ms: number) => {
  now += ms;
  await tick();
  // A review comes back between two ticks.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
};
const open = () => store.listItems(goalId).filter((i) => i.status === "open");
const task = async (title: string, sessionId: string, more: Partial<GoalActionInput> = {}) =>
  store.getTask(
    (await act({ action: "save_task", goalId, title, sessionId, brief: title, ...more }))!.taskId!,
  )!;
const status = (id: string) => store.getTask(id)!.status;
/** Its idle session soon counts as stuck, so this asks only whether it got the work. */
const started = (id: string) => store.getTask(id)!.startedAt !== null;
const wakes = () => store.listWakes().map((w) => w.text);
const alone = () => store.setMeta("manager", "");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "escalation-"));
  store = new GoalStore(join(dir, "goals.sqlite"));
  store.setMeta("manager", "manager");
  now = Date.now();
  sent = [];
  verdict = "VERDICT: GO";
  reviews = 0;
  sessions = new Map(["manager", "a", "b", "c"].map((id) => [id, idle]));
  engine = makeGoalEngine(store, runtime);
  goalId = (await act({
    action: "save_goal",
    title: "Garage",
    result: "The garage tool works",
    doneWhen: ["The tool runs offline"],
  }))!.goalId!;
  await act({ action: "approve", goalId, text: "go ahead" });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("who a question goes to", () => {
  it("follows the table with and without a manager", () => {
    const parts = ["Film 18"];
    const rows: ReadonlyArray<
      [Partial<GoalReport>, again: boolean, managed: string, alone: string]
    > = [
      [{ text: "Which font?" }, false, "manager", "owner"],
      [{ text: "Which font?", ask: "manager" }, false, "manager", "manager"],
      [{ text: "Which font?", ask: "owner" }, false, "owner", "owner"],
      [{ text: "Restore the batch grant? I will release the Mac." }, false, "manager", "owner"],
      [{ text: "Restore Mac access and publish the release?" }, false, "owner", "owner"],
      [{ text: "Can we release the Mac app?" }, false, "owner", "owner"],
      [{ text: "Release the build immediately?" }, false, "owner", "owner"],
      [{ text: "May I publish it?" }, false, "owner", "owner"],
      [{ text: "May I rent a GPU?" }, false, "owner", "owner"],
      [{ text: "May I e-mail the reviewer?" }, false, "owner", "owner"],
      [{ text: "What price should it have?" }, false, "owner", "owner"],
      [{ text: "Is the contact sheet from the release build fine?" }, false, "manager", "owner"],
      [{ text: "Too slow", change: "unmet", parts }, false, "fix", "fix"],
      [{ text: "Too slow", change: "unmet", parts, ask: "owner" }, false, "fix", "fix"],
      [{ text: "Too slow", change: "unmet", parts }, true, "manager", "owner"],
      [{ text: "I am stuck", change: "unmet", parts }, false, "manager", "owner"],
      [{ text: "Bake it instead?", change: "method", parts }, false, "manager", "owner"],
      [{ text: "Rent a GPU instead?", change: "method", parts }, false, "owner", "owner"],
      [{ text: "Another ending?", change: "outcome", parts }, false, "owner", "owner"],
      [{ text: "Another ending?", change: "outcome" }, false, "owner", "owner"],
      [{ text: "Another ending?", parts }, false, "owner", "owner"],
      [{ text: "Another ending?", parts, ask: "manager" }, false, "owner", "owner"],
    ];
    for (const [report, again, managed, without] of rows) {
      const asked = { text: "", ...report };
      expect([report, routeQuestion(asked, { managed: true, again })]).toEqual([report, managed]);
      expect([report, routeQuestion(asked, { managed: false, again })]).toEqual([report, without]);
    }
  });

  it("does not redirect explicit manager mail on a board without a manager", async () => {
    await task("work", "a");
    await tick();
    alone();
    store.updateGoal(goalId, { managerId: null } as never);
    expect(() => question({ ask: "manager" })).toThrow(/No manager/);
    expect(open()).toEqual([]);
  });

  it("sends a first miss back, and only a second one to the manager", async () => {
    await task("work", "a");
    await tick();
    const miss = { change: "unmet" as const, parts: ["Load time"], text: "It takes 9 seconds" };
    expect(question(miss)).toContain("Requirements stand. Keep fixing.");
    expect(open()).toEqual([]);
    expect(wakes()).toEqual([]);
    // Another part has its own first time.
    expect(question({ ...miss, parts: ["Memory use"] })).toContain("Keep fixing");
    expect(question(miss)).toContain("Asked the manager");
    expect(open()).toMatchObject([{ forManager: true, parts: null, about: "Load time" }]);
    expect(wakes()[0]).toContain("This waives nothing");
  });

  it("holds an outcome for the owner without an end, also without a named part", async () => {
    const work = await task("work", "a");
    await tick();
    expect(question({ change: "outcome", text: "The model refuses the crash." })).toContain(
      "The owner decides this first",
    );
    const [hold] = open() as [GoalItem];
    expect(hold).toMatchObject({ forManager: false, parts: [], holdUntil: null });
    await wait(80 * HOUR);
    expect(open()).toHaveLength(1);
    expect(store.getTask(work.id)!.wait).toBe("Waiting for an answer");
    await expect(
      act({ action: "answer", itemId: hold.id, text: "Use another crash" }),
    ).rejects.toThrow(/Only the owner decides/);
  });

  it("never lets the manager's answer settle an agreed part", async () => {
    await task("work", "a");
    await tick();
    question({ change: "method", parts: ["The tool runs offline"], text: "Cache it online?" });
    const [asked] = open() as [GoalItem];
    await act({ action: "answer", itemId: asked.id, text: "Yes, that is fine" });
    expect(sent.at(-1)!.text).toContain("This waives nothing");
    expect(allowed(store, goalId, "The tool runs offline")).toBeNull();
    expect(store.getGoal(goalId)!.doneWhen[0]!.met).toBeFalsy();
  });
});

describe("askOwner", () => {
  const ask = (item: GoalItem, more: object = {}) =>
    act({
      ...{ action: "answer", itemId: item.id, askOwner: true, text: "Use the round font?" },
      ...more,
    } as never);

  it("writes only changed fleet decisions and opaque wake and escalation keys", async () => {
    store.close();
    let at = Date.parse("2026-12-31T23:59:00Z");
    const audit = new GoalAudit(dir, () => at);
    store = new GoalStore(join(dir, "goals.sqlite"), audit);
    engine = makeGoalEngine(store, runtime);
    const file = (date: string) => join(dir, `board-audit-${date}.jsonl`);
    for (const day of ["2026-12-17", "2026-12-18"]) writeFileSync(file(day), "");
    const held = await task("private held", "b", { devices: ["mac"] });
    store.updateTask(held.id, { held: "private reason" });
    const t = await task("private title", "a", {
      devices: [],
      batchGrant: { devices: ["3080"], minutes: 5, scope: "private scope" },
    });
    await tick();
    applyReport(store, "a", { state: "ready", minutes: 2, text: "private label" }, now);
    await tick();
    expect(store.getTask(t.id)?.has).toEqual(["3080"]);
    store.updateTask(t.id, { devices: [], has: [], told: [], dropped: ["3080"] });
    await tick();
    await tick();
    question({});
    const [asked] = open() as [GoalItem];
    await ask(asked);
    store.addWake("manager", "private message", [asked.id, "private command"]);
    const wake = store.listWakes().at(-1)!.id;
    store.clearWakes([wake], "delivered");
    store.clearWakes([wake], "delivered");
    await audit.flush();
    expect(existsSync(file("2026-12-17"))).toBe(false);
    expect(existsSync(file("2026-12-18"))).toBe(true);
    const raw = readFileSync(file("2026-12-31"), "utf8");
    expect(raw).not.toMatch(/private|font|manager|Garage/);
    const rows = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
    expect(
      rows.filter((r) => r.event === "schedule" && r.reason === "hold" && r.task === held.id),
    ).toHaveLength(1);
    expect(rows.filter((r) => r.event === "drop")).toHaveLength(1);
    expect(rows.filter((r) => r.event === "wake_clear" && r.wake === wake)).toHaveLength(1);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "batch_request",
          requested: 4,
          eligible: 4,
          request: now,
        }),
        expect.objectContaining({ event: "schedule", chosen: 4, eligible: 4 }),
        expect.objectContaining({ event: "give", task: t.id, chosen: 4 }),
        expect.objectContaining({ event: "release", task: t.id, chosen: 0 }),
        expect.objectContaining({ event: "ask_owner", source: asked.id }),
        expect.objectContaining({ event: "wake_add", reason: "item", wake, about: [asked.id] }),
        expect.objectContaining({ event: "wake_clear", wake, key: `goal-wake:${wake}` }),
      ]),
    );
    at += MINUTE;
    store.addWake("manager", "private");
    await audit.flush();
    expect(existsSync(file("2027-01-01"))).toBe(true);
    expect(existsSync(file("2026-12-18"))).toBe(false);
    const bad = new GoalAudit(file("2027-01-01"));
    bad.wake(1, [], "added");
    await bad.flush();
  });

  it("passes on an ordinary question as an ordinary one", async () => {
    await task("work", "a");
    await tick();
    question({});
    const [asked] = open() as [GoalItem];
    await ask(asked);
    expect(open()).toMatchObject([
      { text: "Use the round font?", forManager: false, parts: null, decision: null },
    ]);
    expect(store.getItem(asked.id)!.answer).toContain("Asked the owner as");
    await expect(ask(asked)).rejects.toThrow(/already closed/);
  });

  it("never drops or hands on a loose end that was meant for the owner", async () => {
    const work = await task("work", "a");
    const { id } = store.addItem({
      ...{ goalId, taskId: work.id, kind: "leftover", text: "Owner decision: accept more memory" },
    });
    const decision = {
      ...{ question: "Accept it?", recommend: "yes" as const, reason: "It is small." },
      ...{ yesMeans: "The packages are built.", noMeans: "It is made again." },
    };
    const before = store.getItem(id);
    const answer = (more: Partial<GoalActionInput>) =>
      act({ action: "answer", itemId: id, text: "Accept it?", ...more });
    for (const more of [
      { askOwner: true },
      { askOwner: true, decision },
      { decision },
      { decision, text: undefined },
      { askOwner: true, taskId: work.id },
      { caption: "The memory chart" },
    ] as ReadonlyArray<Partial<GoalActionInput>>)
      await expect(answer(more)).rejects.toThrow(/the owner was not asked: askOwner is for/);
    expect(before!.status).toBe("open");
    expect(store.getItem(id)).toEqual(before);
    // A plain reason still drops it.
    await answer({ text: "Not needed any more" });
    expect(store.getItem(id)).toMatchObject({
      ...{ status: "closed", answer: "Dropped: Not needed any more" },
    });
  });

  it("refuses a card that leaves out what else the task has to decide", async () => {
    await task("work", "a");
    await tick();
    question({ change: "method", parts: ["Film 18"], text: "Day instead of night" });
    question({ change: "method", parts: ["Film 19"], text: "Two cars instead of three" });
    const [first, second] = open() as [GoalItem, GoalItem];
    await expect(ask(first)).rejects.toThrow(new RegExp(`${second.id} \\(Film 19\\)`));
    expect(open()).toHaveLength(2);
    await ask(first, { covers: [second.id], text: "Films 18 and 19 differ. Keep them so?" });
    expect(open()).toMatchObject([{ parts: ["Film 18", "Film 19"], forManager: false }]);
  });

  it("keeps the decision in parts, and answers only the card that was shown", async () => {
    await task("work", "a");
    await tick();
    question({ change: "method", parts: ["Film 18", "Film 19"], text: "Day instead of night" });
    const decision = {
      ...{ question: "Keep both films by day?", recommend: "yes" as const },
      ...{ yesMeans: "They stay as they are.", noMeans: "Both are made again." },
      reason: "They look better by day.",
    };
    await expect(
      ask(open()[0]!, { text: "", decision: { ...decision, reason: "See r-1a2b3c" } }),
    ).rejects.toThrow(/in words/);
    await ask(open()[0]!, { text: "", decision });
    const [hold] = open() as [GoalItem];
    expect(hold.decision).toEqual(decision);
    expect(hold.text).toContain("Keep both films by day? Yes: They stay as they are.");
    const reply = { action: "answer", itemId: hold.id, text: "Film 18: yes, approved" } as const;
    const shown = { shownParts: hold.parts! };
    await act({ ...reply, ...shown }, "owner");
    expect(open()[0]!.parts).toEqual(["Film 19"]);
    // The same card, still open on another device.
    await expect(act({ ...reply, ...shown, allParts: true }, "owner")).rejects.toThrow(
      /changed since you opened it/,
    );
    expect(open()[0]!.parts).toEqual(["Film 19"]);
    await act({ ...reply, text: "yes, approved", shownParts: ["Film 19"] }, "owner");
    expect(open()).toEqual([]);
  });
});

describe("a silent manager", () => {
  it("is reminded once without exposing a manager decision after a failed turn", async () => {
    const work = await task("work", "a");
    await tick();
    question({ change: "method", parts: ["Film 18"], text: "Day instead of night" });
    await wait(5 * MINUTE);
    expect(sent.filter((s) => s.threadId === "manager")).toHaveLength(1);
    expect(store.getTask(work.id)!.wait).toBe("Waiting for an answer");
    await wait(11 * MINUTE);
    await wait(2 * MINUTE);
    expect(store.getTask(work.id)!.wait).toBe("With manager");
    const heard = () => sent.filter((s) => s.threadId === "manager" && s.text.includes("Day"));
    expect(heard()).toHaveLength(2);
    expect(heard()[1]!.text).toContain("still waits for your answer");
    await wait(9 * HOUR);
    expect(heard()).toHaveLength(2);
    expect(open()).toMatchObject([{ forManager: true }]);

    sessions.set("manager", { ...idle, latestRunStatus: "failed", latestRunCompletedAt: now });
    await wait(MINUTE);
    expect(open()).toMatchObject([{ forManager: true }]);
    expect(openNeeds(store.view(store.getGoal(goalId)!))).toEqual([]);
  });

  it("keeps the Mac request with Manager across restart, missing session and Freeze", async () => {
    await task("Cars", "a");
    await tick();
    const text =
      "The scheduler says this task has no batch grant. Can you restore Mac access for one eight-minute combined inspection of 12 downloaded replacement cars? All 24 views passed offline framing checks. I’ll verify the transfers, clean remote scratch and release immediately.";
    question({ text });
    const id = open()[0]!.id;
    expect(open()).toMatchObject([{ forManager: true }]);
    expect(openNeeds(store.view(store.getGoal(goalId)!))).toEqual([]);
    const waiting = () => store.listWakes().filter((w) => w.about.includes(id));
    expect(waiting()).toHaveLength(1);
    store.close();
    store = new GoalStore(join(dir, "goals.sqlite"));
    engine = makeGoalEngine(store, { ...runtime, bootedAt: now });
    sessions.delete("manager");
    await wait(16 * MINUTE);
    expect(waiting()).toHaveLength(1);
    sessions.set("manager", { ...idle, frozen: true });
    await wait(MINUTE);
    expect(waiting()).toHaveLength(1);
    expect(openNeeds(store.view(store.getGoal(goalId)!))).toEqual([]);
    sessions.set("manager", idle);
    await wait(MINUTE);
    await wait(2 * MINUTE);
    expect(sent.filter((m) => m.threadId === "manager" && m.text.includes(id))).toHaveLength(1);
    expect(waiting()).toEqual([]);
    expect(openNeeds(store.view(store.getGoal(goalId)!))).toEqual([]);
    await act({ action: "answer", itemId: id, askOwner: true, text: "Allow the Mac check?" });
    expect(openNeeds(store.view(store.getGoal(goalId)!)).map((n) => n.text)).toEqual([
      "Allow the Mac check?",
    ]);
  });
});

describe("the agreed story", () => {
  const film = async () => {
    const path = join(dir, "STORY.md");
    writeFileSync(path, "# The crash\n\nThe King wins.\n");
    await act({
      ...{ action: "save_goal", goalId, title: "The King film", result: "A finished film" },
      ...{ agreed: [path], text: "go ahead" },
    }).catch(() => undefined);
    store.addAgreed({
      ...{ goalId, words: "go ahead", parts: null },
      files: [{ path, text: "# The crash\n\nThe King wins.\n" }],
    });
  };

  it("is a reason of its own for work that makes the film", () => {
    const story = [{ path: "/x/STORY.md#The ten" }];
    const work = (title: string) => ({ kind: "work" as const, title, judge: null });
    expect(needsReview(work("Render the crash"), story)).toBe("story");
    expect(needsReview(work("Animate scene 3"), story)).toBe("story");
    expect(needsReview(work("Upload the final render"), story)).toBe("publishes");
    expect(needsReview(work("Render the crash"), [{ path: "/x/render-script.py" }])).toBe(
      "renders",
    );
    expect(needsReview(work("Render the crash"))).toBe("renders");
    expect(needsReview(work("Write scene 3"), story)).toBeNull();
    const goal = { title: "The King film", result: "Done" };
    expect(lacksStory(goal, work("Animate scene 3"), [])).toBe(true);
    expect(lacksStory(goal, work("Animate scene 3"), story)).toBe(false);
    expect(lacksStory({ title: "Tool", result: "Done" }, work("Animate scene 3"), [])).toBe(false);
  });

  it("holds work the reviewer wants the owner to decide, past every time limit", async () => {
    await film();
    verdict = "The ending is another one.\nVERDICT: ASK OWNER";
    const render = await task("Render the crash", "a");
    await wait(0);
    await wait(16 * MINUTE);
    await wait(5 * HOUR);
    expect(status(render.id)).toBe("waiting");
    const [review] = open() as [GoalItem];
    expect(review.kind).toBe("review");
    await act({
      ...{ action: "answer", itemId: review.id, askOwner: true },
      text: "The King loses at the end now. Keep it?",
    });
    await wait(5 * HOUR);
    expect(status(render.id)).toBe("waiting");
    expect(store.getTask(render.id)!.wait).toBe("Waiting for your decision on the story");
    const asked = open().find((i) => i.kind === "question")!;
    await act({ action: "answer", itemId: asked.id, text: "No, the King wins" }, "owner");
    await wait(MINUTE);
    expect(open()).toEqual([]);
    expect(status(render.id)).toBe("working");
    expect(reviews).toBe(1);
  });

  it("doesn't hold story work because the reviewer failed", async () => {
    await film();
    verdict = new Error("offline");
    const render = await task("Render the crash", "a");
    for (let i = 0; i < 4; i++) await wait(MINUTE);
    await wait(16 * MINUTE);
    expect(started(render.id)).toBe(true);
  });

  it("keeps the owner's story decision when a second look fails", async () => {
    await film();
    verdict = "The ending is another one.\nVERDICT: ASK OWNER";
    const render = await task("Render the crash", "a");
    await wait(0);
    verdict = new Error("You've hit your weekly limit · resets Jan 5");
    await act({ action: "save_task", taskId: render.id, brief: "Another ending, shorter" });
    await wait(MINUTE);
    await wait(5 * HOUR);
    expect(status(render.id)).toBe("waiting");
    verdict = "VERDICT: GO";
    await act({ action: "save_task", taskId: render.id, brief: "The King wins, as agreed" });
    await wait(31 * MINUTE);
    await wait(MINUTE);
    expect(started(render.id)).toBe(true);
  });

  it("asks a reviewer without quota once, and only publishing waits for it", async () => {
    verdict = new Error("You've hit your weekly limit · resets Jan 5");
    const render = await task("Render the crash", "a");
    await wait(0);
    expect(started(render.id)).toBe(true);
    const bake = await task("Bake the clouds", "b");
    const upload = await task("Upload the film", "c");
    await wait(MINUTE);
    await wait(MINUTE);
    expect(started(bake.id)).toBe(true);
    expect(status(upload.id)).toBe("waiting");
    expect(reviews).toBe(1);
    await wait(5 * HOUR);
    expect(status(upload.id)).toBe("waiting");
  });

  it("starts ordinary renders after the review's time, as before", async () => {
    verdict = "VERDICT: ASK OWNER";
    const render = await task("Render the crash", "a");
    await wait(0);
    expect(status(render.id)).toBe("waiting");
    await wait(16 * MINUTE);
    expect(status(render.id)).toBe("working");
  });

  it("tells the manager once that a film has no agreed story", async () => {
    store.updateGoal(goalId, { title: "The King film" });
    await task("Animate scene 1", "a");
    await task("Animate scene 2", "b");
    await tick();
    await tick();
    expect(wakes().filter((w) => w.includes("no agreed story"))).toHaveLength(1);
  });
});

describe("holds for one task", () => {
  const ready = (id: string) =>
    applyReport(store, id, { state: "ready", text: "ready", minutes: 5 }, now);
  const blocked = /Resolve holds/;
  const setup = async (parts = ["Film 18"], change: GoalReport["change"] = undefined) => {
    const first = await task("first", "a");
    const sibling = await task("sibling", "b");
    const later = await task("later", "c", { after: [first.id] });
    await tick();
    question({ parts, text: "Day instead of night?", change });
    // Only so that it can report. It really starts once the first is done.
    store.updateTask(later.id, { status: "working", startedAt: now });
    const [hold] = open() as [GoalItem];
    return { first, sibling, later, hold };
  };
  const narrow = (hold: GoalItem, holdScope: "task" | "goal" = "task") =>
    act({ action: "hold", itemId: hold.id, holdScope });

  it("keeps the whole goal back until the manager narrows it", async () => {
    const { hold } = await setup();
    expect(hold.holdScope).toBe("goal");
    for (const id of ["a", "b", "c"]) expect(() => ready(id)).toThrow(blocked);
    expect(() => ready("b")).toThrow(new RegExp(`${hold.id} on Film 18, from “first”`));
    await narrow(hold);
    expect(() => ready("b")).not.toThrow(blocked);
    expect(() => ready("a")).toThrow(blocked);
    expect(() => ready("c")).toThrow(blocked);
    await narrow(hold, "goal");
    expect(() => ready("b")).toThrow(blocked);
  });

  it("still finishes and accepts nothing", async () => {
    const { hold } = await setup();
    await narrow(hold);
    expect(openHolds(store, goalId)).toHaveLength(1);
    await expect(act({ action: "finish", goalId, text: "done" })).rejects.toThrow();
    expect(store.getGoal(goalId)!.status).toBe("active");
  });

  it("can't narrow a changed outcome, a shared requirement or a hold without a part", async () => {
    const { hold } = await setup(["Film 18"], "outcome");
    await expect(narrow(hold)).rejects.toThrow(/what the owner gets/);
    await act({ action: "answer", itemId: hold.id, text: "no", allParts: true }, "owner");
    question({ parts: ["runs offline"], text: "Online instead?" });
    await expect(narrow(open()[0]!)).rejects.toThrow(/requirement of the whole goal/);
    await act({ action: "answer", itemId: open()[0]!.id, text: "no", allParts: true }, "owner");
    const { id } = store.getGoal(goalId)!.doneWhen[0]!;
    question({ parts: [id], text: "Online instead?" });
    await expect(narrow(open()[0]!)).rejects.toThrow(/requirement of the whole goal/);
  });
});

it("asks the owner directly when there is no manager", async () => {
  await task("work", "a");
  await tick();
  alone();
  store.updateGoal(goalId, { managerId: null } as never);
  question({ change: "unmet", parts: ["Load time"], text: "9 seconds" });
  expect(open()).toEqual([]);
  question({ change: "unmet", parts: ["Load time"], text: "Still 9 seconds" });
  expect(open()).toMatchObject([{ forManager: false, parts: ["Load time"] }]);
});
