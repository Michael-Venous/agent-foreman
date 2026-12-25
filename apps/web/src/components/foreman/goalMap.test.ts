import { describe, expect, it } from "vite-plus/test";

import { goalTree } from "./goalFolders";
import {
  branchOut,
  findRoutes,
  fitLabels,
  goalSessions,
  layoutGoals,
  nameIn,
  spread,
  type GoalMapInput,
} from "./goalMap";
import type { Goal, GoalItem, GoalTask } from "./goalsStore";
import { NODE_INSET, type NodeAnnotation } from "@t3tools/shared/nodeFrames";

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

// Like the owner's: "Dev" holds "Left", with two packed columns, and "Right", one card wide.
const positions = {
  manager: { x: 300, y: -200 },
  a: { x: 0, y: 0 },
  b: { x: 0, y: 80 },
  c: { x: 200, y: 0 },
  d: { x: 200, y: 80 },
  e: { x: 420, y: 0 },
  f: { x: 420, y: 80 },
  loose: { x: 900, y: 0 },
};
const left = frame({
  ...{ id: "left", text: "Left", x: -12, y: -28, width: 424, height: 200 },
  members: ["a", "b", "c", "d"],
});
const right = frame({
  ...{ id: "right", text: "Right", x: 408, y: -28, width: 224, height: 200 },
  members: ["e", "f"],
});
const dev = frame({
  ...{ id: "dev", text: "Dev", x: -24, y: -56, width: 668, height: 240 },
  members: ["frame:left", "frame:right"],
});
const frames = [dev, left, right];
const all = ["dev", "left", "right"];
const layout = (
  goals: readonly Goal[],
  open: readonly string[],
  patch: Partial<GoalMapInput> = {},
) => {
  const annotations = patch.annotations ?? frames;
  return layoutGoals({
    tree: goalTree(goals, annotations, (id) => id),
    open: new Set(open),
    managerId: "manager",
    positions,
    annotations,
    junctions: [],
    nodeOf: (id) => id,
    ...patch,
  });
};
const some = [
  goal("one", [task("b")]),
  goal("two, with a much longer name than fits", [task("d")]),
  goal("three", [task("d", { id: "t3" })]),
  goal("four", [task("f")]),
];
const keys = (map: ReturnType<typeof layout>) => map.lines.map((line) => line.key).toSorted();

