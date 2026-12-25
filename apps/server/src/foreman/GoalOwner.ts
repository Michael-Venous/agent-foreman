import {
  ASKS,
  NO,
  cut,
  heldReminder,
  names,
  numbersIn,
  plain,
  sentences,
  shared,
  wordsIn,
} from "./GoalAgreed.ts";
import { stamp, type Said } from "./GoalReview.ts";
import type { GoalItem, GoalStore, GoalTask, OwnerWord } from "./GoalStore.ts";
import { bareYes, hear, type Heard } from "./GoalWords.ts";

/**
 * The owner's latest word counts, wherever they say it. `GoalWords` reads what kind of word it is;
 * this says what on the board it is about.
 */

export const APPROVED_ON_BOARD = "Approved on the board";

const FINISHED = new Set<GoalTask["status"]>(["done", "cancelled"]);

/** What needs a yes that names it: publishing, contacting someone and spending. */
const PUBLISHES =
  /\b(publish|upload|releas|launch|go(?:es)? live|ship|post(?!er|pone|-?process)|public|deploy|announc|tweet|push (?:it )?live)\w*/i;
const CONTACTS =
  /\b(?:(?:e-?mail|contact|reply|invit)\w*|(?:messag|text|send|writ|shar)(?:e|es|ing)?(?: \w+)? (?:to )?(?!me\b|us\b)(?:the|a|an|it|them|him|her|his|our|my|this|that)\b)/i;
const SPENDS =
  /\b(?:buy|purchas|pay(?!load)|spend|rent|subscri|licen[cs]|hir(?:e|ing)|top(?:ping)? up|(?<!in )order(?!ed| of))\w*/i;
const STRICT = [PUBLISHES, CONTACTS, SPENDS];
export const strict = (text: string) => STRICT.some((action) => action.test(text));
export const bothName = (a: string, b: string) =>
  STRICT.some((action) => action.test(a) && action.test(b));
/** "Continue while I think about the box" is no yes to the box. */
const UNSURE =
  /\b(while|until|till|unless|before|after|once|when|if|later|think|thinking|maybe|depends)\b/i;
