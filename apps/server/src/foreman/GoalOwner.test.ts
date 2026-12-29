import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { applyReport, approveGoal, makeGoalEngine, type SessionState } from "./GoalEngine.ts";
import { unknownHardware } from "./GoalHardware.ts";
import {
  agreesTo,
  approvesWork,
  boardReminder,
  namedTask,
  ownerQuotes,
  settles,
} from "./GoalOwner.ts";
import type { Said } from "./GoalReview.ts";
import {
  describeGoals,
  goalAction,
  passOwnerWords,
  type GoalActionInput,
  type Goals,
} from "./GoalService.ts";
import { hear, resumes } from "./GoalWords.ts";
import { GoalStore, type Goal, type GoalTaskPatch } from "./GoalStore.ts";

/** What the owner says in a session, to the manager and on the board, as on 25 December. */

const MINUTE = 60_000;
let store: GoalStore;
let now: number;
let sessions: Map<string, SessionState>;
let sent: Array<{ threadId: string; text: string }>;
let stopped: string[];
let hurried: string[][];
let said: Said[];
let goals: Goals;

const idle: SessionState = {
  ...{ exists: true, idle: true, busy: null, hasHistory: false },
  ...{ latestRunStatus: null, latestRunRequestedAt: null, latestRunCompletedAt: null },
  lastOwnerMessageAt: null,
};
const patch = (id: string, more: Partial<SessionState>) =>
  sessions.set(id, { ...sessions.get(id)!, ...more });
const end = (id: string) =>
  patch(id, { idle: true, busy: null, latestRunStatus: "completed", latestRunCompletedAt: now });
const tick = () => Effect.runPromise(goals.engine.tick);
const minutes = async (count: number) => {
  for (let i = 0; i < count; i++) {
    now += MINUTE;
    await tick();
  }
};
/** The owner writes in a chat, and its session answers. */
const owner = async (threadId: string, text: string) => {
  now += MINUTE;
  said.push({
    ...{ at: new Date(now).toISOString(), where: threadId, text },
    ...{ id: `m-${said.length}`, thread: threadId, link: `t3://${threadId}` },
  });
  patch(threadId, { lastOwnerMessageAt: now, latestRunRequestedAt: now });
  now += 10_000;
  end(threadId);
  await tick();
};
const act = (input: Partial<GoalActionInput>, by: "owner" | "manager" = "owner") =>
  Effect.runPromise(
    goalAction(
      goals,
      input as GoalActionInput,
      by === "owner" ? { kind: "owner" } : { kind: "session", threadId: "manager" },
    ),
  );
const goal = (title: string): Goal => {
  const made = store.createGoal({ title, result: "It is live" });
  approveGoal(store, made, "go", "manager");
  return store.getGoal(made.id)!;
};
const task = (g: Goal, title: string, more: GoalTaskPatch = {}) =>
  store.createTask(g.id, { title, brief: title, ...more });
const ask = (threadId: string, text: string, about?: string) => {
  now += MINUTE;
  applyReport(
    store,
    threadId,
    { state: "question", ask: "owner", text, ...(about ? { about } : {}) },
    now,
    said,
  );
  end(threadId);
  return store.questionsOfThread(threadId).at(-1)!.id;
};
const report = (threadId: string, text: string, leftovers: readonly string[] = []) => {
  const { goalId } = store.taskForThread(threadId)!;
  const version = store.listAgreed(goalId).at(-1)?.version;
  applyReport(
    store,
    threadId,
    { state: "done", text, leftovers, version, deviations: [] },
    now,
    said,
  );
  end(threadId);
};
const told = (id: string) => sent.filter((m) => m.threadId === id).map((m) => m.text);
const item = (id: string) => store.getItem(id)!;
const get = (id: string) => store.getTask(id)!;