describe("goal map", () => {
  it("draws one line to a closed folder, and branches as folders open", () => {
    const closed = layout(some, []);
    expect(closed.folders.map((f) => [f.folder.name, f.folder.count, f.open])).toEqual([
      ["Dev", 4, false],
    ]);
    expect(closed.dots).toEqual([]);
    expect(keys(closed)).toEqual(["folder:dev"]);

    const outer = layout(some, ["dev"]);
    expect(outer.folders.map((f) => f.folder.name)).toEqual(["Dev", "Left", "Right"]);
    expect(outer.dots).toEqual([]);
    expect(keys(outer)).toEqual(["folder:dev", "folder:left", "folder:right"]);

    const right = layout(some, ["dev", "right"]);
    expect(right.dots.map((d) => [d.goal.id, d.home, d.sessions])).toEqual([
      ["four", "right", ["f"]],
    ]);
    // A folder that stayed open inside a closed one doesn't show.
    expect(layout(some, ["left", "right"]).folders).toHaveLength(1);
  });

  it("covers no card and no frame title with everything open", () => {
    const map = layout(some, all);
    const boxes = [
      ...map.folders.map((f) => ({ x: f.x - 9, y: f.y - 9, width: 18, height: 18 })),
      ...map.dots.map((d) => ({ x: d.x - 7, y: d.y - 7, width: 18 + d.labelWidth, height: 14 })),
    ];
    const taken = [
      ...Object.values(positions).map((p) => ({ x: p.x + 4, y: p.y + 4, width: 192, height: 72 })),
      ...frames.map((f) => ({ x: f.x, y: f.y, width: 16 + f.text.length * 7, height: 22 })),
    ];
    expect(map.dots).toHaveLength(4);
    boxes.forEach((a, i) => {
      for (const b of [...taken, ...boxes.slice(i + 1)])
        expect(
          a.x < b.x + b.width &&
            b.x < a.x + a.width &&
            a.y < b.y + b.height &&
            b.y < a.y + a.height,
        ).toBe(false);
    });
  });

  it("stays beside a note over the title bar, and inside a frame with many goals", () => {
    const note = frame({
      ...{ id: "n", kind: "text", x: 60, y: -40, width: 150, height: 30, members: [] },
    });
    for (const dot of layout(some, all, { annotations: [...frames, note] }).dots)
      if (dot.home === "left") expect(dot.x - 7).toBeGreaterThan(note.x + note.width);
    const many = Array.from({ length: 7 }, (_, i) => goal(`g${i}`, [task("f", { id: `t${i}` })]));
    const xs = layout(many, all).dots.map((d) => [d.x, d.x + d.labelWidth]);
    expect(Math.max(...xs.flat())).toBeLessThan(right.x + right.width - 6);
    expect(Math.min(...xs.flat())).toBeGreaterThan(right.x + 55);
  });

  it("reaches a covered card through the gap beside it, each line in its own lane", () => {
    const map = layout(some, all);
    const lanes = map.lines
      .filter((line) => line.key.endsWith(":d"))
      .map((line) => {
        expect(line.over).toBe(true);
        return Number(/Q([\d.]+) 120 /.exec(line.d)?.[1]);
      });
    expect(new Set(lanes).size).toBe(2);
    for (const x of lanes) expect(Math.abs(x - positions.d.x)).toBeLessThanOrEqual(NODE_INSET);
  });

  it("shows a goal's work in another folder only while it is read", () => {
    const wide = goal("wide", [task("b"), task("a", { id: "t2" }), task("f", { id: "t3" })]);
    expect(keys(layout([wide], ["dev", "left"]))).not.toContain("wide:f");
    expect(keys(layout([wide], ["dev", "left"], { picked: "wide" }))).toContain("wide:f");
  });

  it("keeps a goal in no frame on its own above its card", () => {
    const map = layout([goal("own", [task("loose")])], []);
    expect(map.folders).toEqual([]);
    expect(map.dots[0]).toMatchObject({ home: null, y: -44 });
    expect(keys(map)).toEqual(["goal:own", "own:loose"]);
  });

  it("puts a junction in the title bar when something is above the frame", () => {
    const note = frame({
      ...{ id: "n", kind: "text", x: 0, y: -120, width: 600, height: 60, members: [] },
    });
    const { x, y } = layout(some, all, { annotations: [...frames, note] }).folders[0]!;
    expect(y).toBe(dev.y + 14);
    expect(x).toBeGreaterThan(dev.x + 30);
  });

  it("follows the owner's place and a dot in hand", () => {
    const placed = goal("one", [task("a")], { place: { dx: 50, dy: -100 } });
    expect(layout([placed], all).dots[0]).toMatchObject({ x: 50, y: -100 });
    const moving = { goalId: "one", x: 7, y: 9 };
    expect(layout([placed], all, { moving }).dots[0]).toMatchObject({ x: 7, y: 9 });
  });

  it("starts at the goals' own manager when they have one", () => {
    const mine = goal("one", [task("d")], { managerId: "loose" });
    expect(layout([mine], []).lines[0]!.d).toMatch(/^M1000 /);
    expect(layout([mine], [], { positions: { d: positions.d } }).lines).toEqual([]);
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

  it("spreads dots without overlaps and inside the frame", () => {
    const xs = spread([50, 50, 50, 400], [40, 40, 40, 40], 0, 420);
    expect(xs).toEqual([10, 50, 90, 380]);
    expect(spread([0, 0], [80, 80], 0, 100)).toEqual([0, 80]);
  });

  it("shortens the longest names first and drops names that say nothing", () => {
    expect(fitLabels([40, 100, 150], 200)).toEqual([40, 80, 80]);
    expect(fitLabels([100, 100], 40)).toEqual([0, 40]);
    expect(fitLabels([100, 100], 30)).toEqual([0, 0]);
  });

  it("leaves the folder's name out of a goal's name", () => {
    expect(nameIn("Fumaris", "Fumaris Clair de Lune film")).toBe("Clair de Lune film");
    expect(nameIn("Fumaris", "Fumaris for Blender update")).toBe("For Blender update");
    for (const same of ["Fumaris", "Fumaris2 film", "Launch Fumaris"])
      expect(nameIn("Fumaris", same)).toBe(same);
    expect(nameIn(null, "Fumaris film")).toBe("Fumaris film");
  });

  it("goes around what is in the way", () => {
    const wall = { x: 0, y: 40, width: 100, height: 20 };
    const [way] = findRoutes({ x: 50, y: 0 }, [{ x: 50, y: 100 }], [wall]);
    expect(way!.length).toBeGreaterThan(2);
    for (const p of way!) expect(p.y > 40 && p.y < 60 && p.x > 0 && p.x < 100).toBe(false);
    expect(way!.some((p) => p.x <= 0 || p.x >= 100)).toBe(true);
  });

  it("draws the part that lines share once, for what matters most", () => {
    const [start, turn] = [
      { x: 0, y: 0 },
      { x: 0, y: 50 },
    ];
    const lines = branchOut([
      { key: "quiet", tone: "waiting", points: [start, turn, { x: -80, y: 50 }] },
      { key: "busy", tone: "working", points: [start, turn, { x: 80, y: 50 }] },
    ]);
    const start0 = (key: string) => lines.find((l) => l.key === key)!.d.startsWith("M0 0");
    expect([start0("busy"), start0("quiet")]).toEqual([true, false]);
  });
});
