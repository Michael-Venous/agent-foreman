import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_NODE_GRID_SIZE,
  FRAME_PADDING,
  FRAME_TOP_PADDING,
  NODE_INSET,
  NODE_SIZE,
  fitFrames,
  fitNodeFrame,
  framePoints,
  placeInFrame,
  placeSelectionInFrames,
  translateFrame,
  type NodeAnnotation,
} from "./nodeFrames.ts";

const frame = (
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  members?: string[],
): NodeAnnotation => ({
  id,
  kind: "frame",
  text: id,
  color: "blue",
  x,
  y,
  width,
  height,
  ...(members ? { members } : {}),
});

describe("nodeFrames", () => {
  it("fits frames with uniform visual padding around cards and nested frames", () => {
    const f = fitNodeFrame(frame("f1", 0, 0, 200, 120, ["a", "b"]), {
      a: { x: 100, y: 120 },
      b: { x: 320, y: 240 },
    });
    const cardPad = FRAME_PADDING - NODE_INSET;
    const cardTop = FRAME_TOP_PADDING - NODE_INSET;
    expect(f.x).toBe(100 - cardPad);
    expect(f.y).toBe(120 - cardTop);
    expect(f.width).toBe(320 + NODE_SIZE.width + cardPad - f.x);
    expect(f.height).toBe(240 + NODE_SIZE.height + cardPad - f.y);

    // Visual margins from card border to child frame equal child frame border to parent frame.
    const nested = fitFrames(
      [frame("child", 0, 0, 200, 120, ["a"]), frame("parent", 0, 0, 200, 120, ["frame:child"])],
      { a: { x: 100, y: 120 } },
    );
    const child = nested.find((item) => item.id === "child")!;
    const parent = nested.find((item) => item.id === "parent")!;
    expect(100 + NODE_INSET - child.x).toBe(FRAME_PADDING);
    expect(child.x - parent.x).toBe(FRAME_PADDING);
    expect(parent.x + parent.width - (child.x + child.width)).toBe(FRAME_PADDING);
    expect(parent.y + parent.height - (child.y + child.height)).toBe(FRAME_PADDING);
    expect(120 + NODE_INSET - child.y).toBe(FRAME_TOP_PADDING);
    expect(child.y - parent.y).toBe(FRAME_TOP_PADDING);
  });

  it("keeps tightly packed sibling frames evenly spaced without overlapping", () => {
    const grid = DEFAULT_NODE_GRID_SIZE;
    const positions = {
      a: { x: 0, y: 0 },
      b: { x: NODE_SIZE.width + grid, y: 0 },
      c: { x: 0, y: NODE_SIZE.height + grid * 2 },
    };
    const [fa, fb, fc] = fitFrames(
      [
        frame("fa", 0, 0, 200, 120, ["a"]),
        frame("fb", 0, 0, 200, 120, ["b"]),
        frame("fc", 0, 0, 200, 120, ["c"]),
      ],
      positions,
    );
    const horizontalGap = fb!.x - (fa!.x + fa!.width);
    const verticalGap = fc!.y - (fa!.y + fa!.height);
    expect(horizontalGap).toBe(12);
    expect(verticalGap).toBe(12);

    // Even a parent frame packed 1 grid cell from a sibling frame stays clear (no overlap).
    const [outer, , sibling] = fitFrames(
      [
        frame("outer", 0, 0, 200, 120, ["frame:fa"]),
        frame("fa", 0, 0, 200, 120, ["a"]),
        frame("fb", 0, 0, 200, 120, ["b"]),
      ],
      positions,
    );
    expect(sibling!.x - (outer!.x + outer!.width)).toBeGreaterThan(0);
  });

  it("adopts a node dropped onto a frame (>= 25% overlap) and keeps membership sticky until detached", () => {
    const initial = [frame("f1", 100, 100, 300, 200, [])];
    const dropped = placeInFrame(initial, "n1", { n1: { x: 140, y: 140 } });
    expect(dropped[0]?.members).toEqual(["n1"]);

    // Moving member far away stretches the frame (sticky membership)
    const stretched = placeInFrame(dropped, "n1", { n1: { x: 600, y: 500 } });
    expect(stretched[0]?.members).toEqual(["n1"]);
    expect(stretched[0]?.x).toBe(600 - (FRAME_PADDING - NODE_INSET));

    // Explicit detach removes it
    const detached = placeInFrame(stretched, "n1", { n1: { x: 600, y: 500 } }, true);
    expect(detached[0]?.members).toEqual([]);
  });

  it("translates a frame along with all its nodes, nested frames, text notes, and junctions", () => {
    const inner = frame("inner", 100, 100, 220, 120, ["n1"]);
    const outer = frame("outer", 80, 70, 260, 160, ["frame:inner", "junction:j1"]);
    const positions = { n1: { x: 112, y: 128 } };
    const junctions = [{ id: "j1", x: 200, y: 150, owner: null }];
    const pts = framePoints(positions, [outer, inner], junctions);

    const moved = translateFrame(outer, [outer, inner], pts, junctions, { x: 40, y: 60 });
    expect(moved.positions.n1).toEqual({ x: 152, y: 188 });
    expect(moved.junctions[0]).toMatchObject({ x: 240, y: 210 });
    expect(moved.annotations.find((a) => a.id === "inner")).toMatchObject({
      x: 152 - (FRAME_PADDING - NODE_INSET),
      y: 188 - (FRAME_TOP_PADDING - NODE_INSET),
    });
  });

  it("drops an entire multi-selection into the frame under the dragged anchor", () => {
    const f1 = frame("f1", 100, 100, 300, 200, []);
    const pts = { n1: { x: 150, y: 150 }, n2: { x: 520, y: 150 } };
    const next = placeSelectionInFrames([f1], ["n1", "n2"], pts, "n1");
    expect(next[0]?.members).toEqual(["n1", "n2"]);
  });
});
