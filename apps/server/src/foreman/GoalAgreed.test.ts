import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  agreedText,
  allowed,
  heldReminder,
  names,
  partsAnswered,
  quotedFrom,
  splitParts,
} from "./GoalAgreed.ts";
import {
  applyReport,
  makeGoalEngine,
  type GoalReport,
  type GoalRuntime,
  type SessionState,
} from "./GoalEngine.ts";
import { isUnmet } from "./GoalRouting.ts";
import { unknownHardware } from "./GoalHardware.ts";
import type { Said } from "./GoalReview.ts";
import { goalAction, type GoalActionInput } from "./GoalService.ts";
import { GoalStore, type GoalItem } from "./GoalStore.ts";

const MINUTE = 60_000;
const PLAN = `# The next ten films

Status: on hold

## The ten

### 18. The King crash but it's Jackson Storm

Storm hits the wall on the last lap.

### 19. The King crash but he never stops rolling

He rolls past the finish line.

## Order of work

First 18, then 19.
`;

let dir: string;
let plan: string;
let store: GoalStore;
let now: number;
let bootedAt: number;
let session: SessionState;
let sent: Array<{ readonly threadId: string; readonly text: string }>;
let said: Said[];
let costly: boolean;
let engine: ReturnType<typeof makeGoalEngine>;
let goalId: string;

const runtime: GoalRuntime = {
  now: () => now,
  said: (_, since = 0) => said.filter((m) => Date.parse(m.at) > since),
  get bootedAt() {
    return bootedAt;
  },
  session: () => Effect.sync(() => session),
  send: ({ threadId, text }) => Effect.sync(() => (sent.push({ threadId, text }), "run")),
  queued: () => Effect.succeed([]),
  revise: () => Effect.succeed(false),
  hurry: () => Effect.void,
  stop: () => Effect.void,
  spawn: () => Effect.succeed("new"),
  place: () => Effect.void,
  retire: () => Effect.void,
  hardware: () => Effect.succeed(unknownHardware),
  needsReview: () => (costly ? "long" : null),
  review: async () => ({ answer: "VERDICT: GO", tokens: 1, minutes: 1 }),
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
        said: () => said,
        startCleanup: () => Effect.void,
        cleaning: () => false,
      },
      input as GoalActionInput,
      by === "owner" ? { kind: "owner" } : { kind: "session", threadId: "manager" },
    ),
  );
const report = (input: GoalReport, id = "cars") => applyReport(store, id, input, now, said);
const says = (text: string) => {
  now += MINUTE;
  said.push({ at: new Date(now).toISOString(), where: "Cars", text });
};
const tick = () => Effect.runPromise(engine.tick);
const items = (kind = "question") => store.listItems(goalId).filter((i) => i.kind === kind);
const open = () => items().filter((i) => i.status === "open");
const wakes = () =>
  store
    .listWakes()
    .map((w) => w.text)
    .join("\n");
const version = () => store.listAgreed(goalId).at(-1)!.version;
const films = () => store.listTasks(goalId).find((t) => t.threadId === "cars")!;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "agreed-"));
  plan = join(dir, "PLAN.md");
  writeFileSync(plan, PLAN);
  store = new GoalStore(join(dir, "goals.sqlite"));
  store.setMeta("manager", "manager");
  now = Date.now();
  bootedAt = 0;
  sent = [];
  said = [];
  costly = false;
  session = {
    ...{ exists: true, idle: true, busy: null, hasHistory: false, latestRunStatus: null },
    ...{ latestRunRequestedAt: null, latestRunCompletedAt: null, lastOwnerMessageAt: null },
  };
  engine = makeGoalEngine(store, runtime);
  goalId = (await act({
    action: "save_goal",
    title: "Ten new Cars films",
    result: "Ten films, 18 to 27, made to the ten agreed stories",
    doneWhen: ["Ten finished 4K films", "Each follows its story in PLAN.md"],
    boundaries: "Stay close to the Cars films.",
    agreed: [`${plan}#The ten`],
  }))!.goalId!;
  await act({ action: "approve", goalId, text: "go ahead with the ten stories" });
  await act({ action: "save_task", goalId, title: "Make the films", sessionId: "cars" });
  await tick();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// The chat of 25 December, shortened.
const chatter = () => {
  says("have a subagent continue building the scenes");
  says(
    "Full judgment and ownership. Get this done as fast as possible. Figure out which box is optimal, and you have full permission and judgment to continue. Whether you want to build it out on here first and then move to the box, whatever is the most efficient. any questions? if everything is clear update goal and proceed.",
  );
  says("cpu performance of xeon vs the 5900x. do you think there will be a bottleneck again?");
  says("what system are we renting?");
  says("proceed autonomously. Work until all 10 films are finished");
  says("Concisely, what are the stories they are working on? are they the same as the 10 i sent?");
};
const SWAP = `All ten films have a builder on it. The owner was told of one change: the films become original stories with own names, paint and titles, because the scene builders were given a system instruction not to retell the Cars films. That departs from the goal's "stay close to the Cars films".`;

