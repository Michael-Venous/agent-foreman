import { describe, expect, it } from "vite-plus/test";

import {
  goalNow,
  canPause,
  checkType,
  heldSteps,
  pauseText,
  pausedTasks,
  pausedToCheck,
  taskOfSession,
  goalsBefore,
  goalStatus,
  looseEnds,
  ownerNeeds,
  proofOf,
  requirementLines,
  taskHardware,
  taskTone,
  toCheck,
  unmatchedProof,
} from "./goalStatus";
import type { Goal, GoalItem, GoalProof, GoalTask } from "./goalsStore";

const goal = (patch: Partial<Goal> = {}): Goal => ({
  id: "g",
  title: "Launch",
  result: "It is live",
  doneWhen: [],
  boundaries: "",
  approach: "",
  check: true,
  after: [],
  place: null,
  managerId: null,
  rank: 1,
  status: "active",
  summary: null,
  finishedAt: null,
  tasks: [],
  items: [],
  proofs: [],
  ...patch,
});
const task = (patch: Partial<GoalTask> = {}): GoalTask => ({
  id: "t",
  kind: "work",
  title: "Build",
  brief: "",
  threadId: "s",
  temporary: false,
  after: [],
  ownerGate: false,
  status: "working",
  wait: null,
  summary: null,
  files: [],
  startedAt: 1,
  ...patch,
});
const item = (patch: Partial<GoalItem> = {}): GoalItem => ({
  id: "i",
  taskId: "t",
  kind: "question",
  text: "Which price?",
  files: [],
  forManager: false,
  fixId: null,
  status: "open",
  answer: null,
  createdAt: 1,
  ...patch,
});

