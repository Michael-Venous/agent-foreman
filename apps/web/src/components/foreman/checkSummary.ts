import { parseDeviationMessage } from "./checkFormat";
import {
  blocks,
  checkType,
  goalNow,
  ownerNeeds,
  type CheckType,
  type OwnerNeed,
} from "./goalStatus";
import type { Goal, GoalTask } from "./goalsStore";

/** Reports are written for chat, where backticks mark code. */
export const plain = (text: string) => text.replaceAll("`", "");

/** With the title, label and buttons a card stays around 60 words. */
const WORDS = 42;
const QUESTION_WORDS = 28;
const RECOMMENDED_WORDS = 16;
const LEAST_WORDS = 17;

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
  readonly question: string | null;
  /** Questions that are only in the details. */
  readonly moreQuestions: number;
  /** What the session itself recommended, shortened for the card. */
  readonly recommended: string | null;
  /** The same sentence in full, for an answer that quotes it. Never made up. */
  readonly recommendation: string | null;
}

const RECOMMENDS =
  /\b(?:I(?:['’]d| would)? (?:strongly )?recommend|as I recommend|my (?:pick|recommendation) is)\b/i;

/** The few words a card shows. All of them come from the report or from the goal's own numbers. */
export function checkSummary(need: OwnerNeed): CheckSummary {
  const { goal, kind, item, task } = need;
  const goalLevel = (kind === "review" || kind === "result") && !task;
  const label = CHECK_LABEL[checkType(need)];
  const text = goalLevel ? goal.result || need.text : need.text;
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
      question: changed.footer ?? "Is that what you want?",
      moreQuestions: 0,
      recommended: null,
      recommendation: null,
    };
  }
  const all = sentences(text);
  const asked = kind === "question" || kind === "look" ? all.filter((s) => s.endsWith("?")) : [];
  const open = goalLevel ? goal.doneWhen.filter((line) => !line.met).length : 0;
  const ask =
    asked.at(-1) ??
    (kind === "look"
      ? "Does this look right?"
      : kind === "question" || kind === "session"
        ? null
        : open > 0
          ? `${open} of ${goal.doneWhen.length} requirements still open. Accept anyway?`
          : checkType(need) === "partial"
            ? "It missed its target. Accept anyway?"
            : "Accept this result?");
  const statement = all.find((s) => !asked.includes(s)) ?? null;
  const recommendation =
    kind === "question" || kind === "look" ? (all.find((s) => RECOMMENDS.test(s)) ?? null) : null;
  // It is not repeated when the sentence or the question already says it.
  const recommended =
    recommendation && recommendation !== statement && recommendation !== ask
      ? shorten(
          recommendation.replace(/^I(?:['’]d| would)? (?:strongly )?recommend /, ""),
          RECOMMENDED_WORDS,
        )
      : null;
  const question = ask && shorten(ask, QUESTION_WORDS);
  const left = WORDS - wordCount(question ?? "") - wordCount(recommended ?? "");
  return {
    label,
    said: statement && shorten(statement, Math.max(LEAST_WORDS, left)),
    question,
    moreQuestions: Math.max(0, asked.length - 1),
    recommended,
    recommendation,
  };
}

/** The first sentence of a hold or status note. The rest is in the details. */
export const firstWords = (text: string, words = 24) => shorten(sentences(text)[0] ?? "", words);

/** The one line under a goal's name: what the owner is asked, or what happens next. */
export function nextStep(goal: Goal, first?: GoalTask): string {
  const need = goal.status === "active" ? ownerNeeds(goal).find(blocks) : undefined;
  if (need) {
    const { question, said } = checkSummary(need);
    return question ?? said ?? "";
  }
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
