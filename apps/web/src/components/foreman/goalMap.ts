import type { Goal } from "./goalsStore";
import { goalStatus, liveTasks, ORDER, taskTone, type GoalTone } from "./goalStatus";
import { frameName, type GoalFolder, type GoalTree } from "./goalFolders";
import {
  FRAME_TOP_PADDING,
  NODE_INSET,
  NODE_SIZE,
  holders,
  type GraphPoint,
  type NodeAnnotation,
  type NodeJunction,
} from "@t3tools/shared/nodeFrames";

/**
 * Where goals sit on the node graph: from the manager to the folder junctions, to the goals, to
 * their sessions. Everything follows from the frames, the goals and the cards, so there are no
 * wires to keep up to date.
 *
 * A frame leaves 28 units above its first card. From top to bottom they hold: the junction on the
 * frame's edge with the line to its goals, the goals beside the frame's title, and a strip for the
 * lines to the cards. When a name has no room there, the name goes and the dot stays.
 */

export const GOAL_COLOR: Record<GoalTone, string> = {
  attention: "#f59e0b",
  problem: "#ef4444",
  working: "#a78bfa",
  waiting: "#38bdf8",
  paused: "#94a3b8",
  draft: "#8b95a7",
  done: "#34d399",
};

const CARD = NODE_SIZE;
const TITLE = FRAME_TOP_PADDING;
/** A folder junction's middle, above its frame's edge, and its size. */
const RISE = 8;
const JUNCTION = 9;
/** Lines keep this far from what they pass. */
const CLEAR = 8;
export const COMPACT_BADGE = 30;
const LABEL = { gap: 13, char: 6.3, max: 240, min: 34 };
/** The strip under the goals' names, for lines that run side by side. */
const STRIP = [23, 25, 27];

export interface GoalLine {
  readonly key: string;
  readonly d: string;
  readonly tone: GoalTone;
  /** In a gap between cards, drawn above them. */
  readonly over: boolean;
}

export interface FolderDot {
  readonly folder: GoalFolder;
  readonly open: boolean;
  readonly x: number;
  readonly y: number;
}

export interface GoalDot {
  readonly goal: Goal;
  readonly tone: GoalTone;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  /** Its title, without the folder's name in front. */
  readonly name: string;
  readonly labelWidth: number;
  /** Room for the badge of its temporary sessions, between the dot and the name. */
  readonly badge: number;
  /** The card its place is measured from. */
  readonly anchor: string;
  /** The cards it has work for. */
  readonly sessions: readonly string[];
  /** Its folder. */
  readonly home: string | null;
}

export interface GoalMapLayout {
  readonly folders: readonly FolderDot[];
  /** Goals in open folders, and those in no folder. */
  readonly dots: readonly GoalDot[];
  readonly lines: readonly GoalLine[];
}

interface Rect extends GraphPoint {
  readonly width: number;
  readonly height: number;
}

const card = (at: GraphPoint): Rect => ({ x: at.x, y: at.y, ...CARD });
const hits = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const n = (value: number) => Math.round(value * 10) / 10;

/** The sessions a goal still has work for, each in its own state. */
export function goalSessions(goal: Goal): ReadonlyArray<{ id: string; tone: GoalTone }> {
  const tones = new Map<string, GoalTone>();
  const tasks = liveTasks(goal).filter((t) => t.threadId !== null);
  for (const task of tasks) {
    const tone = taskTone(goal, task);
    const known = tones.get(task.threadId!);
    if (tone !== "done" && (known === undefined || ORDER[tone] < ORDER[known]))
      tones.set(task.threadId!, tone);
  }
  if (tones.size > 0) return [...tones].map(([id, tone]) => ({ id, tone }));
  // Finished work the owner still has to look at stays tied to the session that did it.
  const last = tasks.findLast((t) => t.kind === "work") ?? tasks.at(-1);
  return last ? [{ id: last.threadId!, tone: goalStatus(goal).tone }] : [];
}

