import { describe, expect, it } from "vite-plus/test";

import { goalTree } from "./goalFolders";
import {
  branchOut,
  findRoutes,
  fitLabels,
  fitName,
  GOAL_COLOR,
  goalSessions,
  layoutGoals,
  nameIn,
  spread,
  type GoalMapInput,
} from "./goalMap";
import type { Goal, GoalItem, GoalTask } from "./goalsStore";
import { fitNodeFrame, NODE_INSET, type NodeAnnotation } from "@t3tools/shared/nodeFrames";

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
  ...{ id: "left", text: "Left", x: -4, y: -24, width: 408, height: 188 },
  members: ["a", "b", "c", "d"],
});
const right = frame({
  ...{ id: "right", text: "Right", x: 416, y: -24, width: 208, height: 188 },
  members: ["e", "f"],
});
const dev = frame({
  ...{ id: "dev", text: "Dev", x: -12, y: -52, width: 644, height: 224 },
  members: ["frame:left", "frame:right"],
});
const frames = [dev, left, right];
const noneClosed: readonly string[] = [];
const layout = (
  goals: readonly Goal[],
  closed: readonly string[] = noneClosed,
  patch: Partial<GoalMapInput> = {},
) => {
  const annotations = patch.annotations ?? frames;
  return layoutGoals({
    tree: goalTree(goals, annotations, (id) => id),
    closed: new Set(closed),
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
  it("expands all junctions by default and collapses only explicitly closed folders", () => {
    const expanded = layout(some);
    expect(expanded.folders.map((f) => [f.folder.name, f.folder.count, f.open])).toEqual([
      ["Dev", 4, true],
      ["Left", 3, true],
      ["Right", 1, true],
    ]);
    expect(expanded.dots).toHaveLength(4);

    const closed = layout(some, ["dev"]);
    expect(closed.folders.map((f) => [f.folder.name, f.folder.count, f.open])).toEqual([
      ["Dev", 4, false],
    ]);
    expect(closed.dots).toEqual([]);
    expect(keys(closed)).toEqual(["folder:dev"]);

    const outer = layout(some, ["left", "right"]);
    expect(outer.folders.map((f) => f.folder.name)).toEqual(["Dev", "Left", "Right"]);
    expect(outer.dots).toEqual([]);
    expect(keys(outer)).toEqual(["folder:dev", "folder:left", "folder:right"]);

    const rightOnly = layout(some, ["left"]);
    expect(rightOnly.dots.map((d) => [d.goal.id, d.home, d.sessions])).toEqual([
      ["four", "right", ["f"]],
    ]);
  });

  it("keeps 2+ expanded goal chips inside a narrow 1-column frame without covering its title", () => {
    const narrowPositions = {
      manager: { x: 100, y: -200 },
      m1: { x: 0, y: 0 },
      m2: { x: 0, y: 80 },
      h1: { x: 220, y: 0 },
    };
    const media = fitNodeFrame(
      frame({ id: "media", text: "Media", members: ["m1", "m2"] }),
      narrowPositions,
    );
    const helpers = fitNodeFrame(
      frame({ id: "helpers", text: "Helpers", members: ["h1"] }),
      narrowPositions,
    );
    const map = layout(
      [
        goal("g1", [task("m1")], { title: "Photorealistic Koenigsegg CCGT" }),
        goal("g2", [task("m2")], { title: "New Cars videos for Venous Creations" }),
        goal("g3", [task("h1")], { title: "Power-saving GPU profiles" }),
      ],
      noneClosed,
      { positions: narrowPositions, annotations: [media, helpers] },
    );
    const mediaDots = map.dots.filter((d) => d.home === "media").toSorted((a, b) => a.x - b.x);
    expect(mediaDots).toHaveLength(2);
    const titleRight = media.x + 16 + Math.ceil("Media".length * 7.5);
    for (const dot of mediaDots) {
      // Strictly right of the frame title.
      expect(dot.x - 7).toBeGreaterThanOrEqual(titleRight);
      // Strictly inside the narrow frame's right border (never spilling into Helpers).
      const rightEdge = dot.labelWidth > 0 ? dot.x + 11 + dot.labelWidth : dot.x + 7;
      expect(rightEdge).toBeLessThanOrEqual(media.x + media.width - 6);
      expect(rightEdge).toBeLessThan(helpers.x);
    }
    // Chips do not overlap each other.
    const firstRight =
      mediaDots[0]!.labelWidth > 0
        ? mediaDots[0]!.x + 11 + mediaDots[0]!.labelWidth
        : mediaDots[0]!.x + 7;
    expect(firstRight).toBeLessThan(mediaDots[1]!.x - 7);
  });

  it("covers no card and no frame title with everything open", () => {
    const map = layout(some);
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
    for (const dot of layout(some, noneClosed, { annotations: [...frames, note] }).dots)
      if (dot.home === "left") expect(dot.x - 7).toBeGreaterThan(note.x + note.width);
    const many = Array.from({ length: 7 }, (_, i) => goal(`g${i}`, [task("f", { id: `t${i}` })]));
    const xs = layout(many).dots.map((d) => [d.x, d.x + d.labelWidth]);
    expect(Math.max(...xs.flat())).toBeLessThan(right.x + right.width - 5);
    expect(Math.min(...xs.flat())).toBeGreaterThan(right.x + 55);
  });

  it("reaches a covered card through the gap beside it, each line in its own lane", () => {
    const map = layout(some);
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
    expect(keys(layout([wide], ["right"]))).not.toContain("wide:f");
    expect(keys(layout([wide], ["right"], { picked: "wide" }))).toContain("wide:f");
  });

  it("keeps a goal in no frame on its own above its card", () => {
    const map = layout([goal("own", [task("loose")])]);
    expect(map.folders).toEqual([]);
    expect(map.dots[0]).toMatchObject({ home: null, y: -44 });
    expect(keys(map)).toEqual(["goal:own", "own:loose"]);
  });

  it("puts a junction in the title bar when something is above the frame", () => {
    const note = frame({
      ...{ id: "n", kind: "text", x: 0, y: -120, width: 600, height: 60, members: [] },
    });
    const { x, y } = layout(some, noneClosed, { annotations: [...frames, note] }).folders[0]!;
    expect(y).toBe(dev.y + 14);
    expect(x).toBeGreaterThan(dev.x + 30);
  });

  it("follows the owner's place and a dot in hand", () => {
    const placed = goal("one", [task("a")], { place: { dx: 50, dy: -100 } });
    expect(layout([placed]).dots[0]).toMatchObject({ x: 50, y: -100 });
    const moving = { goalId: "one", x: 7, y: 9 };
    expect(layout([placed], noneClosed, { moving }).dots[0]).toMatchObject({ x: 7, y: 9 });
  });

  it("starts at the goals' own manager when they have one", () => {
    const mine = goal("one", [task("d")], { managerId: "loose" });
    expect(layout([mine], ["dev"]).lines[0]!.d).toMatch(/^M1000 /);
    expect(layout([mine], ["dev"], { positions: { d: positions.d } }).lines).toEqual([]);
  });

  it("gives paused and waiting junctions distinct tones and colors, with waiting above paused", () => {
    expect(GOAL_COLOR.paused).not.toBe(GOAL_COLOR.waiting);
    const map = layout([
      goal("paused-goal", [task("b")], { status: "paused" }),
      goal("waiting-goal", [task("f", { status: "waiting", wait: "Waiting for 3090" })]),
    ]);
    const byName = new Map(map.folders.map((f) => [f.folder.name, f.folder.tone]));
    expect(byName.get("Left")).toBe("paused");
    expect(byName.get("Right")).toBe("waiting");
    // Parent folder holding both waiting and paused shows waiting (queued work > parked work).
    expect(byName.get("Dev")).toBe("waiting");
    const dotsById = new Map(map.dots.map((d) => [d.goal.id, d.tone]));
    expect(dotsById.get("paused-goal")).toBe("paused");
    expect(dotsById.get("waiting-goal")).toBe("waiting");
  });

  it("shows why a session is not moving", () => {
    const tone = (g: Goal) => goalSessions(g)[0]!.tone;
    const blocked = (item: Partial<GoalItem>) =>
      goal("g", [task("a")], { items: [question("t-a", item)] });
    // The manager answers it, so nothing failed.
    expect(tone(blocked({}))).toBe("waiting");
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
    expect(nameIn("Fumaris", "Fumaris • grid fix")).toBe("Grid fix");
    expect(fitName("Clair de Lune film", 200)).toBe("Clair de Lune film");
    expect(fitName("Clair de Lune film", 90)).toBe("Clair de…");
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

it("keeps folder trunks and draws the whole selected branch in the quieter view", () => {
  const quiet = layout(some, [], { allWires: false });
  expect(keys(quiet)).toEqual(["folder:dev", "folder:left", "folder:right"]);
  const focused = layout(some, [], { allWires: false, picked: "one" });
  expect(keys(focused)).toEqual([...keys(quiet), "goal:one", "one:b"]);
  const start = focused.folders.find((f) => f.folder.id === "left")!;
  expect(focused.lines.find((l) => l.key === "goal:one")!.d).toMatch(
    new RegExp(`^M${start.x} ${start.y}`),
  );
});

it("shares a narrow title bar with saved goals and keeps worker controls reachable", () => {
  const placed = goal("saved", [task("e")], { place: { dx: 100, dy: -10 } });
  const other = goal("other", [task("f")]);
  const map = layout([placed, other], [], {
    badges: new Map([
      ["saved", "2 · 1/5"],
      ["other", "3 · 2/12"],
    ]),
  });
  const [a, b] = map.dots.toSorted((a, b) => a.x - b.x);
  expect(a!.badge).toBeGreaterThan(0);
  expect(b!.badge).toBeGreaterThan(0);
  expect(a!.x + 11 + a!.badge + a!.labelWidth).toBeLessThan(b!.x - 7);
  expect(b!.x + 11 + b!.badge + b!.labelWidth).toBeLessThan(right.x + right.width);
});
