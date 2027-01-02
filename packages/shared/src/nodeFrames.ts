/** The node graph's frames, for the page and for the server that places new sessions. */
export type NodeAnnotationColor = "slate" | "blue" | "violet" | "green" | "amber";

export interface NodeJunction {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly owner: string | null;
  readonly label?: string | undefined;
  readonly rotation?: 0 | 90 | 180 | 270 | undefined;
  readonly targets?: readonly string[] | undefined;
}

export interface NodeAnnotation {
  readonly id: string;
  readonly kind: "frame" | "text";
  readonly text: string;
  readonly color: NodeAnnotationColor;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly members?: readonly string[] | undefined;
}

export const DEFAULT_NODE_GRID_SIZE = 20;
/** Whole default grid cells (10x4 = 200x80), so cards and centered ports align exactly on grid lines. */
export const NODE_SIZE = {
  width: DEFAULT_NODE_GRID_SIZE * 10,
  height: DEFAULT_NODE_GRID_SIZE * 4,
} as const;
/** Cards are drawn this much inside their cells, so lines show between packed ones. */
export const NODE_INSET = 4;
/** Visual margin between a frame border and its members (left, right, bottom). */
export const FRAME_PADDING = 8;
/** Visual header space above members for the frame title bar and goal chips. */
export const FRAME_TOP_PADDING = 28;

export interface GraphPoint {
  readonly x: number;
  readonly y: number;
}

export type FramePoint = GraphPoint & {
  readonly width?: number;
  readonly height?: number;
};

export interface NodeVisualState {
  readonly positions: Readonly<Record<string, GraphPoint>>;
  readonly annotations: readonly NodeAnnotation[];
  readonly junctions: readonly NodeJunction[];
}

export function framePoints(
  positions: Readonly<Record<string, FramePoint>>,
  annotations: readonly NodeAnnotation[],
  junctions: readonly NodeJunction[],
): Record<string, FramePoint> {
  return {
    ...positions,
    ...Object.fromEntries(
      annotations.map((a) => [
        `${a.kind}:${a.id}`,
        { x: a.x, y: a.y, width: a.width, height: a.height },
      ]),
    ),
    ...Object.fromEntries(
      junctions.map((j) => [`junction:${j.id}`, { x: j.x - 8, y: j.y - 8, width: 16, height: 16 }]),
    ),
  };
}

/** Tight bounds around members with uniform visual padding around cards and nested frames. */
export function fitNodeFrame(
  frame: NodeAnnotation,
  positions: Readonly<Record<string, FramePoint>>,
): NodeAnnotation {
  const members = (frame.members ?? []).flatMap((id) =>
    positions[id] ? [{ id, point: positions[id]! }] : [],
  );
  if (frame.kind !== "frame" || !members.length) return frame;
  const visualBoxes = members.map(({ id, point }) => {
    const isCard =
      !id.startsWith("frame:") && !id.startsWith("text:") && !id.startsWith("junction:");
    const inset = isCard ? NODE_INSET : 0;
    const width = (point.width ?? NODE_SIZE.width) - inset * 2;
    const height = (point.height ?? NODE_SIZE.height) - inset * 2;
    // Card tops and junction centers share the same input-port alignment line.
    const alignTop = id.startsWith("junction:") ? point.y + 8 + NODE_INSET : point.y + inset;
    return {
      x: point.x + inset,
      y: point.y + inset,
      right: point.x + inset + width,
      bottom: point.y + inset + height,
      alignTop,
    };
  });
  const top = Math.min(...visualBoxes.map((b) => b.alignTop));
  const x = Math.min(...visualBoxes.map((b) => b.x)) - FRAME_PADDING;
  const y = top - FRAME_TOP_PADDING;
  const width = Math.max(180, Math.max(...visualBoxes.map((b) => b.right)) + FRAME_PADDING - x);
  const height = Math.max(100, Math.max(...visualBoxes.map((b) => b.bottom)) + FRAME_PADDING - y);
  if (width > 8000 || height > 8000) {
    throw new Error("Frame contents are too far apart. Keep them within 8000 canvas units.");
  }
  return { ...frame, x, y, width, height };
}

