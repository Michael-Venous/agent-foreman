import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { NodeAnnotation } from "@t3tools/shared/nodeFrames";
import { folderPath, folderText, goalTree, waitsElsewhere } from "./goalFolders";
import { threadNodes } from "@t3tools/shared/nodeFrames";
import type { Goal, GoalItem, GoalTask } from "./goalsStore";

const task = (id: string, threadId: string, patch: Partial<GoalTask> = {}) =>
  ({ id, threadId, kind: "work", status: "working", after: [], wait: null, ...patch }) as GoalTask;
const goal = (id: string, tasks: readonly GoalTask[], patch: Partial<Goal> = {}) =>
  ({ id, title: id, tasks, items: [], after: [], rank: 1, status: "active", ...patch }) as Goal;
const frame = (id: string, members: readonly string[], patch: Partial<NodeAnnotation> = {}) =>
  ({
    ...{ id, kind: "frame", text: id, x: 0, y: 0, width: 100, height: 100, members },
    ...patch,
  }) as NodeAnnotation;

const frames = [
  frame("Dev", ["frame:Left", "frame:Right", "frame:Empty"], { width: 900 }),
  frame("Left", ["a", "b"]),
  frame("Right", ["c"], { x: 200 }),
  frame("Empty", ["d"], { x: 400 }),
  frame("Helper", ["h"], { x: 1000 }),
];
const own = (id: string) => id;
const names = (goals: readonly Goal[], annotations = frames) => {
  const tree = goalTree(goals, annotations, own);
  return goals.map((g) => folderPath(tree, g.id).map((f) => f.name));
};

describe("goal folders", () => {
  it("nests like the frames and leaves out frames without open goals", () => {
    const tree = goalTree(
      [
        goal("one", [task("1", "a")]),
        goal("two", [task("2", "c", { status: "waiting" })]),
        goal("over", [task("3", "d")], { status: "done" }),
        goal("free", [task("4", "elsewhere")]),
      ],
      frames,
      own,
    );
    expect(tree.folders.map((f) => f.name)).toEqual(["Dev"]);
    expect(tree.folders[0]!.folders.map((f) => f.name)).toEqual(["Left", "Right"]);
    expect(folderText(tree.folders[0]!)).toBe("2 goals, 1 working");
    expect(tree.loose.map((g) => g.id)).toEqual(["free"]);
  });

  it("follows a renamed frame, a frame moved out and a session moved over", () => {
    const goals = [goal("one", [task("1", "a")])];
    expect(names(goals)).toEqual([["Dev", "Left"]]);
    const renamed = frames.map((f) => (f.id === "Left" ? { ...f, text: "Games" } : f));
    expect(names(goals, renamed)).toEqual([["Dev", "Games"]]);
    const out = frames.map((f) => (f.id === "Dev" ? { ...f, members: ["frame:Right"] } : f));
    expect(names(goals, out)).toEqual([["Left"]]);
    const moved = [frame("Left", ["b"]), frame("Helper", ["h", "a"])];
    expect(names(goals, moved)).toEqual([["Helper"]]);
  });

  it("puts a goal where most of its work is, also when that work is finished", () => {
    const done = { status: "done" } as const;
    const mixed = [task("1", "h"), task("2", "a", done), task("3", "b", done)];
    const cancelled = [task("1", "h"), task("2", "a", { status: "cancelled" }), task("3", "b")];
    expect(names([goal("most", mixed), goal("tie", cancelled)])).toEqual([
      ["Dev", "Left"],
      ["Helper"],
    ]);
  });

  it("marks every folder above what needs the owner, also an early look", () => {
    const look = { id: "i", taskId: "1", kind: "look", status: "open", files: [] } as unknown;
    const tree = goalTree(
      [goal("one", [task("1", "a")], { items: [look as GoalItem] })],
      frames,
      own,
    );
    expect(folderPath(tree, "one").map((f) => f.needs)).toEqual([1, 1]);
    // A look that holds nothing up is no blocker.
    expect(folderPath(tree, "one").map((f) => f.blockers)).toEqual([0, 0]);
    const asks = goal("ask", [task("1", "a", { status: "gate" })]);
    const dev = goalTree([asks, goal("two", [task("2", "c", { status: "gate" })])], frames, own)
      .folders[0]!;
    expect(dev).toMatchObject({ tone: "attention", needs: 2, blockers: 2 });
    const paused = goalTree([{ ...asks, status: "paused" }], frames, own).folders[0]!;
    expect(paused).toMatchObject({ tone: "paused", needs: 0, blockers: 0 });
  });

  it("says in words what it waits for in another folder", () => {
    const reel = goal("Reel", [task("1", "c")]);
    const near = goal("Near", [task("2", "a")]);
    const waits = goal("Launch", [task("3", "b", { after: ["1"] })], { after: ["Near"] });
    const goals = [reel, near, waits];
    const tree = goalTree(goals, frames, own);
    expect(waitsElsewhere(tree, waits, goals).map((w) => w.text)).toEqual([
      "Waits for “Reel” in Right",
    ]);
  });

  it("shows goals of frames that hold each other at the top", () => {
    const loop = [frame("A", ["frame:B", "a"]), frame("B", ["frame:A"])];
    expect(goalTree([goal("one", [task("1", "a")])], loop, own).loose).toHaveLength(1);
  });

  it("finds a session by the older node it was linked to", () => {
    const nodeOf = threadNodes(new Set(["old", "x"]), {
      old: { threadId: "new" },
      gone: { threadId: "y" },
    });
    expect(["new", "x", "y"].map(nodeOf)).toEqual(["old", "x", "y"]);
  });
});

