import type { Goal } from "./goalsStore";
import { goalStatus, liveTasks, ORDER, taskTone, type GoalTone } from "./goalStatus";
import type { NodeAnnotation } from "./nodeGraphApi";
import { frameMemberIds, NODE_INSET, NODE_SIZE, type GraphPoint } from "./nodeFrames";

/**
 * Where goals sit on the node graph. Every goal is one dot between its manager and its sessions.
 * Everything here follows from the goals and the cards, so there are no wires to keep up to date.
 */

export const GOAL_COLOR: Record<GoalTone, string> = {
  attention: "#f59e0b",
  problem: "#ef4444",
  working: "#a78bfa",
  waiting: "#8b95a7",
  draft: "#8b95a7",
  done: "#34d399",
};

const CARD = NODE_SIZE;
/** Room between a frame's top edge and its first card, where its title is. */
const TITLE = 28;
const LINE = 24;
const LABEL = { gap: 13, char: 6.3, max: 150, min: 34 };

export interface GoalBranch {
  readonly nodeId: string;
  readonly tone: GoalTone;
  /** Drawn under the cards. */
  readonly curve: string;
  /** Runs in the gap between two columns of cards, drawn over them. */
  readonly seam: string | null;
}

export interface GoalDot {
  readonly goal: Goal;
  readonly tone: GoalTone;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly labelWidth: number;
  /** The card its place is measured from. */
  readonly anchor: string;
  readonly trunk: string | null;
  readonly branches: readonly GoalBranch[];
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

/** Goals that have to finish before this one, or one of its tasks, can start. */
export function goalsBefore(goal: Goal, goals: readonly Goal[]): readonly Goal[] {
  const refs = new Set([...goal.after, ...liveTasks(goal).flatMap((t) => t.after)]);
  return goals.filter(
    (g) =>
      g.id !== goal.id &&
      g.status !== "done" &&
      (refs.has(g.id) || g.tasks.some((t) => refs.has(t.id) && t.status !== "done")),
  );
}

/** A soft curve that leaves and arrives vertically. */
export function verticalCurve(a: GraphPoint, b: GraphPoint): string {
  const middle = (a.y + b.y) / 2;
  return `M${n(a.x)} ${n(a.y)}C${n(a.x)} ${n(middle)} ${n(b.x)} ${n(middle)} ${n(b.x)} ${n(b.y)}`;
}

function sideCurve(a: GraphPoint, b: GraphPoint): string {
  const middle = (a.x + b.x) / 2;
  return `M${n(a.x)} ${n(a.y)}C${n(middle)} ${n(a.y)} ${n(middle)} ${n(b.y)} ${n(b.x)} ${n(b.y)}`;
}

/** From a card to a point, leaving by the side that faces it. */
function fromCard(at: GraphPoint, to: GraphPoint): string {
  const x = at.x + CARD.width / 2;
  if (to.y >= at.y + CARD.height + 8)
    return verticalCurve({ x, y: at.y + CARD.height - NODE_INSET }, to);
  if (to.y <= at.y - 8) return verticalCurve({ x, y: at.y + NODE_INSET }, to);
  const right = to.x > x;
  return sideCurve(
    { x: right ? at.x + CARD.width - NODE_INSET : at.x + NODE_INSET, y: at.y + CARD.height / 2 },
    to,
  );
}

/** The top of the unbroken run of cards a vertical line at `x` would cross above `target`. */
function stackTop(target: GraphPoint, x: number, cards: readonly Rect[]): number {
  let top = target.y;
  for (;;) {
    const above = cards.find(
      (c) =>
        c.x - 12 < x &&
        x <= c.x + c.width + NODE_INSET &&
        c.y < top &&
        c.y + c.height >= top - LINE,
    );
    if (!above) return top;
    top = above.y;
  }
}

/** Cards are packed closely, so a line to a covered one follows the gap between columns. */
export function branchPath(
  from: GraphPoint,
  target: GraphPoint,
  lane: number,
  cards: readonly Rect[],
): { readonly curve: string; readonly seam: string | null } {
  const covered = cards.some(
    (c) =>
      c.y < target.y &&
      c.y + c.height >= target.y - LINE &&
      Math.abs(c.x - target.x) < CARD.width,
  );
  const top = stackTop(target, lane, cards);
  if (from.y > Math.min(top, target.y) - 4) return { curve: fromCard(target, from), seam: null };
  if (!covered)
    return {
      curve: verticalCurve(from, { x: target.x + CARD.width / 2, y: target.y + NODE_INSET }),
      seam: null,
    };
  const y = target.y + CARD.height / 2;
  const edge = target.x + NODE_INSET;
  const bend = Math.max(2, Math.min(8, edge - lane));
  return {
    curve: verticalCurve(from, { x: lane, y: top }),
    seam: `M${n(lane)} ${n(top)}V${n(y - bend)}Q${n(lane)} ${n(y)} ${n(lane + bend)} ${n(y)}H${n(
      Math.max(edge, lane + bend) + 1,
    )}`,
  };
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

export interface GoalMapInput {
  readonly goals: readonly Goal[];
  readonly managerId: string | null;
  /** Every card on the graph, by node. */
  readonly positions: Readonly<Record<string, GraphPoint>>;
  readonly annotations: readonly NodeAnnotation[];
  /** The node that shows a session. */
  readonly nodeOf: (threadId: string) => string;
  /** A dot being dragged. */
  readonly moving?: { readonly goalId: string; readonly x: number; readonly y: number } | null;
}

export function layoutGoals(input: GoalMapInput): readonly GoalDot[] {
  const { positions, annotations } = input;
  const cards = Object.values(positions).map(card);
  const frames = annotations.filter((a) => a.kind === "frame");
  const members = new Map(
    frames.map((f) => {
      try {
        return [f.id, new Set(frameMemberIds(f, annotations))] as const;
      } catch {
        return [f.id, new Set<string>()] as const;
      }
    }),
  );
  const outerFrame = (nodeId: string) =>
    frames
      .filter((f) => members.get(f.id)!.has(nodeId))
      .toSorted((a, b) => b.width * b.height - a.width * a.height)[0];

  const found = input.goals
    .filter((goal) => goal.status !== "done")
    .flatMap((goal) => {
      const sessions = goalSessions(goal)
        .map((s) => ({ nodeId: input.nodeOf(s.id), tone: s.tone }))
        .filter((s) => positions[s.nodeId]);
      return sessions.length > 0 ? [{ goal, sessions }] : [];
    });

  // Lines that share a gap get their own lane in it, the deepest one on the outside.
  const lanes = new Map<string, number>();
  const columns = new Map<number, Array<{ key: string; y: number }>>();
  for (const { goal, sessions } of found)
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
    column
      .toSorted((a, b) => a.y - b.y)
      .forEach(({ key }, i) => lanes.set(key, right - i * step));
  }

  const spots = new Map<string, { x: number; y: number; labelWidth: number }>();
  const width = (goal: Goal) => Math.min(LABEL.max, goal.title.length * LABEL.char + 8);
  const groups = new Map<string, typeof found>();
  for (const entry of found) {
    const { goal, sessions } = entry;
    const at = positions[sessions[0]!.nodeId]!;
    if (input.moving?.goalId === goal.id)
      spots.set(goal.id, { x: input.moving.x, y: input.moving.y, labelWidth: width(goal) });
    else if (goal.place)
      spots.set(goal.id, {
        x: at.x + goal.place.dx,
        y: at.y + goal.place.dy,
        labelWidth: width(goal),
      });
    const key = outerFrame(sessions[0]!.nodeId)?.id ?? `at:${at.x}`;
    if (!spots.has(goal.id)) groups.set(key, [...(groups.get(key) ?? []), entry]);
  }

  for (const [key, group] of groups) {
    const frame = frames.find((f) => f.id === key);
    const enter = ({ goal, sessions }: (typeof found)[number]) => {
      const { nodeId } = sessions[0]!;
      const at = positions[nodeId]!;
      const lane = lanes.get(`${goal.id}:${nodeId}`)!;
      const { seam } = branchPath({ x: lane, y: -Infinity }, at, lane, cards);
      return { x: seam ? lane : at.x + CARD.width / 2, y: at.y };
    };
    const order = group.toSorted((a, b) => {
      const [p, q] = [enter(a), enter(b)];
      return p.x - q.x || q.y - p.y || a.goal.id.localeCompare(b.goal.id);
    });
    const wants = order.map((entry) => enter(entry).x);
    const row = (from: number, to: number, y: number) => {
      const room = (to - from) / order.length - LABEL.gap - 18;
      const labels = order.map(({ goal }) => width(goal));
      const total = labels.reduce((sum, w) => sum + w + LABEL.gap + 18, 0);
      const fit = labels.map((w) => (total <= to - from ? w : Math.min(w, room)));
      const shown = fit.map((w) => (w < LABEL.min ? 0 : w));
      const xs = spread(
        wants.map((x) => x - 9),
        shown.map((w) => w + LABEL.gap + 18),
        from,
        to,
      );
      return order.map(({ goal }, i) => ({ goal, x: xs[i]! + 9, y, labelWidth: shown[i]! }));
    };

    const first = positions[order[0]!.sessions[0]!.nodeId]!;
    const top = frame ? frame.y : Math.min(...order.map((o) => stackTop(
      positions[o.sessions[0]!.nodeId]!,
      positions[o.sessions[0]!.nodeId]!.x + CARD.width / 2,
      cards,
    )));
    let dots = frame
      ? row(frame.x, frame.x + frame.width, top - 22)
      : row(first.x - 120, first.x + CARD.width + 120, top - 44);
    const inside = frame ? members.get(frame.id)! : null;
    const taken: readonly Rect[] = [
      ...cards,
      ...annotations.filter(
        (a) => a.id !== frame?.id && !inside?.has(`${a.kind}:${a.id}`) && (frame || a.kind === "text"),
      ),
    ];
    const blocked = dots.some((d) => {
      const box = { x: d.x - 11, y: d.y - 11, width: d.labelWidth + LABEL.gap + 18, height: 22 };
      return taken.some((other) => hits(box, other));
    });
    // The frame's own title bar is always free.
    if (frame && blocked)
      dots = row(
        frame.x + 24 + (frame.text || "Untitled frame").length * 7,
        frame.x + frame.width - 8,
        frame.y + TITLE / 2,
      );
    for (const { goal, ...spot } of dots) spots.set(goal.id, spot);
  }

  return found
    .map(({ goal, sessions }) => {
      const spot = spots.get(goal.id)!;
      const { tone, label } = goalStatus(goal);
      const managerId = goal.managerId ?? input.managerId;
      const manager = managerId ? positions[input.nodeOf(managerId)] : undefined;
      return {
        goal,
        tone,
        label,
        ...spot,
        anchor: sessions[0]!.nodeId,
        trunk: manager ? fromCard(manager, spot) : null,
        branches: sessions.map(({ nodeId, tone: branchTone }) => ({
          nodeId,
          tone: branchTone,
          ...branchPath(spot, positions[nodeId]!, lanes.get(`${goal.id}:${nodeId}`)!, cards),
        })),
      };
    })
    // Lines overlap near the manager, so what matters most is drawn last.
    .toSorted((a, b) => ORDER[b.tone] - ORDER[a.tone]);
}