describe("the agreed result", () => {
  it("1. the 05:21 report becomes a question to the owner, and nothing is released", () => {
    chatter();
    const reply = report({ state: "changed", text: SWAP });
    const [asked] = open();
    expect(asked).toMatchObject({ forManager: false, parts: [], text: SWAP });
    expect(reply).toContain(asked!.id);
    expect(reply).toContain("build no replacement");
    expect(wakes()).not.toContain("the owner changed");
    expect(version()).toBe(2);
    // The same with the parts named, and with the go-ahead of that morning as the reason.
    for (const quote of ["you have full permission and judgment to continue", said[4]!.text]) {
      report({ state: "changed", text: `They said "${quote}"`, about: "Films 18 to 27" });
      expect(open().at(-1)!.parts).toHaveLength(10);
    }
    expect(version()).toBe(2);
    expect(() => report({ state: "done", text: "ten films", version: 2, deviations: [] })).toThrow(
      /while the owner decides/,
    );
    // Said again, it is still one question.
    report({ state: "changed", text: SWAP });
    expect(open()).toHaveLength(2);
  });

  it("2. a real change by the owner still goes through, for the part they named", async () => {
    chatter();
    says("actually make film 18 a storm chase in the rain. the rest is good");
    const text = `"make film 18 a storm chase in the rain"`;
    expect(() => report({ state: "changed", text })).toThrow(/Name in about/);
    expect(report({ state: "changed", text, about: "Film 18" })).toContain("Recorded");
    expect(open()).toEqual([]);
    expect(wakes()).toContain("“actually make film 18 a storm chase in the rain.”");
    expect(store.listAgreed(goalId).at(-1)).toMatchObject({ version: 3, parts: ["Film 18"] });
    // The box was theirs to choose, in the owner's own words.
    expect(
      report({
        state: "changed",
        text: `Moved to another box: "Figure out which box is optimal, and you have full permission and judgment to continue."`,
        about: "the box",
      }),
    ).toContain("Recorded");
    // Those words don't reach the other films.
    report({ state: "changed", text, about: "Film 19" });
    expect(open().map((i) => i.parts)).toEqual([["Film 19"]]);
  });

  it("3. unrelated chat, trust, silence and helpers release nothing", async () => {
    report({ state: "question", text: "Film 18 can't be made as agreed.", parts: ["Film 18"] });
    const [{ id }] = open() as [GoalItem];
    chatter();
    for (const { text } of said)
      expect(() => report({ state: "answered", text: `"${text}"` })).toThrow(/finds no message/);
    expect(() => report({ state: "answered", text: "The owner said film 18 is fine" })).toThrow();
    await expect(act({ action: "answer", itemId: id, text: "Yes, go on" })).rejects.toThrow(
      /Only the owner decides/,
    );
    await expect(
      act({ action: "save_task", goalId, title: "Film 18 again", itemId: id }),
    ).rejects.toThrow(/Only the owner settles/);
    await expect(act({ action: "finish", goalId, text: "ok" })).rejects.toThrow(/still decides/);
    now += 3 * 24 * 60 * MINUTE;
    await tick();
    expect(open().map((i) => i.id)).toEqual([id]);
  });

  it("4. an edited plan starts no costly work and can't be reported done", async () => {
    costly = true;
    await act({ action: "save_task", goalId, title: "Render", sessionId: "render" });
    const render = () => store.listTasks(goalId).find((t) => t.threadId === "render")!;
    // Notes, a new status and another order of work are no change to the stories.
    writeFileSync(
      plan,
      PLAN.replace("on hold", "going").replace("last lap.", "last lap.\n\nBuilt, 40 MB."),
    );
    expect(report({ state: "round", text: "Film 18 built" })).not.toContain("agreed");
    writeFileSync(plan, PLAN.replace("Storm hits the wall", "A blue car hits a tree"));
    expect(report({ state: "round", text: "Film 18 built" })).toContain("Storm hits the wall");
    for (let i = 0; i < 20; i++) {
      now += MINUTE;
      await tick();
    }
    expect(render()).toMatchObject({ status: "waiting" });
    expect(render().wait).toContain("changed without the owner");
    expect(sent.filter((m) => m.text.includes("doesn't start"))).toHaveLength(1);
    const done = { state: "done", text: "ten films", version: 2, deviations: [] } as const;
    expect(() => report(done)).toThrow(/Storm hits the wall/);
    expect(readFileSync(plan, "utf8")).toContain("A blue car");
    // The owner's decision on that film frees that film only.
    says("film 18: a blue car hits a tree, good idea");
    report({ state: "changed", text: `"a blue car hits a tree, good idea"`, about: "Film 18" });
    expect(report({ ...done, version: 3 })).toContain("Recorded");
    now += 20 * MINUTE;
    await tick();
    await tick();
    expect(render().status).toBe("working");
  });

  it("5. a helper's different story that arrives as done is a question, not a result", async () => {
    const done = { state: "done", text: "Ten films are finished", files: ["/x/18.mp4"] } as const;
    expect(() => report(done)).toThrow(/add version: 2 and deviations/);
    expect(() => report({ ...done, version: 1, deviations: [] })).toThrow(/version: 2/);
    const deviations = [{ part: "Film 18", text: "the helper made a tree crash instead" }];
    expect(report({ ...done, version: 2, deviations })).toContain("Not done yet");
    expect(films().status).toBe("working");
    expect(open()[0]).toMatchObject({ forManager: true, parts: null, files: ["/x/18.mp4"] });
    const text = "Film 18 crashes into a tree. Keep that?";
    await act({ action: "answer", itemId: open()[0]!.id, askOwner: true, text });
    expect(open()[0]).toMatchObject({ text, parts: ["Film 18"], files: ["/x/18.mp4"] });
    await act({ action: "answer", itemId: open()[0]!.id, text: "no, make the original" }, "owner");
    expect(report({ ...done, version: 3, deviations })).toMatch(
      /The owner answered this.*no, make the original/,
    );
    expect(open()).toEqual([]);
    report({ state: "question", text: "The tree again?", parts: ["Film 18"] });
    await act({ action: "answer", itemId: open()[0]!.id, text: "fine, leave the tree" }, "owner");
    expect(report({ ...done, version: 4, deviations })).toContain("Recorded");
    expect(films()).toMatchObject({ status: "done" });
    expect(films().summary).toMatch(/Not as first agreed, Film 18:.*fine, leave the tree/);
  });

  it("6. a restart while blocked keeps the hold and carries the rest on", async () => {
    report({ state: "question", text: "Film 18 can't be made as agreed.", parts: ["Film 18"] });
    const [{ id }] = open() as [GoalItem];
    bootedAt = now + MINUTE;
    now += 2 * MINUTE;
    session = {
      ...session,
      ...{ hasHistory: true, latestRunStatus: "cancelled", latestRunCompletedAt: bootedAt },
    };
    store.close();
    store = new GoalStore(join(dir, "goals.sqlite"));
    engine = makeGoalEngine(store, runtime);
    sent = [];
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("agreed result is version 2");
    expect(sent[0]!.text).toContain(`${id}: Film 18`);
    expect(open().map((i) => i.id)).toEqual([id]);
    expect(heldReminder(store, "cars")).toContain("Film 18");
    // Paused, sent back or on its way to a new conversation, it hears the same.
    await act({ action: "pause", goalId });
    await act({ action: "resume", goalId });
    session = { ...session, latestRunStatus: "completed" };
    await tick();
    expect(sent.at(-1)!.text).toContain(`${id}: Film 18`);
  });

  it("7. an answer on one film frees that film only", async () => {
    report({ state: "question", text: "These two can't be made.", parts: ["Films 24 and 25"] });
    const [{ id }] = open() as [GoalItem];
    await act({ action: "answer", itemId: id, text: "24: ok, make it a night chase" }, "owner");
    expect(open()).toMatchObject([{ id, parts: ["Film 25"] }]);
    expect(sent.at(-1)!.text).toMatch(/decided on Film 24[^]*Still for the owner[^]*Film 25/);
    // The other one in chat, passed on by the manager.
    says("for film 25 keep what we agreed");
    await act({ action: "answer", itemId: id, text: `"for film 25 keep what we agreed"` });
    expect(open()).toEqual([]);
    const done = { state: "done", text: "done", version: version() } as const;
    expect(report({ ...done, deviations: [{ part: "Film 25", text: "a day chase" }] })).toContain(
      "Not done yet",
    );
    expect(open()).toMatchObject([{ about: "Film 25", forManager: true }]);
  });
});

describe("the manager's edits of an approved goal", () => {
  it("need the owner's words on what they change", async () => {
    chatter();
    const result = "Ten films with original stories and own names";
    await expect(act({ action: "save_goal", goalId, result })).rejects.toThrow(/owner agreed/);
    await expect(
      act({ action: "save_goal", goalId, result, text: `"${said[1]!.text}"` }),
    ).rejects.toThrow(/owner agreed the result/);
    const lines = store.getGoal(goalId)!.doneWhen;
    await expect(
      act({ action: "save_goal", goalId, doneWhen: [`${lines[0]!.id}: ${lines[0]!.text}`] }),
    ).rejects.toThrow(lines[1]!.id);
    expect(store.getGoal(goalId)!.result).toContain("agreed stories");
    says("lets do original stories with their own names after all");
    await act({
      action: "save_goal",
      goalId,
      result,
      text: `"original stories with their own names"`,
    });
    expect(store.getGoal(goalId)!.result).toBe(result);
    expect(store.listAgreed(goalId).at(-1)!.words).toBe(said.at(-1)!.text);
  });

  it("are free for the plan, more requirements and the title", async () => {
    await act({
      ...{ action: "save_goal", goalId, title: "Cars films", approach: "two at a time" },
      doneWhen: [...store.getGoal(goalId)!.doneWhen.map((c) => c.text), "Thumbnails are ready"],
    });
    expect(store.getGoal(goalId)!.doneWhen).toHaveLength(3);
    expect(version()).toBe(2);
  });
});

