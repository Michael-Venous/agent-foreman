import type { Goal } from "./goalsStore";
import { blocks, goalsBefore, goalStatus, openNeeds, ORDER, type GoalTone } from "./goalStatus";
import { holders, homeFrame, type NodeAnnotation } from "@t3tools/shared/nodeFrames";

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
  /** Those that hold work up. */
  readonly blockers: number;
}

export interface GoalTree {
  readonly folders: readonly GoalFolder[];
  /** Goals whose sessions are in no frame. */
  readonly loose: readonly Goal[];
}

export const frameName = (frame: NodeAnnotation) => frame.text.trim() || "Untitled frame";

/** The frame most of a goal's work is in. Finished work counts, so a goal stays where it is. */
export const goalFrame = (
  goal: Goal,
  nodeOf: (threadId: string) => string,
  holder: (member: string) => string | null,
) => homeFrame(goal.tasks, nodeOf, holder);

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
            mine.reduce((sum, g) => sum + openNeeds(g).length, 0),
          ),
          blockers: folders.reduce(
            (sum, f) => sum + f.blockers,
            mine.reduce((sum, g) => sum + openNeeds(g).filter(blocks).length, 0),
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