describe("goal status", () => {
  it("distinguishes a paused goal from waiting work, and shows what is left of a finished one", () => {
    const paused = goal({ status: "paused", tasks: [task({ wait: "Paused" })] });
    expect(taskTone(paused, paused.tasks[0]!)).toBe("paused");
    expect(goalStatus(paused)).toEqual({ tone: "paused", label: "Paused" });
    const pausedWithNeed = goal({
      id: "gp",
      status: "paused",
      tasks: [task()],
      items: [item({ id: "ip" })],
    });
    expect(toCheck([pausedWithNeed])).toEqual([]);
    expect(pausedToCheck([pausedWithNeed]).map((need) => need.key)).toEqual(["ip"]);
    const left = goal({ status: "done", tasks: [task({ status: "done" })], items: [item()] });
    expect(toCheck([left]).map((need) => need.kind)).toEqual(["question"]);
  });

  it("asks for the owner only when only they can move it on", () => {
    expect(ownerNeeds(goal({ tasks: [task()], items: [item()] }))).toHaveLength(1);
    for (const quiet of [
      item({ forManager: true }),
      item({ status: "closed" }),
      item({ kind: "idea" }),
    ])
      expect(ownerNeeds(goal({ tasks: [task()], items: [quiet] }))).toEqual([]);
    expect(ownerNeeds(goal({ tasks: [task({ status: "stuck" })] }))).toEqual([]);
    expect(ownerNeeds(goal({ status: "draft", items: [item()] }))).toEqual([]);
    expect(ownerNeeds(goal({ status: "review" }))[0]!.kind).toBe("review");
    expect(ownerNeeds(goal({ tasks: [task({ wait: "Stopped in its chat" })] }))[0]!.kind).toBe(
      "session",
    );
  });

  it("says what a goal waits for", () => {
    const waiting = goal({ tasks: [task({ status: "waiting", wait: "Waiting for “fix”" })] });
    expect(goalStatus(waiting).label).toBe("Waiting");
    expect(goalNow(waiting)).toBe("Build: Waiting for “fix”");
  });

  it("knows which goals come first, by goal or by task", () => {
    const first = goal({ id: "first", tasks: [task()] });
    const goals = [first, goal({ id: "done", status: "done" })];
    expect(goalsBefore(goal({ id: "x", after: ["first", "done"] }), goals)).toEqual([first]);
    const later = goal({ id: "x", tasks: [task({ id: "u", after: ["t"] })] });
    expect(goalsBefore(later, goals)).toEqual([first]);
  });

  it("asks nothing of the owner while only the manager has loose ends to settle", () => {
    const loose = goal({ status: "review", accepted: true, items: [item({ kind: "leftover" })] });
    expect(looseEnds(loose)).toHaveLength(1);
    expect(ownerNeeds(loose)).toEqual([]);
    expect(goalStatus(loose)).toEqual({ tone: "waiting", label: "Settling loose ends" });
  });

  it("lists every claim once, what holds up work first, also from closed goals", () => {
    const look = (id: string, patch: Partial<GoalItem> = {}) =>
      item({ id, kind: "look", ...patch });
    const list = toCheck([
      goal({
        id: "a",
        tasks: [task({ judge: { measure: "seconds", reference: "/ref.png" } })],
        items: [
          look("late", { createdAt: 5, build: "1.2 on the main PC", reference: "/new.png" }),
          look("early", { createdAt: 2 }),
          look("held", { createdAt: 9, holdUntil: 100 }),
          look("answered", { status: "closed" }),
        ],
      }),
      goal({ id: "b", status: "done", seen: false, finishedAt: 7, items: [look("left")] }),
      goal({ id: "c", status: "done", seen: true }),
      goal({ id: "d", tasks: [task({ status: "gate", files: ["/p.png"], build: "f41" })] }),
    ]);
    expect(list.map((n) => n.key)).toEqual(["t", "held", "left", "early", "late", "b"]);
    expect(list[0]).toMatchObject({ kind: "gate", files: ["/p.png"], build: "f41" });
    expect(list[3]!.reference).toBe("/ref.png");
    expect(list[4]).toMatchObject({ reference: "/new.png", build: "1.2 on the main PC" });
  });

  it("folds only previous optional looks into their own result and does not revive them after an answer", () => {
    const result = item({
      id: "result",
      createdAt: 4,
      text: "Made differently from what you agreed: Paint: too bright.",
    });
    const current = goal({
      tasks: [task(), task({ id: "other" })],
      items: [
        item({ id: "early", kind: "look" }),
        item({ id: "held", kind: "look", holdUntil: 10 }),
        item({ id: "later", kind: "look", createdAt: 5 }),
        item({ id: "separate", taskId: "other", kind: "look" }),
        item({ id: "choice" }),
        result,
      ],
    });
    const cards = ownerNeeds(current);
    expect(cards.map((card) => card.key)).toEqual([
      "held",
      "later",
      "separate",
      "choice",
      "result",
    ]);
    expect(cards.at(-1)?.previews?.map((preview) => preview.id)).toEqual(["early"]);
    expect(cards.map(checkType)).toEqual(["preview", "preview", "preview", "decision", "partial"]);
    expect(
      ownerNeeds({ ...current, items: [current.items[0]!, { ...result, status: "closed" }] }),
    ).toEqual([]);
  });

  it("keeps a preview accessible as the review moves from task to goal", () => {
    const early = item({ kind: "look" });
    const step = goal({ tasks: [task({ status: "gate" })], items: [early] });
    expect(ownerNeeds(step)).toMatchObject([{ kind: "gate", previews: [early] }]);
    expect(ownerNeeds({ ...step, status: "review" })).toMatchObject([
      { kind: "review", previews: [early] },
    ]);
    expect(
      ownerNeeds({ ...step, status: "done", seen: false, tasks: [task({ status: "done" })] }),
    ).toMatchObject([{ kind: "result", previews: [early] }]);
  });

  it("prioritizes blockers and flags target misses and unverified criteria", () => {
    const cards = toCheck([
      goal({
        items: [
          item(),
          item({ id: "error", text: "Cannot proceed without a device", createdAt: 10 }),
        ],
      }),
      goal({
        id: "review",
        status: "review",
        doneWhen: [{ id: "r", text: "Smoke", met: false, metBy: null }],
      }),
      goal({ tasks: [task({ status: "gate", standing: "5, minimum reached, target missed" })] }),
      goal({ status: "done", seen: false }),
    ]);
    expect(cards[0]?.key).toBe("error");
    expect(cards.map(checkType)).toEqual(["blocked", "partial", "decision", "partial", "ready"]);
  });

  it("keeps a goal at work while an early look is open, unless the look holds it", () => {
    const at = (holdUntil: number | null) =>
      goalStatus(goal({ tasks: [task()], items: [item({ kind: "look", holdUntil })] })).label;
    expect([at(null), at(100)]).toEqual(["Working", "Needs you"]);
  });

  it("names a session's goal while it works on it or waits to start", () => {
    expect(taskOfSession([goal({ tasks: [task()] })], "s")?.goal.id).toBe("g");
    expect(taskOfSession([goal({ tasks: [task({ status: "done" })] })], "s")).toBeNull();
    const waiting = [task({ status: "waiting", wait: "Waiting for “Film”" })];
    expect(taskOfSession([goal({ status: "draft", tasks: waiting })], "s")).toBeNull();
    expect(taskOfSession([goal({ tasks: waiting }), goal({ tasks: [task()] })], "s")?.task).toEqual(
      task(),
    );
    expect(taskOfSession([goal({ tasks: waiting })], "s")?.task.wait).toBe("Waiting for “Film”");
  });
});