describe("found by the reviewer", () => {
  const ask = (parts: readonly string[], text = "It can't be made as agreed.") => {
    report({ state: "question", text, parts });
    return open().at(-1)!.id;
  };
  const deviates = (part: string) =>
    report({
      ...{ state: "done", text: "done", version: version() },
      deviations: [{ part, text: "a tree crash" }],
    });

  it("only a clear yes on that part lets it differ", async () => {
    for (const [words, passes] of [
      ["I don't want that, film 18 needs the wall crash", false],
      ["never, make the wall crash", false],
      ["film 18: hmm, a tree", false],
      ["Keep all of it as we agreed.", false],
      ["Yes to all of it, do this instead.", true],
      ["yes keep it", true],
      ["no problem, that's fine", true],
    ] as const) {
      await act({ action: "answer", itemId: ask(["Film 18"]), text: words }, "owner");
      const task = films();
      const reply = deviates("Film 18");
      expect([words, reply.startsWith("Recorded")]).toEqual([words, passes]);
      if (passes) store.updateTask(task.id, { status: "working" });
      else for (const i of open()) store.closeItem(i.id, null);
    }
  });

  it("each part gets its own answer, and one that points at none is asked again", async () => {
    const id = ask(["Films 24 and 25"]);
    const reply = (text: string) => act({ action: "answer", itemId: id, text }, "owner");
    await expect(reply("the second one is fine")).rejects.toThrow(/Say which/);
    await reply("24 is all good, not the others yet");
    expect(open()).toMatchObject([{ parts: ["Film 25"] }]);
    const both = ask(["Films 26 and 27"]);
    await act({ action: "answer", itemId: both, text: "26: no. film27: ok" }, "owner");
    expect(open().map((i) => i.id)).toEqual([id]);
    expect(partsAnswered(["Film 24", "Film 25"], "film25 yes")).toEqual(["Film 25"]);
    store.closeItem(id, null);
    expect(deviates("Film 26")).toContain("Not done yet");
    for (const i of open()) store.closeItem(i.id, null);
    expect(deviates("Film 27")).toContain("Recorded");
  });

  it("applies a board UI answer with allParts and 'otherwise good with everything' to all open parts", async () => {
    const id = ask(["AI target from every v1 shot", "Mesa shot"]);
    await act(
      {
        action: "answer",
        itemId: id,
        text: "mostly good. careful with running the minecraft shots through the AI filter",
        allParts: true,
      },
      "owner",
    );
    expect(open()).toEqual([]);
    expect(sent.at(-1)!.text).toContain("AI target from every v1 shot, Mesa shot");
    expect(sent.at(-1)!.text).not.toContain("Still for the owner");

    // Even without allParts, mentioning one part plus "otherwise good with everything" resolves all parts.
    expect(
      partsAnswered(
        ["AI target from every v1 shot", "Mesa shot"],
        "mostly good. careful with running the minecraft shots through the AI filter, otherwise good with everything",
      ),
    ).toEqual(["AI target from every v1 shot", "Mesa shot"]);
  });

  it("a plain question about a film doesn't let it differ", () => {
    report({ state: "question", ask: "owner", text: "Film 18: is a tree crash okay?" });
    says("yes, ok?");
    report({ state: "answered", text: `"yes, ok?"` });
    expect(open()).toEqual([]);
    expect(deviates("Film 18")).toContain("Not done yet");
  });

  it("trust or a passing mention ends no hold", () => {
    const id = ask([], "The owner gave full permission and judgment to continue, so a tree crash.");
    says("again, you have full permission and judgment to continue");
    expect(() => report({ state: "answered", text: said[0]!.text, about: id })).toThrow();
    const film = ask(["Film 18"]);
    says("send me film 18 when the render is ready");
    expect(() => report({ state: "answered", text: said[1]!.text, about: film })).toThrow();
  });

  it("the manager replaces neither the result nor a kept plan with other words", async () => {
    says("Work until all 10 films are finished");
    says("cpu performance of xeon vs the 5900x is fine");
    const result = "Ten films with original stories and own names";
    await expect(
      act({ action: "save_goal", goalId, result, text: said[0]!.text }),
    ).rejects.toThrow();
    writeFileSync(plan, PLAN.replace("Storm hits the wall", "A blue car hits a tree"));
    const keep = (text: string) =>
      act({ action: "save_goal", goalId, agreed: [`${plan}#The ten`], text });
    await expect(keep(said[1]!.text)).rejects.toThrow(/Jackson Storm/);
    store.updateTask(films().id, { status: "gate", files: [plan] });
    await act({ action: "save_task", goalId, title: "More" });
    await act({ action: "accept", taskId: films().id, text: "ok" });
    expect(store.listAgreed(goalId).at(-1)!.files[0]!.text).toContain("Storm hits the wall");
    says("film 18 can be the blue car");
    await keep(said[2]!.text);
    expect(store.listAgreed(goalId).at(-1)!.files[0]!.text).toContain("A blue car");
  });

  it("an answer settles any part by whatever name, and the line it is about", async () => {
    for (const part of ["The story", "r-1a2b3c", "4K"]) {
      await act({ action: "answer", itemId: ask([part]), text: "fine, go ahead" }, "owner");
      expect([part, deviates(part).slice(0, 8)]).toEqual([part, "Recorded"]);
      store.updateTask(films().id, { status: "working" });
    }
    writeFileSync(plan, PLAN.replace("hits the wall", "hits a tree"));
    await act({ action: "answer", itemId: ask(["the wall"]), text: "ok, use a tree" }, "owner");
    expect(deviates("the wall")).toContain("Recorded");
  });

  it("understands real answers in chat", () => {
    for (const words of [
      "do it",
      "do it like the second one",
      "can you use the blue one",
      "option 2",
    ]) {
      report({ state: "question", ask: "owner", text: "Which one?" });
      says(words);
      expect(report({ state: "answered", text: `The owner: "${words}"` })).toContain("Recorded");
    }
    says("can you make film 18 a storm chase");
    report({ state: "changed", text: said.at(-1)!.text, about: "Film 18" });
    says("make it a bit darker please");
    const text = said.at(-1)!.text;
    expect(() => report({ state: "changed", text, about: "the lighting of the garage" })).toThrow(
      /the way they called it/,
    );
    expect(open()).toEqual([]);
  });

  it("reads a long list at once, and lets nobody finish the goal around a hold", async () => {
    const list = Array.from({ length: 30 }, (_, i) => i + 18).join(", ");
    const at = performance.now();
    expect(splitParts([`Films ${list} stories`])).toHaveLength(1);
    expect(splitParts([`Films ${list}`])).toHaveLength(30);
    expect(performance.now() - at).toBeLessThan(100);
    ask(["Film 18"]);
    const other = (await act({ action: "save_task", goalId, title: "Other", sessionId: "x" }))!;
    store.updateTask(films().id, { status: "cancelled" });
    store.updateTask(other.taskId!, { status: "gate" });
    await expect(act({ action: "accept", taskId: other.taskId!, text: "ok" })).rejects.toThrow(
      /still decides/,
    );
    expect(store.getTask(other.taskId!)!.status).toBe("gate");
  });
});

it("keeps a timing courtesy on a switch instruction and excludes actual questions", () => {
  const order = "when convenient, switch all dev work to opus 5.6";
  says("fix our workflow\n" + order);
  expect(quotedFrom(said, order)).toMatchObject([{ words: order }]);
  for (const question of [
    "when should we switch dev work to Opus",
    "when convenient, should we switch models",
    "when convenient, switch providers?",
    "when convenient, can I change the model",
    "when the owner approves, switch providers",
  ]) {
    says(question);
    expect(quotedFrom(said, question)).toEqual([]);
  }
});

it("finds whole sentences of the owner, never a part that turns them around", () => {
  says("don't change film 18. film 19 can go");
  expect(quotedFrom(said, `"change film 18"`)).toMatchObject([{ words: "don't change film 18." }]);
  expect(quotedFrom(said, `"film 18 can go"`)).toEqual([]);
});

it("tells parts apart by their number or their name", () => {
  expect(splitParts(["Films 24 and 25", "the box"])).toEqual(["Film 24", "Film 25", "the box"]);
  expect(splitParts(["Films 18-20"])).toEqual(["Film 18", "Film 19", "Film 20"]);
  for (const [part, words, about] of [
    ["Film 18", "make 18 longer", true],
    ["Film 24", "render at 24 fps, topped it up to $24 on 24 december", false],
    ["Film 18: The King Crash", "the king crash one should be shorter", true],
    ["Film 18: The King Crash", "19 is the king crash that never ends", false],
    ["all films", "work until all films are finished", false],
    ["the ending music", "different music at the ending please", true],
  ] as const)
    expect([part, words, names(part, words)]).toEqual([part, words, about]);
  expect(partsAnswered(["Film 24", "Film 25"], "ok")).toHaveLength(2);
  expect(partsAnswered(["Film 24", "Film 25"], "25 yes")).toEqual(["Film 25"]);
});

