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

const UNMET =
  /^(?:unmet|incomplete|unfinished|blocked|fail(?:s|ed)|not (?:yet )?(?:met|achieved|reached|started|run|done|finished|completed?|tested|verified))\b/i;
/** Something was done in another way, or somebody has to choose. */
const DEPARTS =
  /\b(?:instead|in place|rather|ran|built|approv\w*|replac\w*|substitut\w*|swap\w*|switch\w*|chang\w*|alter\w*|differ\w*|alternativ\w*|fall ?back|workaround|except\w*|us(?:e|ed|ing)|made|kept|deliver\w*|accept\w*|allow\w*|permi\w*|waive\w*|skip\w*|drop(?:s|ped)?|remov\w*|disabl\w*|relax\w*|loosen\w*|lower(?:ed)?|rais(?:e|ed)|reduc\w*|decid\w*|decision|choos\w*|choice|options?|prefer\w*|owner\w*|safety|guards?|boundar\w*|bounds|privacy|security|deadline|costs?|credits?)\b|[?$€£]/i;
/** Only work that isn't there yet. Anything mixed or unclear stays with the owner. The answer to
 * this is more work, so routing it to the manager approves nothing. */
export const isUnmet = (
  deviations: ReadonlyArray<{ readonly part: string; readonly text: string }>,
) =>
  deviations.length > 0 &&
  deviations.every(({ part, text }) => {
    // "No setting change", "no motion approval" and "the release suite" describe missing work.
    const said = `${part} ${text}`
      .replace(/\bno (?:[\w-]+ ){0,5}(?:changes?|approvals?)\b/gi, "")
      .replace(/\brelease (?:suite|tests?|checks?)\b/gi, "");
    return (
      UNMET.test(text.trim()) &&
      !DEPARTS.test(said) &&
      !PUBLISHES.test(said) &&
      !NEEDS_MORE.test(said)
    );
  });
