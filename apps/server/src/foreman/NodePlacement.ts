import {
  fitFrames,
  FRAME_PADDING,
  FRAME_TOP_PADDING,
  frameMemberIds,
  framePoints,
  NODE_INSET,
  NODE_SIZE,
  type FramePoint,
  type GraphPoint,
  type NodeAnnotation,
  type NodeJunction,
  type NodeVisualState,
} from "@t3tools/shared/nodeFrames";

/** Where a new session belongs. */
export interface PlaceHints {
  /** Sessions it belongs with, the closest first. It goes in the first frame that holds one. */
  readonly near?: readonly string[];
  /** Stands in for `near` when no frame takes it. Its own frame doesn't count. */
  readonly beside?: string | null;
  /** The title of an agent's scheduled session: it goes in the frame it names, or in Reviews. */
  readonly scheduled?: string;
  /** The session it helps. While that has a card, this one is listed on it and gets none. */
  readonly lead?: string | null;
}

export interface Placement {
  readonly at: GraphPoint;
  readonly annotations: readonly NodeAnnotation[];
}

interface Box extends GraphPoint {
  readonly width: number;
  readonly height: number;
}

const { width: W, height: H } = NODE_SIZE;
/** The owner's own frames touch each other by this much. */
const TOUCH = 4;
/** Room around frames and notes for a loose card, with a frame's goals above it. */
const GAP = 20;
const GOALS = 44;

const card = (p: GraphPoint): Box => ({ x: p.x, y: p.y, width: W, height: H });
const box = (p: FramePoint): Box => ({ ...p, width: p.width ?? W, height: p.height ?? H });
const same = (a: GraphPoint | undefined, b: GraphPoint) => a?.x === b.x && a?.y === b.y;

const overlap = (a: Box, b: Box) => {
  const x = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const y = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return x > 0 && y > 0 ? { depth: Math.min(x, y), area: x * y } : { depth: 0, area: 0 };
};

const frameOf = (annotations: readonly NodeAnnotation[], id: string) =>
  annotations.find((a) => a.kind === "frame" && a.members?.includes(id));

/** The frames around something, the closest first. */
function framesAround(annotations: readonly NodeAnnotation[], id: string): NodeAnnotation[] {
  const found: NodeAnnotation[] = [];
  let frame = frameOf(annotations, id);
  while (frame && !found.includes(frame)) {
    found.push(frame);
    frame = frameOf(annotations, `frame:${frame.id}`);
  }
  return found;
}

/** Everything drawn on the graph, by the id frames use for it. */
const boxes = (graph: NodeVisualState): Array<[string, Box]> =>
  Object.entries(framePoints(graph.positions, graph.annotations, graph.junctions)).map(
    ([id, p]) => [id, box(p)],
  );

const without = (annotations: readonly NodeAnnotation[], ids: readonly string[]) =>
  annotations.map((a) =>
    a.members?.some((m) => ids.includes(m))
      ? { ...a, members: a.members.filter((m) => !ids.includes(m)) }
      : a,
  );

/** The frames once a card stands there, in a frame or loose, or null when something gets covered. */
function joined(
  graph: NodeVisualState,
  id: string,
  at: GraphPoint,
  frame: NodeAnnotation | undefined,
): readonly NodeAnnotation[] | null {
  const around = frame ? [frame, ...framesAround(graph.annotations, `frame:${frame.id}`)] : [];
  const outer = new Set(around.map((f) => `frame:${f.id}`));
  const things = boxes(graph);
  const spot = card(at);
  if (things.some(([key, thing]) => !outer.has(key) && overlap(spot, thing).depth > 0)) return null;
  if (!frame) return graph.annotations;
  const members = [...(frame.members ?? []), id];
  try {
    const fitted = fitFrames(
      graph.annotations.map((a) => (a === frame ? { ...a, members } : a)),
      framePoints({ ...graph.positions, [id]: at }, graph.annotations, graph.junctions),
    );
    const covers = around.some((before) => {
      const after = fitted.find((a) => a.id === before.id)!;
      const inside = new Set(frameMemberIds(after, fitted));
      return things.some(([key, thing]) => {
        if (outer.has(key) || inside.has(key)) return false;
        const now = overlap(after, thing);
        return now.depth > TOUCH && now.area > overlap(before, thing).area;
      });
    });
    return covers ? null : fitted;
  } catch {
    return null; // Too far apart for one frame, or frames that hold each other.
  }
}

