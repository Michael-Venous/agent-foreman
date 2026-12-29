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
  /** One of the requirement's platforms, or "all" for the comparison across them. */
  readonly platform?: string | undefined;
}

export const ALL = "all";

/** The platform as the requirement writes it, or null when it has none by that name. */
export function platformName(
  criterion: GoalCriterion | undefined,
  value: string | undefined,
): string | null {
  const plain = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();
  if (value === undefined || !criterion?.platforms) return null;
  return [...criterion.platforms, ALL].find((name) => plain(name) === plain(value)) ?? null;
}

const cut = (value: string, length: number) =>
  value.length > length ? `${value.slice(0, length).trimEnd()}…` : value;

/** The list as sessions and checkers read it. */
export const requirementLines = (goal: Goal) =>
  goal.doneWhen.map(
    (c) =>
      `- ${c.id}: ${c.text}${c.platforms ? `\n  Judged on each platform: ${c.platforms.join(", ")}` : ""}`,
  );

const quoted = (criteria: readonly GoalCriterion[]) =>
  criteria.map((c) => `${c.id} “${cut(c.text, 90)}”`).join("; ");

/** Only a check decides, or the work itself where the goal has no check. */
export const decides = (goal: Goal, task: GoalTask) => task.kind === "check" || !goal.check;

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
      `Nothing was saved. No requirement is called ${lost.map((e) => e.item).join(", ")}. Use the ids of this goal, or leave item out for proof of a point only your own part has: ${quoted(goal.doneWhen) || "it has none"}`,
    );
  if (entries.some((e) => e.met && !e.proof?.trim()))
    throw new Error(
      "Nothing was saved. Met needs `proof`: the build, test or clip that shows it. Without one, say met: false and what is missing.",
    );
  if (state !== "pass") return;
  const judged = new Set(
    entries.flatMap((e) => {
      const id = String(e.item).trim();
      const target = goal.doneWhen.find((c) => c.id === id);
      // One platform is no verdict on the whole requirement.
      const partial = target?.platforms && platformName(target, e.platform) !== ALL;
      return e.met === undefined || partial ? [] : [id];
    }),
  );
  const silent = goal.doneWhen.filter((c) => !judged.has(c.id));
  if (silent.length > 0)
    throw new Error(
      `Nothing was saved. A pass needs a verdict on every requirement: evidence with its id as item, and met: true with proof, or met: false with why it can't be shown yet.${silent.some((c) => c.platforms) ? ` Where platforms are named, that verdict has platform: ${ALL}.` : ""} Missing: ${quoted(silent)}`,
    );
}

const targetOf = (goal: Goal, entry: Evidence) =>
  goal.doneWhen.find((c) => c.id === String(entry.item).trim());

/**
 * Only the one who decides can call something met. A failure on a platform counts from anyone, and
 * any failure that a qualification finds.
 */
const verdictOf = (goal: Goal, task: GoalTask, entry: Evidence): boolean | null =>
  decides(goal, task) ||
  (entry.met === false &&
    (task.progress.qualification === true ||
      platformName(targetOf(goal, entry), entry.platform) !== null))
    ? (entry.met ?? null)
    : null;

/** What a repeated report adds to the first one. */
export const unsaved = (
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  evidence: readonly Evidence[] | undefined,
): readonly Evidence[] => {
  const had = store.listProofs(goal.id).filter((p) => p.taskId === task.id);
  return (evidence ?? []).filter(
    (e) =>
      !had.some(
        (p) =>
          p.criterionId === (e.item === undefined ? null : String(e.item).trim()) &&
          p.text === e.text &&
          p.proof === (e.proof?.trim() || null) &&
          p.platform === platformName(targetOf(goal, e), e.platform) &&
          p.met === verdictOf(goal, task, e),
      ),
  );
};

const REWORDED = "reworded:";

/** Remembers for running tasks which requirements changed under them. */
export function noteReworded(store: GoalStore, before: Goal, after: Goal): void {
  const texts = new Map(before.doneWhen.map((c) => [c.id, c.text]));
  const ids = after.doneWhen.flatMap((c) =>
    texts.has(c.id) && !same(texts.get(c.id)!, c.text) ? [c.id] : [],
  );
  if (ids.length === 0) return;
  for (const task of store.listTasks(after.id))
    if (task.status === "working" || task.status === "preparing") {
      const known = store.getMeta(REWORDED + task.id)?.split(" ") ?? [];
      store.setMeta(REWORDED + task.id, [...new Set([...known, ...ids])].join(" ").trim());
    }
}

/** Refuses once when the report may still be about a requirement's old words. */
export function checkWording(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  evidence: readonly Evidence[] | undefined,
): void {
  const changed = store.getMeta(REWORDED + task.id)?.split(" ") ?? [];
  const items = new Set((evidence ?? []).map((e) => String(e.item).trim()));
  const hit = goal.doneWhen.filter((c) => changed.includes(c.id) && items.has(c.id));
  if (hit.length === 0) return;
  store.setMeta(REWORDED + task.id, "");
  throw new Error(
    `Nothing was saved. These requirements were reworded while you worked: ${hit.map((c) => `${c.id} “${c.text}”`).join("; ")}. Check that your proof still fits the new words, then report again.`,
  );
}