/** Straight lines with round corners. */
export function rounded(points: readonly GraphPoint[], radius = 7): string {
  const at: GraphPoint[] = [];
  for (const p of points) {
    const [a, b] = [at.at(-2), at.at(-1)];
    if (b && Math.abs(b.x - p.x) < 0.05 && Math.abs(b.y - p.y) < 0.05) continue;
    if (a && b && ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y))) at.pop();
    at.push(p);
  }
  return at
    .map((p, i) => {
      const [a, b] = [at[i - 1], at[i + 1]];
      if (!a) return `M${n(p.x)} ${n(p.y)}`;
      if (!b) return `L${n(p.x)} ${n(p.y)}`;
      const [before, after] = [Math.hypot(p.x - a.x, p.y - a.y), Math.hypot(b.x - p.x, b.y - p.y)];
      const r = Math.min(radius, before / 2, after / 2);
      const near = (q: GraphPoint, length: number) =>
        `${n(p.x + ((q.x - p.x) * r) / length)} ${n(p.y + ((q.y - p.y) * r) / length)}`;
      return `L${near(a, before)}Q${n(p.x)} ${n(p.y)} ${near(b, after)}`;
    })
    .join("");
}

interface Route {
  readonly key: string;
  readonly points: readonly GraphPoint[];
  readonly tone: GoalTone;
  readonly over?: boolean;
}

/** Lines from one point share their first part. It is drawn once, for what matters most. */
export function branchOut(routes: readonly Route[]): readonly GoalLine[] {
  const drawn: Array<readonly GraphPoint[]> = [];
  const steps = (points: readonly GraphPoint[]) =>
    points.slice(1).flatMap((p, i) => {
      const a = points[i]!;
      const length = Math.abs(p.x - a.x) + Math.abs(p.y - a.y);
      return length > 0 ? [{ dx: Math.sign(p.x - a.x), dy: Math.sign(p.y - a.y), length }] : [];
    });
  const shared = (a: readonly GraphPoint[], b: readonly GraphPoint[]) => {
    const [p, q] = [steps(a), steps(b)];
    let sum = 0;
    for (let i = 0; p[i] && q[i]; i++) {
      if (p[i]!.dx !== q[i]!.dx || p[i]!.dy !== q[i]!.dy) break;
      sum += Math.min(p[i]!.length, q[i]!.length);
      if (p[i]!.length !== q[i]!.length) break;
    }
    return sum;
  };
  return routes
    .toSorted((a, b) => ORDER[a.tone] - ORDER[b.tone])
    .map(({ key, points, tone, over = false }) => {
      // It starts a little early, where the other line's corner is already round.
      let skip = Math.max(0, ...drawn.map((d) => shared(points, d))) - 7;
      drawn.push(points);
      let rest = points;
      while (skip > 0 && rest.length > 1) {
        const [a, b] = [rest[0]!, rest[1]!];
        const length = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
        if (length <= skip) rest = rest.slice(1);
        else {
          const part = skip / length;
          rest = [{ x: a.x + (b.x - a.x) * part, y: a.y + (b.y - a.y) * part }, ...rest.slice(1)];
        }
        skip -= length;
      }
      return { key, d: rounded(rest), tone, over };
    })
    .toReversed();
}

/**
 * The shortest ways with few corners from one point to others, around what is in between. When
 * something can't be passed, a line runs behind it.
 */