describe("a paused task", () => {
  const word = { words: "wait for my approval", at: 1, by: "owner", thread: "s" } as const;
  const pause = { ...word, kind: "pause" } as const;
  const paused = task({ pause, wait: "Paused" });

  it("shows on its goal while the others go on", () => {
    const both = goal({ tasks: [paused, task({ id: "u", title: "Post", threadId: "b" })] });
    expect(pausedTasks(both)).toBe("1 of 2 paused");
    expect(taskTone(both, paused)).toBe("paused");
    expect(goalStatus(both)).toEqual({ tone: "working", label: "Working" });
    expect(goalNow(both)).toBe("Post");
    expect(goalStatus(goal({ tasks: [paused] }))).toEqual({
      tone: "paused",
      label: "1 of 1 paused",
    });
    const withWaiting = goal({
      tasks: [paused, task({ id: "w", title: "Queued", status: "waiting", threadId: "b" })],
    });
    expect(goalStatus(withWaiting)).toEqual({ tone: "waiting", label: "1 of 2 paused" });
    expect(pausedTasks(goal({ tasks: [task()] }))).toBeNull();
  });

  it("can be paused and continued from its session's card, also before it starts", () => {
    expect(
      taskOfSession([goal({ tasks: [{ ...paused, status: "waiting" }] })], "s"),
    ).not.toBeNull();
    expect(canPause(goal(), paused)).toBe(true);
    expect(canPause(goal(), task({ status: "gate" }))).toBe(false);
    expect(canPause(goal({ status: "draft" }), task())).toBe(false);
  });

  it("says whose words they are, and which step waits", () => {
    expect(pauseText(paused)).toBe("Paused: “wait for my approval”");
    expect(pauseText(task({ pause: { ...pause, words: "Paused on the board" } }))).toBe("Paused");
    expect(pauseText(task({ pause: { ...pause, by: "manager" } }))).toContain("by the manager");
    const step = { ...word, kind: "before", words: "ask me before you rent" } as const;
    expect(heldSteps(task({ words: [step, { ...pause, kind: "go" }] }))).toEqual([step]);
    expect(heldSteps(task({ status: "done", words: [step] }))).toEqual([]);
  });
});

describe("hardware", () => {
  it("says what a task needs, then what it was given", () => {
    const plan = { devices: ["3090", "mac"], heavy: true };
    const waiting = { ...plan, heavy: false, status: "waiting" } as const;
    expect(taskHardware(task({ ...plan, status: "waiting" }))).toBe(
      "Needs the 3090 or Mac, much memory",
    );
    expect(taskHardware(task({ ...waiting, allDevices: true, has: ["mac"] }))).toBe(
      "Needs the 3090 and Mac",
    );
    expect(taskHardware(task({ ...waiting, has: ["mac"] }))).toBe("Next on the Mac");
    expect(taskHardware(task({ ...plan, has: ["mac"], heavy: false }))).toBe("Has the Mac");
    expect(taskHardware(task({ devices: ["mac"], shared: true }))).toBe("Shares the Mac");
    expect(taskHardware(task({ ...plan, status: "stuck", shared: true }))).toBeNull();
    expect(taskHardware(task({ ...plan, status: "done" }))).toBeNull();
    expect(taskHardware(task({ devices: [] }))).toBeNull();
  });
});

describe("proof", () => {
  const proof = (id: string, criterionId: string | null, at: number): GoalProof => ({
    ...{ id, criterionId, at, taskId: "t", text: id, proof: null, wording: null },
  });

  it("shows what a verdict stands on first, and matches the rest to nothing", () => {
    const line = { id: "r-1", text: "Fast", met: true, metBy: "old" };
    const g = goal({
      doneWhen: [line],
      proofs: [proof("old", "r-1", 1), proof("new", "r-1", 3), proof("gone", "r-2", 2)].concat(
        proof("own", null, 4),
      ),
    });
    expect(proofOf(g, line).map((p) => p.id)).toEqual(["old", "new"]);
    expect(unmatchedProof(g).map((p) => p.id)).toEqual(["gone", "own"]);
  });

  it("keeps a requirement's id when its box is reworded, and splits pasted lines", () => {
    const rows = [
      { id: "r-1", text: " Faster \nTests pass" },
      { id: "r-2", text: " " },
      { id: null, text: "New" },
    ];
    expect(requirementLines(rows)).toEqual(["r-1: Faster", "Tests pass", "New"]);
  });
});