describe("mid-turn owner steering and single-part chat replies (CCGT incident)", () => {
  const ccgtSteer =
    "the mesh of the model itself looks worse than the original model we were using. Consider aligning your clean topology to the original download, then refining based on blueprints and references. atm it looks really bad. also remove the stripes and other random stuff you added that doesnt match the original";

  it("returns an actionable error without opening a hold when changed quotes a real directive under a mismatched 2-word label", () => {
    now += MINUTE;
    said.push({ at: new Date(now).toISOString(), thread: "cars", where: "Cars", text: ccgtSteer });
    expect(() =>
      report({
        state: "changed",
        about: "Body mesh",
        text: `The owner wrote in chat: "${ccgtSteer}". Aligning to the original download.`,
      }),
    ).toThrow(/no hold was opened.*Body mesh.*only matched: mesh.*the way they called it/i);
    expect(open()).toEqual([]);

    // Re-calling with the owner's own wording ("mesh") succeeds cleanly with zero hold.
    expect(
      report({
        state: "changed",
        about: "mesh",
        text: `The owner wrote in chat: "${ccgtSteer}". Aligning to the original download.`,
      }),
    ).toContain("Recorded with the owner's words");
    expect(open()).toEqual([]);
  });

  it("accepts a plain yes/no chat reply on a single-part sole hold in the same thread, but not from another thread or multi-hold", () => {
    report({ state: "question", text: "Align the body mesh?", parts: ["Body mesh"] });
    const [holdItem] = open();
    expect(holdItem).toBeDefined();

    // A "yes" in the manager's thread does NOT close a hold in the session's thread.
    now += MINUTE;
    said.push({
      at: new Date(now).toISOString(),
      thread: "manager",
      where: "Manager",
      text: "yes",
    });
    expect(() => report({ state: "answered", text: '"yes"', about: holdItem!.id })).toThrow(
      /finds no message/,
    );
    expect(open()).toHaveLength(1);

    // A "yes" in the session's own thread settles the single-part sole hold cleanly.
    now += MINUTE;
    said.push({ at: new Date(now).toISOString(), thread: "cars", where: "Cars", text: "yes" });
    expect(report({ state: "answered", text: '"yes"', about: holdItem!.id })).toContain(
      "Recorded: “yes”",
    );
    expect(open()).toEqual([]);

    // When two holds are open at once in the same thread, plain "yes" is rejected as ambiguous.
    report({ state: "question", text: "Change hood?", parts: ["Hood"] });
    report({ state: "question", text: "Change wing?", parts: ["Wing"] });
    const [firstHold] = open();
    now += MINUTE;
    said.push({ at: new Date(now).toISOString(), thread: "cars", where: "Cars", text: "yes" });
    expect(() => report({ state: "answered", text: '"yes"', about: firstHold!.id })).toThrow(
      /finds no message/,
    );
  });

  it("does not use a yes about another subject as permission for the only hold", () => {
    report({ state: "question", text: "Replace the rear wing?", parts: ["Rear wing"] });
    says("Yes, change the lighting");
    expect(() => report({ state: "answered", text: said.at(-1)!.text })).toThrow(
      /finds no message/,
    );
    expect(open()).toHaveLength(1);
    expect(allowed(store, goalId, "Rear wing")).toBeNull();
  });

  it("records a direct no reply in chat on a single-part hold without allowing deviation", () => {
    report({ state: "question", text: "Replace the rear wing?", parts: ["Rear wing"] });
    const [holdItem] = open();
    now += MINUTE;
    said.push({
      at: new Date(now).toISOString(),
      thread: "cars",
      where: "Cars",
      text: "no, keep the original",
    });
    expect(
      report({ state: "answered", text: '"no, keep the original"', about: holdItem!.id }),
    ).toContain("Recorded");
    expect(open()).toEqual([]);
    expect(
      report({
        state: "done",
        text: "done",
        version: version(),
        deviations: [{ part: "Rear wing", text: "replaced it" }],
      }),
    ).toContain("Not done yet");
  });
});

describe("Terraris revamp, i-21c279f9 and i-532f8afa", () => {
  const parts = [
    "Photorealism score",
    "Made with Terraris",
    "Terraris package",
    "Motion previews",
    "Small changes to the accepted looks",
  ];
  const proposal = () =>
    store.addItem({
      goalId,
      taskId: films().id,
      kind: "question",
      parts,
      text: "Eight-shot preview below 8.5 with changes to the package",
      files: ["eight-shot.mp4"],
      createdAt: now,
    });
  const text = "The 17-cut revamp replaces the eight-shot preview. All quality checks remain.";
  it("withdraws only the retired cut through the manager, once, without agreeing to exceptions", async () => {
    const old = proposal();
    const other = store.addItem({
      goalId,
      taskId: films().id,
      kind: "question",
      parts: ["Preview approval"],
      text: "Approve before rendering?",
    });
    says("i believe i already weighed in on this. terraris should be working on the revamp.");
    await expect(
      act({ action: "answer", itemId: old.id, text: said.at(-1)!.text }),
    ).rejects.toThrow(/Only the owner/);
    const before = store.listAgreed(goalId);
    const withdraw = () => act({ action: "withdraw", itemId: old.id, text });
    await withdraw();
    await withdraw();
    expect(store.getItem(old.id)).toEqual({
      ...old,
      status: "closed",
      closedAt: expect.any(Number),
      answer: expect.stringContaining(text),
    });
    expect(store.listAgreed(goalId)).toEqual(before);
    expect(open()).toEqual([other]);
    expect(sent.filter((s) => s.text.includes(text))).toHaveLength(1);
  });

  it("withdraws the duplicate in the asking session after a version update, preserving proof across restart", async () => {
    const old = proposal();
    const taskId = films().id;
    const duplicate = store.addItem({
      goalId,
      taskId,
      kind: "question",
      parts: ["Creative direction of the 17-cut revamp"],
      text: "The owner asked for a revamp.",
    });
    store.addProof({
      goalId,
      taskId,
      criterionId: null,
      text: "Preview test",
      proof: "preview.log",
      at: now,
      wording: "Preview",
    });
    const proof = store.listProofs(goalId);
    const prior = version();
    await act(
      { action: "save_goal", goalId, result: "17-cut revamp with the same quality checks" },
      "owner",
    );
    expect(version()).toBeGreaterThan(prior);
    const before = store.listAgreed(goalId);
    const withdraw = (about: string) => report({ state: "withdraw", about, text });
    withdraw(duplicate.id);
    expect(open()).toEqual([old]);
    withdraw(old.id);
    store.close();
    store = new GoalStore(join(dir, "goals.sqlite"));
    expect(withdraw(old.id)).toContain("Already withdrawn");
    expect(store.listWakes().filter((w) => w.text.includes(old.id))).toHaveLength(1);
    expect(store.listAgreed(goalId)).toEqual(before);
    expect(store.listProofs(goalId)).toEqual(proof);
    for (const part of parts) expect(allowed(store, goalId, part)).toBeNull();
    expect(() => report({ state: "done", text: "ok", version: prior, deviations: [] })).toThrow(
      /version/,
    );
    expect(() =>
      report({
        state: "done",
        text: "Retry old preview",
        version: prior,
        deviations: [{ part: parts[0]!, text: "7.05" }],
      }),
    ).toThrow(/version/);
    expect(open()).toEqual([]);
    const retry = () =>
      report({
        state: "done",
        text: "ok",
        version: version(),
        deviations: [{ part: parts[0]!, text: "7.05" }],
      });
    expect(retry()).toContain("Not done yet");
    const reopened = open()[0]!;
    expect(retry()).toContain(reopened.id);
    expect(open()).toEqual([reopened]);
  });

  it("keeps unrelated tasks, direct answers and non-proposals out of withdrawal", async () => {
    const old = proposal();
    const other = store.createTask(goalId, { title: "Another cut" });
    const hold = store.addItem({
      goalId,
      taskId: other.id,
      kind: "question",
      parts: ["Audio"],
      text: "Different music?",
    });
    const gate = store.addItem({
      goalId,
      taskId: films().id,
      kind: "question",
      text: "Rent a machine?",
    });
    for (const about of [hold.id, gate.id, ""])
      expect(() => report({ state: "withdraw", about, text })).toThrow();
    await expect(act({ action: "withdraw", itemId: gate.id, text })).rejects.toThrow();
    await act(
      { action: "answer", itemId: old.id, text: "Keep as agreed", allParts: true },
      "owner",
    );
    await expect(act({ action: "withdraw", itemId: old.id, text })).rejects.toThrow(
      /already settled/,
    );
    expect(store.getItem(old.id)?.answer).toBe("Keep as agreed");
    expect(open()).toEqual([hold, gate]);
  });

  it("keeps a partial branding approval separate from the remaining package hold", () => {
    const old = proposal();
    says("Yes, use the Made with Terraris credit");
    report({ state: "answered", about: old.id, text: said.at(-1)!.text });
    expect(store.getItem(old.id)?.parts).toEqual(
      parts.filter((part) => part !== "Made with Terraris"),
    );
    report({ state: "withdraw", about: old.id, text });
    expect(allowed(store, goalId, "Terraris package")).toBeNull();
    expect(allowed(store, goalId, "Terraris")).toBeNull();
    expect(allowed(store, goalId, "Made with Terraris")).toContain("Yes");
  });

  it("does not treat a general project direction as permission at completion", () => {
    const old = proposal();
    const words = "Yes, let Terraris work on the revamp";
    says(words);
    store.addAgreed({ goalId, words, parts: null });
    report({ state: "withdraw", about: old.id, text });
    const before = version();
    const part = "Made with Terraris";
    const result = report({
      state: "done",
      text: "Ready",
      version: before,
      deviations: [{ part, text: words }],
    });
    expect(result).toContain("Not done yet");
    expect(open()[0]).toMatchObject({ about: part, forManager: true });
    expect(version()).toBe(before);
    expect(allowed(store, goalId, part)).toBeNull();
  });

  it("does not open a duplicate for a direction already incorporated by the manager", () => {
    const old = proposal();
    const words =
      "i want gpt 6.3 astra to do its own pass of the revamp and to use its full judgement";
    says(words);
    store.addAgreed({ goalId, words, parts: null });
    const before = store.listAgreed(goalId);
    const reply = report({
      state: "changed",
      about: "Creative direction of the 17-cut revamp",
      text: `The owner said “${words}”.`,
    });
    expect(open()).toEqual([old]);
    expect(store.listAgreed(goalId)).toEqual(before);
    expect(reply).toContain("Already recorded");
  });

  it("does not turn a missing manager quote into another owner question", () => {
    const old = proposal();
    expect(() =>
      report({
        state: "changed",
        about: "Creative direction of the 17-cut revamp",
        text: "The owner said “i want gpt 6.3 astra to do its own pass of the revamp and to use its full judgement”.",
      }),
    ).toThrow(/no hold/i);
    expect(open()).toEqual([old]);
  });
});

