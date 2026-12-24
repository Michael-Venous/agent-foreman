import { describe, expect, it } from "vite-plus/test";

import { goalNow, goalOfSession, goalSections, goalStatus, ownerNeeds, taskHardware } from "./goalStatus";
import type { Goal, GoalItem, GoalTask } from "./goalsStore";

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
  it("asks for the owner only when only they can move it on", () => {
    expect(ownerNeeds(goal({ tasks: [task()], items: [item()] }))).toHaveLength(1);
    for (const quiet of [
      item({ forManager: true }),
      item({ status: "closed" }),
      item({ kind: "look" }),
      item({ kind: "idea" }),
    ])
      expect(ownerNeeds(goal({ tasks: [task()], items: [quiet] }))).toEqual([]);
    expect(ownerNeeds(goal({ tasks: [task({ status: "stuck" })] }))).toEqual([]);
    expect(ownerNeeds(goal({ status: "draft", items: [item()] }))).toEqual([]);
    expect(ownerNeeds(goal({ status: "review" }))[0]!.kind).toBe("review");
    expect(
      ownerNeeds(goal({ tasks: [task({ wait: "Stopped in its chat" })] }))[0]!.kind,
    ).toBe("session");
  });

  it("says what a goal waits for", () => {
    const waiting = goal({ tasks: [task({ status: "waiting", wait: "Waiting for “fix”" })] });
    expect(goalStatus(waiting).label).toBe("Waiting");
    expect(goalNow(waiting)).toBe("Build: Waiting for “fix”");
  });

  it("puts what needs the owner first and leaves out empty sections", () => {
    const sections = goalSections([
      goal({ id: "a", status: "draft" }),
      goal({ id: "b", status: "review" }),
      goal({ id: "c", tasks: [task()] }),
    ]);
    expect(sections.map((s) => s.name)).toEqual(["Needs you", "In progress", "Drafts"]);
  });

  it("names a session's goal only while it works on it", () => {
    expect(goalOfSession([goal({ tasks: [task()] })], "s")?.id).toBe("g");
    expect(goalOfSession([goal({ tasks: [task({ status: "done" })] })], "s")).toBeNull();
  });
});

describe("hardware", () => {
  it("says what a task needs, then what it was given", () => {
    const plan = { devices: ["3090", "mac"], heavy: true };
    expect(taskHardware(task({ ...plan, status: "waiting" }))).toBe(
      "Needs the 3090 or Mac, heavy on the main PC",
    );
    expect(taskHardware(task({ ...plan, device: "mac", heavy: false }))).toBe("On the Mac");
    expect(taskHardware(task({ ...plan, status: "done" }))).toBeNull();
    expect(taskHardware(task({ devices: [] }))).toBeNull();
  });
});
