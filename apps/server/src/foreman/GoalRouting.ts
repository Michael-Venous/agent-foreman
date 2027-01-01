import type { GoalTask } from "./GoalStore.ts";
import type { GoalReport } from "./GoalEngine.ts";
import { shared, wordsIn } from "./GoalAgreed.ts";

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

/** Returning hardware is not a product release. Keep other outward actions in the check. */
function asksOutward(text: string) {
  const rest = text.replace(
    /\brelease (?:the |my |our )?(?:devices?|GPUs?|hosts?|cards?|locks?|Mac|laptop|reservation)\b(?=\s*(?:immediately\b|after\b|[.!?,;]|$))/gi,
    " ",
  );
  return outward(
    /\b(?:batch ?grant|gpu|device|hardware|Mac access)\b/i.test(text)
      ? rest.replace(/\brelease(?: it)? immediately(?=[.!]|$)/gi, " ")
      : rest,
  );
}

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
  const manager = managed || report.ask === "manager" ? "manager" : "owner";
  switch (report.change) {
    case "outcome":
      return "owner";
    case "unmet":
      return again || isStalled(report.text) ? manager : "fix";
    case "method":
      return asksOutward(report.text) ? "owner" : manager;
  }
  if (report.parts || report.ask === "owner") return "owner";
  return report.ask === "manager" || !asksOutward(report.text) ? manager : "owner";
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

const LABEL =
  /\b(films?|videos?|animations?|episodes?|clips?|scenes?|shots?)\s+#?((?:\d+|[A-HJ-Z]\b)(?:\s*(?:,|&|-|–|\band\b|\bto\b)\s*(?:\d+|[A-HJ-Z]\b))*)/gi;

/** "Films 24-26, scene B" is about films 24, 25 and 26, and scene B. */
function labelsIn(text: string) {
  const films = new Set<string>();
  const scenes = new Set<string>();
  for (const [, kind, list] of text.matchAll(LABEL)) {
    const into = /^s/i.test(kind!) ? scenes : films;
    for (const part of list!.split(/\s*(?:,|&|\band\b)\s*/i)) {
      const [from, to] = part.split(/\s*(?:-|–|\bto\b)\s*/i);
      // "film a scene" names no film A.
      if (from && /^(?:\d+|[A-Z])$/.test(from)) into.add(from);
      if (to && /^(?:\d+|[A-Z])$/.test(to)) into.add(to);
      for (let n = Number(from) + 1; n < Number(to) && n < Number(from) + 200; n++)
        into.add(String(n));
    }
  }
  return { films, scenes };
}

/** Whether both name a film or scene, and the same one. Null when that can't be told. */
export function sameFilm(a: string, b: string): boolean | null {
  const [one, two] = [labelsIn(a), labelsIn(b)];
  const compare = (x: ReadonlySet<string>, y: ReadonlySet<string>) =>
    x.size > 0 && y.size > 0 ? shared(x, y).length > 0 : null;
  const films = compare(one.films, two.films);
  if (films === false) return false;
  const scenes = compare(one.scenes, two.scenes);
  if (scenes === false) return false;
  // Scene 3 of a film that only one of them names may be of another film.
  return films ?? (scenes && one.films.size === 0 && two.films.size === 0 ? true : null);
}

const named = (text: string) => {
  const { films, scenes } = labelsIn(text);
  return films.size + scenes.size > 0;
};
/** The first of these texts that names a film or scene, such as a look's subject before its words. */
export const firstNamed = (...texts: readonly (string | null)[]) =>
  texts.find((text) => text !== null && named(text)) ?? null;

/** Whether work, in its session's words, is about what a look shows. Null when that isn't clear. */
export function sameSubject(
  look: { readonly about: string | null; readonly text: string },
  words: string,
): boolean | null {
  const subject = firstNamed(look.about, look.text);
  if (subject !== null) return sameFilm(subject, words);
  const about = look.about ?? look.text;
  const [own, said] = [wordsIn(about), wordsIn(words)];
  const hits = shared(own, said).length;
  if (hits > 0) return hits >= Math.min(own.size, said.size) ? true : null;
  return own.size > 0 && (said.size > 0 || named(words)) ? false : null;
}

/** Work that spends hours on a look, or sends it out, so it waits for the owner's word on it. */
export const buildsOnLook = (title: string) =>
  (/\b(?:render(?:s|ing)?|4k|8k)\b/i.test(title) &&
    !/\b(?:previews?|tests?|drafts?|stills?|prox(?:y|ies)|low[- ]res\w*)\b/i.test(title)) ||
  outward(title);