export function findRoutes(
  from: GraphPoint,
  to: readonly GraphPoint[],
  obstacles: readonly Rect[],
): ReadonlyArray<readonly GraphPoint[]> {
  const line = (values: readonly number[]) => [...new Set(values)].toSorted((a, b) => a - b);
  const xs = line([
    ...[from, ...to].map((p) => p.x),
    ...obstacles.flatMap((o) => [o.x - CLEAR, o.x + o.width + CLEAR]),
  ]);
  const ys = line([
    ...[from, ...to].map((p) => p.y),
    ...obstacles.flatMap((o) => [o.y - CLEAR, o.y + o.height + CLEAR]),
  ]);
  const behind = (x: number, y: number) =>
    obstacles.some((o) => x > o.x && x < o.x + o.width && y > o.y && y < o.y + o.height);
  const wide = xs.length;
  // Two states for each crossing: reached sideways (0) or up and down (1).
  const cost = new Float64Array(wide * ys.length * 2).fill(Infinity);
  const via = new Int32Array(cost.length).fill(-1);
  const state = (p: GraphPoint, way: number) =>
    (ys.indexOf(p.y) * wide + xs.indexOf(p.x)) * 2 + way;
  const heap: Array<readonly [number, number]> = [];
  const push = (entry: readonly [number, number]) => {
    let i = heap.push(entry) - 1;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (heap[up]![0] <= entry[0]) break;
      heap[i] = heap[up]!;
      i = up;
    }
    heap[i] = entry;
  };
  const pop = () => {
    const first = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      let i = 0;
      for (;;) {
        let next = i * 2 + 1;
        if (next + 1 < heap.length && heap[next + 1]![0] < heap[next]![0]) next++;
        if (next >= heap.length || heap[next]![0] >= last[0]) break;
        heap[i] = heap[next]!;
        i = next;
      }
      heap[i] = last;
    }
    return first;
  };
  const start = state(from, 1);
  cost[start] = 0;
  push([0, start]);
  while (heap.length > 0) {
    const [spent, at] = pop();
    if (spent > cost[at]!) continue;
    const way = at % 2;
    const i = (at >> 1) % wide;
    const j = Math.floor((at >> 1) / wide);
    for (const [di, dj] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const [x, y] = [xs[i + di], ys[j + dj]];
      if (x === undefined || y === undefined) continue;
      const turned = dj === 0 ? 0 : 1;
      const length = Math.abs(x - xs[i]!) + Math.abs(y - ys[j]!);
      const total =
        spent +
        length * (behind((x + xs[i]!) / 2, (y + ys[j]!) / 2) ? 12 : 1) +
        (turned === way ? 0 : 30);
      const next = ((j + dj) * wide + i + di) * 2 + turned;
      if (total >= cost[next]!) continue;
      cost[next] = total;
      via[next] = at;
      push([total, next]);
    }
  }
  return to.map((p) => {
    // It arrives from above or below, like a card's own lines.
    const [side, down] = [state(p, 0), state(p, 1)];
    let at = cost[side]! + 30 < cost[down]! ? side : down;
    const points: GraphPoint[] = [];
    while (at >= 0) {
      points.push({ x: xs[(at >> 1) % wide]!, y: ys[Math.floor((at >> 1) / wide)]! });
      at = via[at]!;
    }
    return points.toReversed();
  });
}

/** From a dot to a card that isn't beside it, by the side of the card that faces it. */
function farCurve(from: GraphPoint, target: GraphPoint): string {
  const x = target.x + CARD.width / 2;
  const below = from.y < target.y;
  if (below || from.y > target.y + CARD.height) {
    const y = below ? target.y + NODE_INSET : target.y + CARD.height - NODE_INSET;
    const middle = (from.y + y) / 2;
    return `M${n(from.x)} ${n(from.y)}C${n(from.x)} ${n(middle)} ${n(x)} ${n(middle)} ${n(x)} ${n(y)}`;
  }
  const edge = from.x > x ? target.x + CARD.width - NODE_INSET : target.x + NODE_INSET;
  const y = target.y + CARD.height / 2;
  const middle = (from.x + edge) / 2;
  return `M${n(from.x)} ${n(from.y)}C${n(middle)} ${n(from.y)} ${n(middle)} ${n(y)} ${n(edge)} ${n(y)}`;
}

/** Puts dots as close as possible to where they want to be, in order and without overlaps. */
export function spread(
  wants: readonly number[],
  widths: readonly number[],
  from: number,
  to: number,
): readonly number[] {
  let used = 0;
  const offsets = widths.map((width) => (used += width) - width);
  const blocks: Array<{ sum: number; count: number }> = [];
  wants.forEach((want, i) => {
    blocks.push({ sum: want - offsets[i]!, count: 1 });
    while (blocks.length > 1) {
      const last = blocks.at(-1)!;
      const before = blocks.at(-2)!;
      if (before.sum / before.count <= last.sum / last.count) break;
      blocks.splice(-2, 2, { sum: before.sum + last.sum, count: before.count + last.count });
    }
  });
  const high = Math.max(from, to - used);
  return blocks
    .flatMap((b) => Array.from({ length: b.count }, () => b.sum / b.count))
    .map((x, i) => Math.min(high, Math.max(from, x)) + offsets[i]!);
}

/** Short names stay whole; the longest ones share what is left. */
export function fitLabels(widths: readonly number[], room: number): readonly number[] {
  let left = room;
  const fitted = widths.map(() => 0);
  widths
    .map((width, i) => ({ width, i }))
    .toSorted((a, b) => a.width - b.width)
    .forEach(({ width, i }, done) => {
      const fit = Math.min(width, left / (widths.length - done));
      fitted[i] = fit < LABEL.min ? 0 : fit;
      left -= fitted[i]!;
    });
  return fitted;
}

