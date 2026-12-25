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
const plain = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}$€£%.,:]+/gu, " ")
    .replace(/[.,:](?!\d)|(?<!\d)[.,:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const sentences = (value: string) =>
  value
    .split(/(?<=[.!?]["”’)]*)\s+|\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

/** "What are they working on?" decides nothing, also without its question mark. */
const ASKS =
  /\?["”’)]*$|^(what|how|why|who|which|when|where|is|are|was|were|does|did|has|(do|have|can|could|will|would|should) (i|we|you|they|it))\b/i;
/** "Use your full judgment" is about how to work, not about what was agreed. */
const TRUSTS =
  /\b(judge?ments?|ownership|permission|autonom\w*|up to you|your call|(you|u) (think|decide)|until (all|every)\w*)\b/i;
/** The owner's words that turn a change down. */
const REFUSES =
  /^\W*(no|nope)\b|\b(original(ly|s)?|(as|we|i|was|were) (we )?(agreed|planned)|agreed (up)?on|stick (to|with)|keep (it|them|that|those|the|what))\b/i;

const NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");
/** "24 fps", "2 hours" and "25 December" name no film 24, 2 or 25. */
const UNITS =
  "%|(fps|frames?|hours?|hrs?|h|min(ute)?s?|sec(ond)?s?|s|ms|[kmgt]i?b|k|x|p|percent|px|cores?|gpus?|credits?|dollars?|bucks|usd|am|pm|times|days?|weeks?|months?|years?|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\\b";
const NUMBER = new RegExp(`(?<![\\w$€£]|\\d[.,:])(\\d+)(?!\\w|[.,:]\\d|\\s*(?:${UNITS}))`, "g");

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

const numbersIn = (value: string) =>
  new Set([
    ...[...value.matchAll(NUMBER)].map((m) => String(Number(m[1]))),
    ...plain(value)
      .split(" ")
      .flatMap((w) => (NUMBERS.indexOf(w) > 1 ? [String(NUMBERS.indexOf(w))] : [])),
  ]);
const wordsIn = (value: string) =>
  new Set(
    plain(value.replace(/['’]/g, ""))
      .split(" ")
      .map(stem)
      .filter((w) => /^\p{L}{2,}/u.test(w) && !COMMON.has(w) && !NUMBERS.includes(w)),
  );
const shared = (a: ReadonlySet<string>, b: ReadonlySet<string>) => [...a].filter((w) => b.has(w));

/** Whether these words are about that part: its number, or most of what it is called. */
export function names(part: string, words: string): boolean {
  const [numbers, said] = [numbersIn(part), numbersIn(words)];
  const own = wordsIn(part);
  const hits = shared(own, wordsIn(words)).length;
  const most = own.size > 0 && hits >= (own.size < 3 ? own.size : Math.ceil(own.size / 2));
  if (numbers.size === 0) return most;
  if (said.size > 0) return [...numbers].every((n) => said.has(n));
  return most && own.size > 1;
}

/** "Films 24 and 25" are two parts, so that the owner can decide on one. */
export function splitParts(parts: readonly string[]): readonly string[] {
  const split = parts.flatMap((part) => {
    const [, kind, list] = /^\s*(\p{L}+)\s+((?:\d+[\s,&-]*(?:and|to)?\s*)+)$/iu.exec(part) ?? [];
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

/** The parts an answer on the board is about. One that names none is about all of them. */
export function partsAnswered(parts: readonly string[], reply: string): readonly string[] {
  if (/\b(all|both|every\w*|others?|rest|neither|none)\b/i.test(reply)) return parts;
  const named = parts.filter((part) => names(part, reply));
  return named.length > 0 ? named : parts;
}

export interface Found {
  readonly at: number;
  /** The owner's own sentences, whole, without their questions. */
  readonly words: string;
}

/** The owner's messages that `text` quotes, oldest first. A quote always counts as whole sentences. */
export function quotedFrom(said: readonly Said[], text: string, since = 0): readonly Found[] {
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
      if (quote !== whole && quote.split(" ").length < 3) continue;
      const start = ` ${whole} `.indexOf(` ${quote} `);
      if (start < 0) continue;
      let place = 0;
      for (const { line, words } of lines) {
        if (!words) continue;
        if (place < start + quote.length && place + words.length > start) hit.add(line);
        place += words.length + 1;
      }
    }
    const words = lines.filter((l) => hit.has(l.line) && !ASKS.test(l.line)).map((l) => l.line);
    return words.length > 0 ? [{ at, words: words.join(" ") }] : [];
  });
}

/** Words that decide on this part, not trust in general that happens to name a number. */
const decidesOn = (part: string, words: string) =>
  sentences(words).some(
    (line) =>
      !ASKS.test(line) &&
      names(part, line) &&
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

/** Whether the owner's quoted words are about what differs between two versions of a line. */
export function coversEdit(found: readonly Found[], before: string, after: string): boolean {
  const differs = (of: (value: string) => ReadonlySet<string>) => {
    const [a, b] = [of(before), of(after)];
    return new Set([...a, ...b].filter((w) => !(a.has(w) && b.has(w))));
  };
  const edit = differs(wordsIn);
  const words = edit.size > 0 ? edit : wordsIn(before);
  const numbers = new Set([...differs(numbersIn), ...numbersIn(before)]);
  return found.some(
    (f) =>
      shared(numbers, numbersIn(f.words)).length > 0 ||
      (words.size > 0 && shared(words, wordsIn(f.words)).length >= Math.min(2, words.size)),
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
  else {
    store.closeItem(item.id, words);
    store.setByOwner(item.id);
  }
  return left;
}

/** The owner's quoted answer to a hold, for the parts it names. */
export function answerTo(
  said: readonly Said[],
  text: string,
  item: GoalItem,
): { readonly parts: readonly string[]; readonly words: string } | null {
  const parts = item.parts ?? [];
  if (parts.length === 0) {
    // Without a part by name, several of the question's own words have to come back.
    const own = new Set([...wordsIn(item.text), ...numbersIn(item.text)]);
    const words = quotedFrom(said, text, item.createdAt)
      .map((f) => f.words)
      .join(" ");
    const hits = shared(own, new Set([...wordsIn(words), ...numbersIn(words)]));
    return hits.length >= 3 ? { parts, words } : null;
  }
  const found = parts.flatMap((part) => {
    const decision = decisionOn(said, text, part, item.createdAt);
    return decision ? [{ part, words: decision }] : [];
  });
  return found.length === 0
    ? null
    : { parts: found.map((f) => f.part), words: [...new Set(found.map((f) => f.words))].join(" ") };
}

/** The owner's words that let this part differ, unless their latest ones turned it down. */
export function allowed(store: GoalStore, goalId: string, part: string): string | null {
  const about = (own: string) => names(part, own) || names(own, part);
  const decisions = [
    ...decisionsSince(store, goalId).flatMap((a) =>
      a.parts?.some(about) || (!a.parts && names(part, a.words)) ? [[a.at, a.words] as const] : [],
    ),
    ...store
      .listItems(goalId)
      .flatMap((i) =>
        i.byOwner !== null && i.parts === null && i.answer && names(part, `${i.text} ${i.answer}`)
          ? [[i.byOwner, i.answer] as const]
          : [],
      ),
  ];
  const last = decisions.toSorted((a, b) => a[0] - b[0]).at(-1);
  return last && !REFUSES.test(last[1]) ? last[1] : null;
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

/** What a session has to deliver, by version, with the decisions since the approval. */
export function agreedText(store: GoalStore, goalId: string): readonly string[] {
  const versions = store.listAgreed(goalId);
  const now = versions.at(-1);
  if (!now) return heldText(store, goalId);
  const decided = decisionsSince(store, goalId).map(
    (v) => `- ${v.parts ? `${cut(v.parts.join(", "), 100)}: ` : ""}“${cut(v.words, 300)}”`,
  );
  return [
    [
      `The agreed result is version ${now.version}. If a part can't or shouldn't be made as agreed, ask first with goal_report "question" and \`parts\`; "done" takes the version and \`deviations\`.`,
      ...(decided.length > 0
        ? [`The owner decided since the approval:\n${decided.join("\n")}`]
        : []),
      ...(now.files.length > 0
        ? [
            `Agreed text: ${now.files.map(({ path }) => path).join(", ")}. The board keeps a copy (goals "agreed" with goalId ${goalId}).`,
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
const cut = (value: string, length: number) =>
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

/** Plans the owner accepted, which can be compared word for word. */
export const plansAmong = (files: readonly string[]) =>
  files.filter((file) => {
    try {
      return /\.(md|txt)$/i.test(file) && statSync(file).size <= LONGEST;
    } catch {
      return false;
    }
  });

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
    const decided = versions.slice(kept + 1).flatMap((v) => v.parts ?? []);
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
      return left > 0 || decided.some((part) => names(part, heading)) ? [] : [line];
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

/** Files a gated task showed the owner become part of what they agreed. */
export function keepAccepted(store: GoalStore, task: GoalTask, words: string): void {
  const paths = plansAmong(task.files);
  if (paths.length > 0)
    agree(store, { goalId: task.goalId, words, parts: null, files: keepFiles(paths) });
}