beforeEach(() => {
  store = new GoalStore(":memory:");
  store.setMeta("manager", "manager");
  vi.restoreAllMocks();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  sessions = new Map(["manager", "a", "b"].map((id) => [id, idle]));
  [sent, stopped, said, hurried] = [[], [], [], []];
  const heardIn = (threads: readonly string[], since = 0) =>
    said.filter((m) => threads.includes(m.thread!) && Date.parse(m.at) > since);
  goals = {
    store,
    engine: makeGoalEngine(store, {
      now: () => now,
      bootedAt: 0,
      said: heardIn,
      session: (id) => Effect.sync(() => sessions.get(id) ?? { ...idle, exists: false }),
      send: ({ threadId, text }) =>
        Effect.sync(() => {
          sent.push({ threadId, text });
          patch(threadId, {
            ...{ idle: false, busy: "Working", hasHistory: true },
            ...{ latestRunRequestedAt: now, latestRunStatus: "running" },
          });
          return `run-${sent.length}`;
        }),
      queued: () => Effect.succeed([]),
      revise: () => Effect.succeed(false),
      hurry: (id, message) => Effect.sync(() => void hurried.push([id, message])),
      stop: (id) => Effect.sync(() => (stopped.push(id), end(id))),
      spawn: () => Effect.die("unused"),
      place: () => Effect.void,
      retire: () => Effect.void,
      hardware: () => Effect.succeed(unknownHardware),
      needsReview: () => null,
      review: () => Promise.reject(new Error("unused")),
      logReview: () => Effect.void,
      logChanged: () => Effect.void,
      jobsEnded: () => null,
    }),
    kick: Effect.void,
    together: (changes) => changes,
    sessionNames: Effect.succeed(new Map()),
    findSession: (reference) => Effect.succeed(reference),
    said: heardIn,
    startCleanup: () => Effect.die("unused"),
    cleaning: () => false,
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

const RENT =
  "you may carry on. pause before renting the new box with the plan. also, how are you getting the motion vectors for the cycles NR pass?";
const LIST =
  "concisely list the animations you'll be making. their topic/story in a line or two. which box you are picking and why. estimated amount of frames and time to render";
const FULL =
  "Full judgment and ownership. Get this done as fast as possible. Figure out which box is optimal, and you have full permission and judgment to continue. Whether you want to build it out on here first and then move to the box, whatever is the most efficient. any questions? if everything is clear update goal and proceed.";

describe("the cars session", () => {
  it("keeps “pause before renting” as a step that waits, also when it was said before the task began", async () => {
    await tick();
    const g = goal("Cars");
    const other = task(g, "Write the launch post", { threadId: "b" });
    await owner("a", RENT);
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    await tick();
    expect(get(cars.id)).toMatchObject({ status: "working", pause: null });
    expect(get(cars.id).words).toMatchObject([
      { kind: "before", words: "pause before renting the new box with the plan.", by: "owner" },
    ]);
    expect(told("a")[0]).toMatch(
      /This step waits for the owner, so ask first:\n- “pause before renting[^”]*” \(.*t3:\/\/a\)/,
    );
    expect(get(other.id).words).toEqual([]);
    expect(stopped).toEqual([]);
    expect(boardReminder(store, "a", now)).toContain("Waits for the owner's OK: “pause before");
    expect(describeGoals(store.listGoals())).toContain("pause before renting");
  });

  it("leaves “May I rent the box?” open after a question, and closes it on a go", async () => {
    const g = goal("Cars");
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    await tick();
    await owner("a", RENT);
    const rent = ask("a", "May I rent the box?");
    await owner("a", LIST);
    expect(item(rent).status).toBe("open");
    // On 25 December its session closed it with these words.
    expect(() =>
      applyReport(
        store,
        "a",
        { state: "answered", text: "which box you are picking and why", about: rent },
        now,
        said,
      ),
    ).toThrow(/doesn't answer/);
    expect(item(rent).status).toBe("open");
    // It was nudged at 04:24 while the owner was still talking with it.
    const before = told("a").length;
    await minutes(8);
    expect(told("a")).toHaveLength(before);
    await owner("a", "yes rent it");
    expect(item(rent)).toMatchObject({ status: "closed" });
    expect(item(rent).answer).toMatch(/^“yes rent it” \(the owner, /);
    expect(get(cars.id).words.filter((w) => w.kind === "before")).toEqual([]);
  });

  it("closes both “May I rent” questions while their task waits", async () => {
    const g = goal("Cars");
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    await tick();
    await owner("a", RENT);
    const first = ask("a", "May I rent one 8× RTX 5090 box for the ten car videos, about $40?");
    const second = ask(
      "a",
      "May I rent one 4× RTX 5090 box for the car videos instead? This replaces my earlier pick.",
    );
    expect(item(first)).toMatchObject({ status: "closed", answer: `Replaced by ${second}` });
    // An older one that nobody replaced, as the board still had it.
    const older = store.addItem({
      ...{ goalId: g.id, taskId: cars.id, kind: "question" as const },
      text: "May I rent one 2× RTX 6000 box for the car videos?",
    }).id;
    const drift = task(g, "Drift film", { threadId: "b" });
    store.updateTask(cars.id, { status: "waiting", after: [drift.id] });
    await owner("a", FULL);
    expect([item(second).status, item(older).status]).toEqual(["closed", "closed"]);
    expect(get(cars.id).words.filter((w) => w.kind === "before")).toEqual([]);
  });
});

it("closes a question on a no and keeps the step waiting", async () => {
  const g = goal("Cars");
  const cars = task(g, "Make ten car videos", { threadId: "a" });
  await tick();
  await owner("a", "ask me before you publish the videos");
  const post = ask("a", "May I publish the videos?");
  await owner("a", "no, don't publish the videos");
  expect(item(post).status).toBe("closed");
  expect(get(cars.id).words.some((w) => w.kind === "before")).toBe(true);
});

describe("words passed on by the manager", () => {
  const pass = async (text: string) => {
    const passed = await Effect.runPromise(passOwnerWords(goals, "manager", "a", text));
    await Effect.runPromise(passed.after);
    return passed.text;
  };

  it("are marked and kept only when code finds them", async () => {
    const g = goal("Cars");
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    await tick();
    await owner("manager", "decided no vectors needed");
    const text = await pass('The owner said "no vectors needed", so render without them.');
    expect(text).toMatch(
      /The owner's own words, found by code: “no vectors needed” \(.*t3:\/\/manager\)\. They cover only what they say/,
    );
    expect(get(cars.id).words).toMatchObject([
      { kind: "decision", words: "decided no vectors needed" },
    ]);
    const made = await pass('The owner said "rent whatever box you like", so go on.');
    expect(made).toBe('The owner said "rent whatever box you like", so go on.');
    expect(get(cars.id).words).toHaveLength(1);
  });

  it("lift a pause on the same work and nothing else", async () => {
    const g = goal("Cars");
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    await tick();
    await owner("a", "don't publish the car videos until I approve");
    const rent = ask("a", "May I rent the box for the car videos?");
    await owner("manager", "yes, rent the box for the cars");
    await pass("“yes, rent the box for the cars”");
    expect(item(rent).status).toBe("closed");
    expect(get(cars.id).words.some((w) => w.kind === "before")).toBe(true);
    await owner("manager", "you can publish the car videos now");
    await pass("“you can publish the car videos now”");
    expect(get(cars.id).words.some((w) => w.kind === "before")).toBe(false);
  });

  it("don't include the manager's own answer", async () => {
    const g = goal("Tools");
    task(g, "Test 1.0.1", { threadId: "a" });
    await tick();
    const may = ask("a", "Does 1.0.1 meet the minimum?");
    await act(
      { action: "answer", itemId: may, text: "Confirmed: 1.0.1 meets the minimum, so publish it." },
      "manager",
    );
    await minutes(1);
    expect(told("a").at(-1)).toMatch(/The manager, to your question “Does 1\.0\.1/);
    expect(told("a").at(-1)).not.toMatch(/[Tt]he owner/);
    const next = ask("a", "Which title should it have?");
    await act({ action: "answer", itemId: next, text: "The short one" });
    await minutes(1);
    expect(told("a").at(-1)).toMatch(
      /The owner, on the board at .*, to your question “Which title/,
    );
  });
});

describe("a yes to the manager's list", () => {
  const LISTED =
    "1. **Windows laptop:** switch it on.\n2. **Aquaris card:** accept it? I recommend yes.";
  const hold = async () => {
    const g = goal("Aquaris");
    const water = task(g, "Settle the stream", { threadId: "a" });
    await tick();
    applyReport(
      store,
      "a",
      {
        state: "question",
        text: "Allow less liquid? I recommend yes.",
        parts: ["Droplet streams"],
      },
      now,
      said,
    );
    end("a");
    now += MINUTE;
    return store.questionsOfThread(water.threadId!).at(-1)!.id;
  };
  const answer = async (thread: string, words: string, before?: string) => {
    const at = new Date(now).toISOString();
    await owner(thread, words);
    if (before) said[said.length - 1] = { ...said.at(-1)!, before: { at, text: before } };
  };

  it("closes the card, also from a chat that passed it on", async () => {
    const id = await hold();
    const pass = () =>
      act({ action: "answer", itemId: id, text: 'The owner: "1. not home 2. allow"' }, "manager");
    await answer("check", "1. not home\n2. allow", LISTED);
    await expect(pass()).rejects.toThrow("Recommend Yes");
    Object.assign(goals, { sendersTo: () => ["check"] });
    await pass();
    expect(item(id)).toMatchObject({ status: "closed" });
    expect(item(id).answer).toContain("“allow”");
    expect(told("a").at(-1)).toContain("The owner decided on Droplet streams");
  });

  it("stays open when the reply didn't follow the list", async () => {
    const id = await hold();
    await answer("manager", "proceed with recommendations");
    const pass = act(
      { action: "answer", itemId: id, text: '"proceed with recommendations"' },
      "manager",
    );
    await expect(pass).rejects.toThrow("Only the owner decides this");
    expect(item(id).status).toBe("open");
  });
});

describe("a pause in a session's chat", () => {
  it("rests only that task until the owner says go, and nothing nudges it", async () => {
    const g = goal("Cars");
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    const post = task(g, "Write the launch post", { threadId: "b" });
    const next = task(g, "Cut the trailer", { threadId: "b", after: [post.id] });
    await tick();
    await owner("a", "pause, i want to check the shots first");
    expect(get(cars.id)).toMatchObject({
      ...{ status: "working", wait: "Paused" },
      pause: { by: "owner", thread: "a", words: "pause, i want to check the shots first" },
    });
    expect(stopped).toEqual([]);
    // A message that was queued behind the turn under way goes in now.
    expect(hurried).toEqual([["a", "m-0"]]);
    const before = told("a").length;
    // The other session on the goal goes on with its next task.
    report("b", "wrote it");
    await minutes(60);
    expect(get(next.id).status).toBe("working");
    expect(told("a")).toHaveLength(before);
    expect(store.getGoal(g.id)!.status).toBe("active");
    expect(boardReminder(store, "a", now)).toContain("“Make ten car videos” is paused");

    await owner("a", "ok looks good, continue");
    expect(get(cars.id).pause).toBeNull();
    await minutes(3);
    // It heard the owner itself.
    expect(told("a").join()).not.toContain("was paused and goes on now");
  });

  it("is the same on the board, and an older pause doesn't undo a newer go", async () => {
    const g = goal("Cars");
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    const post = task(g, "Write the launch post", { threadId: "b" });
    await tick();
    await owner("a", "wait for my approval");
    now += MINUTE;
    await act({ action: "resume", taskId: cars.id });
    expect(get(cars.id).pause).toBeNull();
    await minutes(12);
    expect(get(cars.id).pause).toBeNull();
    expect(told("a").filter((t) => t.includes("was paused and goes on now"))).toHaveLength(1);

    patch("a", { idle: false, busy: "Working" });
    await act({ action: "pause", taskId: cars.id });
    expect(stopped).toEqual(["a"]);
    expect([get(cars.id).pause?.by, get(post.id).pause]).toEqual(["owner", null]);
    // The manager needs newer words of the owner to lift it.
    await expect(act({ action: "resume", taskId: cars.id }, "manager")).rejects.toThrow(/owner/);
    await owner("manager", "let the cars videos continue");
    await act(
      { action: "resume", taskId: cars.id, text: "“let the cars videos continue”" },
      "manager",
    );
    expect(get(cars.id).pause).toBeNull();
  });

  it("resumes only the named task after the owner orders a model switch and continuation", async () => {
    const g = goal("Cars");
    const cars = task(g, "CCGT", { threadId: "a" });
    const other = task(g, "Drift", { threadId: "b" });
    await tick();
    for (const taskId of [cars.id, other.id]) await act({ action: "pause", taskId });
    const resume = (taskId: string, text: string) =>
      act({ action: "resume", taskId, text: `“${text}”` }, "manager");
    for (const text of [
      "switch ccgt to 6.3 astra high",
      "don't switch ccgt to 6.3 astra high and let it continue",
      "if we switch ccgt to 6.3 astra high and let it continue",
      "switch ccgt to 6.3 astra high and let it continue?",
      "switch ccgt to 6.3 astra high and let it continue after approval",
    ]) {
      await owner("manager", text);
      await expect(resume(cars.id, text)).rejects.toThrow(/owner/);
    }
    const text = "switch ccgt to 6.3 astra high and let it continue";
    await owner("manager", text);
    await expect(resume(other.id, text)).rejects.toThrow(/owner/);
    await resume(cars.id, text);
    expect(get(cars.id).pause).toBeNull();
    expect(get(other.id).pause).not.toBeNull();
    await minutes(12);
    await minutes(12);
    expect(told("a").filter((t) => t.includes("was paused and goes on now"))).toHaveLength(1);
  });

  it("goes over to the session's next task when this one is reported", async () => {
    const g = goal("Cars");
    const cars = task(g, "Make ten car videos", { threadId: "a" });
    const next = task(g, "Cut the trailer", { threadId: "a", after: [cars.id] });
    await tick();
    await owner("a", "pause");
    report("a", "all ten are done");
    await minutes(15);
    expect([get(cars.id).status, get(cars.id).pause]).toEqual(["done", null]);
    expect(get(next.id)).toMatchObject({ status: "waiting", pause: { words: "pause" } });
  });
});

it("tells a session that the owner approved on the board", async () => {
  // The drift film on 25 December: approved at 04:39, and its session kept asking.
  const g = goal("Drift film");
  const film = task(g, "Render the drift film", { threadId: "a", ownerGate: true });
  await tick();
  report("a", "the film is ready");
  await tick();
  expect(get(film.id).status).toBe("gate");
  const asked = store.addItem({
    ...{ goalId: g.id, taskId: film.id, kind: "question" as const },
    text: "Do you approve the drift film?",
  }).id;
  await act({ action: "accept", taskId: film.id });
  await tick();
  expect(get(film.id).status).toBe("done");
  expect(item(asked).status).toBe("closed");
  expect(boardReminder(store, "a", now)).toMatch(/approved “Render the drift film” on the board/);
});

it("takes “approved” in the chat as the approval of that work only", async () => {
  const g = goal("Drift film");
  const film = task(g, "Render the drift film", { threadId: "a", ownerGate: true });
  await tick();
  report("a", "the film is ready");
  await tick();
  await owner("a", "approved but fix the last shot");
  expect(get(film.id).status).toBe("gate");
  await owner("a", "approved, how long did it take?");
  expect(get(film.id).status).toBe("gate");
  await owner("a", "approved");
  expect(get(film.id).status).toBe("done");
});

it("gives loose ends to the later task they name, and drops them when it is done", async () => {
  // The Aquaris film: five of these stayed on the list after its final render.
  const g = goal("Aquaris film");
  const look = task(g, "Pick the look", { threadId: "a" });
  const render = task(g, "Final render", { threadId: "b", after: [look.id] });
  await tick();
  report("a", "picked it", [
    "Final render task: use the cached sea.",
    "Final render task: keep the 24 fps.",
    "The owner still has to sign in on the site.",
  ]);
  await tick();
  const open = () =>
    store.listItems(g.id).filter((i) => i.kind === "leftover" && i.status === "open");
  expect(open().map((i) => i.fixId)).toEqual([render.id, render.id, null]);
  expect(told("b")[0]).toMatch(/Left for this task by earlier work:[^]*cached sea[^]*24 fps/);
  report("b", "rendered it");
  await tick();
  expect(open().map((i) => i.text)).toEqual(["The owner still has to sign in on the site."]);
});

it("finds no task for a loose end that could mean two", () => {
  const g = goal("Films");
  const first = task(g, "Final render of the harbour");
  const second = task(g, "Final render of the bridge");
  const left = (text: string) =>
    store.addItem({ goalId: g.id, taskId: null, kind: "leftover", text });
  const all = [first, second];
  expect(namedTask(all, left("Final render task: keep 24 fps"))).toBeNull();
  expect(namedTask(all, left("Harbour render task: keep 24 fps"))?.id).toBe(first.id);
  expect(namedTask(all, left(`Keep 24 fps (task ${second.id})`))?.id).toBe(second.id);
  expect(namedTask(all, left("The render was slow"))).toBeNull();
});

it("finds a quote only in the owner's own message", () => {
  const at = new Date().toISOString();
  const from = [{ at, where: "chat", text: "Use the old intro. It fits better than the new one" }];
  const find = (text: string, later = 0) => ownerQuotes(from, text, Date.now() + later);
  expect(find("“Use the old intro” then")).toMatchObject({
    found: [{ quotes: ["Use the old intro"] }],
  });
  expect(find("“it fits”").found).toEqual([]);
  expect(find("“old intro”", 3 * 86_400_000)).toMatchObject({ found: [], missed: ["old intro"] });
  expect(find("“use the new intro”")).toMatchObject({ found: [], missed: ["use the new intro"] });
});

it("takes a go only for what it names", () => {
  const post = "May I publish the car videos?";
  const rent = "May I rent the box for the car videos?";
  const yes = (text: string, question: string, first = true, alone = true, only = alone) =>
    settles({ text: question }, hear(text), text, first, alone, only);
  expect(yes("yes", post)).toBe(true);
  expect(yes("go ahead and publish the videos", post, false, false, true)).toBe(true);
  // With a second one to publish something, it doesn't say which.
  expect(yes("go ahead and publish the videos", post, false, false)).toBe(false);
  expect(yes("once I've checked the car videos, publish them", post)).toBe(false);
  expect(yes("upload the preview stills to Drive", post)).toBe(false);
  // A no settles it as well.
  expect(yes("no, don't publish them", post)).toBe(true);
  expect(yes("yes", post, false)).toBe(false);
  expect(yes("yes", post, true, false)).toBe(false);
  for (const text of [
    "yes rent the box for the car videos",
    "keep working on the car videos and make them longer, use the new road",
    "you have full permission to rent any box for the car videos",
    "continue with the car videos while i think about publishing",
    "should we publish the car videos?",
  ])
    expect([text, yes(text, post)]).toEqual([text, false]);
  for (const text of [
    "ok show me the plan first",
    "ok use the old palette",
    "continue with the box model in shot 3",
    "wait, which box and what does it cost?",
  ])
    expect([text, yes(text, rent)]).toEqual([text, false]);
  for (const text of ["yes", "ok go ahead", "yes rent it", "rent the box", FULL])
    expect([text, yes(text, rent)]).toEqual([text, true]);
  expect(yes("ok show me the stills", "May I make the repo public?")).toBe(false);
  expect(yes("ok show me the stills", "May I message the client?")).toBe(false);
  expect(yes("publish the car videos once done", rent)).toBe(false);
});

describe("words that don't fit", () => {
  const steps = (id: string) => get(id).words.filter((w) => w.kind === "before");
  const cars = async (say?: string) => {
    const g = goal("Cars");
    const made = task(g, "Make ten car videos", { threadId: "a" });
    await tick();
    if (say) await owner("a", say);
    return made.id;
  };

  it("lift no step: a refusal, another thing or a question", async () => {
    const id = await cars("don't publish the car videos until I approve");
    const post = ask("a", "May I publish the car videos?");
    await owner("a", "upload the preview stills to Drive");
    expect(item(post).status).toBe("open");
    expect(steps(id)).toHaveLength(1);
    await owner("a", "you can not publish the car videos");
    expect(steps(id)).toHaveLength(1);
    const rent = ask("a", "May I also publish the car videos on Vimeo?");
    await act({
      action: "answer",
      itemId: rent,
      text: "wait, which videos and what does it cost?",
    });
    expect(steps(id)).toHaveLength(1);
    const again = ask("a", "May I publish the ten car videos now?");
    await act({ action: "answer", itemId: again, text: "yes" });
    expect(steps(id)).toEqual([]);
  });

  it("end no pause: an ok to something else, or a go in another chat", async () => {
    const id = await cars("pause");
    await owner("a", "ok show me the stills");
    await owner("a", "sure, keep it paused");
    await owner("a", "ok");
    expect(get(id).pause).not.toBeNull();
    await owner("b", "continue");
    const passed = await Effect.runPromise(
      passOwnerWords(goals, "b", "a", "The owner told me “continue”, so go on."),
    );
    await Effect.runPromise(passed.after);
    expect(get(id).pause).not.toBeNull();
    await owner("manager", "keep the car videos paused until tomorrow");
    await expect(
      act(
        { action: "resume", taskId: id, text: "“the car videos paused until tomorrow”" },
        "manager",
      ),
    ).rejects.toThrow(/newer go/);
    await owner("a", "ok go on");
    expect(get(id).pause).toBeNull();
  });

  it("keep their “don't” when only a part of them is quoted", async () => {
    const id = await cars("ask me before you publish anything");
    const post = ask("a", "May I publish the car videos?");
    await owner("manager", "please don't publish the car videos, the sound is off");
    const passed = await Effect.runPromise(
      passOwnerWords(goals, "manager", "a", "The owner is not ready to “publish the car videos”."),
    );
    await Effect.runPromise(passed.after);
    expect(item(post).answer ?? "").not.toMatch(/^“publish/);
    expect(steps(id)).toHaveLength(1);
  });
});

it("never forgets a step that waits for the owner", async () => {
  const g = goal("Cars");
  const cars = task(g, "Make ten car videos", { threadId: "a" });
  await tick();
  await owner("a", "ask me before you rent the box");
  for (let i = 1; i < 13; i++) await owner("a", `use the red car in shot ${i}`);
  expect(get(cars.id).words[0]).toMatchObject({ kind: "before" });
  expect(get(cars.id).words).toHaveLength(11);
});

it("tells a session of an approval only when it was the owner's, until the work is redone", async () => {
  const g = goal("Drift film");
  const film = task(g, "Render the drift film", { threadId: "a", ownerGate: true });
  task(g, "Cut the trailer", { threadId: "b" });
  await tick();
  report("a", "ready");
  await tick();
  await act({ action: "accept", taskId: film.id, text: "Looks fine to me" }, "manager");
  expect(boardReminder(store, "a", now)).toBe("");
  store.updateTask(film.id, { status: "gate" });
  await act({ action: "accept", taskId: film.id });
  expect(boardReminder(store, "a", now)).toContain("approved “Render the drift film”");
  await act({ action: "redo", goalId: g.id, taskId: film.id, text: "darker" });
  expect(boardReminder(store, "a", now)).not.toContain("approved");
});

it("lets “continue” reach the paused task, whatever its goal's rank", async () => {
  const [low, high] = [goal("Films"), goal("Site")];
  store.updateGoal(low.id, { rank: 9 });
  store.updateGoal(high.id, { rank: 1 });
  const now1 = task(high, "Write the page", { threadId: "a" });
  const film = task(low, "Cut the film", { threadId: "a" });
  await tick();
  expect(get(now1.id).status).toBe("working");
  const page = task(high, "Check the page", { threadId: "a" });
  await owner("a", "pause");
  report("a", "written");
  await tick();
  expect([get(film.id).pause, get(page.id).pause?.words]).toEqual([null, "pause"]);
  await owner("a", "continue");
  expect(get(page.id).pause).toBeNull();
  await minutes(12);
  expect([get(page.id).status, get(film.id).status]).toContain("working");
});

it("keeps a pause by the button with its own task", async () => {
  const g = goal("Cars");
  const cars = task(g, "Make ten car videos", { threadId: "a" });
  const next = task(g, "Cut the trailer", { threadId: "a", after: [cars.id] });
  await tick();
  await act({ action: "pause", taskId: cars.id, letFinish: true });
  report("a", "all done");
  await tick();
  expect(get(next.id).pause).toBeNull();
});

it("leaves out what was said in a session between two goals", async () => {
  await tick();
  const first = goal("Films");
  task(first, "Cut the film", { threadId: "a" });
  await tick();
  report("a", "cut");
  await tick();
  await act({ action: "finish", goalId: first.id });
  await owner("a", "ask me before you render anything");
  await owner("a", "never use the 3090 for this");
  now += 3 * 24 * 60 * MINUTE;
  const site = task(goal("Site"), "Write the site", { threadId: "a" });
  await tick();
  await owner("a", "use the blue logo");
  expect(get(site.id).words.map((w) => w.words)).toEqual(["use the blue logo"]);
});

describe("an order in a paused task's chat", () => {
  const start = async () => {
    const g = goal("Films");
    const film = task(g, "Cut the harbour film", { threadId: "a" });
    await tick();
    await owner("a", "stop");
    const asked = () =>
      store.listItems(g.id).filter((i) => i.kind === "question" && i.status === "open");
    return {
      g,
      film,
      asked,
      all: () => store.listItems(g.id).filter((i) => i.kind === "question"),
    };
  };

  it("asks once whether the task goes on, after the owner has left the chat", async () => {
    const { film, asked, all } = await start();
    await minutes(30);
    expect(asked()).toEqual([]);
    await owner("a", "delete the old previews");
    await owner("a", "make the titles smaller");
    expect(asked()).toEqual([]);
    const before = told("a").length;
    await minutes(12);
    expect(asked().map((i) => i.text)).toEqual([
      "“Cut the harbour film” is still paused. Go on with it?",
    ]);
    await owner("a", "make the sky darker");
    await minutes(30);
    expect([all().length, get(film.id).pause?.words]).toEqual([1, "stop"]);
    expect(told("a")).toHaveLength(before);
    // A go in the chat answers it.
    await owner("a", "ok continue");
    expect([asked(), get(film.id).pause]).toEqual([[], null]);
  });

  it("takes the answer on the board, through the manager and from its session", async () => {
    for (const way of ["board", "manager", "chat"] as const) {
      const { film, asked } = await start();
      await owner("a", "delete the old previews");
      await minutes(12);
      const itemId = asked()[0]!.id;
      if (way === "board") {
        await expect(act({ action: "answer", itemId, text: "use the blue one" })).rejects.toThrow(
          /yes or no/,
        );
        await act({ action: "answer", itemId, text: "yes, but keep it dark" });
        await minutes(2);
        expect(told("a").at(-1)).toMatch(/goes on now[^]*yes, but keep it dark/);
      } else if (way === "manager") {
        await expect(act({ action: "answer", itemId, text: "yes" }, "manager")).rejects.toThrow(
          /Only the owner/,
        );
        await owner("manager", "yes, let the harbour film go on");
        await act(
          { action: "answer", itemId, text: "“yes, let the harbour film go on”" },
          "manager",
        );
      } else {
        // Code can't tell what a bare yes is about, but its session can.
        await owner("a", "yes");
        expect(get(film.id).pause).not.toBeNull();
        applyReport(store, "a", { state: "answered", text: "“yes”", about: itemId }, now, said);
      }
      expect([way, asked(), get(film.id).pause]).toEqual([way, [], null]);
      report("a", "cut");
      await tick();
    }
  });

  it("stays paused on a no, and a newer pause or the button closes it", async () => {
    const { film, asked, all } = await start();
    await owner("a", "delete the old previews");
    await minutes(12);
    await act({ action: "answer", itemId: asked()[0]!.id, text: "not yet" });
    await owner("a", "make the sky darker");
    await minutes(30);
    expect([all().length, get(film.id).pause?.words]).toEqual([1, "stop"]);

    await owner("a", "pause");
    await owner("a", "make the sky brighter");
    await minutes(12);
    expect(asked()).toHaveLength(1);
    await owner("a", "stop for now");
    expect([asked(), get(film.id).pause?.words]).toEqual([[], "stop for now"]);
    await owner("a", "make the sky blue");
    await minutes(12);
    await act({ action: "resume", taskId: film.id });
    expect([asked(), get(film.id).pause]).toEqual([[], null]);
  });

  it("asks about the task that has the pause now", async () => {
    const { g, asked } = await start();
    const next = task(g, "Mix the sound", { threadId: "a" });
    await owner("a", "delete the old previews");
    report("a", "cut");
    await minutes(12);
    expect(get(next.id).pause?.words).toBe("stop");
    expect(asked().map((i) => i.text)).toEqual(["“Mix the sound” is still paused. Go on with it?"]);
  });
});

it("pauses once when a queued pause goes in after the go", async () => {
  const film = task(goal("Films"), "Cut the film", { threadId: "a" });
  await tick();
  await owner("a", "pause");
  // Brought forward, it gets a new time.
  await act({ action: "resume", taskId: film.id });
  now += MINUTE;
  said[0] = { ...said[0]!, at: new Date(now).toISOString() };
  patch("a", { lastOwnerMessageAt: now });
  await tick();
  expect(get(film.id).pause).toBeNull();
});

it("tells a pause from a remark about the work", () => {
  for (const [text, pauses] of [
    ["stop, i need the pc", true],
    ["stop, wait for me", true],
    ["pause, the pc needs a restart", true],
    ["stop, the power has to go off", true],
    ["pause. the shop called. i am out. it is late. the car is ready. back soon.", true],
    ["hold on, i want the blue car instead", false],
    ["hold on, i meant the blue car", false],
    ["stop, no more smoke in the shots", false],
    ["stop, the third shot is too dark", false],
  ] as const)
    expect([text, hear(text).some((h) => h.kind === "pause")]).toEqual([text, pauses]);
});

it("ends a pause only on a go for the work itself", () => {
  for (const [line, ends] of [
    ["continue", true],
    ["ok go ahead", true],
    ["power is back, continue", true],
    ["continue without the smoke", true],
    ["upload the stills here", false],
    ["you can send me the stills", false],
    ["let the music continue over the end", false],
    ["resume the old intro music", false],
    ["approved the palette", false],
    ["keep working on the plan only, don't render", false],
    ["continue the pause until monday", false],
  ] as const)
    expect([line, resumes(line)]).toEqual([line, ends]);
});

it("takes no vague go for a purchase, a publication or a message", () => {
  const yes = (text: string, question: string, first = true) =>
    settles({ text: question }, hear(text), text, first, true, true);
  for (const question of [
    "May I book the studio for $200?",
    "May I upgrade the plan to Pro?",
    "May I DM the artist?",
    "May I submit the app to the store?",
    "May I put the car videos online?",
  ]) {
    expect([question, yes("ok continue with the captions", question)]).toEqual([question, false]);
    expect([question, yes("yes", question)]).toEqual([question, true]);
  }
  const post = "May I publish the car videos?";
  expect(yes("upload the car videos to the shared folder for me", post)).toBe(false);
  expect(yes("upload it here", post, false)).toBe(false);
  for (const text of ["continue without renting", "do it without the box", "keep going, skip it"])
    expect([text, agreesTo("May I rent the box?", text)]).toEqual([text, false]);
  for (const text of ["yes", "ok go ahead", "rent it"])
    expect([text, agreesTo("May I rent the box?", text)]).toEqual([text, true]);
  expect(approvesWork("the last shot of the film is still too dark", "Publish the film")).toBe(
    false,
  );
  expect(approvesWork("looks good, approved", "Publish the film")).toBe(true);
});
