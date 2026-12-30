import type { GoalTask } from "./GoalStore.ts";
import type { GoalReport } from "./GoalEngine.ts";

/** Work that leaves the owner's machines stays theirs to sign off. */
export const PUBLISHES = /\b(publish|upload|releas|launch|go(es)? live)/i;

/** Needs more from the owner than their approval of the result. */
export const NEEDS_MORE =
  /\b(ship|post(?!-restart\b)|e-?mail|contact|buy|purchase|pay|spend|rent|subscribe|pric(e|ing)|licen[cs]e)\b|\bowner('s)? (decides|decision|choice|picks|chooses)\b/i;
/** A worker may label its own time estimate as a deliverable. Routing only asks
 * the manager; it does not extend the estimate or authorize an exception. */
export function isTaskTimer(task: GoalTask, report: GoalReport): boolean {
  if (report.change || !task.judge?.hours || report.ask === "owner" || report.parts?.length !== 1)
    return false;
  const part = report.parts[0]!.trim();
  if (!part.startsWith(task.id + " ")) return false;
  const label = part.slice(task.id.length).trim();
  if (!/^[•:–-]?\s*(?:time|work|[\w.]+[- ]hours?) (?:limit|budget)\b/i.test(label)) return false;
  if (!/\b(?:extra|more|additional) (?:minutes?|hours?|time)\b/i.test(report.text)) return false;
  const question = label + " " + report.text;
  return (
    !PUBLISHES.test(question) &&
    !NEEDS_MORE.test(question) &&
    !/\b(?:owner|deadline|price|cost|credits?|permission|skip|reduce|waive|instead|drop|replace|r-[a-f0-9]+)\b|[$€£]/i.test(
      question,
    )
  );
}

/** Everyday words of the work itself that only look like publishing or spending. */
const HARMLESS =
  /\b(?:contact[ -](?:sheets?|points?|forces?|shadows?|pairs?|patch(?:es)?|areas?|solver)|release[ -](?:builds?|candidates?|branch(?:es)?|mode|notes?|suites?|checks?|gates?|qualif\w*|blockers?|packages?|media|prep|artifacts?)|(?:mandatory\s+)?before\s+(?:any\s+)?(?:public(?:ly)?\s+)?(?:publish(?:ing)?|releas(?:e|ing)|upload(?:ing)?|ship(?:ping)?|launch(?:ing)?)|post[ -]?process\w*|pay(?:s|ing)? attention|launch(?:es|ed|ing)? (?:the |a )?(?:apps?|blender|browser|window|process|script|tests?))\b/gi;
export const outward = (text: string) => {
  const rest = text.replace(HARMLESS, " ");
  return PUBLISHES.test(rest) || NEEDS_MORE.test(rest);
};

/** It keeps failing, so another try on its own won't settle it. */
const STALLED =
  /\b(?:stall(?:s|ed)?|stuck|out of ideas|no (?:further |more )?(?:progress|gain)|gave up)\b/i;
export const isStalled = (text: string) => STALLED.test(text);

/**
 * Who a session's question goes to. `fix` is nobody: what was agreed stands, and the session goes on.
 * The manager settles methods and never what was agreed. What the owner gets in the end, and
 * anything about agreed parts that doesn't say what it changes, is the owner's.
 */
export function routeQuestion(
  report: Pick<GoalReport, "text" | "ask" | "parts" | "change">,
  { managed, again }: { readonly managed: boolean; readonly again: boolean },
): "fix" | "manager" | "owner" {
  const manager = managed ? "manager" : "owner";
  switch (report.change) {
    case "outcome":
      return "owner";
    case "unmet":
      return again || isStalled(report.text) ? manager : "fix";
    case "method":
      return outward(report.text) ? "owner" : manager;
  }
  if (report.parts || report.ask === "owner") return "owner";
  return report.ask === "manager" || !outward(report.text) ? manager : "owner";
}

const UNMET =
  /^(?:unmet|incomplete|unfinished|blocked|fail(?:s|ed)|not (?:yet )?(?:met|achieved|reached|started|run|done|finished|completed?|tested|verified))\b/i;

/** How finished work differs from what was agreed, in its session's own words. */
export interface Deviation {
  readonly part: string;
  readonly text: string;
  /** unmet: missing, failed or blocked. proposed: made, or wanted, in another way. */
  readonly kind?: "unmet" | "proposed" | undefined;
}

/** What the session called it. Older reports only say it in their first words; null is unclear.
 * This only words the manager's question. No kind reaches the owner by itself or lifts anything. */
export const deviationKind = ({ kind, text }: Omit<Deviation, "part">) =>
  kind ?? (UNMET.test(text.trim()) ? "unmet" : null);

export const isUnmet = (deviations: readonly Deviation[]) =>
  deviations.length > 0 && deviations.every((d) => deviationKind(d) === "unmet");