/** "Full judgment" also covers what the work has to buy, where it is about that. */
const TRUSTS = /\bfull (?:judge?ment|ownership|permission)\b/i;
const CLEAR = /^\W*(?:no|nope|don['’]?t|do not|never|not)\b|\b(?:approved?|accept(?:ed)?)\b/i;
/** Closes the question too, but lets nothing go on. */
export const refuses = (heard: readonly Heard[]) =>
  heard.some((h) => /(?:\b(?:no|nope|not|never|dont|cant|cannot)|n['’]t)\b/i.test(h.words));
/** A clear yes to what was asked, so the step it was about may go on. */
export const saysYes = (text: string) => {
  const heard = hear(text);
  return (
    !refuses(heard) &&
    !sentences(text).some((line) => ASKS.test(line)) &&
    (bareYes(text) || heard.some((h) => h.kind === "go" && !UNSURE.test(h.words)))
  );
};
/** A bare yes or go doesn't say which. */
const OPEN = /\b(?:which|what|how|who|where|when|or)\b/i;

/** What it is about, without the words that every pause and approval has. */
const topic = (value: string) => {
  const words = new Set([...wordsIn(value), ...numbersIn(value)]);
  for (const word of [
    ...["pause", "wait", "stop", "hold", "ask", "tell", "approve", "approval", "approved"],
    ...[
      "accept",
      "ahead",
      "continue",
      "proceed",
      "confirm",
      "permission",
      "judgment",
      "sign",
      "yet",
    ],
  ])
    words.delete(word);
  return words;
};
/** The thing itself, without "publish" or "rent". */
const objects = (value: string) =>
  topic(STRICT.reduce((text, action) => text.replace(new RegExp(action, "gi"), " "), value));
export const sameThing = (a: string, b: string) => shared(topic(a), topic(b)).length;

/** "Rent it" names the same action and nothing else. */
const namesOnly = (a: string, words: string) => bothName(a, words) && objects(words).size === 0;

/** Whether what the owner just said answers this question. When unsure it stays open. */
export function settles(
  item: Pick<GoalItem, "text">,
  heard: readonly Heard[],
  text: string,
  /** It is their first message since it was asked, in the chat of the session that asked. */
  first: boolean,
  /** It is the only one open. */
  alone: boolean,
  /** No other open one asks to publish, contact or spend too. */
  only = alone,
): boolean {
  const told = heard.filter((h) => h.kind === "go" || h.kind === "decision");
  if (told.length === 0) return false;
  const near = told.filter((h) => !UNSURE.test(h.words) && sameThing(item.text, h.words) > 0);
  const lines = sentences(text);
  const yes =
    first &&
    alone &&
    !OPEN.test(item.text) &&
    told.length === heard.length &&
    !lines.some((line) => ASKS.test(line));
  if (strict(item.text))
    return (
      // "Ok, show me the plan first" is no yes, and "go on with the videos" publishes none.
      (yes && lines.every(bareYes)) ||
      (first && alone && told.some((h) => refuses([h]) && bothName(item.text, h.words))) ||
      (only && told.some((h) => h.kind === "go" && namesOnly(item.text, h.words))) ||
      near.some(
        (h) =>
          (h.kind === "go" || CLEAR.test(h.words)) &&
          ((bothName(item.text, h.words) &&
            shared(objects(item.text), objects(h.words)).length > 0) ||
            (SPENDS.test(item.text) && TRUSTS.test(h.words) && !strict(h.words))),
      )
    );
  return (
    (yes && told.some((h) => h.kind === "go")) ||
    (first && near.length > 0) ||
    near.some((h) => sameThing(item.text, h.words) >= 2)
  );
}

/** Whether quoted words can be the answer. "Which box and why?" is none to "May I rent the box?" */
export function canAnswer(item: Pick<GoalItem, "text">, words: string, heard: readonly Heard[]) {
  if (heard.length > 0 || /^\W*(?:yes|yeah|yep|no|nope|sure|ok)\b/i.test(words)) return true;
  const lines = sentences(words);
  return lines.some((line) => !ASKS.test(line) && (!strict(item.text) || NO.test(line)));
}

/** "Approved" or "I approve the film", with nothing in it that is about something else. */
export function approves(text: string, what: string): boolean {
  const lines = sentences(text);
  if (lines.length !== 1 || text.trim().split(/\s+/).length > 12) return false;
  if (
    !/^\W*(?:(?:yes|ok|okay|great|perfect|looks good|i)[\s,.!]+)*(?:approved?|accept(?:ed)?)\b/i.test(
      text,
    )
  )
    return false;
  if (ASKS.test(text) || UNSURE.test(text) || /\b(?:but|except|not|n['’]?t|if|once)\b/i.test(text))
    return false;
  const [said, own] = [topic(text), topic(what)];
  for (const word of ["look", "yeah", "perfect"]) said.delete(word);
  return [...said].every((word) => own.has(word));
}

export interface Quoted {
  readonly message: Said;
  readonly quotes: readonly string[];
}

const DAY = 86_400_000;
/**
 * The owner's messages that a text quotes in quotation marks. Short quotes are easily someone
 * else's words, so they have to be most of a sentence of the last day.
 */
export function ownerQuotes(
  said: readonly Said[],
  text: string,
  now: number,
): { readonly found: readonly Quoted[]; readonly missed: readonly string[] } {
  const found = new Map<Said, string[]>();
  const missed: string[] = [];
  for (const match of text.matchAll(/“([^”]+)”|"([^"\n]+)"/g))
    for (const quote of (match[1] ?? match[2])!.split(/…|\.{3}/)) {
      const words = plain(quote);
      if (!words) continue;
      const count = words.split(" ").length;
      const message = said.findLast((m) => {
        if (!` ${plain(m.text)} `.includes(` ${words} `)) return false;
        if (count >= 4) return true;
        return (
          now - Date.parse(m.at) < DAY &&
          sentences(m.text).some((line) => {
            const whole = plain(line);
            return ` ${whole} `.includes(` ${words} `) && count * 2 >= whole.split(" ").length;
          })
        );
      });
      if (message) found.set(message, [...(found.get(message) ?? []), quote.trim()]);
      else missed.push(quote.trim());
    }
  return {
    found: [...found].map(([message, quotes]) => ({ message, quotes })),
    missed,
  };
}

/** The whole sentences that a quote is from, so that "publish it" can't lose its "don't". */
export function wholeWords({ message, quotes }: Quoted): string {
  const lines = sentences(message.text);
  const parts = lines.map(plain);
  const all = ` ${parts.join(" ")} `;
  const kept = new Set<number>();
  for (const quote of quotes) {
    const from = all.indexOf(` ${plain(quote)} `);
    if (from < 0) return message.text;
    const to = from + plain(quote).length;
    let at = 0;
    parts.forEach((part, i) => {
      if (part && at <= to - 1 && at + part.length > from) kept.add(i);
      at += part.length + 1;
    });
  }
  return lines.filter((_, i) => kept.has(i)).join("\n");
}

const placeOf = (at: number, link: string | null | undefined) =>
  `${stamp(at)}${link ? `, ${link}` : ""}`;

/** Added below a message whose sender quotes the owner. Nothing in it is taken on trust. */
export const ownerMark = (found: readonly Quoted[]): readonly string[] =>
  found.length === 0
    ? []
    : [
        `The owner's own words, found by code: ${found
          .map(
            ({ message, quotes }) =>
              `${quotes.map((q) => `“${cut(q, 80)}”`).join(" ")} (${placeOf(Date.parse(message.at), message.link ?? message.where)})`,
          )
          .join(
            "; ",
          )}. They cover only what they say, and lift an older “pause” or “wait for my approval” on the same thing. The rest is the sender's.`,
      ];

export const wordText = (word: OwnerWord) =>
  `“${cut(word.words, 300)}” (${word.by === "owner" ? "" : "the manager, "}${placeOf(word.at, word.link)})`;

const stepsOf = (task: GoalTask) => task.words.filter((w) => w.kind === "before");

/** Steps that this go lifts, because it is newer and about the same thing. */
export function liftSteps(
  store: GoalStore,
  taskId: string,
  about: string,
  at: number,
  /** The question that was answered yes. */
  asked = false,
): boolean {
  const task = store.getTask(taskId);
  if (!task || (!asked && UNSURE.test(about))) return false;
  const left = task.words.filter(
    (w) =>
      w.kind !== "before" ||
      w.at >= at ||
      // "Rent the box for the videos" is no yes to publishing them.
      !(strict(w.words)
        ? bothName(w.words, about) &&
          (shared(objects(w.words), objects(about)).length > 0 ||
            objects(about).size === 0 ||
            (asked && objects(w.words).size === 0))
        : sameThing(w.words, about) > 0),
  );
  if (left.length === task.words.length) return false;
  store.updateTask(taskId, { words: left });
  return true;
}

export const addWord = (store: GoalStore, taskId: string, word: OwnerWord) => {
  const words = store.getTask(taskId)?.words ?? [];
  if (!words.some((w) => w.kind === word.kind && w.words === word.words))
    store.updateTask(taskId, { words: [...words, word].toSorted((a, b) => a.at - b.at) });
};

/** Says something of its own, unlike "looks good" or "do it". */
export const saysMore = (words: string) => topic(words).size > 0;

/** What the owner said in chat, for a session that may not remember it. */
export function wordsLines(task: GoalTask): readonly string[] {
  const steps = stepsOf(task);
  const decided = task.words.filter((w) => w.kind === "decision" && w.thread !== null);
  return [
    ...(steps.length > 0
      ? [
          `This step waits for the owner, so ask first:\n${steps.map((w) => `- ${wordText(w)}`).join("\n")}`,
        ]
      : []),
    ...(decided.length > 0
      ? [
          `The owner said in this session's chat, newest last. It counts before anything older here:\n${decided
            .map((w) => `- ${wordText(w)}`)
            .join("\n")}`,
        ]
      : []),
  ];
}

/** What earlier work left for this task. */
export const leftTo = (store: GoalStore, taskId: string) =>
  store.openLeftovers().filter((i) => i.fixId === taskId);

/** What the board keeps for a session's next turn, so that it and the board agree. */
export function boardReminder(store: GoalStore | null, threadId: string, now = Date.now()): string {
  if (!store) return "";
  const held = heldReminder(store, threadId);
  const tasks = store.tasksOfThread(threadId);
  const paused = tasks.find((t) => t.pause !== null);
  const steps = tasks.filter((t) => !FINISHED.has(t.status)).flatMap(stepsOf);
  const open = store.questionsOfThread(threadId).filter((i) => i.parts === null);
  const approved = tasks
    .flatMap((t) => t.words.map((word) => ({ title: t.title, word })))
    .findLast(({ word }) => word.words === APPROVED_ON_BOARD && now - word.at < 2 * DAY);
  return [
    ...(held ? [held] : []),
    ...(paused
      ? [
          `[“${paused.title}” is paused: ${wordText(paused.pause!)}. Do only what the owner asks here.]`,
        ]
      : []),
    ...(steps.length > 0 ? [`[Waits for the owner's OK: ${steps.map(wordText).join("; ")}]`] : []),
    ...(open.length > 0
      ? [
          `[Your open questions: ${open.map((i) => `${i.id} “${cut(i.text, 100)}”`).join("; ")}. If the owner answers one here, send goal_report "answered" with their exact words.]`,
        ]
      : []),
    ...(approved
      ? [
          `[The owner approved “${approved.title}” on the board, ${stamp(approved.word.at)}. Don't ask for it again.]`,
        ]
      : []),
  ].join("\n");
}

/** The unfinished task that a loose end names, by its id, its title, or "Final render task: …". */
export function namedTask(tasks: readonly GoalTask[], item: GoalItem): GoalTask | null {
  const later = tasks.filter(
    (t) =>
      t.id !== item.taskId && t.kind === "work" && !FINISHED.has(t.status) && t.status !== "gate",
  );
  const byId = later.find((t) => item.text.includes(t.id));
  if (byId) return byId;
  const text = ` ${plain(item.text)} `;
  const titled = later.filter(
    (t) => plain(t.title).split(" ").length >= 3 && text.includes(` ${plain(t.title)} `),
  );
  if (titled.length === 1) return titled[0]!;
  const label = /^\W*([^:\n]{3,60}?)\s+task\s*:/i.exec(item.text)?.[1];
  const words = label ? wordsIn(label) : new Set<string>();
  if (words.size === 0) return null;
  const fits = later.filter((t) => shared(words, wordsIn(t.title)).length === words.size);
  const here = fits.filter((t) => t.goalId === item.goalId);
  if (here.length > 0) return here.length === 1 ? here[0]! : null;
  return fits.length === 1 && words.size > 1 ? fits[0]! : null;
}

/** Whether "pause the drift film" names this task or its goal. */
export const isNamed = (titles: readonly string[]) => (name: string) =>
  titles.some(
    (title) =>
      names(title, name) ||
      (topic(name).size > 0 && [...topic(name)].every((w) => topic(title).has(w))),
  );