export interface GoalMapInput {
  readonly tree: GoalTree;
  /** Explicitly collapsed folders, by frame. Everything else starts expanded. */
  readonly closed?: ReadonlySet<string>;
  /** The goal being read. Its lines to other frames show. */
  readonly picked?: string | null;
  /** Otherwise draw the links inside a folder only for the goal being read or moved. */
  readonly allWires?: boolean;
  readonly managerId: string | null;
  /** Every card on the graph, by node. */
  readonly positions: Readonly<Record<string, GraphPoint>>;
  readonly annotations: readonly NodeAnnotation[];
  /** The owner's own junctions. */
  readonly junctions: readonly NodeJunction[];
  /** The node that shows a session. */
  readonly nodeOf: (threadId: string) => string;
  /** Cards that are folded into their goals. They keep their place, but nothing leads to them. */
  readonly folded?: ReadonlySet<string>;
  /** What the badge of a goal's temporary sessions says, by goal. */
  readonly badges?: ReadonlyMap<string, string>;
  /** A dot being dragged. */
  readonly moving?: { readonly goalId: string; readonly x: number; readonly y: number } | null;
}

/** "Clair de Lune film" for "Fumaris Clair de Lune film" in Fumaris: there is little room. */
export function nameIn(folder: string | null, title: string): string {
  const rest =
    folder && title.startsWith(`${folder} `)
      ? title
          .slice(folder.length + 1)
          .replace(/^[\s•·:–—-]+/u, "")
          .trim()
      : "";
  return rest ? rest[0]!.toUpperCase() + rest.slice(1) : title;
}

/** As many whole words as the label has room for, so a name is never cut inside one. */
export function fitName(name: string, room: number): string {
  const chars = Math.floor((room - 8) / LABEL.char);
  if (name.length <= chars + 1) return name;
  const cut = name
    .slice(0, chars)
    .replace(/\s+\S*$/u, "")
    .replace(/[\s•·:,–—-]+$/u, "");
  return cut.length < chars ? `${cut}…` : `${name.slice(0, Math.max(1, chars - 1))}…`;
}

