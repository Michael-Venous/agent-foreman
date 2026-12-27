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
  if (!task.judge?.hours || report.ask === "owner" || report.parts?.length !== 1) return false;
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