describe("manager chat decisions, #46", () => {
  const keep =
    "Keep the agreed Terraris photorealism score, Terraris package, motion previews and small changes to the accepted looks unchanged for the retired cut.";
  const approve =
    "Approve supplementary Unreal timings for r-177432 and r-b23e5b with both D3D12 crashes recorded as failures.";
  const terraris = [
    "Photorealism score",
    "Terraris package",
    "Motion previews",
    "Small changes to the accepted looks",
  ];
  const timings = ["r-177432", "r-b23e5b"];
  const hold = (parts: readonly string[]) => {
    report({ state: "question", parts, text: "Depart from the agreed result?" });
    return open().at(-1)!.id;
  };
  const answer = (itemId: string, words: string) => {
    says(words);
    said[said.length - 1] = { ...said.at(-1)!, thread: "manager", where: "Manager" };
    return act({ action: "answer", itemId, text: `“${words}”` });
  };

  for (const [incident, parts, words, approved] of [
    ["i-21c279f9", terraris, keep, false],
    ["i-e46246fe", timings, approve, true],
  ] as const) {
    for (const prior of [0, 1]) {
      it(`replays ${incident} with ${prior} part already decided`, async () => {
        const remaining = parts.slice(prior);
        const id = hold(remaining);
        if (prior) store.addAgreed({ goalId, words, parts: parts.slice(0, prior) });
        const before = store.listAgreed(goalId);
        await answer(id, words);
        expect(store.getItem(id)).toMatchObject({ status: "closed", answer: words });
        expect(store.listAgreed(goalId).slice(0, -1)).toEqual(before);
        expect(store.listAgreed(goalId).at(-1)).toMatchObject({ words, parts: remaining });
        for (const part of parts)
          expect(allowed(store, goalId, part)).toBe(approved ? words : null);
        expect(allowed(store, goalId, "Made with Terraris")).toBeNull();
        expect(allowed(store, goalId, "r-b23e5c")).toBeNull();
        await expect(act({ action: "answer", itemId: id, text: words })).rejects.toThrow();
        expect(version()).toBe(before.length + 1);
      });
    }
  }

  it("keeps mixed decisions separate in both directions and leaves unrelated parts open", async () => {
    const id = hold([...timings, ...terraris]);
    const mixed =
      "Approve r-177432 and keep r-b23e5b unchanged. Keep motion previews, but approve the Terraris package.";
    await answer(id, mixed);
    expect(open()).toMatchObject([
      { parts: ["Photorealism score", "Small changes to the accepted looks"] },
    ]);
    for (const part of ["r-177432", "Terraris package"])
      expect(allowed(store, goalId, part)).toBe(mixed);
    for (const part of ["r-b23e5b", "Motion previews"])
      expect(allowed(store, goalId, part)).toBeNull();
  });

  it("does not grant an ID exception on a direct yes or a changed suffix", async () => {
    const id = hold(["r-b23e5b"]);
    says("yes");
    expect(() => report({ state: "answered", about: id, text: "yes" })).toThrow(/finds no message/);
    expect(open()).toMatchObject([{ id }]);
    const reply = "Reject r-177432, but approve r-b23e5b.";
    await answer(id, reply);
    expect(allowed(store, goalId, "r-177432")).toBeNull();
    expect(allowed(store, goalId, "r-b23e5b")).toBe(reply);
  });

  it("never broadens an explicit list to another requirement or a matching number", () => {
    expect(partsAnswered([...timings, "r-aabbcc"], approve)).toEqual(timings);
    expect(partsAnswered(["r-b23e5b"], "Approve r-b23e5c.")).toBeNull();
    expect(names("Film 177432", approve)).toBe(false);
    expect(names("r-B23E5B", approve)).toBe(true);
    expect(names("abcdef", "Approve r-abcdef.")).toBe(false);
  });

  it("keeps an exception out of the list even when the first mention was affirmative", async () => {
    const id = hold(timings);
    const words = "Approve r-177432 and r-b23e5b except for r-b23e5b.";
    await answer(id, words);
    expect(open()).toMatchObject([{ parts: ["r-b23e5b"] }]);
    expect(allowed(store, goalId, "r-177432")).toBe(words);
    expect(allowed(store, goalId, "r-b23e5b")).toBeNull();
  });

  it("requires whole requirement IDs and leaves exceptions undecided", async () => {
    const id = hold(timings);
    for (const words of [
      "Approve 177432 and b23e5b.",
      "Approve t-177432 and r-b23e5b0.",
      "Approve r-177432-extra and other-r-b23e5b.",
    ]) {
      await expect(answer(id, words)).rejects.toThrow(/Only the owner/);
    }
    await answer(id, "Approve r-177432 except for r-b23e5b.");
    expect(open()).toMatchObject([{ parts: ["r-b23e5b"] }]);
    expect(allowed(store, goalId, "r-b23e5b")).toBeNull();
    expect(allowed(store, goalId, "177432")).toBeNull();
  });

  it("does not transfer a general yes, trust, an unrelated instruction or an agent quote to the remaining part", async () => {
    const id = hold(["r-b23e5b"]);
    const before = version();
    await expect(act({ action: "answer", itemId: id, text: approve })).rejects.toThrow(
      /Only the owner/,
    );
    for (const words of [
      "Yes.",
      "Use your full judgment on r-b23e5b.",
      "I trust you to approve r-b23e5b at your discretion.",
      "Approve r-177432, send me r-b23e5b tomorrow.",
      "Approve r-177432 and send me r-b23e5b tomorrow.",
      "Use r-b23e5b as a reference.",
      "Yes please show me r-b23e5b.",
      "Can we approve r-b23e5b?",
      "Approve the build. Show me r-b23e5b.",
    ]) {
      await expect(answer(id, words)).rejects.toThrow(/Only the owner/);
    }
    expect(version()).toBe(before);
    expect(open()).toMatchObject([{ id }]);
    expect(allowed(store, goalId, "r-b23e5b")).toBeNull();
  });
});

