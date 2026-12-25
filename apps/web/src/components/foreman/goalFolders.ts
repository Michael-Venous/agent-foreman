import type { Goal } from "./goalsStore";
import { goalsBefore, goalStatus, liveTasks, ORDER, ownerNeeds, type GoalTone } from "./goalStatus";
import type { NodeAnnotation } from "@t3tools/shared/nodeFrames";

/**
 * The owner's frames are the folders for goals, nested as deep as the frames are. Nothing is stored:
 * both the panel and the graph read this from the frames and from where the sessions are.
 */
export interface GoalFolder {
  /** The frame. */
  readonly id: string;
  readonly name: string;
  /** Only the ones that hold open goals. */
  readonly folders: readonly GoalFolder[];
  readonly goals: readonly Goal[];
  /** Open goals in it, at any depth. */
  readonly count: number;
  /** The strongest state of anything in it. */
  readonly tone: GoalTone;
  readonly working: number;
  /** What the owner has to check in it, at any depth. */
  readonly needs: number;
}

export interface GoalTree {
  readonly folders: readonly GoalFolder[];
  /** Goals whose sessions are in no frame. */
  readonly loose: readonly Goal[];
}

export const frameName = (frame: NodeAnnotation) => frame.text.trim() || "Untitled frame";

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
): (threadId: string) => string {
  const linked = new Map<string, string>();
  for (const [nodeId, { threadId }] of Object.entries(legacyMeta))
    if (threadId && nodes.has(nodeId) && !nodes.has(threadId)) linked.set(threadId, nodeId);
  return (threadId) => linked.get(threadId) ?? threadId;
}

/** The frame most of a goal's work is in. Finished work counts, so a goal stays where it is. */
export function goalFrame(
  goal: Goal,
  nodeOf: (threadId: string) => string,
  holder: (member: string) => string | null,
): string | null {
  const live = liveTasks(goal);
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

const byState = (a: Goal, b: Goal) =>
  ORDER[goalStatus(a).tone] - ORDER[goalStatus(b).tone] || a.rank - b.rank;

export function goalTree(
  goals: readonly Goal[],
  annotations: readonly NodeAnnotation[],
  nodeOf: (threadId: string) => string,
): GoalTree {
  const holder = holders(annotations);
  const own = new Map<string | null, Goal[]>();
  for (const goal of goals) {
    if (goal.status === "done") continue;
    const home = goalFrame(goal, nodeOf, holder);
    own.set(home, [...(own.get(home) ?? []), goal]);
  }
  const frames = annotations
    .filter((a) => a.kind === "frame")
    .toSorted((a, b) => a.y - b.y || a.x - b.x);
  const seen = new Set<string>();
  const inside = (parent: string | null): GoalFolder[] =>
    frames.flatMap((frame) => {
      if (seen.has(frame.id) || holder(`frame:${frame.id}`) !== parent) return [];
      seen.add(frame.id);
      const folders = inside(frame.id);
      const mine = (own.get(frame.id) ?? []).toSorted(byState);
      const count = folders.reduce((sum, f) => sum + f.count, mine.length);
      if (count === 0) return [];
      const tones = [...folders.map((f) => f.tone), ...mine.map((g) => goalStatus(g).tone)];
      return [
        {
          id: frame.id,
          name: frameName(frame),
          folders,
          goals: mine,
          count,
          tone: tones.reduce((a, b) => (ORDER[b] < ORDER[a] ? b : a)),
          working: folders.reduce(
            (sum, f) => sum + f.working,
            mine.filter((g) => goalStatus(g).tone === "working").length,
          ),
          needs: folders.reduce(
            (sum, f) => sum + f.needs,
            mine.reduce((sum, g) => sum + ownerNeeds(g).length, 0),
          ),
        },
      ];
    });
  const folders = inside(null);
  // Frames that hold each other have no outer one, so their goals show on their own.
  const lost = [...own].flatMap(([id, mine]) => (id === null || !seen.has(id) ? mine : []));
  return { folders, loose: lost.toSorted(byState) };
}

/** "5 goals, 1 working, 2 to check" */
export const folderText = ({ count, working, needs }: GoalFolder) =>
  [
    `${count} ${count === 1 ? "goal" : "goals"}`,
    working > 0 ? `${working} working` : null,
    needs > 0 ? `${needs} to check` : null,
  ]
    .filter(Boolean)
    .join(", ");

/** The folders a goal is in, from the outside in. */
export function folderPath(tree: GoalTree, goalId: string): readonly GoalFolder[] {
  const find = (folders: readonly GoalFolder[]): readonly GoalFolder[] | null => {
    for (const folder of folders) {
      if (folder.goals.some((g) => g.id === goalId)) return [folder];
      const deeper = find(folder.folders);
      if (deeper) return [folder, ...deeper];
    }
    return null;
  };
  return find(tree.folders) ?? [];
}

/** What a goal waits for in other folders, such as "Waits for “Reel” in Terraris". */
export function waitsElsewhere(
  tree: GoalTree,
  goal: Goal,
  goals: readonly Goal[],
): ReadonlyArray<{ readonly goal: Goal; readonly text: string }> {
  const home = folderPath(tree, goal.id).at(-1);
  return goalsBefore(goal, goals).flatMap((before) => {
    const other = folderPath(tree, before.id).at(-1);
    return other?.id === home?.id
      ? []
      : [
          {
            goal: before,
            text: `Waits for “${before.title}”${other ? ` in ${other.name}` : ""}`,
          },
        ];
  });
}
