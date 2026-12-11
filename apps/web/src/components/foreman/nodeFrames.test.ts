import { describe, expect, it } from "vite-plus/test";

import {
  NODE_SIZE,
  fitNodeFrame,
  framePoints,
  placeInFrame,
  placeSelectionInFrames,
  translateFrame,
} from "./nodeFrames";
import type { NodeAnnotation } from "./nodeGraphApi";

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
  it("fits frame tightly around members with 12px side/bottom and 28px top insets", () => {
    const f = fitNodeFrame(frame("f1", 0, 0, 200, 120, ["a", "b"]), {
      a: { x: 100, y: 120 },
      b: { x: 320, y: 240 },
    });
    expect(f.x).toBe(88);
    expect(f.y).toBe(92);
    expect(f.width).toBe(320 + NODE_SIZE.width + 12 - 88);
    expect(f.height).toBe(240 + NODE_SIZE.height + 12 - 92);
  });

  it("adopts a node dropped onto a frame (>= 25% overlap) and keeps membership sticky until detached", () => {
    const initial = [frame("f1", 100, 100, 300, 200, [])];
    const dropped = placeInFrame(initial, "n1", { n1: { x: 140, y: 140 } });
    expect(dropped[0]?.members).toEqual(["n1"]);

    // Moving member far away stretches the frame (sticky membership)
    const stretched = placeInFrame(dropped, "n1", { n1: { x: 600, y: 500 } });
    expect(stretched[0]?.members).toEqual(["n1"]);
    expect(stretched[0]?.x).toBe(588);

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
    expect(moved.annotations.find((a) => a.id === "inner")).toMatchObject({ x: 140, y: 160 });
  });

  it("drops an entire multi-selection into the frame under the dragged anchor", () => {
    const f1 = frame("f1", 100, 100, 300, 200, []);
    const pts = { n1: { x: 150, y: 150 }, n2: { x: 520, y: 150 } };
    const next = placeSelectionInFrames([f1], ["n1", "n2"], pts, "n1");
    expect(next[0]?.members).toEqual(["n1", "n2"]);
  });
});