/** Descendants are visual members only; cycle-safe even for a stale response. */
export function frameMemberIds(
  frame: NodeAnnotation,
  annotations: readonly NodeAnnotation[],
): string[] {
  const members = new Set<string>();
  const seen = new Set([frame.id]);
  const visit = (value: NodeAnnotation) => {
    for (const member of value.members ?? []) {
      members.add(member);
      if (member.startsWith("frame:")) {
        const id = member.slice(6);
        const child = annotations.find((a) => a.id === id);
        if (seen.has(id)) throw new Error("Frames cannot form a cycle");
        if (child) {
          seen.add(id);
          visit(child);
        }
      }
    }
  };
  visit(frame);
  return [...members];
}

/** Fit inner groups first, then propagate their changed bounds up the tree. */
export function fitFrames(
  annotations: readonly NodeAnnotation[],
  positions: Readonly<Record<string, FramePoint>>,
): NodeAnnotation[] {
  const points = framePoints(positions, annotations, []);
  const fitted = new Map<string, NodeAnnotation>();
  const visiting = new Set<string>();
  const fit = (a: NodeAnnotation): NodeAnnotation => {
    if (fitted.has(a.id)) return fitted.get(a.id)!;
    if (visiting.has(a.id)) throw new Error("Frames cannot form a cycle");
    visiting.add(a.id);
    for (const member of a.members ?? []) {
      if (member.startsWith("frame:")) {
        const child = annotations.find((b) => b.id === member.slice(6));
        if (child) fit(child);
      }
    }
    const value = fitNodeFrame(a, points);
    fitted.set(a.id, value);
    visiting.delete(a.id);
    points[`${a.kind}:${a.id}`] = value;
    return value;
  };
  return annotations.map(fit);
}

function targetFrame(
  annotations: readonly NodeAnnotation[],
  id: string,
  positions: Readonly<Record<string, FramePoint>>,
  detach = false,
  sticky = true,
  dropPoint?: GraphPoint,
): NodeAnnotation | undefined {
  const p = positions[id];
  const current = annotations.find((a) => a.kind === "frame" && a.members?.includes(id));
  if (detach || !p) return undefined;
  const own = id.startsWith("frame:") ? annotations.find((a) => a.id === id.slice(6)) : undefined;
  const excluded = new Set(own ? [id, ...frameMemberIds(own, annotations)] : []);
  const overlapsFrame = (a: NodeAnnotation) => {
    const width = p.width ?? NODE_SIZE.width;
    const height = p.height ?? NODE_SIZE.height;
    const ox = Math.max(0, Math.min(p.x + width, a.x + a.width) - Math.max(p.x, a.x));
    const oy = Math.max(0, Math.min(p.y + height, a.y + a.height) - Math.max(p.y, a.y));
    return ox * oy >= width * height * 0.25;
  };
  return (
    annotations
      .filter(
        (a) =>
          a.kind === "frame" &&
          !excluded.has(`frame:${a.id}`) &&
          (own
            ? dropPoint
              ? dropPoint.x >= a.x &&
                dropPoint.x <= a.x + a.width &&
                dropPoint.y >= a.y &&
                dropPoint.y <= a.y + a.height
              : p.x >= a.x &&
                p.y >= a.y &&
                p.x + (p.width ?? 0) <= a.x + a.width &&
                p.y + (p.height ?? 0) <= a.y + a.height
            : overlapsFrame(a)),
      )
      .sort((a, b) => a.width * a.height - b.width * b.height)[0] ?? (sticky ? current : undefined)
  );
}

/** Existing membership is sticky; explicit Remove from frame releases it. */
export function placeInFrame(
  annotations: readonly NodeAnnotation[],
  id: string,
  positions: Readonly<Record<string, FramePoint>>,
  detach = false,
  dropPoint?: GraphPoint,
): NodeAnnotation[] {
  const target = targetFrame(annotations, id, positions, detach, true, dropPoint);
  return fitFrames(
    annotations.map((a) => {
      if (a.kind !== "frame") return a;
      const members = (a.members ?? []).filter((member) => member !== id);
      if (a === target) members.push(id);
      return members.length || a.members ? { ...a, members } : a;
    }),
    positions,
  );
}

