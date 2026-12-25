import {
  criterion,
  type Goal,
  type GoalCriterion,
  type GoalProof,
  type GoalStore,
  type GoalTask,
  type GoalView,
} from "./GoalStore.ts";

/** One entry of a report's `evidence`. */
export interface Evidence {
  /** A requirement's id. Numbers are from before those had one. */
  readonly item?: string | number | undefined;
  readonly text: string;
  readonly proof?: string | undefined;
  readonly met?: boolean | undefined;
}

const cut = (value: string, length: number) =>
  value.length > length ? `${value.slice(0, length).trimEnd()}…` : value;

/** The list as sessions and checkers read it. */
export const requirementLines = (goal: Goal) => goal.doneWhen.map((c) => `- ${c.id}: ${c.text}`);

const named = (criteria: readonly GoalCriterion[]) =>
  criteria.map((c) => `${c.id} “${cut(c.text, 90)}”`).join("; ");

/** Only a check decides, or the work itself where the goal has no check. */
const decides = (goal: Goal, task: GoalTask) => task.kind === "check" || !goal.check;

/**
 * Refuses evidence that could end up under the wrong requirement or call one met without proof.
 * Runs before anything of the report is saved, so its session can simply send it again.
 */
export function checkEvidence(
  goal: Goal,
  state: string,
  evidence: readonly Evidence[] | undefined,
): void {
  const entries = evidence ?? [];
  const known = new Set(goal.doneWhen.map((c) => c.id));
  const lost = entries.filter((e) => e.item !== undefined && !known.has(String(e.item).trim()));
  if (lost.length > 0)
    throw new Error(
      `Nothing was saved. No requirement is called ${lost.map((e) => e.item).join(", ")}. Use the ids of this goal, or leave item out for proof of a point only your own part has: ${named(goal.doneWhen) || "it has none"}`,
    );
  if (entries.some((e) => e.met && !e.proof?.trim()))
    throw new Error(
      "Nothing was saved. Met needs `proof`: the build, test or clip that shows it. Without one, say met: false and what is missing.",
    );
  if (state !== "pass") return;
  const judged = new Set(
    entries.flatMap((e) => (e.met === undefined ? [] : [String(e.item).trim()])),
  );
  const silent = goal.doneWhen.filter((c) => !judged.has(c.id));
  if (silent.length > 0)
    throw new Error(
      `Nothing was saved. A pass needs a verdict on every requirement: evidence with its id as item, and met: true with proof, or met: false with why it can't be shown yet. Missing: ${named(silent)}`,
    );
}

/** Adds a report's proof to its task. Nothing that was there is replaced. */
export function recordEvidence(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  evidence: readonly Evidence[] | undefined,
  at: number,
): void {
  const verdicts = new Map<string, string | null>();
  for (const entry of evidence ?? []) {
    const target = goal.doneWhen.find((c) => c.id === String(entry.item).trim());
    const met = decides(goal, task) ? (entry.met ?? null) : null;
    const proofId = store.addProof({
      goalId: goal.id,
      criterionId: target?.id ?? null,
      taskId: task.id,
      text: entry.text,
      proof: entry.proof?.trim() || null,
      met,
      wording: target?.text ?? null,
      at,
    });
    if (!target || met === null) continue;
    // Two entries on one requirement: a single "not met" counts.
    const before = verdicts.get(target.id);
    verdicts.set(target.id, met && before !== null ? proofId : null);
  }
  if (verdicts.size === 0) return;
  store.updateGoal(goal.id, {
    doneWhen: goal.doneWhen.map((c) => {
      const metBy = verdicts.has(c.id) ? verdicts.get(c.id)! : c.metBy;
      return { ...c, met: metBy !== null, metBy };
    }),
  });
}

type Proven = Pick<GoalView, "doneWhen" | "proofs">;

/**
 * What each task last said about each requirement, and always the proof a verdict stands on. Its
 * earlier words stay in the list of all.
 */
export function latestProofs({ doneWhen, proofs }: Proven): readonly GoalProof[] {
  const key = (p: GoalProof) => `${p.taskId} ${p.criterionId}`;
  const last = new Map(proofs.map((p) => [key(p), p.at]));
  const standing = new Set(doneWhen.map((c) => c.metBy));
  return proofs.filter(
    (p) =>
      p.taskId === null ||
      p.criterionId === null ||
      last.get(key(p)) === p.at ||
      standing.has(p.id),
  );
}

/** Proof of a task's own points, of a requirement since removed, or from before proof had an id. */
export const unmatched = (goal: Proven) =>
  latestProofs(goal).filter((p) => !goal.doneWhen.some((c) => c.id === p.criterionId));

export const proofLine = (proof: GoalProof, length = Infinity) =>
  `${cut(proof.text, length)}${proof.proof ? ` (${proof.proof})` : ""}`;

/** A corrected comma or capital is no new requirement. "<" to ">" or "1.5" to "15" is. */
const same = (a: string, b: string) => {
  const plain = (value: string) =>
    value
      .toLowerCase()
      .replace(/["'“”‘’]|(?<!\d)[.,;:]|[.,;:](?!\d)/g, "")
      .replace(/\s+/g, " ")
      .trim();
  return plain(a) === plain(b);
};

/**
 * The list after an edit. A line that starts with an id keeps that requirement, also when it was
 * reworded or taken out before. A line without one is only the same when it reads the same.
 */
export function editRequirements(
  goal: Pick<Goal, "doneWhen">,
  proofs: readonly GoalProof[],
  lines: readonly string[],
): { readonly doneWhen: readonly GoalCriterion[]; readonly note: string | null } {
  const before = new Map(goal.doneWhen.map((c) => [c.id, c]));
  for (const p of proofs)
    if (p.criterionId && !before.has(p.criterionId))
      before.set(p.criterionId, {
        ...{ id: p.criterionId, text: p.wording ?? "" },
        ...{ met: false, metBy: null },
      });
  const parsed = lines
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [, id = null, text = line] = /^(r-[0-9a-f]{6})(?::\s*|\s+)(.+)$/s.exec(line) ?? [];
      return { id, text };
    });
  const taken = new Set<string>();
  for (const { id } of parsed) {
    if (id === null) continue;
    if (!before.has(id)) throw new Error(`This goal has no requirement ${id}.`);
    if (taken.has(id)) throw new Error(`${id} is in the list twice.`);
    taken.add(id);
  }
  const doneWhen = parsed.map(({ id, text }) => {
    const old = id
      ? before.get(id)!
      : [...before.values()].find((c) => !taken.has(c.id) && c.text === text);
    if (!old) return criterion(text);
    taken.add(old.id);
    // A verdict was about the words it was given for.
    return same(old.text, text) ? { ...old, text } : { ...old, text, met: false, metBy: null };
  });
  const gone = goal.doneWhen.filter(
    (c) => !taken.has(c.id) && proofs.some((p) => p.criterionId === c.id),
  );
  return {
    doneWhen,
    note:
      gone.length > 0
        ? `No longer in the list, so its proof shows as unmatched: ${named(gone)}. If you only reworded it, save that line as "${gone[0]!.id}: new words".`
        : null,
  };
}