describe("work reported done that is only unmet", () => {
  // i-8197d093, as its session reported it.
  const grid = [
    [
      "r-f852e3",
      "Unmet: faint upright features remain, with no clean control and no motion approval.",
    ],
    [
      "r-0e380e",
      "Unmet: speed parity is inconclusive at Edges .6, and repeatability, preview/bake agreement and the release suite were not run. The fault test needs the private bakes.",
    ],
    ["r-16e4dd", "Unmet: no verified build or setting change was handed to Clouds or Nebula."],
  ].map(([part, text]) => ({ part: part!, text: text! }));
  // i-f55ba2c2. Its last part changes a guard, so it was never only unmet.
  const stream = [
    [
      "Repair continuous inflow and fixed-step cost",
      "Not achieved. The compatibility control only reproduces 0.9.1 in four small static scenes. V2 still loses 1,380 of 6,155 stationary-stream particles and is 1.9 to 2.7 times slower per step.",
    ],
    [
      "Qualify a pinned solver and customer packages across supported devices",
      "Not started, because there is no viable build to pin. M4, RX 7600, Windows Arc and 4060 Ti retests stay held, as the brief requires.",
    ],
    [
      "Moving-source and tapered-source comparison",
      "Moving ran only for the 7-frame safe prefix. For the tapered source, native shipping itself hit the bounds stop at frame 2, so the other builds were not run.",
    ],
    [
      "Original guards",
      "One change, for the compatibility build only: excess mesh volume stops a run only if that frame's particles also differ from native, because its mesher is newer. Count, missing-particle, escape and safety stops are unchanged.",
    ],
  ].map(([part, text]) => ({ part: part!, text: text! }));
  const done = (deviations: typeof grid) =>
    report({
      state: "done",
      text: "Handoff",
      files: ["/x/HANDOFF.md"],
      version: version(),
      deviations,
    });
  const wakesOn = (id: string) => store.listWakes().filter((w) => w.about.includes(id));

  it("goes to the manager once, with every word and every gate kept", () => {
    const before = [version(), store.getGoal(goalId)!.doneWhen];
    expect(done(grid)).toContain("The manager has this as");
    const [asked] = open() as [GoalItem];
    expect(asked).toMatchObject({ forManager: true, parts: null, files: ["/x/HANDOFF.md"] });
    for (const { part, text } of grid) {
      expect(asked.text).toContain(`${part}: ${text}`);
      expect(wakes()).toContain(text);
    }
    expect(asked.text).not.toContain("Is that what you want?");
    expect(done(grid)).toContain(`already has this as ${asked.id}`);
    expect(open()).toHaveLength(1);
    expect(wakesOn(asked.id)).toHaveLength(1);
    expect(films().status).toBe("working");
    expect([version(), store.getGoal(goalId)!.doneWhen]).toEqual(before);
  });

  it("recovers through the manager's next step, which can't waive anything", async () => {
    done(grid);
    const [asked] = open() as [GoalItem];
    await act({ action: "answer", itemId: asked.id, text: "Fine, accept it as it is." });
    expect(sent.at(-1)!.text).toContain("This waives nothing");
    const [agreed, total] = [version(), store.listWakes().length];
    // The same failure again wakes nobody and still isn't done, however often it comes.
    for (let i = 0; i < 3; i++) expect(done(grid)).toContain(`answered this as ${asked.id}`);
    expect(open()).toEqual([]);
    expect(store.listWakes()).toHaveLength(total);
    expect(films().status).toBe("working");
    expect(version()).toBe(agreed);
    for (const { part } of grid) expect(allowed(store, goalId, part)).toBeNull();
    // A different failure is news. Finished work closes it.
    expect(done(grid.slice(0, 1))).toContain("The manager has this as");
    const [next] = open() as [GoalItem];
    expect(wakesOn(next.id)).toHaveLength(1);
    expect(done([])).toContain("Recorded");
    expect(open()).toEqual([]);
    expect(films().status).toBe("done");
    expect(store.getGoal(goalId)!.doneWhen.every((c) => !c.met)).toBe(true);
  });

  it("wakes the manager once more at most when the session stops at the same failure", async () => {
    done(grid);
    const [asked] = open() as [GoalItem];
    await act({ action: "answer", itemId: asked.id, text: "Run the release suite." });
    sent = [];
    for (let i = 0; i < 60; i++) {
      now += 5 * MINUTE;
      done(grid);
      await tick();
    }
    const told = sent.filter((m) => m.threadId === "manager");
    expect(told.length).toBeLessThanOrEqual(1);
    expect(told.map((m) => m.text).join()).not.toContain("can't finish");
    expect(films().status).toBe("stuck");
  });

  it("goes on when a task of the manager has done the missing work", async () => {
    done(grid);
    const [asked] = open() as [GoalItem];
    const fix = { action: "save_task", goalId, title: "Run the suite", itemId: asked.id } as const;
    const { taskId } = (await act({ ...fix, sessionId: "suite" }))!;
    store.updateTask(taskId!, { status: "done", summary: "The suite passed." });
    await tick();
    const passed = sent.find((m) => m.threadId === "cars" && m.text.includes("The suite passed."));
    expect(passed!.text).toContain("This waives nothing");
    expect(open()).toEqual([]);
  });

  it("takes the same question back from the owner, and no other", () => {
    const text = `Made differently from what you agreed: ${grid.map((d) => `${d.part}: ${d.text}`).join("; ")}. Is that what you want?`;
    const asks = (words: string, parts: string[]) =>
      store.addItem({ goalId, taskId: films().id, kind: "question", text: words, parts });
    const old = asks(
      text,
      grid.map((d) => d.part),
    );
    const other = asks("Film 18 as a day chase?", ["Film 18"]);
    done(grid);
    expect(store.getItem(old.id)).toMatchObject({ status: "closed" });
    expect(store.getItem(old.id)!.answer).toContain("No exception granted");
    expect(store.getItem(other.id)!.status).toBe("open");
    expect(() => done([])).toThrow(/while the owner decides/);
  });

  it("asks the owner when there is no manager", () => {
    store.setMeta("manager", "");
    store.updateGoal(goalId, { managerId: null } as never);
    done(grid);
    expect(open()[0]).toMatchObject({ forManager: false, parts: grid.map((d) => d.part) });
  });

  it("asks the manager first about a changed guard, substitutes and unclear differences", () => {
    expect(done(stream)).toContain("The manager has this as");
    const [asked] = open() as [GoalItem];
    expect(open()).toHaveLength(1);
    expect(asked).toMatchObject({ forManager: true, parts: null });
    expect(asked.text).toMatch(/^Not as agreed/);
    expect(wakes()).toContain("askOwner: true");
    expect(films().status).toBe("working");
    for (const { part } of stream) expect(allowed(store, goalId, part)).toBeNull();
  });

  it("goes by the kind the session gives, whatever words it uses", () => {
    const text = "The memory guard we built stopped it; the owner's preview was used instead.";
    expect(isUnmet([{ part: "Cirque", text }])).toBe(false);
    expect(isUnmet([{ part: "Cirque", text, kind: "unmet" }])).toBe(true);
    expect(isUnmet([{ part: "Cirque", text: "Unmet: used 16 samples." }])).toBe(true);
    expect(isUnmet([{ part: "Cirque", text: "Not met, so I changed it.", kind: "proposed" }])).toBe(
      false,
    );
    expect(isUnmet([])).toBe(false);
    const mixed = [
      { part: "Film 18", text: "No render yet.", kind: "unmet" as const },
      { part: "Film 19", text: "A day chase.", kind: "proposed" as const },
    ];
    expect(done(mixed)).toContain("The manager has this as");
    expect(open()[0]!.text).toContain("Film 18 (unmet): No render yet.; Film 19 (proposed): A day");
  });

  it("puts the manager's plain question to the owner, whose words alone allow it", async () => {
    const parts = ["Film 18", "Film 19"];
    const changed = parts.map((part) => ({
      ...{ part, text: "a day chase", kind: "proposed" as const },
    }));
    done(changed);
    const [asked] = open() as [GoalItem];
    const ask = (text: string) =>
      act({ action: "answer", itemId: asked.id, askOwner: true, text } as never);
    await expect(ask(" ")).rejects.toThrow(/plain question/);
    // The owner gets words they know, so ids, paths and a missing question go back to the manager.
    await expect(ask("Films 18 and 19 play by day.")).rejects.toThrow(/I recommend/);
    await expect(ask("Keep r-1a2b3c as it is?")).rejects.toThrow(/in words/);
    await expect(ask("Keep what /home/x/out/18.mp4 shows?")).rejects.toThrow(/file paths/);
    expect(open()).toHaveLength(1);
    const before = version();
    await ask("Films 18 and 19 play by day. Keep them so?");
    expect(open()).toMatchObject([
      { text: "Films 18 and 19 play by day. Keep them so?", parts, forManager: false },
    ]);
    const [hold] = open() as [GoalItem];
    expect(version()).toBe(before);
    expect(allowed(store, goalId, "Film 18")).toBeNull();
    // Neither the session nor the manager gets around it, and nobody is asked twice.
    const wakesBefore = store.listWakes().length;
    expect(done(changed)).toContain(`already decides this as ${hold.id}`);
    expect(store.listWakes()).toHaveLength(wakesBefore);
    await expect(
      act({ action: "answer", itemId: hold.id, text: "Yes, keep both" }),
    ).rejects.toThrow(/Only the owner decides/);
    await act(
      { action: "answer", itemId: hold.id, text: "yes, keep both", allParts: true },
      "owner",
    );
    expect(films().status).toBe("working");
    expect(done(changed)).toContain("Recorded");
    expect(films().status).toBe("done");
  });

  it("shows the owner the picture that the manager explains", async () => {
    const files = ["/x/README.md", "/x/sheet.jpg", "/x/pair.jpg"];
    const deviations = [{ part: "Film 18", text: "a day chase", kind: "proposed" as const }];
    report({ state: "done", text: "Finished", files, version: version(), deviations });
    const [asked] = open() as [GoalItem];
    const ask = (more: object) =>
      act({
        ...{ action: "answer", itemId: asked.id, askOwner: true, text: "Keep the day chase?" },
        ...more,
      } as never);
    await expect(ask({ picture: "/x/other.jpg", caption: "Day" })).rejects.toThrow(/one of this/);
    await expect(ask({ picture: "/x/pair.jpg" })).rejects.toThrow(/in caption/);
    await ask({ picture: "/x/pair.jpg", caption: "Left is night, right is day." });
    expect(open()).toMatchObject([
      {
        caption: "Left is night, right is day.",
        files: ["/x/pair.jpg", "/x/README.md", "/x/sheet.jpg"],
        parts: ["Film 18"],
      },
    ]);
    // A session can explain its own picture too.
    report({ state: "look", text: "New light", files: ["/x/a.jpg"], caption: "The new light" });
    expect(items("look").at(-1)).toMatchObject({ caption: "The new light" });
  });

  it("keeps the verdicts of a report that isn't done", () => {
    const [line] = store.getGoal(goalId)!.doneWhen;
    const unmet = { item: line!.id, text: "Three of ten are finished", met: false };
    const send = () =>
      report({
        ...{ state: "done", text: "Handoff", version: version(), deviations: grid },
        evidence: [unmet, { item: line!.id, text: "Film 18 is", proof: "/x/18.mp4", met: true }],
      });
    send();
    send();
    expect(store.listProofs(goalId)).toMatchObject([{ criterionId: line!.id, text: unmet.text }]);
    expect(store.getGoal(goalId)!.doneWhen.every((c) => !c.met)).toBe(true);
  });
});

