import { describe, expect, it } from "vite-plus/test";

import { goalsBefore, goalSessions, layoutGoals, spread, type GoalMapInput } from "./goalMap";
import type { Goal, GoalItem, GoalTask } from "./goalsStore";
import { NODE_INSET } from "./nodeFrames";
import type { NodeAnnotation } from "./nodeGraphApi";

const task = (threadId: string | null, patch: Partial<GoalTask> = {}): GoalTask => ({
  id: `t-${threadId}`,
  kind: "work",
  title: "Build",
  brief: "",
  threadId,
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
const goal = (id: string, tasks: readonly GoalTask[], patch: Partial<Goal> = {}): Goal => ({
  id,
  title: id,
  result: "It works",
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
  tasks,
  items: [],
  proofs: [],
  ...patch,
});
const question = (taskId: string, patch: Partial<GoalItem> = {}): GoalItem => ({
  id: "i",
  taskId,
  kind: "question",
  text: "?",
  files: [],
  forManager: true,
  fixId: null,
  status: "open",
  answer: null,
  createdAt: 1,
  ...patch,
});
const frame = (patch: Partial<NodeAnnotation>): NodeAnnotation =>
  ({
    id: "f",
    kind: "frame",
    text: "Dev",
    color: "blue",
    x: -12,
    y: 172,
    width: 624,
    height: 280,
    members: ["a", "b", "c", "d"],
    ...patch,
  }) as NodeAnnotation;

// Two columns packed edge to edge in a frame, with the manager above.
const positions = {
  manager: { x: 200, y: 0 },
  a: { x: 0, y: 200 },
  b: { x: 0, y: 280 },
  c: { x: 200, y: 200 },
  d: { x: 200, y: 280 },
};
const layout = (goals: readonly Goal[], patch: Partial<GoalMapInput> = {}) =>
  layoutGoals({
    goals,
    managerId: "manager",
    positions,
    annotations: [frame({})],
    nodeOf: (id) => id,
    ...patch,
  });

describe("goal map", () => {
  it("draws one dot per open goal, from the manager to each session", () => {
    const dots = layout([
      goal("one", [task("c"), task("d", { id: "t2", status: "waiting" })]),
      goal("done", [task("a")], { status: "done" }),
      goal("nobody", [task(null)]),
      goal("elsewhere", [task("other-graph")]),
    ]);
    expect(dots.map((d) => d.goal.id)).toEqual(["one"]);
    expect(dots[0]!.trunk).toMatch(/^M300 76C/);
    expect(dots[0]!.branches.map((b) => [b.nodeId, b.tone])).toEqual([
      ["c", "working"],
      ["d", "waiting"],
    ]);
  });

  it("follows the edge between cards to one that others cover", () => {
    const [dot] = layout([goal("one", [task("c"), task("d", { id: "t2" })])]);
    const [top, covered] = dot!.branches;
    expect(top!.seam).toBeNull();
    expect(top!.curve).toMatch(/300 204$/);
    expect(covered!.curve).toMatch(/ 200$/);
    expect(covered!.seam).toMatch(/^M(19[6-9]|20[0-4])(\.\d)? 200V.* 320H\d+$/);
  });

  it("gives each line in a column its own lane", () => {
    const seams = layout([goal("one", [task("d")]), goal("two", [task("d")])]).map(
      (d) => d.branches[0]!.seam,
    );
    expect(new Set(seams).size).toBe(2);
    // In the gap between the drawn cards, not over them.
    for (const seam of seams) {
      const lane = Number(/^M([\d.]+)/.exec(seam!)![1]);
      expect(Math.abs(lane - positions.d.x)).toBeLessThanOrEqual(NODE_INSET);
    }
  });

  it("keeps dots above the frame, or in its title bar when something is there", () => {
    const one = [goal("one", [task("a")]), goal("two", [task("c")])];
    expect(layout(one).map((d) => d.y)).toEqual([150, 150]);
    const note = frame({
      id: "n",
      kind: "text",
      x: 0,
      y: 100,
      width: 300,
      height: 60,
      members: [],
    });
    const moved = layout(one, { annotations: [frame({}), note] });
    expect(moved.map((d) => d.y)).toEqual([186, 186]);
  });

  it("follows the owner's place and a dot in hand", () => {
    const placed = goal("one", [task("a")], { place: { dx: 50, dy: -100 } });
    expect(layout([placed])[0]).toMatchObject({ x: 50, y: 100 });
    const moving = { goalId: "one", x: 7, y: 9 };
    expect(layout([placed], { moving })[0]).toMatchObject({ x: 7, y: 9 });
  });

  it("uses a goal's own manager when it has one", () => {
    const mine = goal("one", [task("d")], { managerId: "a" });
    expect(layout([mine])[0]!.trunk).toMatch(/^M(0|100|200) 200?/);
    expect(layout([mine], { positions: { d: positions.d } })[0]!.trunk).toBeNull();
  });

  it("shows why a session is not moving", () => {
    const tone = (g: Goal) => goalSessions(g)[0]!.tone;
    const blocked = (item: Partial<GoalItem>) =>
      goal("g", [task("a")], { items: [question("t-a", item)] });
    expect(tone(blocked({}))).toBe("problem");
    expect(tone(blocked({ fixId: "t9" }))).toBe("waiting");
    expect(tone(blocked({ forManager: false }))).toBe("attention");
    expect(tone(goal("g", [task("a", { wait: "Usage limit, continues after the reset" })]))).toBe(
      "waiting",
    );
    expect(tone(goal("g", [task("a", { wait: "Background work" })]))).toBe("working");
    expect(tone(goal("g", [task("a")], { status: "draft" }))).toBe("draft");
    expect(goalSessions(goal("g", [task("a", { status: "done" })], { status: "review" }))).toEqual([
      { id: "a", tone: "attention" },
    ]);
  });

  it("knows which goals come first, by goal or by task", () => {
    const first = goal("first", [task("a")]);
    const goals = [first, goal("done", [], { status: "done" })];
    expect(goalsBefore(goal("x", [], { after: ["first", "done"] }), goals)).toEqual([first]);
    expect(goalsBefore(goal("x", [task("b", { after: ["t-a"] })]), goals)).toEqual([first]);
  });

  it("spreads dots without overlaps and inside the frame", () => {
    const xs = spread([50, 50, 50, 400], [40, 40, 40, 40], 0, 420);
    expect(xs).toEqual([10, 50, 90, 380]);
    expect(spread([0, 0], [80, 80], 0, 100)).toEqual([0, 80]);
  });
});