/** Resolve every drop against the same frame geometry, then fit once. */
export function placeSelectionInFrames(
  annotations: readonly NodeAnnotation[],
  ids: readonly string[],
  positions: Readonly<Record<string, FramePoint>>,
  anchorId?: string,
): NodeAnnotation[] {
  // Dropping a selected object onto a frame expresses intent for the whole
  // selection, even when other selected objects lie outside its tight bounds.
  const target =
    ids.length > 1 && anchorId && ids.includes(anchorId)
      ? targetFrame(annotations, anchorId, positions, false, false)
      : undefined;
  const descendants = new Set(target ? frameMemberIds(target, annotations) : []);
  const targets = new Map(
    ids.map((id) => [
      id,
      target
        ? descendants.has(id)
          ? annotations.find((a) => a.kind === "frame" && a.members?.includes(id))?.id
          : target.id
        : targetFrame(annotations, id, positions)?.id,
    ]),
  );
  return fitFrames(
    annotations.map((frame) => {
      if (frame.kind !== "frame") return frame;
      const members = (frame.members ?? []).filter(
        (id) => !targets.has(id) || targets.get(id) === frame.id,
      );
      for (const id of [...ids].sort()) {
        if (targets.get(id) === frame.id && !members.includes(id)) members.push(id);
      }
      return members.length || frame.members ? { ...frame, members } : frame;
    }),
    positions,
  );
}

export function translateFrame(
  frame: NodeAnnotation,
  annotations: readonly NodeAnnotation[],
  positions: Readonly<Record<string, FramePoint>>,
  junctions: readonly NodeJunction[],
  delta: GraphPoint,
  dropPoint?: GraphPoint,
): NodeVisualState {
  const members = new Set(frameMemberIds(frame, annotations));
  const moved: Record<string, FramePoint> = Object.fromEntries(
    Object.entries(positions)
      .filter(([id]) => members.has(id))
      .map(([id, p]) => [id, { ...p, x: p.x + delta.x, y: p.y + delta.y }]),
  );
  const changed = annotations.map((a) =>
    a.id === frame.id || members.has(`${a.kind}:${a.id}`)
      ? { ...a, x: a.x + delta.x, y: a.y + delta.y }
      : a,
  );
  const nextJunctions = junctions.map((j) =>
    members.has(`junction:${j.id}`) ? { ...j, x: j.x + delta.x, y: j.y + delta.y } : j,
  );
  const next = fitFrames(changed, { ...positions, ...moved });
  const realPositions: Record<string, GraphPoint> = Object.fromEntries(
    Object.entries(moved)
      .filter(([id]) => !/^(text|junction|frame):/.test(id))
      .map(([id, p]) => [id, { x: p.x, y: p.y }]),
  );
  return {
    positions: realPositions,
    annotations: placeInFrame(
      next,
      `frame:${frame.id}`,
      framePoints({ ...positions, ...moved }, next, nextJunctions),
      false,
      dropPoint,
    ),
    junctions: nextJunctions,
  };
}

/** The frame that directly holds a card (its node id) or another frame ("frame:<id>"). */
export function holders(annotations: readonly NodeAnnotation[]): (member: string) => string | null {
  const held = new Map<string, NodeAnnotation>();
  for (const frame of annotations) {
    if (frame.kind !== "frame") continue;
    for (const member of frame.members ?? []) {
      const other = held.get(member);
      if (!other || frame.width * frame.height < other.width * other.height)
        held.set(member, frame);
    }
  }
  return (member) => held.get(member)?.id ?? null;
}

/** The node that shows a session: its own, or an older one it was linked to. */
export function threadNodes(
  nodes: ReadonlySet<string>,
  legacyMeta: Readonly<Record<string, { readonly threadId: string | null }>>,
  /** Sessions without a card, each with the card that lists it. */
  helpers: Readonly<Record<string, string>> = {},
): (threadId: string) => string {
  const linked = new Map<string, string>();
  for (const [nodeId, { threadId }] of Object.entries(legacyMeta))
    if (threadId && nodes.has(nodeId) && !nodes.has(threadId)) linked.set(threadId, nodeId);
  return (threadId) => linked.get(threadId) ?? helpers[threadId] ?? threadId;
}

/** The frame most of a goal's work is in, by the nodes of its sessions. */
export function homeFrame(
  tasks: readonly {
    readonly kind: "work" | "check";
    readonly status: string;
    readonly threadId: string | null;
  }[],
  nodeOf: (threadId: string) => string,
  holder: (member: string) => string | null,
): string | null {
  const live = tasks.filter((t) => t.status !== "cancelled");
  const work = live.filter((t) => t.kind === "work");
  const counts = new Map<string, number>();
  for (const task of work.length > 0 ? work : live) {
    const frame = task.threadId ? holder(nodeOf(task.threadId)) : null;
    if (frame) counts.set(frame, (counts.get(frame) ?? 0) + 1);
  }
  // A map keeps the order it was filled in, so the first task breaks a tie.
  let home: string | null = null;
  for (const [frame, count] of counts) if (!home || count > counts.get(home)!) home = frame;
  return home;
}