/** The free spot in a frame that changes it least. */
function spotIn(
  graph: NodeVisualState,
  id: string,
  frame: NodeAnnotation,
  near: GraphPoint | undefined,
): Placement | null {
  const first = (frame.members ?? []).flatMap((m) => graph.positions[m] ?? [])[0];
  const from = first ?? {
    x: Math.ceil((frame.x + FRAME_PADDING - NODE_INSET) / 20) * 20,
    y: Math.ceil((frame.y + FRAME_TOP_PADDING - NODE_INSET) / 20) * 20,
  };
  const to = near ?? from;
  const spots: Array<{ readonly found: Placement; readonly cost: readonly number[] }> = [];
  const steps = (start: number, size: number, origin: number, step: number) => {
    const low = Math.floor((start - origin) / step) - 1;
    const high = Math.ceil((start + size - origin) / step);
    return Array.from({ length: high - low + 1 }, (_, i) => origin + (low + i) * step);
  };
  for (const y of steps(frame.y, frame.height, from.y, H))
    for (const x of steps(frame.x, frame.width, from.x, W)) {
      const annotations = joined(graph, id, { x, y }, frame);
      if (!annotations) continue;
      const after = annotations.find((a) => a.id === frame.id)!;
      const cost = [
        // Its title and goals stay where they are when it can grow another way.
        after.x < frame.x || after.y < frame.y ? 1 : 0,
        Math.max(0, after.width * after.height - frame.width * frame.height),
        Math.hypot(x - to.x, y - to.y),
      ];
      spots.push({ found: { at: { x, y }, annotations }, cost });
    }
  const order = (a: readonly number[], b: readonly number[]) =>
    a.map((c, i) => c - b[i]!).find((d) => d !== 0) ?? 0;
  return spots.sort((a, b) => order(a.cost, b.cost))[0]?.found ?? null;
}

const STEPS = Array.from({ length: 61 * 61 }, (_, i) => ({
  x: ((i % 61) - 30) * W,
  y: (Math.floor(i / 61) - 30) * H,
})).sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y) || b.y - a.y || b.x - a.x);

/** The closest spot that covers no card, frame or note. */
function freeSpot(graph: NodeVisualState, from: GraphPoint): GraphPoint {
  const taken = boxes(graph).map(([id, b]) => {
    if (!/^(frame|text):/.test(id)) return b;
    const top = id.startsWith("frame:") ? GOALS : GAP;
    return {
      x: b.x - GAP,
      y: b.y - top,
      width: b.width + 2 * GAP,
      height: b.height + top + GAP,
    };
  });
  const free = STEPS.map((s) => ({ x: from.x + s.x, y: from.y + s.y })).find((at) =>
    taken.every((b) => overlap(card(at), b).depth === 0),
  );
  return free ?? { x: Math.max(...taken.map((b) => b.x + b.width)) + GAP, y: from.y };
}

/** The frame a scheduled session's title names, or the one for reviews. */
function scheduledFrame(annotations: readonly NodeAnnotation[], title: string) {
  const words = (text: string) =>
    ` ${text
      .split(/[^\p{L}\p{N}]+/u)
      .join(" ")
      .trim()} `;
  const frames = annotations.filter((a) => a.kind === "frame" && words(a.text).trim());
  return (
    frames
      .filter((a) => words(title).includes(words(a.text)))
      .sort((a, b) => b.text.length - a.text.length)[0] ??
    frames.find((a) => words(a.text).trim().toLowerCase() === "reviews")
  );
}

/** Finds the one place for a session that has none yet, in a frame where possible. */
export function placeNode(before: NodeVisualState, id: string, hints: PlaceHints = {}): Placement {
  const near = [id, ...(hints.near ?? [])];
  const helped = near.find((n) => frameOf(before.annotations, n));
  const home =
    helped !== undefined
      ? frameOf(before.annotations, helped)
      : hints.scheduled !== undefined
        ? scheduledFrame(before.annotations, hints.scheduled)
        : undefined;
  const graph = { ...before, annotations: without(before.annotations, [id]) };
  const own = graph.annotations.find((a) => a.id === home?.id);
  const frames = own ? [own, ...framesAround(graph.annotations, `frame:${own.id}`)] : [];
  for (const frame of frames) {
    const found = spotIn(graph, id, frame, graph.positions[helped ?? ""]);
    if (found) return found;
  }
  const loose = Object.keys(graph.positions).filter((n) => !frameOf(graph.annotations, n));
  const from = [...near, hints.beside ?? "", loose.at(-1) ?? ""].flatMap(
    (n) => graph.positions[n] ?? [],
  )[0] ?? { x: 0, y: 0 };
  return { at: freeSpot(graph, from), annotations: graph.annotations };
}

