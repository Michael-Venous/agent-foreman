import { describe, expect, it } from "vite-plus/test";
import type { NodeAnnotation } from "@t3tools/shared/nodeFrames";

import { goalTree } from "./goalFolders";
import { layoutGoals } from "./goalMap";
import { goalPhases } from "./goalPhases";
import type { Goal, GoalTask, GoalItem } from "./goalsStore";
import { goalWorkers } from "./goalWorkers";

const task = (id: string, patch: Partial<GoalTask> = {}): GoalTask => ({
  ...{ id, kind: "work", title: id, brief: "", threadId: `s-${id}`, temporary: true, after: [] },
  ...{ ownerGate: false, status: "working", wait: null, summary: null, files: [], startedAt: 1 },
  ...patch,
});
const goal = (tasks: readonly GoalTask[], patch: Partial<Goal> = {}): Goal => ({
  ...{ id: "g", title: "Fumaris • release checks", result: "", doneWhen: [], boundaries: "" },
  ...{ approach: "", check: true, after: [], place: null, managerId: null, rank: 1 },
  ...{ status: "active", summary: null, finishedAt: null, tasks, items: [], proofs: [] },
  ...patch,
});
const same = (id: string) => id;
const found = (
  goals: readonly Goal[],
  keep: readonly string[] = [],
  gone: readonly string[] = [],
) => {
  const ids = goals.flatMap((g) => g.tasks.flatMap((t) => (t.threadId ? [t.threadId] : [])));
  return goalWorkers(goals, same, new Set(ids.filter((id) => !gone.includes(id))), new Set(keep));
};

describe("goalWorkers", () => {
  it("folds only sessions the board made for one task of an open goal", () => {
    const reused = [task("a"), task("b", { threadId: "s-a", temporary: false, status: "done" })];
    const goals = [
      goal([...reused, task("c"), task("own", { temporary: false }), task("pinned"), task("off")]),
      goal([task("d")], { id: "done", status: "done" }),
    ];
    const workers = found(goals, ["s-pinned"], ["s-off"]);
    expect([...workers.keys()]).toEqual(["g"]);
    expect(workers.get("g")?.nodes).toEqual(["s-c"]);
  });

  it("keeps a session that also works in another goal", () => {
    expect(
      found([goal([task("a")]), goal([task("b", { threadId: "s-a" })], { id: "h" })]).size,
    ).toBe(0);
  });

  it("says how many there are, how far the goal is and what stands still", () => {
    const question: GoalItem = {
      id: "i",
      taskId: "a",
      kind: "question",
      text: "Which?",
      files: [],
      forManager: false,
      fixId: null,
      status: "open",
      answer: null,
      createdAt: 1,
    };
    const worker = found([
      goal([task("a"), task("b"), task("c", { status: "done" })], { items: [question] }),
    ]).get("g");
    expect(worker).toMatchObject({ tone: "attention", text: "3 · 1/3" });
    expect(worker?.title).toBe(
      "3 temporary sessions (1 needs you, 1 working, 1 done). 1 of 3 tasks done",
    );
  });
});