describe("what is open", () => {
  afterEach(() => void vi.unstubAllGlobals());

  it("shares simultaneous board reads and ignores a stale response after an owner action", async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: (key: string, value: string) => saved.set(key, value),
    });
    const old = Promise.withResolvers<Response>();
    const next = [goal("one", [task("1", "a")])];
    const fetchBoard = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(Response.json({ goals: next }));
    vi.stubGlobal("fetch", fetchBoard);
    vi.resetModules();
    const store = await import("./goalsStore");
    store.receiveFrames({ nodes: [], annotations: frames, legacyMeta: {} });
    store.toggleFolder("Dev");
    const reading = Promise.all([store.refreshGoals(), store.refreshGoals()]);
    expect(fetchBoard).toHaveBeenCalledTimes(1);
    await store.goalAction({ action: "resume", goalId: "one" });
    old.resolve(Response.json({ goals: [] }));
    await reading;
    store.pickGoal("one");
    expect(JSON.parse(saved.get("t3:goal-folders")!)).toEqual({ closed: [], picked: "one" });
  });

  it("keeps selections and nested collapses separate across Tasks and Nodes", async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
    });
    const goals = [goal("one", [task("1", "a")])];
    vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ goals }) }));
    vi.resetModules();
    const store = await import("./goalsStore");
    store.receiveFrames({ nodes: [], annotations: frames, legacyMeta: {} });
    await store.refreshGoals();
    store.pickGoal("one", "graph");
    store.toggleFolder("Dev");
    store.toggleFolder("Left");
    const tasks = () => JSON.parse(saved.get("t3:goal-folders")!);
    const graph = () => JSON.parse(saved.get("t3:node-graph-folders")!);
    expect(tasks()).toEqual({ closed: ["Dev", "Left"], picked: null });
    expect(graph()).toEqual({ closed: [], picked: "one" });
    store.toggleFolder("Dev", "graph");
    store.pickGoal("one");
    expect(tasks()).toEqual({ closed: [], picked: "one" });
    expect(graph()).toEqual({ closed: ["Dev"], picked: null });
  });

  it("starts expanded by default, remembers explicit collapses, and reopens ancestors on pickGoal", async () => {
    const saved = new Map<string, string>([
      // Legacy opt-in open list should not leave junctions collapsed after upgrade.
      ["t3:goal-folders", JSON.stringify({ folders: ["Left"], picked: null })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
    });
    const goals = [goal("one", [task("1", "a")])];
    vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ goals }) }));
    vi.resetModules();
    const store = await import("./goalsStore");
    const now = () => JSON.parse(saved.get("t3:goal-folders")!) as unknown;
    store.receiveFrames({ nodes: [], annotations: frames, legacyMeta: {} });
    await store.refreshGoals();

    // Everything starts expanded, including newly spawned folders.
    store.pickGoal("one");
    expect(now()).toEqual({ closed: [], picked: "one" });

    // Intentionally clicking a junction collapses it and persists that collapsed state.
    store.toggleFolder("Helper");
    expect(now()).toEqual({ closed: ["Helper"], picked: "one" });

    // Collapsing an ancestor closes the picked goal inside it.
    store.toggleFolder("Dev");
    expect(now()).toEqual({ closed: ["Helper", "Dev"], picked: null });

    // Picking a goal inside a collapsed ancestor re-expands its ancestors.
    store.pickGoal("one");
    expect(now()).toEqual({ closed: ["Helper"], picked: "one" });

    // Clicking a collapsed junction again expands it.
    store.toggleFolder("Helper");
    expect(now()).toEqual({ closed: [], picked: "one" });
  });
});
