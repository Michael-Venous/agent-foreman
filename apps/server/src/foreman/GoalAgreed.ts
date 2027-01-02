import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";

import type { Said } from "./GoalReview.ts";
import type { AgreedFile, Goal, GoalItem, GoalStore, GoalTask } from "./GoalStore.ts";

/**
 * What the owner agreed stays agreed until they say otherwise. Code finds their words; it can't
 * tell whether a story or a picture matches them.
 */

// Finding the owner's words ---------------------------------------------------------------------

/** Lower case, one space, and no punctuation outside numbers, so that a copied quote still fits. */
export const plain = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}$€£%.,:]+/gu, " ")
    .replace(/[.,:](?!\d)|(?<!\d)[.,:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const sentences = (value: string) =>
  value
    .split(/(?<=[.!?]["”’)]*)\s+|\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

/** "What are they working on?" decides nothing, also without its question mark. "Can you…" asks for it. */
export const ASKS =
  /^(?!\W*(can|could|would|will) you\b)(.*\?["”’)]*$|(what|how|why|who|which|when(?!\s+(?:convenient|possible),\s+(?:please\s+)?(?:switch|use|change|move|update|fix)\b[^?]*$)|where|is|are|was|were|does|did|has|(do|have|can|could|will|would|should) (i|we|you|they))\b)/i;
/** "Use your full judgment" is about how to work, not about what was agreed. */
const TRUSTS =
  /\b(judge?ments?|ownership|permission|autonom\w*|up to you|your call|(you|u) (think|decide)|until (all|every)\w*)\b/i;
export const NO =
  /\b(no(?! (problem|worries|issue))|nope|not|never|\w+n['’]?t|wrong|missing|bad|worse|needs?|has to|have to|must|should|original(ly|s)?|agreed|planned|stick|back to|instead of)\b/i;
const YES =
  /\b(yes|yeah|yep|sure|ok|okay|fine|good|great|perfect|love|like|approved?|go (ahead|for it)|do (it|that|this)|use|make|change|replace|swap|drop|leave|let['’]?s|want|instead|works|pick|choose|figure out)\b/i;
/** A clear yes or no. Anything between the two is neither, and never counts as a yes. */
function answers(words: string): "yes" | "no" | null {
  if (NO.test(words) || /\b(?:reject(?:ed)?|decline(?:d)?)\b/i.test(words)) return "no";
  if (/\bkeep\b/i.test(words) && !/^\W*(yes|ok)/i.test(words)) return "no";
  return YES.test(words) ? "yes" : null;
}

const NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");
/** "24 fps", "2 hours" and "25 December" name no film 24, 2 or 25. */
const UNITS =
  "%|(fps|frames?|hours?|hrs?|h|min(ute)?s?|sec(ond)?s?|s|ms|[kmgt]i?b|k|x|p|percent|px|cores?|gpus?|credits?|dollars?|bucks|usd|am|pm|times|days?|weeks?|months?|years?|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\\b";
const NUMBER = new RegExp(
  `(?<!\\d|[$€£_]|\\d[.,:]|\\b[a-z]{1,2})(\\d+)(?!\\w|[.,:]\\d|\\s*(?:${UNITS}))`,
  "gi",
);

/** Words that are in nearly every message or part, so sharing one says nothing. */
const COMMON = new Set(
  `a an the this that these those it its he she they them their there here of in on at by to for from with without into
  and or but nor so as if than then too also just only very really much many more most less least some any all each every both
  other another no not dont doesnt isnt cant wont i im ive me my we our us you your youre is are was were be been being am
  do does did done have has had can could will would should may might must shall get got go goes going make makes made making
  want wants need needs like lets let us use used using work works working worked keep kept give gave put take took
  now again still already yet up out off over about after before until while when where what which who how why
  film video vid clip movie one part thing stuff task job goal project plan result version story scene
  agreed owner final new different change changed changing instead replace replaced become becomes good great nice okay ok yes
  please thank well`.split(/\s+/),
);
const stem = (word: string) =>
  word.length > 3 ? word.replace(/ies$/, "y").replace(/(?<!s)s$/, "") : word;

export const numbersIn = (value: string) =>
  new Set([
    ...[...value.matchAll(NUMBER)].map((m) => String(Number(m[1]))),
    ...plain(value)
      .split(" ")
      .flatMap((w) => (NUMBERS.indexOf(w) > 1 ? [String(NUMBERS.indexOf(w))] : [])),
  ]);
export const wordsIn = (value: string) =>
  new Set(
    plain(value.replace(/['’]/g, ""))
      .split(" ")
      .map(stem)
      .filter((w) => /^\p{L}{2,}/u.test(w) && !COMMON.has(w) && !NUMBERS.includes(w)),
  );
export const shared = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  [...a].filter((w) => b.has(w));

// Requirement keys are opaque. Neither a bare number nor part of another key
// can stand for one, even when the entire suffix happens to be numeric.
const REQUIREMENT = /(?<![\p{L}\p{N}_-])r-[a-z0-9]{6}(?![\p{L}\p{N}_-])/giu;
const requirementIds = (text: string): readonly string[] =>
  text.toLowerCase().match(REQUIREMENT) ?? [];

/** Whether these words are about that part: its number, or most of what it is called. */
export function names(part: string, words: string): boolean {
  const ids = requirementIds(part);
  if (ids.length) {
    const mentioned = requirementIds(words);
    return ids.every((id) => mentioned.includes(id));
  }
  const description = words.replace(REQUIREMENT, " ");
  const [numbers, said] = [numbersIn(part), numbersIn(description)];
  const own = wordsIn(part);
  const hits = shared(own, wordsIn(description)).length;
  const most = own.size > 0 && hits >= (own.size < 3 ? own.size : Math.ceil(own.size / 2));
  if (numbers.size === 0) return most;
  if (said.size > 0) return [...numbers].every((n) => said.has(n));
  return most && own.size > 1;
}

/** "Films 24 and 25" are two parts, so that the owner can decide on one. */
export function splitParts(parts: readonly string[]): readonly string[] {
  const split = parts.flatMap((part) => {
    const [, kind, list] = /^\s*(\p{L}+)\s+(\d(?:[\d\s,&-]|and|to)*)$/iu.exec(part) ?? [];
    if (!kind || !list) return [part.trim()];
    const range = /^(\d+)\s*(?:-|to)\s*(\d+)\s*$/.exec(list);
    const [from, to] = [Number(range?.[1]), Number(range?.[2])];
    const numbers =
      range && to > from && to - from < 50
        ? Array.from({ length: to - from + 1 }, (_, i) => from + i)
        : (list.match(/\d+/g) ?? []).map(Number);
    return numbers.length < 2
      ? [part.trim()]
      : numbers.map((n) => `${kind.replace(/s$/, "")} ${n}`);
  });
  return [...new Set(split.filter(Boolean))];
}

/**
 * The parts an answer on the board is about: those it names, or all of them when it clearly means
 * them all. Null when it points at some without saying which.
 */
export function partsAnswered(parts: readonly string[], reply: string): readonly string[] | null {
  if (/\b(except|besides|apart from|other than)\b/i.test(reply) && parts.length > 1) return null;
  const named = parts.filter((part) => names(part, reply));
  // "Both crashes" in an itemized answer does not mean all open requirements.
  if (requirementIds(reply).length) return named.length ? named : null;
  const coversRest =
    /\b(everything|all of (them|it)|both( of them)?|the rest)\b/i.test(reply) &&
    !/\bnot\b[^.!?]*\b(other|others|rest|all|both|everything|yet)\b/i.test(reply);
  if (named.length > 0) return coversRest ? parts : named;
  if (parts.length < 2 || /\b(all|both|everything|neither)\b/i.test(reply)) return parts;
  const points = /\b(one|ones|first|second|third|last|others?|rest|only|some)\b/i.test(reply);
  return points || numbersIn(reply).size > 0 || answers(reply) === null ? null : parts;
}

/** Read each named decision in its own clause. Only a Keep instruction
 * carries across comma-separated objects. Never infer a yes from a previous clause. */
function aboutPart(part: string, words: string): string {
  const said: string[] = [];
  for (const line of sentences(words)) {
    const [main, ...exceptions] = line.split(
      /\b(?:except|besides|apart from|other than|excluding)\b/i,
    );
    if (exceptions.some((exception) => identifies(part, exception))) return "";
    const groups = main!.split(
      /;|\bbut\b|(?:,\s*|\s+and\s+)(?=(?:approve|keep|reject|decline|send|show|report|check|do not|don['’]t|not|no)\b)/i,
    );
    for (const group of groups) {
      if (!identifies(part, group)) continue;
      if (TRUSTS.test(group) || /\b(?:trust|discretion)\b/i.test(group)) return "";
      if (/^\s*keep\b.*\bunchanged\b/i.test(group)) {
        said.push(group);
        continue;
      }
      let on = false;
      for (const clause of group.split(/(?<=[,:])\s+/)) {
        if (identifies(part, clause)) on = true;
        else if (
          numbersIn(clause).size ||
          requirementIds(clause).length ||
          /\b(others?|rest)\b/i.test(clause)
        )
          on = false;
        if (on) said.push(clause);
      }
    }
  }
  // A board answer can target a part by item rather than repeating its label.
  if (!said.length) return identifies(part, words) ? "" : words;
  const scoped = said.join(" ");
  // A request to use or show a requirement isn't permission to depart from it.
  if (
    requirementIds(part).length &&
    answers(scoped) === "yes" &&
    !/\bapproved?\b|\byes to\b|:\s*yes\b/i.test(scoped)
  )
    return "";
  return scoped;
}

// "Made with Terraris" reduces to the project name alone. Require the phrase
// for such labels, both when recording the decision and when reusing it.
function requiredPhrase(part: string): string | null {
  if (requirementIds(part).length) return null;
  const phrase = plain(part).replace(/^(?:the|a|an) /, "");
  return phrase.includes(" ") && !numbersIn(part).size && wordsIn(part).size === 1 ? phrase : null;
}

function identifies(part: string, words: string): boolean {
  if (!names(part, words)) return false;
  const phrase = requiredPhrase(part);
  return !phrase || (" " + plain(words) + " ").includes(" " + phrase + " ");
}

/** The same part, though one may call it by more words than the other. */
function samePart(a: string, b: string): boolean {
  const left = requirementIds(a);
  const right = requirementIds(b);
  if (left.length || right.length)
    return left.length === right.length && left.every((id) => right.includes(id));
  // A shorter label cannot match a longer required phrase in reverse.
  if (requiredPhrase(a)) return identifies(a, b);
  if (requiredPhrase(b)) return identifies(b, a);
  return (
    names(a, b) ||
    names(b, a) ||
    (plain(a) !== "" && (" " + plain(b) + " ").includes(" " + plain(a) + " ")) ||
    (plain(b) !== "" && (" " + plain(a) + " ").includes(" " + plain(b) + " "))
  );
}

export interface Found {
  readonly at: number;
  /** The owner's own sentences, whole, without their questions. */
  readonly words: string;
}

/** The owner's messages that `text` quotes, oldest first. A quote always counts as whole sentences. */
export function quotedFrom(
  said: readonly Said[],
  text: string,
  since = 0,
  /** "Yes, ok?" does answer a plain question. */
  questions = false,
): readonly Found[] {
  const quotes = [
    text,
    ...text.split("\n"),
    ...[...text.matchAll(/["“”]([^"“”]+)(?=["“”])/g)].map((m) => m[1]!),
  ]
    .map(plain)
    .filter(Boolean);
  return said.flatMap((message) => {
    const at = Date.parse(message.at);
    if (at < since) return [];
    const lines = sentences(message.text).map((line) => ({ line, words: plain(line) }));
    const whole = lines
      .map((l) => l.words)
      .filter(Boolean)
      .join(" ");
    const hit = new Set<string>();
    for (const quote of quotes) {
      if (quote !== whole && quote.split(" ").length < 2) continue;
      const start = ` ${whole} `.indexOf(` ${quote} `);
      if (start < 0) continue;
      let place = 0;
      for (const { line, words } of lines) {
        if (!words) continue;
        if (place < start + quote.length && place + words.length > start) hit.add(line);
        place += words.length + 1;
      }
    }
    const words = lines
      .filter((l) => hit.has(l.line) && (questions || !ASKS.test(l.line)))
      .map((l) => l.line);
    return words.length > 0 ? [{ at, words: words.join(" ") }] : [];
  });
}

/** Words that decide on this part, not trust in general that happens to name a number. */
const decidesOn = (part: string, words: string) =>
  sentences(words).some(
    (line) =>
      !ASKS.test(line) &&
      identifies(part, line) &&
      (!TRUSTS.test(line) || shared(wordsIn(part), wordsIn(line)).length > 0),
  );

/** The owner's quoted decision on one part. Refuses one that a later message of theirs may undo. */
export function decisionOn(
  said: readonly Said[],
  text: string,
  part: string,
  since: number,
): string | null {
  const found = quotedFrom(said, text, since).filter((f) => decidesOn(part, f.words));
  if (found.length === 0) return null;
  const last = found.at(-1)!;
  const later = said.findLast((m) => Date.parse(m.at) > last.at && decidesOn(part, m.text));
  if (later)
    throw new Error(
      `Nothing was saved. The owner wrote about ${part} again after that: “${cut(later.text, 300)}”. Quote that too.`,
    );
  return found.map((f) => f.words).join(" ");
}

/** Action verbs an owner uses when steering work in chat, even alongside critique words like "worse" or "original". */
const DIRECTIVE =
  /\b(align\w*|refin\w*|remov\w*|delet\w*|drop\w*|fix\w*|adjust\w*|tweak\w*|red[eo]\w*|match\w*|consider|try|switch|revert|restore|add|move|focus|clean|polish|simplify|rebuild)\b/i;
/** A short, unambiguous direct yes/no reply in chat to a single open hold. */
const DIRECT_YES =
  /^(?:(?:yes|yeah|yep|sure|ok|okay|fine|approved?|go ahead|do it|do that|sounds good|go for it)(?: please)?\s*)+$/i;
const DIRECT_NO =
  /^(?:no|nope|don t|dont|never|keep (?:it|as agreed|the original))(?: keep (?:it|as agreed|the original))?$/i;
const isDirectReply = (words: string) =>
  DIRECT_YES.test(plain(words)) || DIRECT_NO.test(plain(words));

/** The quoted words that say what to do, without trust in general. */
const deciding = (found: readonly Found[]) =>
  found.flatMap((f) => sentences(f.words)).filter((line) => !TRUSTS.test(line));

/** Whether they direct or judge something without naming a numbered part, as "make it darker" or "align the mesh" does. */
export const saysWhat = (found: readonly Found[]) =>
  deciding(found).some(
    (line) => numbersIn(line).size === 0 && (answers(line) !== null || DIRECTIVE.test(line)),
  );

/** Whether the owner's quoted words are about what differs between two versions of a line. */
export function coversEdit(found: readonly Found[], before: string, after: string): boolean {
  const [had, has] = [wordsIn(before), wordsIn(after)];
  const edit = new Set([...had, ...has].filter((w) => !(had.has(w) && has.has(w))));
  const words = edit.size > 0 ? edit : had;
  // A number that stays says nothing about the change.
  const old = numbersIn(before);
  const numbers = after === "" ? old : new Set([...numbersIn(after)].filter((n) => !old.has(n)));
  return deciding(found).some(
    (line) =>
      shared(numbers, numbersIn(line)).length > 0 ||
      (words.size > 0 && shared(words, wordsIn(line)).length >= Math.min(2, words.size)),
  );
}

// What was agreed, and what the owner decided since ---------------------------------------------

export const openHolds = (store: GoalStore, goalId: string, taskId?: string) =>
  store
    .listItems(goalId)
    .filter(
      (i) =>
        i.parts !== null && i.status === "open" && (taskId === undefined || i.taskId === taskId),
    );

/** What kind of difference a session said its question is about. */
export const changeKey = (itemId: string) => `change:${itemId}`;

/** The open holds that keep this task back: goal-wide ones, its own, and those of work it builds on. */
export function holdsOn(store: GoalStore, task: GoalTask): readonly GoalItem[] {
  const holds = openHolds(store, task.goalId);
  if (holds.every((i) => i.holdScope === "goal")) return holds;
  const upstream = new Set<string>([task.id]);
  const visit = (id: string) => {
    for (const ref of store.getTask(id)?.after ?? [])
      if (!upstream.has(ref)) {
        upstream.add(ref);
        visit(ref);
      }
  };
  visit(task.id);
  return holds.filter((i) => i.holdScope === "goal" || !i.taskId || upstream.has(i.taskId));
}

/** Lets other tasks go on while the owner decides on one. Nothing shared by the goal can be narrowed. */
export function scopeHold(store: GoalStore, item: GoalItem, scope: GoalItem["holdScope"]): void {
  if (item.parts === null || item.status !== "open")
    throw new Error("Only an open question about agreed parts has a hold to narrow.");
  if (scope === "task") {
    if (!item.taskId) throw new Error("This hold belongs to no task, so it keeps the whole goal.");
    if (store.getMeta(changeKey(item.id)) === "outcome")
      throw new Error("This would change what the owner gets, so it keeps the whole goal back.");
    if (item.parts.length === 0)
      throw new Error("This hold names no part, so it keeps the whole goal back.");
    const lines = store.getGoal(item.goalId)?.doneWhen ?? [];
    const shared = item.parts.find(
      (part) =>
        requirementIds(part).length > 0 ||
        lines.some((c) => c.id === part.trim() || samePart(part, c.text)),
    );
    if (shared)
      throw new Error(`${shared} is a requirement of the whole goal, so its hold stays goal-wide.`);
  }
  store.setHoldScope(item.id, scope);
}

/** What the owner decided after approving the goal. */
function decisionsSince(store: GoalStore, goalId: string) {
  const versions = store.listAgreed(goalId);
  const approval = store.getGoal(goalId)?.approval;
  return versions.slice(versions.findLastIndex((v) => v.words === approval) + 1);
}

export const partsText = (item: Pick<GoalItem, "parts" | "text">) =>
  item.parts?.length ? item.parts.join(", ") : `“${cut(item.text, 100)}”`;

/** Adds a version. Goals approved before versions were kept get their approval as the first one. */
export function agree(store: GoalStore, input: Parameters<GoalStore["addAgreed"]>[0]): number {
  const approval = store.getGoal(input.goalId)?.approval;
  if (approval && input.words !== approval && store.listAgreed(input.goalId).length === 0)
    store.addAgreed({ goalId: input.goalId, words: approval, parts: null });
  return store.addAgreed(input);
}

/** Keeps the owner's decision on these parts. Returns the parts still open; the hold ends with none. */
export function decide(
  store: GoalStore,
  item: GoalItem,
  parts: readonly string[],
  words: string,
): readonly string[] {
  // For a hold on no part by name, its text says what it was about.
  agree(store, { goalId: item.goalId, words, parts: parts.length > 0 ? parts : [item.text] });
  const left = (item.parts ?? []).filter((part) => !parts.includes(part));
  if (left.length > 0) store.setParts(item.id, left);
  else store.closeItem(item.id, words);
  return left;
}

/** The owner's quoted answer to a hold, for the parts it names. */
export function answerTo(
  said: readonly Said[],
  text: string,
  item: GoalItem,
  options?: { readonly threadId?: string | null; readonly soleHold?: boolean },
): { readonly parts: readonly string[]; readonly words: string } | null {
  const parts = item.parts ?? [];
  if (parts.length === 0) {
    // Without a part by name, several of the question's own words have to come back.
    const own = new Set([...wordsIn(item.text), ...numbersIn(item.text)]);
    const words = deciding(quotedFrom(said, text, item.createdAt)).join(" ");
    const hits = shared(own, new Set([...wordsIn(words), ...numbersIn(words)]));
    return hits.length >= 3 && answers(words) !== null ? { parts, words } : null;
  }
  const found = parts.flatMap((part) => {
    const decision = decisionOn(said, text, part, item.createdAt);
    // "Send me film 18 when it is ready" names it and decides nothing.
    return decision && answers(aboutPart(part, decision)) !== null
      ? [{ part, words: decision }]
      : [];
  });
  if (found.length > 0)
    return {
      parts: found.map((f) => f.part),
      words: [...new Set(found.map((f) => f.words))].join(" "),
    };
  // A direct "yes" / "no" in the asking session's own chat settles a single-part sole hold.
  if (parts.length === 1 && options?.soleHold && !requirementIds(parts[0]!).length) {
    const part = parts[0]!;
    const scoped = options.threadId
      ? said.filter((m) => m.thread === undefined || m.thread === options.threadId)
      : said;
    const direct = quotedFrom(scoped, text, item.createdAt).filter((f) => isDirectReply(f.words));
    if (direct.length > 0) {
      const last = direct.at(-1)!;
      const later = scoped.findLast(
        (m) => Date.parse(m.at) > last.at && (decidesOn(part, m.text) || isDirectReply(m.text)),
      );
      if (later)
        throw new Error(
          `Nothing was saved. The owner wrote about ${part} again after that: “${cut(later.text, 300)}”. Quote that too.`,
        );
      return { parts, words: direct.map((f) => f.words).join(" ") };
    }
  }
  return null;
}

/** The owner's words that let this part differ. Their latest ones on it count, and only a clear yes. */
export function allowed(store: GoalStore, goalId: string, part: string, after = 0): string | null {
  const last = decisionsSince(store, goalId).findLast((v) =>
    v.parts ? v.parts.some((own) => samePart(own, part)) : identifies(part, v.words),
  );
  return last && last.version > after && answers(aboutPart(part, last.words)) === "yes"
    ? last.words
    : null;
}

// What the owner already decided on a card ------------------------------------------------------

/** Set when the owner answers a card, as the manager can close one too. */
export const ownerAnsweredKey = (itemId: string) => `owner-answered:${itemId}`;

/** The session says that the owner knows. Without that, nobody looks for a decision. */
const CLAIMS =
  /\b(accepted|approved|allowed|agreed to|chosen|confirmed) by the owner\b|\bthe owner(?: has| had| already| also)* (?:accepted|approved|allowed|agreed|chose|confirmed|dropped|skipped)\b|\b(?:picture|card|look|question|caption)\b[^.]*\b(?:said|says|showed|shows|stated) (?:so|this|that|it)\b/i;
const NOT_ASKED =
  /\bowner\b[^.]*\b(?:not|never|n['’]t)\b[^.]*\b(?:asked|told|shown|seen|accepted|approved|answered|decided|know)\b/i;
/** Another scene or story than agreed. A look at it doesn't tell the owner that it was swapped. */
const SWAPS =
  /\b(instead|replac\w*|swap\w*|substitut\w*|rather than|in place of|(?:new|different|other|another) (?:story|scene|ending|plot|film|car|shot|idea))\b/i;
/** A sentence that tells what falls short or differs, not only what is there. */
const TELLS =
  /\b(still|not|\w+n['’]?t|cannot|only|exclud\w*|without|missing|differ\w*|more|less|fewer|worse|darker|brighter|slower|longer|shorter|than)\b/i;
const DROPS = /\b(skip|drop|leave (?:(?:it|that|this|them) )?out|no need)\b/i;
const LEFT_OUT = /\b(dropped|skipped|left out|not made|no longer (?:made|part))\b/i;

const root = (word: string) =>
  word.length > 3 ? word.replace(/(?:ing|ed|es|e|s)$/, "").replace(/(.)\1$/, "$1") : word;
const rootsIn = (value: string) => new Set([...wordsIn(value)].map(root));
/** Words about the asking itself, which every report and card share. */
const ASKING = rootsIn(
  "accepted approved shown said showed picture look card question caption view answer decided report",
);

/**
 * What the owner wrote on this goal's board, as messages of theirs. Their chats don't have these, so
 * without them they would be asked to repeat a decision. A bare "yes" is left out: it is about its own
 * card, which it settled.
 */
export function boardWords(store: GoalStore, goalId: string): readonly Said[] {
  const cards = store
    .listItems(goalId)
    .filter(
      (i) =>
        i.status === "closed" &&
        i.closedAt !== null &&
        i.answer?.trim() &&
        store.getMeta(ownerAnsweredKey(i.id)) === "yes",
    )
    .map((i) => ({ id: i.id, at: i.closedAt!, text: i.answer! }));
  const tasks = store.listTasks(goalId).map((t) => t.id);
  const verdicts = store
    .ownerVerdicts(goalId, tasks)
    // The card itself already has the owner's words on a look.
    .filter((v) => v.kind !== "look" && v.text.trim())
    .map((v) => ({ id: `${v.subject}:${v.at}`, at: v.at, text: v.text }));
  return [...cards, ...verdicts]
    .filter(({ text }) => !isDirectReply(text))
    .toSorted((a, b) => a.at - b.at)
    .map(({ id, at, text }) => ({
      id,
      thread: `board:${id}`,
      at: new Date(at).toISOString(),
      where: "the board",
      text,
    }));
}

/** The same messages once each, oldest first. */
export function mergeSaid(...lists: readonly (readonly Said[])[]): readonly Said[] {
  const seen = new Set<string>();
  return lists
    .flat()
    .filter((m) => m.id === undefined || (!seen.has(m.id) && seen.add(m.id)))
    .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export interface Prior {
  /** Where the owner decided it. */
  readonly on: string;
  readonly words: string;
}

/** A task and everything it builds on in its goal. */
function lineage(store: GoalStore, task: GoalTask): readonly string[] {
  const found = new Set([task.id]);
  for (const id of found)
    for (const ref of store.getTask(id)?.after ?? [])
      if (store.getTask(ref)?.goalId === task.goalId) found.add(ref);
  return [...found];
}

/** The part's own words and numbers, with "moving" the same as "move". */
function cardNames(part: string, card: string): boolean {
  const numbers = numbersIn(card);
  if (![...numbersIn(part)].every((n) => numbers.has(n))) return false;
  const own = rootsIn(part);
  const hits = shared(own, rootsIn(card)).length;
  return own.size > 0 && hits >= (own.size < 3 ? own.size : Math.ceil(own.size / 2));
}

/**
 * The owner's earlier decision on just this difference, so that nobody asks them again: a card that
 * told them of it and that they accepted, or their own words on the board that dropped the part.
 * Anything less than that is asked. The session's claim only says where to look.
 */
export function decidedBefore(
  store: GoalStore,
  task: GoalTask,
  { part, text, kind }: { readonly part: string; readonly text: string; readonly kind?: unknown },
  said: readonly Said[] = [],
): Prior | null {
  if (kind === "unmet" || /^\s*(?:unmet|not met)\b/i.test(text)) return null;
  if (!CLAIMS.test(text) || NOT_ASKED.test(text)) return null;
  // Their explicit words on this part are newer or clearer than a card, and weren't a yes.
  const { goalId } = task;
  if (
    decisionsSince(store, goalId).some((v) => v.parts?.some((own) => samePart(own, part))) ||
    openHolds(store, goalId).some((i) => !i.parts?.length || i.parts.some((p) => samePart(p, part)))
  )
    return null;
  const tasks = lineage(store, task);
  const verdicts = store.ownerVerdicts(goalId, tasks);
  const board: readonly Said[] = verdicts
    .filter((v) => v.text)
    .map((v) => ({ at: new Date(v.at).toISOString(), where: "the board", text: v.text }));
  const spoken = [...board, ...said];
  const saidLater = (at: number, about: (line: string) => boolean) =>
    spoken.some((m) => Date.parse(m.at) > at && sentences(m.text).some(about));
  return (
    acceptedCard(store, task, part, text, tasks, verdicts, saidLater) ??
    droppedPart(store, goalId, part, text, board, saidLater)
  );
}

type Later = (at: number, about: (line: string) => boolean) => boolean;

function acceptedCard(
  store: GoalStore,
  task: GoalTask,
  part: string,
  text: string,
  tasks: readonly string[],
  verdicts: ReturnType<GoalStore["ownerVerdicts"]>,
  saidLater: Later,
): Prior | null {
  if (SWAPS.test(text)) return null;
  // Agreed text, such as a story, only changes by the owner's words on it.
  const files = store.listAgreed(task.goalId).at(-1)?.files ?? [];
  if (files.some((f) => linesOf(f.text).some((l) => l.heading && samePart(part, l.heading))))
    return null;
  const own = rootsIn(part);
  const difference = new Set([...rootsIn(text)].filter((w) => !own.has(w) && !ASKING.has(w)));
  const card = store.listItems(task.goalId).findLast((item) => {
    if (item.status !== "closed" || item.forManager || item.closedAt === null) return false;
    if (!item.taskId || !tasks.includes(item.taskId)) return false;
    const { closedAt } = item;
    const reply = item.answer ?? "";
    // The manager can close a card too. Only the owner's own words settle one on agreed parts.
    const theirs = item.parts !== null || store.getMeta(ownerAnsweredKey(item.id)) === "yes";
    const accepted =
      theirs &&
      ((item.kind === "look" && reply === "Accepted") ||
        ((item.kind === "look" || item.kind === "question") && answers(reply) === "yes"));
    if (!accepted || /\b(but|except|only if|unless)\b/i.test(reply)) return false;
    const shown = [item.about, item.text, item.caption].filter(Boolean).join("\n");
    if (!cardNames(part, shown)) return false;
    const told = sentences(shown).filter((line) => TELLS.test(line));
    if (shared(difference, rootsIn(told.join(" "))).length < 3) return false;
    const undone = verdicts.some((v) => v.at > closedAt && !v.accepted && v.kind !== "goal");
    return !undone && !saidLater(closedAt, (line) => !ASKS.test(line) && cardNames(part, line));
  });
  return card ? { on: `the card ${card.id}`, words: card.answer! } : null;
}

function droppedPart(
  store: GoalStore,
  goalId: string,
  part: string,
  text: string,
  board: readonly Said[],
  saidLater: Later,
): Prior | null {
  if (!LEFT_OUT.test(text)) return null;
  const goal = store.getGoal(goalId);
  if (!goal) return null;
  const agreed = [goal.result, ...goal.doneWhen.map((c) => c.text)].flatMap((line) =>
    line.split(/[,;.]\s+/),
  );
  for (const { at, words } of quotedFrom(board, text).toReversed()) {
    const line = sentences(words).find(
      (s) =>
        DROPS.test(s) && !TRUSTS.test(s) && !/\b(?:don['’]?t|not|never) (?:skip|drop)\b/i.test(s),
    );
    if (!line) continue;
    const numbers = numbersIn(line);
    if (![...numbersIn(part)].every((n) => numbers.has(n))) continue;
    const what = new Set([...rootsIn(line)].filter((w) => !/^(skip|drop|leav|ill)$/.test(w)));
    // They named it, or an agreed line that this part belongs to.
    const linked =
      cardNames(part, line) ||
      agreed.some(
        (a) => shared(what, rootsIn(a)).length > 0 && shared(rootsIn(part), rootsIn(a)).length > 0,
      );
    const again = (later: string) =>
      !DROPS.test(later) &&
      !ASKS.test(later) &&
      (cardNames(part, later) ||
        (shared(what, rootsIn(later)).length > 0 &&
          /\b(want|need|make|add|bring|after all|include)\b/i.test(later)));
    if (linked && !saidLater(at, again)) return { on: "the board", words };
  }
  return null;
}

/** The hold as every message to its session repeats it, so no summary or restart loses it. */
export function heldText(store: GoalStore, goalId: string): readonly string[] {
  const holds = openHolds(store, goalId);
  return holds.length === 0
    ? []
    : [
        `The owner still decides these, so build no replacement for them and keep their files:\n${holds
          .map((i) => `- ${i.id}: ${partsText(i)}`)
          .join("\n")}`,
      ];
}

/** How much of one decision a session's message shows. */
const DECISION_SHOWN = 260;

/** Drops a decision only when what is shown of a newer one, on the same or more parts, has all of it. */
function dedupeDecisions<
  T extends { readonly words: string; readonly parts: readonly string[] | null },
>(items: readonly T[]): readonly T[] {
  const kept: T[] = [];
  const norm = items.map((v) => ({
    full: plain(v.words),
    shown: plain(cut(v.words, DECISION_SHOWN)),
    parts: v.parts ? new Set(v.parts.map(plain)) : null,
  }));
  const covers = (later: ReadonlySet<string> | null, earlier: ReadonlySet<string> | null) =>
    later === null || (earlier !== null && [...earlier].every((p) => later.has(p)));
  for (let i = 0; i < items.length; i++) {
    const cur = norm[i]!;
    let superseded = false;
    for (let j = i + 1; j < items.length; j++) {
      const nxt = norm[j]!;
      if (!covers(nxt.parts, cur.parts)) continue;
      if (cur.full.length > 0 && ` ${nxt.shown} `.includes(` ${cur.full} `)) {
        superseded = true;
        break;
      }
    }
    if (!superseded) kept.push(items[i]!);
  }
  return kept;
}

/** What a session has to deliver, by version, with the decisions since the approval. */
export function agreedText(store: GoalStore, goalId: string): readonly string[] {
  const versions = store.listAgreed(goalId);
  const now = versions.at(-1);
  if (!now) return heldText(store, goalId);
  const kept = dedupeDecisions(decisionsSince(store, goalId));
  const decided = kept.map(
    (v) =>
      `- ${v.parts ? `${cut(v.parts.join(", "), 100)}: ` : ""}“${cut(v.words, DECISION_SHOWN)}”`,
  );
  if (kept.some((v) => v.words.length > DECISION_SHOWN))
    decided.push(`- Cut off with “…”: read the rest with goals "agreed", goalId ${goalId}.`);
  return [
    [
      `The agreed result is version ${now.version}. Ask first (goal_report "question", \`parts\`, \`change\`) before differing; "done" needs \`version\` and \`deviations\`.`,
      ...(decided.length > 0 ? [`Owner decisions since approval:\n${decided.join("\n")}`] : []),
      ...(now.files.length > 0
        ? [
            `Agreed files: ${now.files.map(({ path }) => path).join(", ")} (goals "agreed", goalId ${goalId}).`,
          ]
        : []),
    ].join("\n"),
    ...heldText(store, goalId),
  ];
}

/** Everything the board keeps of the agreed result. */
export function describeAgreed(store: GoalStore, goal: Goal): string {
  const versions = store.listAgreed(goal.id);
  const now = versions.at(-1);
  if (!now) return "Nothing is kept for this goal yet. save_goal with `agreed` keeps files.";
  return [
    ...versions.map(
      (v) =>
        `Version ${v.version}, ${new Date(v.at).toLocaleString("sv-SE")}${v.parts ? `, on ${v.parts.join(", ")}` : ""}: ${v.words}`,
    ),
    now.goal,
    ...now.files.map((f) => `=== ${f.path} ===\n${f.text}`),
  ].join("\n\n");
}

/** One line for a session's own turns while the owner decides. */
export function heldReminder(store: GoalStore | null, threadId: string): string {
  const task = store?.taskForThread(threadId);
  if (!store || !task) return "";
  const holds = openHolds(store, task.goalId);
  return holds.length === 0
    ? ""
    : `[Waiting for the owner's decision, so build no replacement: ${holds.map((i) => `${partsText(i)} (${i.id})`).join("; ")}]`;
}

// Agreed text in files --------------------------------------------------------------------------

const LONGEST = 300_000;
export const cut = (value: string, length: number) =>
  value.length > length ? `${value.slice(0, length).trimEnd()}…` : value;

const HEADING = /^(#{1,6})\s+(.*)$/;
/** A file, or with `file.md#Heading` the part below that heading. */
function readAgreed(reference: string): string {
  const [path, heading] = reference.split(/#(?=[^/]*$)/, 2) as [string, string?];
  const file = path.replace(/^~(?=\/)/, homedir());
  if (statSync(file).size > LONGEST) throw new Error(`${path} is too large to keep.`);
  const lines = readFileSync(file, "utf8").split("\n");
  if (heading === undefined) return lines.join("\n");
  const level = (line: string) => HEADING.exec(line)?.[1]!.length ?? 0;
  const start = lines.findIndex((l) => plain(HEADING.exec(l)?.[2] ?? "") === plain(heading));
  if (start < 0) throw new Error(`${path} has no heading “${heading}”.`);
  const next = lines.findIndex(
    (l, i) => i > start && level(l) > 0 && level(l) <= level(lines[start]!),
  );
  return lines.slice(start, next < 0 ? undefined : next).join("\n");
}

export const keepFiles = (paths: readonly string[]): readonly AgreedFile[] =>
  paths.map((path) => ({ path, text: readAgreed(path) }));

/** Each line with the heading above it, so a story moved below another title counts as changed. */
function linesOf(value: string) {
  let heading = "";
  return value.split("\n").flatMap((line) => {
    const text = plain(line);
    if (HEADING.test(line)) heading = line.replace(/^#+\s*/, "");
    return text ? [{ heading, line: line.trim(), key: `${plain(heading)}\n${text}` }] : [];
  });
}

export interface Edited {
  readonly path: string;
  readonly lines: readonly string[];
}

/** Agreed lines that are gone or changed on disk. Additions and what the owner decided are fine. */
export function editedFiles(store: GoalStore, goalId: string): readonly Edited[] {
  const versions = store.listAgreed(goalId);
  return (versions.at(-1)?.files ?? []).flatMap((file) => {
    // The version that kept this text. Decisions after it have made parts of it out of date.
    const kept = versions.findIndex((v) =>
      v.files.some((f) => f.path === file.path && f.text === file.text),
    );
    const since = versions[kept]?.version ?? 0;
    const decided = versions
      .slice(kept + 1)
      .flatMap((v) => v.parts ?? [])
      .filter((part) => allowed(store, goalId, part, since) !== null);
    if (decided.some((part) => samePart(part, basename(file.path)))) return [];
    let now: string;
    try {
      now = readAgreed(file.path);
    } catch {
      return [{ path: file.path, lines: ["the file or its heading is gone"] }];
    }
    const there = new Map<string, number>();
    for (const { key } of linesOf(now)) there.set(key, (there.get(key) ?? 0) + 1);
    const lines = linesOf(file.text).flatMap(({ heading, line, key }) => {
      const left = there.get(key) ?? 0;
      there.set(key, left - 1);
      return left > 0 || decided.some((part) => names(part, heading) || names(part, line))
        ? []
        : [line];
    });
    return lines.length > 0 ? [{ path: file.path, lines }] : [];
  });
}

export const editedText = (edited: readonly Edited[]) =>
  edited
    .map(
      ({ path, lines }) =>
        `${basename(path)} no longer has ${lines.length} agreed line${lines.length > 1 ? "s" : ""}, such as “${cut(lines[0]!, 120)}”`,
    )
    .join("; ");

/** What a new copy of an agreed file changes in the kept one, by heading. */
export function fileEdits(
  store: GoalStore,
  goalId: string,
  files: readonly AgreedFile[],
): ReadonlyArray<{ readonly name: string; readonly before: string; readonly after: string }> {
  const kept = store.listAgreed(goalId).at(-1)?.files ?? [];
  return files.flatMap((file) => {
    const old = kept.find((k) => k.path === file.path);
    if (!old || old.text === file.text) return [];
    const [before, after] = [linesOf(old.text), linesOf(file.text)];
    const without = (lines: typeof before, others: typeof before) => {
      const keys = new Set(others.map((l) => l.key));
      return lines.filter((l) => !keys.has(l.key));
    };
    const [gone, added] = [without(before, after), without(after, before)];
    return [...new Set(gone.map((l) => l.heading))].map((heading) => ({
      name: `“${heading || basename(file.path)}”`,
      before: [heading, ...gone.filter((l) => l.heading === heading).map((l) => l.line)].join(" "),
      after: [heading, ...added.filter((l) => l.heading === heading).map((l) => l.line)].join(" "),
    }));
  });
}

/** Whether quoted words agree to something at all, for a plan the board doesn't keep yet. */
export const agrees = (found: readonly Found[]) =>
  deciding(found).some((line) => answers(line) !== null || /\bplans?\b/i.test(line));

/** Whether they are about what an edit changes below one heading. */
export const coversSection = (
  found: readonly Found[],
  name: string,
  before: string,
  after: string,
) => deciding(found).some((line) => names(name, line)) || coversEdit(found, before, after);

/** The owner accepted this work, so its version of a kept plan is the agreed one now. */
export function keepAccepted(store: GoalStore, task: GoalTask, words: string): void {
  const kept = store.listAgreed(task.goalId).at(-1)?.files ?? [];
  const shown = kept.filter((f) => task.files.includes(f.path.replace(/#[^/]*$/, "")));
  if (shown.length > 0)
    agree(store, {
      ...{ goalId: task.goalId, words, parts: null },
      files: keepFiles(shown.map((f) => f.path)),
    });
}
