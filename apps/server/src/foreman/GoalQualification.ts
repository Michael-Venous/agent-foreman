import { platformName, ALL, type Evidence } from "./GoalProof.ts";
import type { Deviation } from "./GoalRouting.ts";
import type { Goal, GoalStore, GoalTask } from "./GoalStore.ts";

/**
 * QA whose suite ran to its end and failed. The task is then done, though what it tested isn't: its
 * requirements stay unmet and nothing is published until a later run passes. Only the manager
 * marks a task as a qualification, and nothing here allows a change to what was agreed.
 */

/** One failed requirement, on the platform it failed on. */
export interface FailedPart {
  readonly item: string;
  readonly platform: string | null;
}

export const QUALIFICATION =
  'This is a qualification: run the whole planned suite and report what it shows. If it finished and something failed, that is a result, not unfinished work. Report "done" with releaseBlocked: true, each failed requirement in evidence as met: false with its id and proof, each missed part in deviations with kind "unmet", and the blockers in leftovers. The release stays blocked until a later run passes. If the suite didn\'t finish, or you want something agreed made another way, ask with "question" instead.';

const itemOf = (entry: Evidence) => String(entry.item).trim();

const parts = (goal: Goal, evidence: readonly Evidence[] | undefined, met: boolean) =>
  (evidence ?? []).flatMap((entry): FailedPart[] => {
    const target = goal.doneWhen.find((c) => c.id === itemOf(entry));
    if (!target || entry.met !== met) return [];
    return [{ item: target.id, platform: platformName(target, entry.platform) }];
  });

/** Refuses a report that isn't a finished qualification. Runs before anything is saved. */
export function checkReleaseBlocked(
  goal: Goal,
  task: GoalTask,
  report: {
    readonly state: string;
    readonly evidence?: readonly Evidence[] | undefined;
    readonly leftovers?: readonly string[] | undefined;
    readonly deviations?: readonly Deviation[] | undefined;
  },
): void {
  const refuse = (why: string) => {
    throw new Error(`Nothing was saved. ${why}`);
  };
  if (report.state !== "done") refuse('releaseBlocked only goes with "done".');
  if (!task.progress.qualification)
    refuse(
      'releaseBlocked is for a task that the manager marked as a qualification. Leave it out, or ask with "question" and ask: "manager".',
    );
  const failed = (report.evidence ?? []).filter((e) => e.met === false);
  if (parts(goal, failed, false).length === 0)
    refuse(
      "Say which requirement failed: evidence with its id as item, met: false and proof. If none did, leave releaseBlocked out.",
    );
  if (failed.some((e) => !e.proof?.trim()))
    refuse("Each failed requirement needs proof: the log or result that shows the finished run.");
  if (!report.leftovers?.some((text) => text.trim()))
    refuse("Name what has to be fixed before the release in leftovers, so that it is tracked.");
  if (report.deviations?.some((d) => d.part.trim() && d.kind !== "unmet"))
    refuse(
      'releaseBlocked settles no change to what was agreed. Give each missed part kind "unmet", and ask about anything made another way with "question" and `parts`.',
    );
}

/** Keeps what failed now, and lets go of what a qualification of this goal showed to pass. */
export function noteQualification(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  evidence: readonly Evidence[] | undefined,
  blocked: boolean,
): readonly string[] {
  const failed = blocked ? parts(goal, evidence, false) : [];
  const passed = parts(goal, evidence, true);
  const isOver = (old: FailedPart) =>
    passed.some(
      (p) => p.item === old.item && (p.platform === old.platform || p.platform === ALL),
    ) || failed.some((f) => f.item === old.item && f.platform === old.platform);
  for (const { id, progress } of store.listTasks(goal.id)) {
    const before = progress.blocked ?? [];
    const kept = before.filter((old) => !isOver(old));
    const next = id === task.id ? [...kept, ...failed] : kept;
    if (next.length > 0 || before.length > 0) store.setProgress(id, { blocked: next });
  }
  return [...new Set(failed.map((f) => f.item))];
}

/** The requirements that a qualification of this goal found failing, as long as they are unmet. */
export const failedParts = (store: GoalStore, goalId: string): readonly string[] => {
  const unmet = new Set(
    (store.getGoal(goalId)?.doneWhen ?? []).filter((c) => !c.met).map((c) => c.id),
  );
  const found = store
    .listTasks(goalId)
    .filter((t) => t.status !== "cancelled")
    .flatMap((t) => t.progress.blocked ?? []);
  return [...new Set(found.map((f) => f.item))].filter((id) => unmet.has(id));
};