/** Adds a report's proof to its task. Nothing that was there is replaced. */
export function recordEvidence(
  store: GoalStore,
  goal: Goal,
  task: GoalTask,
  state: string,
  evidence: readonly Evidence[] | undefined,
  at: number,
): void {
  // What a failed check doesn't confirm is open again, whatever an earlier one said.
  const verdicts = new Map<string, string | null>(
    state === "fail" ? goal.doneWhen.map((c) => [c.id, null]) : [],
  );
  const given = new Set<string>();
  for (const entry of evidence ?? []) {
    const target = targetOf(goal, entry);
    const platform = platformName(target, entry.platform);
    const met = verdictOf(goal, task, entry);
    const proofId = store.addProof({
      goalId: goal.id,
      criterionId: target?.id ?? null,
      taskId: task.id,
      text: entry.text,
      proof: entry.proof?.trim() || null,
      met,
      platform,
      wording: target?.text ?? null,
      at,
    });
    if (!target || met === null) continue;
    // One platform never meets a requirement on several, but its failure does open it again.
    if (target.platforms && platform !== ALL && met) continue;
    // Two entries on one requirement: a single "not met" counts.
    const refused = given.has(target.id) && verdicts.get(target.id) === null;
    given.add(target.id);
    verdicts.set(target.id, met && !refused ? proofId : null);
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
 * What each task last said about each requirement and platform, and always the proof a verdict stands on. Its
 * earlier words stay in the list of all.
 */
export function latestProofs({ doneWhen, proofs }: Proven): readonly GoalProof[] {
  const key = (p: GoalProof) => `${p.taskId} ${p.criterionId} ${p.platform}`;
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

export const proofPlace = ({ platform, met }: GoalProof) =>
  platform ? ` on ${platform}${met === false ? ", not met" : ""}` : "";

export const proofLine = (proof: GoalProof, length = Infinity) =>
  `${cut(proof.text, length)}${proof.proof ? ` (${proof.proof})` : ""}`;

/** A corrected comma or first capital is no new requirement. "<" to ">", "5" to ".5" or "mW" to "MW" is. */
export const same = (a: string, b: string) => {
  const plain = (value: string) => {
    const text = value
      .replace(/(?<!\d)["'“”‘’.,;:](?!\d)/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return text.charAt(0).toLowerCase() + text.slice(1);
  };
  return plain(a) === plain(b);
};

/** One that was taken out comes back with the platforms its proof names. */
const restored = (proofs: readonly GoalProof[], id: string) => {
  const names = proofs.flatMap((p) =>
    p.criterionId === id && p.platform && p.platform !== ALL ? [p.platform] : [],
  );
  return names.length > 0 ? { platforms: [...new Set(names)] } : {};
};

/** "r-1a2b3c: words", also as copied from a list, or the id alone to keep the words. */
const LINE = /^(?:[-*]\s+)?`?(r-[0-9a-f]{6})(?![\w-])`?\s*:?\s*(.*)$/s;

/**
 * The list after an edit. A line that reads the same as a requirement is that requirement. Then an
 * id in front keeps its requirement, also when it was reworded or taken out before.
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
        ...restored(proofs, p.criterionId),
      });
  const named = new Set<string>();
  const parsed = lines
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [, id = null, words = line] = LINE.exec(line) ?? [];
      if (id === null) return { id, text: words };
      const old = before.get(id);
      if (!old) throw new Error(`This goal has no requirement ${id}.`);
      if (named.has(id)) throw new Error(`${id} is in the list twice.`);
      named.add(id);
      return { id, text: words || old.text };
    });
  const taken = new Map<number, GoalCriterion>();
  const free = (c: GoalCriterion) => ![...taken.values()].some((t) => t.id === c.id);
  const match = (find: (line: (typeof parsed)[number]) => GoalCriterion | undefined) =>
    parsed.forEach((line, index) => {
      const found = taken.has(index) ? undefined : find(line);
      if (found && free(found)) taken.set(index, found);
    });
  const known = [...before.values()];
  // Its own words first: in the page's form a line can move to another requirement's box.
  match(({ id, text }) => known.find((c) => c.id === id && c.text === text));
  // An id that was taken out is only named to bring it back.
  match(({ id }) => known.find((c) => c.id === id && !goal.doneWhen.includes(c)));
  match(({ text }) => goal.doneWhen.find((c) => c.text === text && free(c)));
  match(({ id }) => known.find((c) => c.id === id));
  match(({ text }) => known.find((c) => c.text === text && free(c)));
  const doneWhen = parsed.map(({ text }, index) => {
    const old = taken.get(index);
    if (!old) return criterion(text);
    // A verdict was about the words it was given for.
    return same(old.text, text) ? { ...old, text } : { ...old, text, met: false, metBy: null };
  });
  const gone = goal.doneWhen.filter((c) => free(c) && proofs.some((p) => p.criterionId === c.id));
  return {
    doneWhen,
    note:
      gone.length > 0
        ? `No longer in the list, so its proof shows as unmatched: ${quoted(gone)}. If you only reworded it, save that line as "${gone[0]!.id}: new words".`
        : null,
  };
}
