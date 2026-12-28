import { parseDeviationMessage } from "./checkFormat";
import {
  blocks,
  checkType,
  goalNow,
  liveTasks,
  looseEnds,
  ownerNeeds,
  type CheckType,
  type OwnerNeed,
} from "./goalStatus";
import type { Goal, GoalItem, GoalTask } from "./goalsStore";

/** Reports are written for chat, where backticks mark code. */
export const plain = (text: string) => text.replaceAll("`", "");

/** With the title, label and buttons a card stays around 60 words. */
const WORDS = 42;
const QUESTION_WORDS = 28;
const RECOMMENDED_WORDS = 16;
const LEAST_WORDS = 17;
/** A result that ends a goal has no question of its own, so more of it fits. */
const OUTCOME_WORDS = 44;
/** Enough for a result and its problem, whatever else the card has to say. */
const LEAST_OUTCOME_WORDS = 27;
/** A short report is shown whole. Cutting it would hide what its author chose to say. */
const SHORT_REPORT_WORDS = 36;

export const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** Whole sentences, without breaking on versions, decimals or common abbreviations. */
export const sentences = (text: string): readonly string[] =>
  plain(text)
    .split(/\n+|(?<=[.!?]["”’)]?)(?<!\b(?:e\.g|i\.e|vs|approx|incl)\.)\s+(?=["“‘(]?[\p{Lu}\d])/u)
    .map((part) => part.replace(/^\s*[-*•]\s+/, "").trim())
    .filter(Boolean);

/** Ends on a whole word and always shows that something was left out. */
export function shorten(text: string, words: number): string {
  const all = text.split(/\s+/).filter(Boolean);
  if (all.length <= words) return all.join(" ");
  return `${all
    .slice(0, words)
    .join(" ")
    .replace(/[\s,;:.–—-]+$/u, "")}…`;
}

/** Like `shorten`, but ends where a clause does when that keeps at least half of it. */
function shortenClause(text: string, words: number): string {
  const short = shorten(text, words);
  if (wordCount(text) <= words) return short;
  const end = Math.max(...[...short.matchAll(/[,;:–](?=\s)|\s\(/g)].map((m) => m.index), 0);
  const clause = short.slice(0, end);
  return wordCount(clause) >= words / 2 ? `${clause}…` : short;
}

export type CheckLabel = "Done" | "Blocked" | "Decide";

/** Only finished work that reached what was agreed says Done. */
export const CHECK_LABEL: Record<CheckType, CheckLabel> = {
  ready: "Done",
  blocked: "Blocked",
  partial: "Decide",
  decision: "Decide",
  preview: "Decide",
};

export interface CheckSummary {
  readonly label: CheckLabel;
  readonly said: string | null;
  /** What a finished goal leaves open, and which task has it. */
  readonly open: string | null;
  readonly question: string | null;
  /** Questions that are only in the details. */
  readonly moreQuestions: number;
  /** What accepting a whole goal does, and what it doesn't. */
  readonly accepting: string | null;
  /** What the session itself recommended, shortened for the card. */
  readonly recommended: string | null;
  /** The sentence one click may agree to: the only one, and all of it is on the card. */
  readonly recommendation: string | null;
}

const RECOMMENDS =
  /\b(?:I(?:['’]d| would)? (?:strongly )?recommend|as I recommend|my (?:pick|recommendation) is)\b/i;

/** What came out of a goal, in the words of its report. The request itself is never an outcome. */
export function outcomeOf(goal: Goal): string | null {
  const reported =
    (goal.summary?.trim() !== goal.result.trim() ? goal.summary?.trim() : null) ||
    liveTasks(goal)
      .findLast(
        (t) =>
          t.kind === "work" &&
          t.status === "done" &&
          t.summary?.trim() &&
          t.summary.trim() !== goal.result.trim(),
      )
      ?.summary?.trim();
  return reported ? plain(reported) : null;
}

const NO_OUTCOME = "No result was reported.";
const CAVEAT =
  /^(?:but|however|note|caveat)\b|\b(?:blocked|remains?|still|on hold|not (?:approved|cleared|reached|tested|licensed)|nothing is|fail(?:s|ed)?|missed|slower|versus|regression|shortfall|needs?)\b/i;

/** All of a report when it fits. Otherwise how it starts and the first thing that is wrong with it. */
export function digest(text: string, words: number): string {
  const all = sentences(text);
  const [first] = all;
  if (!first) return "";
  if (wordCount(all.join(" ")) <= words) return all.join(" ");
  const caveat = all.slice(1).find((s) => CAVEAT.test(s));
  if (!caveat) return shortenClause(first, words);
  // The problem gets the larger share, and what the other leaves over.
  const lead = shortenClause(first, Math.max(Math.floor(words * 0.4), words - wordCount(caveat)));
  return `${lead} ${shortenClause(caveat, words - wordCount(lead))}`;
}

/** Task IDs in front of a loose end say nothing to the owner. */
export const looseEndText = (item: GoalItem) => plain(item.text).replace(/^t-[a-f0-9]+:\s*/i, "");

/** Where a loose end went. */
export function looseEndPlace(goal: Goal, item: GoalItem, goals: readonly Goal[]): string {
  if (!item.fixId) return "no task has it yet";
  const title = goals.flatMap((g) => g.tasks).find((t) => t.id === item.fixId)?.title;
  if (!title) return "moved to a later task";
  return `${goal.tasks.some((t) => t.id === item.fixId) ? "with" : "moved to"} “${title}”`;
}

function stillOpen(goal: Goal, goals: readonly Goal[], outcome: string): string | null {
  // The report already says where the rest went.
  const told = /\bmoved to\b/i.test(outcome);
  const unmet = goal.doneWhen.filter((line) => !line.met);
  if (unmet.length > 0) {
    const count = `${unmet.length} of ${goal.doneWhen.length} requirements still open`;
    const first = shortenClause(sentences(unmet[0]!.text)[0] ?? "", 10).replace(/\.$/, "");
    if (told) return `${count}.`;
    return unmet.length === 1 ? `Still open: ${first}` : `${count}, first: ${first}`;
  }
  const missed = liveTasks(goal).find((t) =>
    /below the minimum|target missed/i.test(t.standing ?? ""),
  );
  if (missed) return `“${shorten(missed.title, 8)}” missed its target.`;
  const loose = looseEnds(goal);
  if (loose.length === 0 || told) return null;
  const places = [...new Set(loose.map((item) => looseEndPlace(goal, item, goals)))];
  const what = loose.length === 1 ? shorten(looseEndText(loose[0]!), 8) : `${loose.length} items`;
  return `Still open: ${what} (${places.length === 1 ? shorten(places[0]!, 10) : `with ${places.length} tasks`})`;
}

/** A measured number only where the target gives it a scale. Alone it says nothing. */
export function scoreText({ judge, standing }: GoalTask): string | null {
  if (!standing) return null;
  if (judge?.measure && /\d/.test(`${judge.target ?? ""} ${judge.minimum ?? ""}`)) return standing;
  const verdict = /^-?[\d.e+-]+, (.+)$/i.exec(standing)?.[1];
  return verdict ? verdict.charAt(0).toUpperCase() + verdict.slice(1) : null;
}

function goalSummary(need: OwnerNeed, goals: readonly Goal[]): CheckSummary {
  const { goal, kind } = need;
  const type = checkType(need);
  const outcome = outcomeOf(goal) ?? NO_OUTCOME;
  const open = stillOpen(goal, goals, outcome);
  // A finished goal, a handoff and a report that asks something itself need no second question.
  const question =
    kind === "result" ||
    looseEnds(goal).length > 0 ||
    sentences(outcome).some((s) => s.endsWith("?"))
      ? null
      : type === "partial"
        ? "Accept anyway?"
        : "Accept this result?";
  const accepting =
    kind === "result"
      ? "Accept clears this card. It doesn’t approve a release."
      : "Accept closes this goal. It doesn’t approve a release.";
  const used = [open, question, accepting].reduce((sum, part) => sum + wordCount(part ?? ""), 0);
  return {
    label: CHECK_LABEL[type],
    said: digest(
      outcome,
      wordCount(outcome) <= SHORT_REPORT_WORDS
        ? SHORT_REPORT_WORDS
        : Math.max(LEAST_OUTCOME_WORDS, OUTCOME_WORDS - used),
    ),
    open,
    question,
    moreQuestions: 0,
    accepting,
    recommended: null,
    recommendation: null,
  };
}

/** The few words a card shows. All of them come from the report or from the goal's own numbers. */
export function checkSummary(need: OwnerNeed, goals: readonly Goal[] = [need.goal]): CheckSummary {
  const { goal, kind, item, task, text } = need;
  if ((kind === "review" || kind === "result") && !task) return goalSummary(need, goals);
  const label = CHECK_LABEL[checkType(need)];
  const changed = kind === "question" ? parseDeviationMessage(plain(text), item?.parts) : null;
  if (changed) {
    const name = (entry: (typeof changed.items)[number]) =>
      goal.doneWhen.find((line) => line.id === entry.label)?.text ??
      (entry.label && !/^r-[a-f0-9]+$/i.test(entry.label) ? entry.label : entry.detail);
    const [first] = changed.items;
    const said =
      changed.items.length === 1 && first
        ? shorten(first.label ? `${name(first)}: ${first.detail}` : first.detail, 28)
        : `${changed.items.length} agreed parts changed, starting with “${shorten(name(first!), 12)}”.`;
    return {
      label,
      said,
      open: null,
      question: changed.footer ?? "Is that what you want?",
      moreQuestions: 0,
      accepting: null,
      recommended: null,
      recommendation: null,
    };
  }
  const all = sentences(text);
  const asked = kind === "question" || kind === "look" ? all.filter((s) => s.endsWith("?")) : [];
  const ask =
    asked.at(-1) ??
    (kind === "look"
      ? "Does this look right?"
      : kind === "question" || kind === "session"
        ? null
        : checkType(need) === "partial"
          ? "It missed its target. Accept anyway?"
          : "Accept this result?");
  const statement = all.find((s) => !asked.includes(s)) ?? null;
  const recommends =
    kind === "question" || kind === "look" ? all.filter((s) => RECOMMENDS.test(s)) : [];
  // With several, none of them is "the" recommendation. They are in the details.
  const only = recommends.length === 1 ? recommends[0]! : null;
  // It is not repeated when the sentence or the question already says it.
  const terms =
    only && only !== statement && only !== ask
      ? only.replace(/^I(?:['’]d| would)? (?:strongly )?recommend /, "")
      : null;
  const recommended = terms && shorten(terms, RECOMMENDED_WORDS);
  const question = ask && shorten(ask, QUESTION_WORDS);
  const left = Math.max(
    LEAST_WORDS,
    WORDS - wordCount(question ?? "") - wordCount(recommended ?? ""),
  );
  const said =
    statement && (kind === "gate" ? digest(all.join(" "), left) : shorten(statement, left));
  // One click may only agree to what is on the card: a single recommendation, uncut, that answers
  // the only question and has no conditions after it that the card leaves out.
  const onCard = (s: string) =>
    s === ask ? question === s : s === statement ? said === s : s === only && recommended === terms;
  const agreeable =
    only !== null && asked.length <= 1 && all.slice(all.indexOf(only)).every(onCard);
  return {
    label,
    said,
    open: null,
    question,
    moreQuestions: Math.max(0, asked.length - 1),
    accepting: null,
    recommended,
    recommendation: agreeable ? only : null,
  };
}

/** The first sentence of a hold or status note. The rest is in the details. */
export const firstWords = (text: string, words = 24) => shorten(sentences(text)[0] ?? "", words);

/** The one line under a goal's name: what the owner is asked, or what happens next. */
export function nextStep(goal: Goal, first?: GoalTask): string {
  if (goal.managerReview) return "Preparing the handoff";
  const need = goal.status === "active" ? ownerNeeds(goal).find(blocks) : undefined;
  if (need) {
    const { question, said } = checkSummary(need);
    return question ?? said ?? "";
  }
  if (goal.status === "done" || goal.status === "review")
    return digest(outcomeOf(goal) ?? NO_OUTCOME, SHORT_REPORT_WORDS);
  // The status beside it already says these.
  return firstWords(goalNow(goal, first).replace(/: (?:Working|Paused)$/, ""));
}

/** What a session waits for in the few characters its map card has. The tooltip has all of it. */
export function shortWait(wait: string): string {
  if (/^On hold\b/.test(wait)) return "On hold";
  if (/^Waiting for your answer/.test(wait)) return "Answer in chat";
  if (/^Waiting for “/.test(wait)) return "After a task";
  if (/^Waiting for [\d.]+ GiB/.test(wait)) return "Needs memory";
  const device = /^(Waiting for|Next on) the ([\w-]{1,8})(?=[\s,.;]|$)/.exec(wait);
  if (device) return `${device[1] === "Next on" ? "Next on" : "Needs"} ${device[2]}`;
  if (/^Usage limit/.test(wait)) return "Usage limit";
  return wait.length <= 15 ? wait : "Waiting";
}
