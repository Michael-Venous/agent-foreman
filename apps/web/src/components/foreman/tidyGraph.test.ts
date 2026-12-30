import { expect, it } from "vite-plus/test";
import { NODE_SIZE, type NodeAnnotation, type NodeVisualState } from "@t3tools/shared/nodeFrames";
import { tidyGraph } from "./tidyGraph";

const frame = (id: string, members: string[]): NodeAnnotation => ({
  kind: "frame",
  id,
  members,
  text: id,
  color: "blue",
  x: 0,
  y: 0,
  width: 200,
  height: 100,
});

it("packs nested projects before other groups, keeping a slot for every session", () => {
  const positions = Object.fromEntries(
    ["manager", "worker", "live", "solo", "other"].map((id) => [id, { x: 0, y: 0 }]),
  );
  const before: NodeVisualState = {
    positions,
    annotations: [
      frame("outer", ["frame:inner", "frame:second"]),
      frame("inner", ["worker", "live"]),
      frame("second", ["other"]),
      frame("empty", []),
      { ...frame("notes", []), kind: "text", width: 400, height: 320 },
    ],
    junctions: [{ id: "pin", owner: "solo", x: 0, y: 0 }],
  };
  const tidy = (v: NodeVisualState) =>
    tidyGraph(v, "manager", new Set(["outer"]), new Set(["worker"]));
  const after = tidy(before);
  const [outer, inner, second, empty, note] = after.annotations;
  expect(after.annotations.map((a) => a.members)).toEqual(before.annotations.map((a) => a.members));
  expect(note).toMatchObject({ text: "notes", width: 400, height: 320 });
  expect(outer!.y).toBeGreaterThan(after.positions.manager!.y + NODE_SIZE.height);
  expect(inner!.x).toBeGreaterThan(outer!.x);
  expect(inner!.x + inner!.width).toBeLessThan(second!.x);
  expect(outer!.y + outer!.height).toBeLessThan(empty!.y);
  expect(after.positions.worker!.y).toBe(after.positions.live!.y + NODE_SIZE.height);
  expect(Object.keys(after.positions).sort()).toEqual(Object.keys(positions).sort());
  expect(after.junctions[0]!.owner).toBe("solo");
  expect(tidy(after)).toEqual(after);
});

it("keeps a framed manager with its team, even on a board with no active goals", () => {
  const after = tidyGraph(
    {
      positions: { boss: { x: 0, y: 0 }, member: { x: 0, y: 0 } },
      annotations: [frame("team", ["boss", "member"])],
      junctions: [],
    },
    "boss",
    new Set(),
    new Set(),
  );
  const box = after.annotations[0]!;
  expect(box.y).toBeLessThan(after.positions.boss!.y);
  expect(after.positions.member!.y).toBe(after.positions.boss!.y + NODE_SIZE.height);
  expect(box.y + box.height).toBeGreaterThan(after.positions.member!.y + NODE_SIZE.height);
});