export function layoutGoals(input: GoalMapInput): GoalMapLayout {
  const { positions, annotations, tree } = input;
  const closed = input.closed ?? new Set<string>();
  const isOpen = (id: string) => !closed.has(id);
  const holder = holders(annotations);
  const frames = new Map(annotations.filter((a) => a.kind === "frame").map((f) => [f.id, f]));
  const cards = Object.entries(positions)
    .filter(([id]) => !input.folded?.has(id))
    .map(([id, at]) => ({ id, ...card(at) }));
  /** A chevron and a few digits. */
  const badgeOf = (goal: Goal) => {
    const text = input.badges?.get(goal.id);
    return text ? Math.ceil(text.length * 5.6) + 24 : 0;
  };
  const notes = annotations.filter((a) => a.kind === "text");
  const marks = input.junctions.map((j) => ({
    id: j.id,
    x: j.x - 8,
    y: j.y - 8,
    width: 16,
    height: 16,
  }));
  const titleEnd = (f: NodeAnnotation) =>
    f.x + Math.min(f.width - 28, 16 + Math.ceil(frameName(f).length * 7.5));
  const titles = [...frames.values()].map((f) => ({
    frameId: f.id,
    x: f.x,
    y: f.y,
    width: titleEnd(f) - f.x,
    height: 22,
  }));
  const solid: readonly Rect[] = [
    ...cards.map((c) => ({
      x: c.x + NODE_INSET,
      y: c.y + NODE_INSET,
      width: c.width - NODE_INSET * 2,
      height: c.height - NODE_INSET * 2,
    })),
    ...notes,
    ...marks,
    ...titles,
  ];
  /** All frames around something. */
  const above = (member: string) => {
    const ids = new Set<string>();
    for (let id = holder(member); id && !ids.has(id); id = holder(`frame:${id}`)) ids.add(id);
    return ids;
  };
  /** What lies directly in a frame, or outside all frames, with room for the junctions on top. */
  const things = (parent: string | null, without: ReadonlySet<string> = new Set()) => [
    ...cards.filter((c) => holder(c.id) === parent),
    ...notes.filter((t) => holder(`text:${t.id}`) === parent),
    ...marks.filter((m) => holder(`junction:${m.id}`) === parent),
    ...[...frames.values()]
      .filter((f) => holder(`frame:${f.id}`) === parent && !without.has(f.id))
      .map((f) => ({ x: f.x, y: f.y - 14, width: f.width, height: f.height + 14 })),
  ];

  const lines: GoalLine[] = [];
  const folderDots: FolderDot[] = [];
  interface Entry {
    readonly goal: Goal;
    readonly name: string;
    readonly sessions: ReadonlyArray<{ readonly nodeId: string; readonly tone: GoalTone }>;
    readonly anchor: string;
  }
  const entry = (goal: Goal, folder: string | null): readonly Entry[] => {
    const sessions = goalSessions(goal)
      .map((s) => ({ nodeId: input.nodeOf(s.id), tone: s.tone }))
      .filter((s) => positions[s.nodeId]);
    const anchor =
      sessions[0]?.nodeId ??
      liveTasks(goal)
        .flatMap((t) => (t.threadId ? [input.nodeOf(t.threadId)] : []))
        .find((id) => positions[id]);
    // A dot the owner moved is measured from its anchor, so that stays also while it is folded.
    return anchor
      ? [
          {
            goal,
            name: nameIn(folder, goal.title),
            sessions: sessions.filter((s) => !input.folded?.has(s.nodeId)),
            anchor,
          },
        ]
      : [];
  };
  const shown: Array<Entry & { readonly home: string | null }> = tree.loose.flatMap((goal) =>
    entry(goal, null).map((e) => ({ ...e, home: null })),
  );
  const visit = (folder: GoalFolder) => {
    if (!isOpen(folder.id)) return;
    for (const goal of folder.goals)
      shown.push(...entry(goal, folder.name).map((e) => ({ ...e, home: folder.id })));
    folder.folders.forEach(visit);
  };
  tree.folders.forEach(visit);

  // Lines that share a gap get their own lane in it, the deepest one on the outside.
  const lanes = new Map<string, number>();
  const columns = new Map<number, Array<{ key: string; y: number }>>();
  for (const { goal, sessions } of shown)
    for (const { nodeId } of sessions) {
      const at = positions[nodeId]!;
      const column = columns.get(at.x) ?? [];
      column.push({ key: `${goal.id}:${nodeId}`, y: at.y });
      columns.set(at.x, column);
    }
  for (const [x, column] of columns) {
    const last = Math.max(1, column.length - 1);
    const step = Math.min(4, (NODE_INSET * 2) / last);
    const right = x + (step * (column.length - 1)) / 2;
    column.toSorted((a, b) => a.y - b.y).forEach(({ key }, i) => lanes.set(key, right - i * step));
  }
  /** Where a line that comes down from `top` meets a card: its top, or the gap beside it. */
  const enter = (goalId: string, nodeId: string, top: number) => {
    const at = positions[nodeId]!;
    const middle = at.x + CARD.width / 2;
    const covered = cards.some(
      (c) =>
        c.id !== nodeId && c.x < middle && middle < c.x + c.width && c.y >= top - 4 && c.y < at.y,
    );
    return { covered, x: covered ? (lanes.get(`${goalId}:${nodeId}`) ?? middle) : middle };
  };

  const spots = new Map<string, { x: number; y: number; labelWidth: number; badge: number }>();
  const width = (name: string) => Math.min(LABEL.max, name.length * LABEL.char + 8);
  /** Goals side by side, each as near to its first card as there is room for. */
  const row = (entries: readonly Entry[], from: number, to: number, y: number, top: number) => {
    const wants = entries
      .map((e) => ({
        goal: e.goal,
        name: e.name,
        x: e.goal.place
          ? positions[e.anchor]!.x + e.goal.place.dx
          : enter(e.goal.id, e.anchor, top).x,
        y: positions[e.anchor]!.y,
      }))
      .toSorted((a, b) => a.x - b.x || b.y - a.y || a.goal.id.localeCompare(b.goal.id));
    const room = Math.max(0, to - from);
    const count = wants.length;
    // Dot center sits 9px right of slot start; label starts at dot.x + 11 (slot + 20) with 4px between chips.
    const slots = count * 20 + Math.max(0, count - 1) * 4;
    const wanted = wants.map(({ goal }) => badgeOf(goal));
    const used = wanted.reduce((sum, w) => sum + w, 0);
    // Without room for all badges, each goal's panel still opens its sessions.
    const compact = wanted.map((w) => (w ? COMPACT_BADGE : 0));
    const compactUsed = compact.reduce<number>((sum, w) => sum + w, 0);
    const badges =
      slots + used <= room ? wanted : slots + compactUsed <= room ? compact : wanted.map(() => 0);
    const labelOverhead = slots + badges.reduce<number>((sum, w) => sum + w, 0);
    const labels = fitLabels(
      wants.map(({ name }) => width(name)),
      Math.max(0, room - labelOverhead),
    );
    const dotStep = Math.min(20, count > 0 ? room / count : 20);
    const widths = labels.map((w, i) =>
      w + badges[i]! > 0 ? 20 + badges[i]! + w + (i < count - 1 ? 4 : 0) : dotStep,
    );
    const xs = spread(
      wants.map((w) => w.x - 9),
      widths,
      from,
      to,
    );
    return wants.map(({ goal }, i) => {
      const maxLabel = Math.max(0, Math.floor(to - (xs[i]! + 20 + badges[i]!)));
      const labelWidth =
        labels[i]! > 0 && maxLabel >= LABEL.min ? Math.min(labels[i]!, maxLabel) : 0;
      return { goal, x: xs[i]! + 9, y, labelWidth, badge: badges[i]! };
    });
  };
  const place = (
    entries: readonly Entry[],
    auto: (rest: readonly Entry[]) => void,
    frame?: NodeAnnotation,
  ) => {
    const rest = entries.filter(({ goal, name, anchor }) => {
      const at = positions[anchor]!;
      const spot =
        input.moving?.goalId === goal.id
          ? input.moving
          : goal.place
            ? { x: at.x + goal.place.dx, y: at.y + goal.place.dy }
            : null;
      // A saved dot in the title bar must share space with new neighbours and badges.
      // Preserve free placements elsewhere and always follow a drag.
      if (
        frame &&
        spot &&
        spot !== input.moving &&
        spot.y >= frame.y &&
        spot.y <= frame.y + TITLE &&
        spot.x >= frame.x &&
        spot.x <= frame.x + frame.width
      )
        return true;
      if (spot)
        spots.set(goal.id, { x: spot.x, y: spot.y, labelWidth: width(name), badge: badgeOf(goal) });
      return !spot;
    });
    if (rest.length > 0) auto(rest);
  };
  /** From dots down to their cards. `strips` are the heights where these lines can run sideways. */
  const reach = (entries: readonly Entry[], home: string | null, strips: readonly number[]) => {
    const used: Array<{ from: number; to: number; strip: number }> = [];
    for (const { goal, sessions } of entries) {
      const dot = spots.get(goal.id)!;
      const near = sessions.filter((s) => {
        const at = positions[s.nodeId]!;
        return holder(s.nodeId) === home && dot.y < strips[0]! && at.y >= strips[0]! - 8;
      });
      const xs = near.map((s) => enter(goal.id, s.nodeId, strips[0]!).x);
      const [from, to] = [Math.min(dot.x, ...xs) - 6, Math.max(dot.x, ...xs) + 6];
      const strip =
        strips.find((_, i) => !used.some((u) => u.strip === i && u.from < to && from < u.to)) ??
        strips.at(-1)!;
      used.push({ from, to, strip: strips.indexOf(strip) });
      lines.push(
        ...branchOut(
          near.map(({ nodeId, tone }, i) => {
            const at = positions[nodeId]!;
            const x = xs[i]!;
            const { covered } = enter(goal.id, nodeId, strips[0]!);
            const middle = at.y + CARD.height / 2;
            return {
              key: `${goal.id}:${nodeId}`,
              tone,
              points: [
                dot,
                { x: dot.x, y: strip },
                { x, y: strip },
                ...(covered
                  ? [
                      { x, y: middle },
                      { x: Math.max(at.x + NODE_INSET, x + 3) + 1, y: middle },
                    ]
                  : [{ x, y: at.y + NODE_INSET }]),
              ],
              // Cards that aren't in columns stay on top of it.
              over: !cards.some(
                (c) =>
                  c.id !== nodeId &&
                  x > c.x + NODE_INSET &&
                  x < c.x + c.width - NODE_INSET &&
                  c.y < middle &&
                  c.y + c.height > strip,
              ),
            };
          }),
        ),
      );
      // Work in another frame shows while its goal is read, so closed folders stay quiet.
      for (const { nodeId, tone } of sessions)
        if (!near.some((s) => s.nodeId === nodeId) && (home === null || input.picked === goal.id))
          lines.push({
            key: `${goal.id}:${nodeId}`,
            d: farCurve(dot, positions[nodeId]!),
            tone,
            over: false,
          });
    }
  };

  /** A folder's junction on its frame's edge, or beside the title when something is in the way. */
  const junction = (frame: NodeAnnotation, parent: NodeAnnotation | undefined): GraphPoint => {
    const from = parent && frame.y - parent.y < 40 ? titleEnd(parent) : frame.x;
    const x = Math.min(
      frame.x + frame.width - 20,
      Math.max(from + JUNCTION + 5, frame.x + frame.width / 2),
    );
    const box = {
      x: x - JUNCTION,
      y: frame.y - RISE - JUNCTION,
      width: JUNCTION * 2,
      height: JUNCTION * 2,
    };
    return solid.some((other) => hits(box, other))
      ? { x: titleEnd(frame) + JUNCTION + 4, y: frame.y + TITLE / 2 }
      : { x, y: frame.y - RISE };
  };
  /** The way to a junction ends above the frame, also when the junction is in the title bar. */
  const arrive = (frame: NodeAnnotation, at: GraphPoint) => ({ x: at.x, y: frame.y - RISE });

  const show = (folder: GoalFolder, at: GraphPoint) => {
    const frame = frames.get(folder.id)!;
    const expanded = isOpen(folder.id);
    folderDots.push({ folder, open: expanded, ...at });
    if (!expanded) return;
    const inTitle = at.y > frame.y;
    const children = folder.folders.map((child) => {
      const f = frames.get(child.id)!;
      return { folder: child, frame: f, at: junction(f, frame) };
    });
    if (children.length > 0) {
      const from = inTitle ? { x: at.x, y: frame.y + TITLE / 2 } : at;
      const ways = findRoutes(
        from,
        children.map((c) => arrive(c.frame, c.at)),
        things(folder.id),
      );
      lines.push(
        ...branchOut(
          children.map((c, i) => ({
            key: `folder:${c.folder.id}`,
            tone: c.folder.tone,
            points: [...ways[i]!, c.at],
          })),
        ),
      );
    }
    const mine = shown.filter((e) => e.home === folder.id);
    if (mine.length > 0) {
      const y = frame.y + TITLE / 2;
      place(
        mine,
        (rest) => {
          // Where the title bar is free, strictly after the title and inside the frame border.
          const startX = (inTitle ? at.x + JUNCTION : titleEnd(frame)) + 4;
          const endX = frame.x + frame.width - 6;
          const band = { x: startX, y: y - 9, width: Math.max(0, endX - startX), height: 18 };
          const around = above(`frame:${folder.id}`).add(folder.id);
          const taken = [
            ...solid.filter((other) => !("frameId" in other && other.frameId === folder.id)),
            ...[...frames.values()].filter((f) => !around.has(f.id)),
            ...children.map((c) => ({
              ...{ x: c.at.x - JUNCTION, y: c.at.y - JUNCTION },
              ...{ width: JUNCTION * 2, height: JUNCTION * 2 },
            })),
          ]
            .filter((other) => hits(band, other))
            .toSorted((a, b) => a.x - b.x);
          const starts = [startX];
          const ends: number[] = [];
          for (const other of taken) {
            ends.push(Math.max(starts.at(-1)!, other.x - 4));
            starts.push(Math.max(starts.at(-1)!, other.x + other.width + 4));
          }
          ends.push(Math.max(starts.at(-1)!, endX));
          const best = starts
            .map((from, i) => ({ from, to: ends[i]! }))
            .reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a));
          for (const { goal, ...spot } of row(rest, best.from, best.to, y, frame.y + STRIP[0]!))
            spots.set(goal.id, spot);
        },
        frame,
      );
      // Select before branching so the visible paths always include their shared stems.
      const wired = mine.filter(
        ({ goal }) =>
          input.allWires !== false ||
          goal.id === input.picked ||
          goal.id === input.moving?.goalId ||
          spots.get(goal.id)!.y !== y,
      );
      const bus = inTitle ? frame.y + 4 : at.y;
      lines.push(
        ...branchOut(
          wired.map(({ goal }) => {
            const spot = spots.get(goal.id)!;
            return {
              key: `goal:${goal.id}`,
              tone: goalStatus(goal).tone,
              points: [at, { x: at.x, y: bus }, { x: spot.x, y: bus }, spot],
            };
          }),
        ),
      );
      reach(
        wired,
        folder.id,
        STRIP.map((h) => frame.y + h),
      );
    }
    for (const child of children) show(child.folder, child.at);
  };

  // Goals in no folder keep their place above their card.
  const loose = shown.filter((e) => e.home === null);
  place(loose, (rest) => {
    const groups = new Map<number, Entry[]>();
    for (const e of rest) {
      const { x } = positions[e.anchor]!;
      groups.set(x, [...(groups.get(x) ?? []), e]);
    }
    for (const [x, group] of groups) {
      const top = Math.min(...group.map((e) => stackTop(positions[e.anchor]!, cards)));
      const rows = [44, 24, 64].map((up) => row(group, x - 40, x + 280, top - up, top - 8));
      const free = rows.find((dots) =>
        dots.every(
          (d) =>
            ![...solid, ...frames.values()].some((other) =>
              hits(
                {
                  x: d.x - 10,
                  y: d.y - 10,
                  width: d.badge + d.labelWidth + LABEL.gap + 12,
                  height: 20,
                },
                other,
              ),
            ),
        ),
      );
      for (const { goal, ...spot } of free ?? rows[0]!) spots.set(goal.id, spot);
    }
  });
  for (const e of loose) {
    const top = stackTop(positions[e.anchor]!, cards);
    reach([e], null, [top - 8]);
  }

  // From each manager, usually one, to the outer folders and to the goals in no folder.
  const tops = tree.folders.map((folder) => {
    const frame = frames.get(folder.id)!;
    return { folder, frame, at: junction(frame, undefined) };
  });
  const managers = new Map<string, Array<{ key: string; tone: GoalTone; points: GraphPoint[] }>>();
  const from = (id: string | null, end: { key: string; tone: GoalTone; points: GraphPoint[] }) => {
    const node = id ? input.nodeOf(id) : null;
    if (node && positions[node]) managers.set(node, [...(managers.get(node) ?? []), end]);
  };
  for (const { folder, frame, at } of tops)
    from(folderManager(folder) ?? input.managerId, {
      key: `folder:${folder.id}`,
      tone: folder.tone,
      points: [arrive(frame, at), at],
    });
  for (const { goal } of loose)
    from(goal.managerId ?? input.managerId, {
      key: `goal:${goal.id}`,
      tone: goalStatus(goal).tone,
      points: [spots.get(goal.id)!],
    });
  for (const [node, ends] of managers) {
    const at = positions[node]!;
    // A manager in a frame leaves it between the other things in there.
    const inside = above(node);
    const around = [null, ...inside].flatMap((id) => things(id, inside));
    for (const down of [true, false]) {
      const side = ends.filter(({ points }) => points[0]!.y >= at.y + CARD.height / 2 === down);
      if (side.length === 0) continue;
      const start = { x: at.x + CARD.width / 2, y: at.y + (down ? CARD.height : 0) };
      const ways = findRoutes(
        start,
        side.map((e) => e.points[0]!),
        around,
      );
      const edge = { x: start.x, y: start.y + (down ? -NODE_INSET : NODE_INSET) };
      lines.push(
        ...branchOut(
          side.map((e, i) => ({ ...e, points: [edge, ...ways[i]!, ...e.points.slice(1)] })),
        ),
      );
    }
  }
  for (const { folder, at } of tops) show(folder, at);

  return {
    folders: folderDots,
    dots: shown.map(({ goal, name, sessions, anchor, home }) => ({
      goal,
      name,
      ...goalStatus(goal),
      ...spots.get(goal.id)!,
      anchor,
      sessions: sessions.map((s) => s.nodeId),
      home,
    })),
    // What matters most is drawn last.
    lines: lines.toSorted((a, b) => ORDER[b.tone] - ORDER[a.tone]),
  };
}

/** The top of the unbroken run of cards above one. */
function stackTop(target: GraphPoint, cards: readonly Rect[]): number {
  const x = target.x + CARD.width / 2;
  let top = target.y;
  for (;;) {
    const above = cards.find(
      (c) => c.x < x && x < c.x + c.width && c.y < top && c.y + c.height >= top - 24,
    );
    if (!above) return top;
    top = above.y;
  }
}

/** The one manager of everything in a folder, when its goals name the same one. */
function folderManager(folder: GoalFolder): string | null {
  const ids = new Set([
    ...folder.goals.map((g) => g.managerId),
    ...folder.folders.map(folderManager),
  ]);
  return ids.size === 1 ? [...ids][0]! : null;
}