describe("the shapes of ten cards the owner got in December", () => {
  // Reworded from the board. Each was sent to the owner although it only reports what is missing
  // or was a choice for the manager to weigh first.
  const cards: ReadonlyArray<ReadonlyArray<readonly [string, string]>> = [
    [
      ["Demos", "Unmet: the build finishes none of the six demos on this laptop."],
      ["Motion renders", "Unmet: not run at 8192, and 4096 was stopped by the memory guard."],
      ["Earlier control", "Unmet: no original package existed, so a reconstruction was used."],
    ],
    [["Speed", "Unmet: the option was built, but costs 12% more time."]],
    [["Release suite", "Unmet: 3 tests failed after the binaries were replaced."]],
    [
      ["Same coverage", "The 5% test fails: water covers 2 to 14% more area."],
      ["Joining", "Smooth joins is a display step and off on large surfaces."],
    ],
    [["Picture match", "Tone is closer, but pixel difference did not improve."]],
    [["Smoke blur", "Stays on as a deliberate choice."]],
    [["Track edges", "Checked eight frames plus a 48-frame clip."]],
    [["Detail pairs", "Four of five passed. Paint fell short."]],
    [["Laptop run", "Blocked: waiting for free memory."]],
    [["Reference", "The owner's preview was used instead of the plate."]],
  ];
  it.each(cards.map((c) => [c.map(([part]) => part).join(", "), c] as const))(
    "%s reaches the manager, not the owner, and approves nothing",
    (_, card) => {
      const before = [version(), store.getGoal(goalId)!.doneWhen];
      const deviations = card.map(([part, text]) => ({ part, text }));
      const reply = report({
        ...{ state: "done", text: "Ready", version: version(), deviations },
      });
      expect(reply).toContain("Not done yet. The manager has this");
      expect(open()).toMatchObject([{ forManager: true, parts: null }]);
      expect([version(), store.getGoal(goalId)!.doneWhen]).toEqual(before);
      expect(films().status).toBe("working");
      for (const { part } of deviations) expect(allowed(store, goalId, part)).toBeNull();
    },
  );
});