describe("folded cards on the map", () => {
  const frame: NodeAnnotation = {
    ...{ id: "f", kind: "frame", text: "Fumaris", color: "blue" },
    ...{ x: 0, y: 0, width: 640, height: 220, members: ["s-a", "s-b"] },
  };
  const positions = { "s-a": { x: 20, y: 28 }, "s-b": { x: 240, y: 28 } };
  const map = (goals: readonly Goal[], folded: readonly string[], width = 640) => {
    const annotations = [{ ...frame, width }];
    return layoutGoals({
      tree: goalTree(goals, annotations, same),
      ...{ managerId: null, positions, annotations, junctions: [], nodeOf: same },
      folded: new Set(folded),
      badges: new Map(goals.map((g) => [g.id, "2 · 0/2"])),
    });
  };

  it("keeps the goal in its frame and draws no lines to folded cards", () => {
    const all = map([goal([task("a"), task("b")])], ["s-a", "s-b"]);
    expect(all.dots[0]).toMatchObject({ home: "f", anchor: "s-a", sessions: [] });
    expect(all.dots[0]!.badge).toBeGreaterThan(0);
    expect(all.lines.some((l) => l.key.startsWith("g:"))).toBe(false);
    const one = map([goal([task("a"), task("b")])], ["s-a"]);
    expect(one.dots[0]?.sessions).toEqual(["s-b"]);
    expect(one.lines.filter((l) => l.key.startsWith("g:"))).toHaveLength(1);
  });

  it("keeps a dot where the owner put it", () => {
    const placed = [goal([task("a"), task("b")], { place: { dx: 200, dy: 90 } })];
    for (const folded of [[], ["s-a"], ["s-a", "s-b"]])
      expect(map(placed, folded).dots[0]).toMatchObject({ x: 220, y: 118 });
  });

  it("gives badges room of their own, or none when a frame is too narrow", () => {
    const goals = ["g", "h", "i"].map((id) => goal([task("a", { threadId: "s-a" })], { id }));
    const wide = map(goals, ["s-a"]).dots.toSorted((a, b) => a.x - b.x);
    for (const [i, dot] of wide.entries()) {
      const next = wide[i + 1];
      if (next) expect(dot.x + 11 + dot.badge + dot.labelWidth).toBeLessThanOrEqual(next.x - 9);
      expect(dot.x + 11 + dot.badge + dot.labelWidth).toBeLessThanOrEqual(640);
    }
    expect(map(goals, ["s-a"], 220).dots.map((d) => d.badge)).toEqual([0, 0, 0]);
  });
});

describe("goalPhases", () => {
  const names = (g: Goal) => goalPhases(g)?.map((p) => [p.name, p.tasks.map((t) => t.id)]);
  const titled = (id: string, title: string, patch: Partial<GoalTask> = {}) =>
    task(id, { title, ...patch });

  it("sorts a release goal by the words of its tasks", () => {
    expect(
      names(
        goal([
          titled("store", "Fumaris • finish both listings and upload kits"),
          titled("mac", "Fumaris • Mac M4 native build and full release suite (27bbbfd7)"),
          titled("ae", "Fumaris • native After Effects host and SDK verification"),
          titled("fix", "Fumaris • isolate the RTX 3090 Ti crash"),
          titled("core", "Fumaris • denser smoke"),
          titled("gone", "Windows", { status: "cancelled" }),
        ]),
      ),
    ).toEqual([
      ["Development and fixes", ["fix", "core"]],
      ["Platform verification", ["mac"]],
      ["Host integrations", ["ae"]],
      ["Release and store prep", ["store"]],
    ]);
  });

  it("lets a phase the manager gave win, in any goal", () => {
    const film = (tasks: readonly GoalTask[]) => goal(tasks, { title: "Clouds film" });
    expect(
      names(
        film([
          titled("a", "Render on Windows"),
          titled("b", "Cut", { phase: "Edit" }),
          titled("c", "Upload", { phase: "release AND store prep" }),
        ]),
      ),
    ).toEqual([
      ["Release and store prep", ["c"]],
      ["Edit", ["b"]],
      ["Other tasks", ["a"]],
    ]);
    // Other goals aren't guessed at, and one group needs no heading.
    expect(names(film([titled("a", "Render on Windows"), titled("b", "Fix")]))).toBeUndefined();
    expect(names(goal([titled("a", "Fix one"), titled("b", "Fix two")]))).toBeUndefined();
  });

  it("counts what is done and shows the strongest state", () => {
    const [phase] = goalPhases(
      goal([
        titled("a", "Fix one", { status: "done" }),
        titled("b", "Fix two", { status: "stuck" }),
        titled("c", "Linux package"),
      ]),
    )!;
    expect(phase).toMatchObject({ done: 1, tone: "problem" });
  });
});
