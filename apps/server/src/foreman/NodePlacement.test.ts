import {
  FRAME_PADDING,
  FRAME_TOP_PADDING,
  NODE_INSET,
  type NodeAnnotation,
  type NodeVisualState,
} from "@t3tools/shared/nodeFrames";
import { describe, expect, it } from "vite-plus/test";

import { mergeEdit, placeNode } from "./NodePlacement.ts";

type Cells = Record<string, readonly [number, number]>;

/** Cards stand on cells of 200 by 80, from the inside corner of the frame "work". */
const at = ([column, row]: readonly [number, number]) => ({ x: column * 200, y: row * 80 });
const cell = (p: { x: number; y: number }) => [p.x / 200, p.y / 80];
const positions = (cells: Cells) =>
  Object.fromEntries(Object.entries(cells).map(([id, c]) => [id, at(c)]));
const cardPad = FRAME_PADDING - NODE_INSET;
const cardTop = FRAME_TOP_PADDING - NODE_INSET;
const frame = (id: string, columns: number, rows: number, members: string[], from = [0, 0]) => ({
  id,
  kind: "frame" as const,
  text: id,
  color: "blue" as const,
  x: from[0]! * 200 - cardPad,
  y: from[1]! * 80 - cardTop,
  width: columns * 200 + cardPad * 2,
  height: rows * 80 + cardTop + cardPad,
  members,
});
const note = (x: number, y: number, width = 200, height = 200): NodeAnnotation => ({
  id: "note",
  kind: "text",
  text: "Mine",
  color: "amber",
  x,
  y,
  width,
  height,
});
const graph = (cells: Cells, ...annotations: NodeAnnotation[]): NodeVisualState => ({
  positions: positions(cells),
  annotations,
  junctions: [],
});
const frameIn = (g: Pick<NodeVisualState, "annotations">, id: string) =>
  g.annotations.find((a) => a.id === id)!;

describe("placeNode", () => {
  it("fills a gap in the frame of the session it helps", () => {
    const g = graph({ a: [0, 0], b: [1, 0], c: [0, 1] }, frame("work", 2, 2, ["a", "b", "c"]));
    const placed = placeNode(g, "new", { near: ["gone", "a"] });
    expect(cell(placed.at)).toEqual([1, 1]);
    expect(placed.annotations).toEqual([frame("work", 2, 2, ["a", "b", "c", "new"])]);
  });

  it("grows a full frame and the one around it, away from what is beside them", () => {
    const inner = frame("work", 2, 1, ["a", "b"]);
    const g = graph(
      { a: [0, 0], b: [1, 0], c: [2, 0] },
      inner,
      {
        ...frame("all", 2, 1, ["frame:work"]),
        x: inner.x - FRAME_PADDING,
        y: inner.y - FRAME_TOP_PADDING,
        width: inner.width + FRAME_PADDING * 2,
        height: inner.height + FRAME_TOP_PADDING + FRAME_PADDING,
      },
      frame("next", 1, 1, ["c"], [2, 0]),
    );
    const placed = placeNode(g, "new", { near: ["a"] });
    expect(cell(placed.at)).toEqual([0, 1]);
    expect(frameIn(placed, "work").height).toBe(2 * 80 + cardTop + cardPad);
    expect(frameIn(placed, "all").height).toBe(
      2 * 80 + cardTop + cardPad + FRAME_TOP_PADDING + FRAME_PADDING,
    );
    expect(frameIn(placed, "next")).toEqual(frameIn(g, "next"));
  });

  it("grows sideways when something stands right below", () => {
    const full = frame("work", 1, 1, ["a"]);
    const below = note(0, 100);
    expect(cell(placeNode(graph({ a: [0, 0] }, full, below), "new", { near: ["a"] }).at)).toEqual([
      1, 0,
    ]);
  });

  it("uses a free spot that covers nothing when the frame has no room", () => {
    const wall = [note(0, 100), { ...note(220, -300, 100, 700), id: "right" }];
    const left = [
      { ...note(-300, -300, 280, 700), id: "left" },
      { ...note(-10, -300, 230, 270), id: "top" },
    ];
    const g = graph({ a: [0, 0] }, frame("work", 1, 1, ["a"]), ...wall, ...left);
    const placed = placeNode(g, "new", { near: ["a"] });
    expect(placed.annotations).toEqual(g.annotations);
    for (const a of g.annotations)
      expect(
        placed.at.x + 200 <= a.x ||
          placed.at.x >= a.x + a.width ||
          placed.at.y + 80 <= a.y ||
          placed.at.y >= a.y + a.height,
      ).toBe(true);
  });

  it("puts a scheduled session in the frame it names, or with the reviews", () => {
    const g = graph({ a: [0, 0] }, frame("Work", 1, 1, ["a"]), frame("Reviews", 1, 1, [], [5, 0]));
    const home = (scheduled: string) =>
      placeNode(g, "new", { scheduled }).annotations.find((a) => a.members?.includes("new"))?.id;
    expect(home("Submit Work 1.2")).toBe("Work");
    expect(home("Weekly look")).toBe("Reviews");
  });
});

describe("mergeEdit", () => {
  const before = graph({ a: [0, 0], b: [5, 5] }, frame("work", 1, 1, ["a"]));
  const arrive = (g: NodeVisualState) => {
    const placed = placeNode(g, "new", { near: ["a"] });
    return { ...g, positions: { ...g.positions, new: placed.at }, annotations: placed.annotations };
  };
  const now = arrive(before);

  it("moves a session that arrived during the drag of its frame along with it", () => {
    const moved: Partial<NodeVisualState> = {
      positions: positions({ a: [3, 3] }),
      annotations: [frame("work", 1, 1, ["a"], [3, 3])],
    };
    const merged = mergeEdit(now, before, moved);
    expect(cell(merged.positions.a!)).toEqual([3, 3]);
    expect(cell(merged.positions.new!)).toEqual([3, 4]);
    expect(merged.annotations).toEqual([frame("work", 1, 2, ["a", "new"], [3, 3])]);

    const undone = mergeEdit(merged, { ...before, ...moved }, before);
    expect(undone).toEqual(now);
  });

  it("gives way to a card the owner drops on it, and stays in the frame", () => {
    const merged = mergeEdit(now, before, {
      positions: positions({ b: [0, 1] }),
      annotations: [frame("work", 1, 2, ["a", "b"])],
    });
    expect(cell(merged.positions.b!)).toEqual([0, 1]);
    expect(cell(merged.positions.new!)).toEqual([0, 2]);
    expect(frameIn(merged, "work").members).toEqual(["a", "b", "new"]);
  });

  it("keeps frames, notes and removals the page knew nothing of", () => {
    const here = { ...now, annotations: [...now.annotations, note(900, 900)] };
    const moved = mergeEdit(here, before, { positions: positions({ b: [6, 6] }) });
    expect(moved.annotations).toEqual(here.annotations);
    const gone = mergeEdit({ ...before, positions: positions({ b: [5, 5] }) }, before, {
      positions: positions({ b: [6, 6] }),
    });
    expect(gone.positions).toEqual(positions({ b: [6, 6] }));
    expect(mergeEdit(now, before, { annotations: [] })).toEqual({ ...now, annotations: [] });
  });
});