describe("what the owner already decided isn't asked again", () => {
  type Change = NonNullable<GoalReport["deviations"]>[number];
  const proposed = (part: string, text: string): Change => ({ part, text, kind: "proposed" });
  const done = (deviations: readonly Change[]) =>
    report({ state: "done", text: "Ready", version: version(), deviations });
  /** The parts that the manager got, to put to the owner. */
  const asked = () => open().map((i) => i.about);
  const look = async (text: string, reply: Partial<GoalActionInput> = { accepted: true }) => {
    now += MINUTE;
    report({ state: "look", text, files: ["/tmp/look.png"], about: reply.goalId ?? undefined });
    const card = items("look").findLast((i) => i.status === "open")!;
    await act({ action: "answer", itemId: card.id, ...reply }, "owner");
    now += MINUTE;
    return card.id;
  };
  const SHADOWS = proposed(
    "Moving shadows",
    "The owner accepted the rebaked look with residual moving angular marks. The solver fix excludes this velocity mode. The film uses no smoothing.",
  );
  const SHADOW_LOOK =
    "The rebaked tower keeps the approved silhouette. The shadow patches still move. The solver repair excludes this velocity mode.";
  const ALPINE = proposed(
    "Alpine close view",
    "Accepted by the owner. Rock layers are only partly convincing, and the nearest slope looks spiky. The detail comes from separate scripts, so customers can't make it with the add-on.",
  );
  const ALPINE_LOOK =
    "The Alpine close view now has cracked rock and small plants. The nearest slope still looks spiky. The extra detail comes from separate scripts, so customers can't make it with the add-on.";
  const HILLS = proposed(
    "Look of the Hills edge",
    "The view is about 9% darker because more forest is visible. The picture shown with the memory question said so.",
  );
  const TUTORIAL = proposed(
    "Tutorial part of the finished film",
    "The owner dropped it on the board: “cloud anim too short. and ill make preset vid you can skip that. just need nice anim”. The longer animation replaces it.",
  );
  /** The owner sends the finished goal back with these words. */
  const sendBack = (text: string) =>
    store.addVerdict({ kind: "goal", subject: goalId, accepted: false, by: "owner", text });
  const DROP =
    "cloud anim too short. and ill make preset vid you can skip that. just need nice anim";

  // The eight cards of issue 59, shortened. `known` was decided before; the rest is still asked.
  const cards: ReadonlyArray<
    readonly [string, { readonly known: readonly Change[]; readonly ask: readonly Change[] }]
  > = [
    [
      "i-b6b8621e",
      {
        known: [],
        ask: [
          proposed(
            "Dust endings",
            "Dust clouds fade out over a few frames instead of vanishing at once, the same change the owner approved for Film 44.",
          ),
          proposed("Lights at four cuts", "Lights that came on late now come on with the cut."),
          proposed("Tractor headlights in the crash", "The headlights go out when it is hit."),
        ],
      },
    ],
    [
      "i-effcba9e, shown as i-af9ac17d",
      {
        known: [SHADOWS],
        ask: [proposed("Layered cloud scene", "Three separately baked scenes surround the tower.")],
      },
    ],
    ["i-e8788e59", { known: [], ask: [proposed("Check timings", "Checked at other frames.")] }],
    [
      "i-6d3021ab",
      {
        known: [],
        ask: [
          proposed(
            "Fourth fireball and the burning drum",
            "Both still go out in one frame. The owner said not to rerender the fourth fireball. The owner has not been asked about the drum separately.",
          ),
          proposed(
            "Render settings",
            "Light passes through 64 see-through layers instead of 8. The owner accepted the look with these settings.",
          ),
        ],
      },
    ],
    [
      "i-dd9ed868, shown as i-aa0b70fe",
      {
        known: [HILLS, ALPINE],
        ask: [
          proposed("No slowdown over 2%", "The wide Hills edge view renders 12 to 13% slower."),
          proposed(
            "Rebuilding an old Alpine Glacial project on AMD",
            "It opens unchanged, but a rebuild differs by 0.036 m on average.",
          ),
        ],
      },
    ],
    [
      "i-6ee8338e, shown as i-10bb7c6a",
      {
        known: [TUTORIAL],
        ask: [
          proposed(
            "Shadow steadying in the final film",
            "The film averages soft shadow tones with the neighbouring frames.",
          ),
        ],
      },
    ],
    [
      "i-8a542fac",
      { known: [], ask: [proposed("Frame rate", "41 fps, and the target was 60 fps.")] },
    ],
    [
      "i-2126118f",
      { known: [], ask: [proposed("Speed target", "Misses the target, with a guard added.")] },
    ],
  ];
  /** What the owner had decided by then: two looks, one question and their words on the board. */
  const decideAll = async () => {
    store.updateGoal(goalId, {
      result:
        "A Clouds preset, and a finished showcase that teaches making clouds with the preset.",
    });
    await look(SHADOW_LOOK);
    await look(ALPINE_LOOK);
    report({
      ...{ state: "question", ask: "owner", files: ["/tmp/edge.png"] },
      text: "The new distant forest needs more memory. Keep the forest on by default?",
      caption:
        "The edge of the Hills: today's version on top, the new forest below also looks darker.",
    });
    await act({ action: "answer", itemId: open().at(-1)!.id, text: "Yes to all of it" }, "owner");
    sendBack(DROP);
    now += MINUTE;
  };

  it.each(cards)("replays %s: only what is undecided is asked", async (_, { known, ask }) => {
    await decideAll();
    expect(open()).toEqual([]);
    const reply = done([...known, ...ask]);
    expect(reply).toContain("Not done yet. The manager has this");
    expect(asked()).toEqual([ask.map((d) => d.part).join(", ")]);
    // The manager hears what was left out, and why.
    for (const { part } of known) expect(wakes()).toContain(`${part}, on the `);
    expect(films().status).toBe("working");
  });

  it("asks all of it again without those decisions", () => {
    const all = cards.flatMap(([, { known, ask }]) => [...known, ...ask]);
    done(all);
    expect(asked()).toEqual([all.map((d) => d.part).join(", ")]);
  });

  it("finishes when everything was decided, and says where", async () => {
    const card = await look(SHADOW_LOOK);
    expect(done([SHADOWS])).not.toContain("Not done yet");
    expect(open()).toEqual([]);
    expect(films().summary).toContain(`The owner decided this on the card ${card}: “Accepted”`);
  });

  it("asks when the card didn't tell it, the manager accepted it, or the owner said no since", async () => {
    await look("The moving shadows look softer on the tower.");
    done([SHADOWS]);
    expect(asked()).toEqual(["Moving shadows"]);
    store.closeItem(open()[0]!.id, "x");

    // Closed with the same word, but not by the owner.
    report({ state: "look", text: SHADOW_LOOK, files: ["/tmp/look.png"] });
    store.closeItem(items("look").find((i) => i.status === "open")!.id, "Accepted");
    done([{ ...SHADOWS, text: `${SHADOWS.text} Second.` }]);
    expect(asked()).toEqual(["Moving shadows"]);
    store.closeItem(open()[0]!.id, "x");

    await look(ALPINE_LOOK);
    says("the alpine close view is still wrong, fix it");
    done([ALPINE]);
    expect(asked()).toEqual(["Alpine close view"]);
  });

  it("asks about a part the owner dropped and then wanted after all", async () => {
    await decideAll();
    says("i do want the tutorial part of the finished film after all");
    done([TUTORIAL]);
    expect(asked()).toEqual(["Tutorial part of the finished film"]);
  });

  it("never takes words that code can't find for the owner's", () => {
    sendBack("just need nice anim");
    done([TUTORIAL]);
    expect(asked()).toEqual(["Tutorial part of the finished film"]);
  });

  it("still stops the ten replaced Cars stories and has the owner decide", async () => {
    chatter();
    const parts = Array.from({ length: 10 }, (_, i) => `Film ${18 + i}`);
    // They saw and accepted a look of each film, which never said that the story was another one.
    for (const part of parts)
      await look(`${part}: the red coupe still races the storm over the dam, not yet with sound.`);
    const claims = [
      "An original story instead of the agreed one: the red coupe races the storm over the dam. The owner accepted the look.",
      "The red coupe races the storm over the dam, not yet with sound. The owner accepted the look.",
      `The red coupe races the storm. The owner approved it: “${said[4]!.text}”`,
      `The red coupe races the storm. The owner dropped the old one: “${said[1]!.text}”`,
    ];
    for (const text of claims) {
      const reply = done(parts.map((part) => proposed(part, text)));
      expect(reply).toContain("Not done yet");
      expect(asked()).toEqual([parts.join(", ")]);
      expect(films().status).toBe("working");
      store.closeItem(open()[0]!.id, "x");
    }
    // Only the owner's answer settles it.
    done(parts.map((part) => proposed(part, `${claims[0]} Again.`)));
    await act({
      ...{ action: "answer", itemId: open()[0]!.id, askOwner: true },
      text: "All ten films tell new stories, not the ten you sent. Keep the new ones?",
    });
    expect(open()).toMatchObject([{ forManager: false, parts }]);
    expect(films().status).not.toBe("done");
  });

  it("deduplicates repeated or subsumed owner quotes in agreedText while preserving distinct decisions", () => {
    const g = store.createGoal({
      title: "Series",
      result: "Ship videos",
      status: "active",
      approval: "Start now",
    });
    store.addAgreed({ goalId: g.id, words: "Start now", parts: null });
    store.addAgreed({
      goalId: g.id,
      words:
        "Full judgment and full permission. You may go in my YouTube channel and manage videos.",
      parts: null,
    });
    store.addAgreed({
      goalId: g.id,
      words:
        "Full judgment and full permission. You may go in my YouTube channel and manage videos.",
      parts: null,
    });
    store.addAgreed({
      goalId: g.id,
      words: "Keep all of it as we agreed.",
      parts: ["Thumbnail strategy"],
    });
    const text = agreedText(store, g.id).join("\n");
    expect(text.match(/Full judgment and full permission/g)).toHaveLength(1);
    expect(text).toContain("Thumbnail strategy");
  });

  it("keeps two decisions that only start the same, and says where a cut one goes on", () => {
    const start = `For every film keep the camera low and close to the cars, ${"with the same lens, ".repeat(12)}`;
    for (const end of ["and end on the King.", "and never show the crowd."])
      store.addAgreed({ goalId, words: start + end, parts: null });
    const text = agreedText(store, goalId).join("\n");
    expect(text.match(/For every film keep the camera low/g)).toHaveLength(2);
    expect(text).toContain(`goals "agreed", goalId ${goalId}`);
  });
});

describe("what the owner wrote on the board", () => {
  const WORDS = "Keep the body mesh but use thinner panels";
  const ask = (part: string) => {
    report({ state: "question", text: `Change the ${part}?`, parts: [part] });
    return open().at(-1)!.id;
  };
  const answer = async (itemId: string, text: string) => {
    now += MINUTE;
    await act({ action: "answer", itemId, text }, "owner");
  };

  it("counts as their words, so a report that quotes it asks nothing again", async () => {
    await answer(ask("Body mesh"), WORDS);
    expect(open()).toEqual([]);
    const text = `The owner decided: "${WORDS}"`;
    // Without the part it is an error for the session, not another card.
    expect(() => report({ state: "changed", text })).toThrow(/Name in about/);
    report({ state: "changed", text, about: "Body mesh" });
    expect(open()).toEqual([]);
  });

  it("lets the manager save the edit it asks for", async () => {
    await answer(ask("Original names"), "Yes, do original stories with their own names");
    const result = "Ten films with original stories and own names";
    await act({
      action: "save_goal",
      goalId,
      result,
      text: '"do original stories with their own names"',
    });
    expect(store.getGoal(goalId)!.result).toBe(result);
  });

  it("never lets a yes on one card answer another", async () => {
    const [first, second] = [ask("Hood"), ask("Wing")];
    await answer(first, "yes");
    expect(() => report({ state: "answered", text: '"yes"', about: second })).toThrow(
      /finds no message/,
    );
    await expect(act({ action: "answer", itemId: second, text: '"yes"' })).rejects.toThrow(
      /Only the owner decides/,
    );
    expect(open()).toHaveLength(1);
  });

  it("isn't made of the manager's own answers", async () => {
    const item = store.addItem({
      goalId,
      taskId: films().id,
      kind: "question" as const,
      forManager: true,
      text: "Which panels?",
    });
    await act({ action: "answer", itemId: item.id, text: WORDS });
    expect(() => report({ state: "changed", text: `"${WORDS}"`, about: "Body mesh" })).toThrow(
      /Nothing was saved/,
    );
  });
});
