import { execFile } from "node:child_process";
import { homedir, tmpdir } from "node:os";

import type { Goal, GoalJudge, GoalProgress, GoalRound, GoalTask } from "./GoalStore.ts";

/**
 * Notices work that stopped getting better. Sessions report measured rounds, code keeps the best,
 * and a fresh reader sees only the numbers. It can be wrong (it flagged 2 of 10 good runs), so it
 * only asks: nothing here stops a task.
 */

/** For tasks that nobody gave a time limit. */
const DEFAULT_HOURS = 4;
const FLAT_ROUNDS = 2;
const HOUR_MS = 3_600_000;

type Judged = Pick<GoalTask, "judge" | "progress">;

/** The first number in a line such as "under 28 a day" or "1,500 ms". */
export function numberIn(line: string | undefined): number | null {
  const match = /-?(?:([1-9]\d{0,2}(?:,\d{3})+(?!\d)(?:\.\d+)?)|\d+(?:[.,]\d+)?)/.exec(line ?? "");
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
  progress.rounds.flatMap((r) => (r.value === null ? [] : [{ ...r, value: r.value }]));

/** The best measured round, and how many came after it without beating it. */
export function bestOf({ judge, progress }: Judged) {
  const rounds = measured(progress);
  const better = lowerIsBetter(judge) ? (a: number, b: number) => a < b : (a: number, b: number) => a > b;
  let best = 0;
  for (const [i, round] of rounds.entries()) if (better(round.value, rounds[best]!.value)) best = i;
  return rounds.length === 0
    ? null
    : { value: rounds[best]!.value, number: best + 1, rounds: rounds.length, since: rounds.length - 1 - best };
}

/** Whether a value reaches a target or minimum, or null when that names no number. */
export function reaches(judge: GoalJudge, value: number, line: string | undefined): boolean | null {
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
    const [target, minimum] = [judge.target, judge.minimum].map((line) => reaches(judge, final, line));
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
export function nextStep(task: GoalTask): "read" | "ask" | "over" | null {
  const { judge, progress } = task;
  if (task.kind === "check") return null;
  if (judge?.hours && progress.worked >= limitOf(task) && !progress.over) return "over";
  const best = bestOf(task);
  // One flat stretch is read once, and again only after two more rounds without a gain.
  if (best && !progress.due && best.since >= FLAT_ROUNDS && best.rounds - progress.read >= FLAT_ROUNDS)
    return "read";
  if (!halfway(task) || progress.half) return null;
  if (progress.rounds.some((r) => !r.plan)) return progress.due ? null : "read";
  return progress.asked ? null : "ask";
}

/** Another round of the task counts its time from zero, but keeps the numbers. */
export const renewed = (progress: GoalProgress): GoalProgress => ({
  ...progress,
  worked: 0,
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
  `- ${clock(round.at)} ${round.plan ? "New plan" : (round.value ?? "no number")}: ${short(round.text, 300)}`;

/** All that the reader gets. */
export function sheet(goal: Pick<Goal, "result">, task: GoalTask, now: number): string {
  const hours = (task.progress.worked / HOUR_MS).toFixed(1);
  return [
    `State at ${clock(now)}, ${hours} hours of work into a task: “${task.title}”, part of: “${goal.result}”`,
    ...(task.judge ? [`Judged on: ${judgeLine(task.judge)}`] : []),
    `Rounds so far:\n${task.progress.rounds.map(roundLine).join("\n")}`,
    QUESTION,
  ].join("\n\n");
}

export type Verdict = "continue" | "change" | "stop";
export function verdictOf(answer: string): Verdict | null {
  const found = [...answer.matchAll(/VERDICT:\s*(CONTINUE|CHANGE|STOP)/g)].at(-1);
  return found ? (found[1]!.toLowerCase() as Verdict) : null;
}
export const withoutVerdict = (answer: string) =>
  answer.replace(/\**VERDICT:\s*(CONTINUE|CHANGE|STOP)\**/g, "").trim();

/** Tested on 19 past runs (~/Assistant/research/improvement/dead-ends), so change it only with a new test. */
const QUESTION = `You did not do this work; you are reading it fresh. At most 120 words: (a) has the thing the owner asked for itself improved? Quote the numbers that show it. (b) pick one:
- CONTINUE: it is still improving, or the remaining steps are finishing and checking. Advice about order, an extra check or a missing measurement goes here as one line, "First: ...".
- CHANGE: the numbers for the thing asked have been flat or worse for two rounds or more, or the plan cannot reach what was asked. Name the numbers and the new approach.
- STOP: it is good enough already, or no approach left is worth the time.
Last line exactly one of: VERDICT: CONTINUE / VERDICT: CHANGE / VERDICT: STOP`;
const ROLE =
  "You are an experienced lead checking work in progress. Answer from the material given. Plain text.";

/** Asks a fresh Opus 5.6 without tools, instructions or a saved session. */
export const readSheet = (text: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "claude",
      [
        ...["-p", "--model", "claude-opus-5-6", "--effort", "low", "--setting-sources", ""],
        ...["--strict-mcp-config", "--tools", "", "--no-session-persistence"],
        ...["--system-prompt", ROLE],
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, PATH: `${homedir()}/.local/bin:${process.env.PATH ?? ""}` },
        timeout: 280_000,
        maxBuffer: 1_000_000,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);
  });