/** Whether a session stands clear of everything. */
function fitted(graph: NodeVisualState, id: string): boolean {
  const { [id]: at, ...positions } = graph.positions;
  const others = without(graph.annotations, [id]);
  const annotations = fitFrames(others, framePoints(positions, others, graph.junctions));
  const frame = annotations.find((a) => a.id === frameOf(graph.annotations, id)?.id);
  return joined({ ...graph, positions, annotations }, id, at!, frame) !== null;
}

/** Frames close up when a session leaves the graph, as they do when the owner removes it. */
export function removeFromFrames(graph: NodeVisualState, ids: readonly string[]) {
  const left = without(graph.annotations, ids);
  const touched = new Set(
    graph.annotations
      .filter((a, i) => a !== left[i])
      .flatMap((a) => [a.id, ...framesAround(graph.annotations, `frame:${a.id}`).map((f) => f.id)]),
  );
  if (touched.size === 0) return graph.annotations;
  try {
    const fit = fitFrames(left, framePoints(graph.positions, left, graph.junctions));
    return left.map((a, i) => (touched.has(a.id) ? fit[i]! : a));
  } catch {
    return left;
  }
}

/**
 * Applies what an edit changed since `base`, the graph its page showed. Sessions that arrived
 * after that stay in their frames, and move along with a frame that was moved.
 */
export function mergeEdit(
  now: NodeVisualState,
  base: NodeVisualState,
  edit: Partial<NodeVisualState>,
): NodeVisualState {
  const next = { ...base, ...edit };
  const positions = { ...now.positions };
  for (const [id, at] of Object.entries(edit.positions ?? {}))
    if (!same(base.positions[id], at)) positions[id] = at;

  const merge = <T extends { readonly id: string }>(
    list: "annotations" | "junctions",
    both: (now: T, base: T, next: T) => T,
  ): T[] => {
    const [current, before, after] = [now, base, next].map(
      (graph) => new Map((graph[list] as unknown as readonly T[]).map((item) => [item.id, item])),
    ) as [Map<string, T>, Map<string, T>, Map<string, T>];
    const kept = [...current.values()].flatMap((item) => {
      const [was, is] = [before.get(item.id), after.get(item.id)];
      if (!is) return was ? [] : [item];
      return [was ? both(item, was, is) : is];
    });
    const added = [...after.values()].filter(
      (item) =>
        !current.has(item.id) && JSON.stringify(before.get(item.id)) !== JSON.stringify(item),
    );
    return [...kept, ...added];
  };
  /** Takes over the fields the edit changed. */
  const changed = <T extends object>(item: T, was: T, is: T): T => {
    const out = { ...item };
    for (const key of new Set([...Object.keys(was), ...Object.keys(is)]) as Set<keyof T>)
      if (JSON.stringify(was[key]) !== JSON.stringify(is[key])) out[key] = is[key];
    return out;
  };
  const junctions = merge<NodeJunction>("junctions", changed);
  let annotations = merge<NodeAnnotation>("annotations", (item, was, is) => {
    const members = [
      ...(item.members ?? []).filter((m) => is.members?.includes(m) || !was.members?.includes(m)),
      ...(is.members ?? []).filter((m) => !was.members?.includes(m) && !item.members?.includes(m)),
    ];
    return { ...changed(item, was, is), ...(item.members || is.members ? { members } : {}) };
  });

  const arrived = Object.keys(now.positions).filter(
    (id) => !base.positions[id] && !edit.positions?.[id],
  );
  for (const id of arrived) delete positions[id];
  const homes = annotations;
  const fit = (list: readonly NodeAnnotation[]) =>
    fitFrames(list, framePoints(positions, list, junctions));
  annotations = fit(without(annotations, arrived));

  for (const id of arrived) {
    const old = now.positions[id]!;
    const home = frameOf(homes, id)?.id;
    const [was, is] = [base, next].map((g) => g.annotations.find((a) => a.id === home));
    const moved = was && is && was.width === is.width && was.height === is.height;
    const at = moved ? { x: old.x + is.x - was.x, y: old.y + is.y - was.y } : old;
    const frame = annotations.find((a) => a.id === home);
    const graph = { positions: { ...positions }, annotations, junctions };
    // Where the edit put something on it, the edit wins and only the new session makes room.
    const crowded = !joined(graph, id, at, frame) && fitted(now, id);
    const spot = crowded
      ? frame
        ? spotIn(graph, id, frame, at)?.at
        : freeSpot(graph, at)
      : undefined;
    positions[id] = spot ?? at;
    annotations = fit(
      annotations.map((a) => (a === frame ? { ...a, members: [...(a.members ?? []), id] } : a)),
    );
  }
  return { positions, annotations, junctions };
}
