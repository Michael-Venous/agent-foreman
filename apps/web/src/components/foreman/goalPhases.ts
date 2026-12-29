import type { Goal, GoalTask } from "./goalsStore";
import { liveTasks, ORDER, taskTone, type GoalTone } from "./goalStatus";

/** Tasks of one goal under one heading. It only sorts what is shown; nothing waits for a phase. */
export interface GoalPhase {
  readonly name: string;
  readonly tasks: readonly GoalTask[];
  readonly done: number;
  /** The strongest state of any of them. */
  readonly tone: GoalTone;
}

const DEVELOPMENT = "Development and fixes";
const PLATFORMS = "Platform verification";
const HOSTS = "Host integrations";
const RELEASE = "Release and store prep";
/** Their order in a goal. Phases with other names follow them. */
const KNOWN = [DEVELOPMENT, PLATFORMS, HOSTS, RELEASE];
const OTHER = "Other tasks";

/** What a release task without a phase is about, by the words of its title. The first match counts. */
const WORDS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    RELEASE,
    /\b(pre-?publish|publish\w*|store|listings?|gumroad|pricing|upload|marketing|release (media|notes|page|prep))\b/i,
  ],
  [HOSTS, /\b(unreal|unity|houdini|touchdesigner|after effects|cinema 4d|nuke|maya|hosts?)\b/i],
  // A fix that names the device it was found on is still a fix.
  [DEVELOPMENT, /\b(fix(es)?|repair|isolate|settle|reduce|reconcile|close .*gaps)\b/i],
  [
    PLATFORMS,
    /\b(windows|linux|mac(os)?|apple silicon|m\d|arc|rtx|rx|vulkan|release suite|qualif\w+|package|validation)\b/i,
  ],
];
const isRelease = (goal: Goal) => /\b(ship|release|launch)\b/i.test(goal.title);

function phaseOf(goal: Goal, task: GoalTask): string {
  const given = task.phase?.trim();
  if (given) return KNOWN.find((name) => name.toLowerCase() === given.toLowerCase()) ?? given;
  if (!isRelease(goal)) return OTHER;
  return WORDS.find(([, words]) => words.test(task.title))?.[0] ?? DEVELOPMENT;
}

/** A goal's tasks by phase, or null when there is nothing to tell apart. */
export function goalPhases(goal: Goal): readonly GoalPhase[] | null {
  const groups = new Map<string, GoalTask[]>();
  for (const task of liveTasks(goal)) {
    const name = phaseOf(goal, task);
    groups.set(name, [...(groups.get(name) ?? []), task]);
  }
  if (groups.size < 2) return null;
  const place = (name: string) =>
    name === OTHER ? KNOWN.length + 1 : KNOWN.includes(name) ? KNOWN.indexOf(name) : KNOWN.length;
  return [...groups]
    .map(([name, tasks]) => ({
      name,
      tasks,
      done: tasks.filter((t) => t.status === "done").length,
      tone: tasks.map((t) => taskTone(goal, t)).reduce((a, b) => (ORDER[b] < ORDER[a] ? b : a)),
    }))
    .toSorted((a, b) => place(a.name) - place(b.name));
}
