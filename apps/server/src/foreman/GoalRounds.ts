import type { GoalJudge, GoalProgress, GoalRound, GoalTask } from "./GoalStore.ts";

/**
 * Notices work that stopped getting better. Sessions report measured rounds, code keeps the best,
 * and say when the independent reviewer (`GoalReview.ts`) should look. Nothing here stops a task.
 */

/** For tasks that nobody gave a time limit. */
const DEFAULT_HOURS = 4;
const FLAT_ROUNDS = 2;
const HOUR_MS = 3_600_000;

type Judged = Pick<GoalTask, "judge" | "progress">;

/** Such as 6d635f4, whose first digit is no number to reach. */
const COMMIT = /\b(?=\d*[a-f])[\da-f]{7,40}\b/g;

/** The first number in a line such as "under 28 a day" or "1,500 ms". */
export function numberIn(line: string | undefined): number | null {
  const match = /-?(?:([1-9]\d{0,2}(?:,\d{3})+(?!\d)(?:\.\d+)?)|\d+(?:[.,]\d+)?)/.exec(
    (line ?? "").replace(COMMIT, ""),
  );
  if (!match) return null;
  return Number(match[1] ? match[0].replaceAll(",", "") : match[0].replace(",", "."));
}

const NO_MORE = /\b(no more than|not (over|above))\b/i;
const AT_LEAST = /\b(at least|over|above|no less than|no fewer than|not (under|below))\b|[>≥]/i;
const AT_MOST = /\b(at most|under|below|less than|fewer than|within)\b|[<≤]/i;

/** Said outright, or read from the words of the target and minimum, or from where they lie. */
export function lowerIsBetter(judge: GoalJudge | null): boolean {
  if (judge?.lower !== undefined) return judge.lower;
  for (const line of [judge?.target, judge?.minimum]) {
    // "No less than" holds "less than", and "not over" holds "over".
    if (NO_MORE.test(line ?? "")) return true;
    if (AT_LEAST.test(line ?? "")) return false;
    if (AT_MOST.test(line ?? "")) return true;
  }
  const target = numberIn(judge?.target);
  const from = numberIn(judge?.now) ?? numberIn(judge?.minimum);
  return from !== null && target !== null && target < from;
}

const measured = (progress: GoalProgress) =>
  progress.rounds
    .slice(progress.scoreFrom ?? 0)
    .flatMap((r) => (r.value === null ? [] : [{ ...r, value: r.value }]));

/** The best measured round, and how many came after it without beating it. */
export function bestOf({ judge, progress }: Judged) {
  const rounds = measured(progress);
  const better = lowerIsBetter(judge)
    ? (a: number, b: number) => a < b
    : (a: number, b: number) => a > b;
  let best = 0;
  for (const [i, round] of rounds.entries()) if (better(round.value, rounds[best]!.value)) best = i;
  return rounds.length === 0
    ? null
    : {
        value: rounds[best]!.value,
        number: best + 1,
        rounds: rounds.length,
        since: rounds.length - 1 - best,
      };
}

/** Whether a value reaches a target or minimum, or null when that names no number. */
export function reaches(judge: GoalJudge, value: number, line: string | undefined): boolean | null {
  // Resolution, version numbers, time budgets and example counts in prose are not thresholds.
  if (
    !line ||
    !/^(?:[<>≤≥=]?\s*-?\d|(?:at least|at most|no (?:less|more) than|under|over|below|above|within|less than|greater than)\s+-?\d)/i.test(
      line.trim(),
    ) ||
    /^\s*\d+(?:k\b|[x×]\d|\.\d+\.\d+)/i.test(line)
  )
    return null;
  const wanted = numberIn(line);
  if (wanted === null) return null;
  return lowerIsBetter(judge) ? value <= wanted : value >= wanted;
}

