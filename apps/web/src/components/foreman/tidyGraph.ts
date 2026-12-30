import {
  DEFAULT_NODE_GRID_SIZE as GRID,
  NODE_SIZE,
  fitFrames,
  framePoints,
  holders,
  type GraphPoint,
  type NodeVisualState,
} from "@t3tools/shared/nodeFrames";

interface Block {
  width: number;
  height: number;
  place: (x: number, y: number) => void;
}

const roundUp = (size: number) => Math.ceil(size / GRID) * GRID;

/** Stack short sibling frames when they fit alongside the tallest one. */
function columns(blocks: Block[], siblings = false): Block {
  const height = Math.max(...blocks.map((b) => b.height));
  const stacks: Array<{ x: number; width: number; used: number }> = [];
  let width = 0;
  const offsets = blocks.map((block) => {
    let stack = stacks.find(
      (s) =>
        s.width >= block.width &&
        (!siblings || s.used <= height / 2) &&
        s.used + block.height <= height,
    );
    if (!stack) {
      stack = { x: width, width: block.width, used: 0 };
      stacks.push(stack);
      width += block.width + GRID;
    }
    const y = stack.used;
    stack.used += block.height + GRID;
    return { block, x: stack.x, y };
  });
  return {
    width: width - GRID,
    height,
    place: (x, y) => offsets.forEach((p) => p.block.place(x + p.x, y + p.y)),
  };
}

/** Pack from the inside out. Only coordinates change. Even folded cards get a real,
 * unoccupied place, after the visible ones, so unfolding never covers another session. */
export function tidyGraph(
  before: NodeVisualState,
  manager: string | null,
  projects: ReadonlySet<string>,
  folded: ReadonlySet<string>,
): NodeVisualState {
  const { annotations, junctions } = before;
  const holder = holders(annotations);
  const positions: Record<string, GraphPoint> = {};
  const moved = new Map<string, GraphPoint>();
  const pins = new Map<string, GraphPoint>();
  const cards = (ids: string[], cols: number): Block => ({
    width: cols * NODE_SIZE.width,
    height: Math.ceil(ids.length / cols) * NODE_SIZE.height,
    place: (x, y) =>
      ids.forEach((id, i) => {
        positions[id] = {
          x: x + (i % cols) * NODE_SIZE.width,
          y: y + Math.floor(i / cols) * NODE_SIZE.height,
        };
      }),
  });
  const sessions = (parent: string | null) =>
    Object.keys(before.positions)
      .filter((id) => holder(id) === parent && (parent !== null || id !== manager))
      .toSorted(
        (a, b) =>
          Number(folded.has(a)) - Number(folded.has(b)) ||
          (parent
            ? before.positions[a]!.y - before.positions[b]!.y ||
              before.positions[a]!.x - before.positions[b]!.x
            : 0),
      );
  const inside = (parent: string | null) =>
    annotations
      .filter((a) => holder(`${a.kind}:${a.id}`) === parent)
      .toSorted((a, b) => a.x - b.x || a.y - b.y);
  const marks = (parent: string | null): Block[] =>
    junctions
      .filter((j) => holder(`junction:${j.id}`) === parent)
      .map((j) => ({
        width: GRID * 2,
        height: GRID * 2,
        place: (x, y) => pins.set(j.id, { x: x + GRID, y: y + GRID }),
      }));
  const blockFor = (a: (typeof annotations)[number]): Block => {
    if (a.kind === "frame") {
      const children = inside(a.id).map(blockFor);
      const direct = sessions(a.id);
      if (direct.length) children.push(cards(direct, Math.ceil(direct.length / 4)));
      children.push(...marks(a.id));
      if (children.length) {
        const content = columns(children, true);
        return {
          width: Math.max(200, content.width + GRID * 2),
          height: Math.max(120, content.height + GRID * 3),
          place: (x, y) => content.place(x + GRID, y + GRID * 2),
        };
      }
    }
    return {
      width: roundUp(a.width),
      height: roundUp(a.height),
      place: (x, y) => moved.set(a.id, { x, y }),
    };
  };

  const top = inside(null);
  const frames = top.filter((a) => a.kind === "frame");
  const primary = frames.filter((a) => projects.has(a.id)).map(blockFor);
  const others = frames.filter((a) => !projects.has(a.id));
  const secondary = [
    ...others.filter((a) => a.members?.length).map(blockFor),
    ...top.filter((a) => a.kind === "text").map(blockFor),
    ...others.filter((a) => !a.members?.length).map(blockFor),
    ...sessions(null).map((id) => cards([id], 1)),
    ...marks(null),
  ];
  const lead = manager && before.positions[manager] && !holder(manager) ? manager : null;
  const anchor = lead ? before.positions[lead]! : { x: 0, y: 0 };
  // Wrap large boards into shelves. A second tidy should keep the manager and viewport still.
  const rows: Block[] = [];
  for (const group of [primary, secondary]) {
    let row: Block[] = [];
    for (const b of group) {
      if (row.length && columns([...row, b]).width > 9 * NODE_SIZE.width) {
        rows.push(columns(row));
        row = [];
      }
      row.push(b);
    }
    if (row.length) rows.push(columns(row));
  }
  const left = lead
    ? roundUp(anchor.x) - roundUp(((rows[0]?.width ?? NODE_SIZE.width) - NODE_SIZE.width) / 2)
    : 0;
  if (lead) positions[lead] = { x: roundUp(anchor.x), y: roundUp(anchor.y) };
  let y = lead ? roundUp(anchor.y) + NODE_SIZE.height + 3 * GRID : 0;
  for (const row of rows) {
    row.place(left, y);
    y += row.height + GRID;
  }
  const next = annotations.map((a) => ({ ...a, ...moved.get(a.id) }));
  const movedPins = junctions.map((j) => ({ ...j, ...pins.get(j.id) }));
  return {
    positions,
    annotations: fitFrames(next, framePoints(positions, next, movedPins)),
    junctions: movedPins,
  };
}