export function judgeLine(judge: GoalJudge): string {
  return [
    `${judge.measure}${lowerIsBetter(judge) ? " (lower is better)" : ""}`,
    ...(judge.reference ? [`reference ${judge.reference}`] : []),
    ...(judge.now ? [`customers have now: ${judge.now}`] : []),
    ...(judge.target ? [`target: ${judge.target}`] : []),
    ...(judge.minimum ? [`minimum: ${judge.minimum}`] : []),
    ...(judge.hours ? [`time limit: ${judge.hours} h of work`] : []),
    ...(judge.fallback ? [`if it misses the minimum: ${judge.fallback}`] : []),
  ].join("; ");
}

/** Where a task stands, in a few words for the board. */
export function standing(task: Judged): string | null {
  const best = bestOf(task);
  const final = task.progress.final;
  const { judge } = task;
  if (final !== null && judge) {
    const [target, minimum] = [judge.target, judge.minimum].map((line) =>
      reaches(judge, final, line),
    );
    const result =
      target === true
        ? "target reached"
        : minimum === false
          ? "below the minimum"
          : minimum === true
            ? "minimum reached, target missed"
            : target === false
              ? "target missed"
              : null;
    return `${final}${result ? `, ${result}` : ""}`;
  }
  return best && `best ${best.value} after ${best.rounds} round${best.rounds > 1 ? "s" : ""}`;
}

const limitOf = ({ judge }: Judged) => (judge?.hours ?? DEFAULT_HOURS) * HOUR_MS;
export const halfway = (task: Judged) => task.progress.worked >= limitOf(task) / 2;

/** What code should do about a task's progress now. */
export function nextStep(task: GoalTask, _now?: number): "read" | "ask" | "over" | null {
  const { judge, progress } = task;
  if (task.kind === "check") return null;
  if (judge?.hours && progress.worked >= limitOf(task) && !progress.over) return "over";
  const best = bestOf(task);
  // Elapsed time and reworded notes are not new evidence. New measurements,
  // builds and proof files can reopen a review. The hard deadline always wins.
  if (progress.reviewAt) {
    const scored = measured(progress);
    const read = scored.slice(0, progress.read);
    const previous = read.at(-1);
    const at = progress.reviewAt;
    const rounds = progress.rounds.slice(progress.scoreFrom ?? 0).filter((r) => !r.plan);
    const files = new Set(rounds.filter((r) => r.at <= at).flatMap((r) => r.files));
    const newProof = rounds.some((r) => r.at > at && r.files.some((file) => !files.has(file)));
    const changed = scored
      .slice(progress.read)
      .some((r) => r.value !== previous?.value || r.build !== previous?.build);
    if (!newProof && !changed) return null;
  }
  // One flat stretch is read once, and again only after two more rounds without a gain.
  if (
    best &&
    !progress.due &&
    best.since >= FLAT_ROUNDS &&
    best.rounds - progress.read >= FLAT_ROUNDS
  )
    return "read";
  if (!halfway(task) || progress.half) return null;
  if (progress.rounds.some((r) => !r.plan)) return progress.due ? null : "read";
  return progress.asked ? null : "ask";
}

/** Another round of the task counts its time from zero, but keeps the numbers. */
export const renewed = (progress: GoalProgress): GoalProgress => ({
  ...progress,
  worked: 0,
  batch: null,
  reviewAt: 0,
  read: measured(progress).length,
  half: false,
  asked: false,
  over: false,
  due: false,
  final: null,
});

const clock = (at: number) =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const short = (line: string, length: number) =>
  line.length > length ? `${line.slice(0, length).trimEnd()}…` : line;

const roundLine = (round: GoalRound) =>
  `- ${clock(round.at)} ${round.plan ? "New plan" : round.diagnostic !== undefined ? `${round.reason} ${round.diagnostic}` : (round.value ?? "no number")}: ${short(round.text, 300)}`;

/** A task's numbers, for the reviewer. */
export function roundsText(task: Judged): string {
  const hours = (task.progress.worked / HOUR_MS).toFixed(1);
  return [
    `${hours} hours of work so far.`,
    ...(task.judge ? [`Judged on: ${judgeLine(task.judge)}`] : []),
    `Rounds so far:\n${task.progress.rounds.map(roundLine).join("\n")}`,
  ].join("\n\n");
}
