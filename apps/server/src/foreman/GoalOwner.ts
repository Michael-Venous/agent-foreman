import {
  ASKS,
  NO,
  cut,
  heldReminder,
  names,
  numbersIn,
  plain,
  quotedFrom,
  sentences,
  shared,
  wordsIn,
} from "./GoalAgreed.ts";
import { stamp, type Said } from "./GoalReview.ts";
import type { GoalItem, GoalStore, GoalTask, OwnerWord } from "./GoalStore.ts";
import { bareYes, hear, resumes, type Heard } from "./GoalWords.ts";

/**
 * The owner's latest word counts, wherever they say it. `GoalWords` reads what kind of word it is;
 * this says what on the board it is about.
 */

export const APPROVED_ON_BOARD = "Approved on the board";

const FINISHED = new Set<GoalTask["status"]>(["done", "cancelled"]);

/** What needs a yes that names it: publishing, contacting someone and spending. */
const PUBLISHES =
  /\b(publish|upload|releas|launch|submit|online|go(?:es)? live|ship|post(?!er|pone|-?process)|public|deploy|announc|tweet|push (?:it )?live)\w*/i;
const CONTACTS =
  /\b(?:(?:e-?mail|contact|reply|invit)\w*|dm\b|(?:messag|text|send|writ|shar)(?:e|es|ing)?(?: \w+)? (?:to )?(?!me\b|us\b)(?:the|a|an|it|them|him|her|his|our|my|this|that)\b)/i;
const SPENDS =
  /\$\s?\d|\b(?:buy|book(?:ing)?\b|upgrad|paid|purchas|pay(?!load)|spend|rent|subscri|licen[cs]|hir(?:e|ing)|top(?:ping)? up|(?<!in )order(?!ed| of))\w*/i;
const STRICT = [PUBLISHES, CONTACTS, SPENDS];
export const strict = (text: string) => STRICT.some((action) => action.test(text));
export const bothName = (a: string, b: string) =>
  STRICT.some((action) => action.test(a) && action.test(b));
const stems = (text: string, action: RegExp) =>
  [...text.matchAll(new RegExp(action, "gi"))].map((m) => m[0].toLowerCase().slice(0, 4));
/** A place that isn't the public one. "Upload it here" publishes nothing. */
const ELSEWHERE =
  /\b(?:here|for me|to me|folder|drive|dropbox|disk|local(?:ly)?|privately|unlisted)\b/i;
/** Both name the same step, not just one of its kind: "upload it here" is no yes to publishing. */
const sameStep = (asked: string, words: string) =>
  STRICT.some(
    (action) => shared(new Set(stems(asked, action)), new Set(stems(words, action))).length > 0,
  ) &&
  (!ELSEWHERE.test(words) || ELSEWHERE.test(asked));
/** Asks for leave, so only a yes or a go answers it. */
const LEAVE = /\b(?:may|can|could|should|shall) (?:i|we)\b|\bok(?:ay)? (?:to|if)\b/i;
/** "Continue while I think about the box" is no yes to the box. */
const UNSURE =
  /\b(while|until|till|unless|before|after|once|when|if|later|think|thinking|maybe|depends)\b/i;
/** "Full judgment" also covers what the work has to buy, where it is about that. */
const TRUSTS = /\bfull (?:judge?ment|ownership|permission)\b/i;
const CLEAR = /^\W*(?:no|nope|don['’]?t|do not|never|not)\b|\b(?:approved?|accept(?:ed)?)\b/i;
/** Closes the question too, but lets nothing go on. */
export const refuses = (heard: readonly Heard[]) =>
  heard.some((h) =>
    /(?:\b(?:no|nope|not|never|dont|cant|cannot|without|nothing|none|skip|instead|myself)|n['’]t)\b/i.test(
      h.words,
    ),
  );
/** A clear yes to what was asked, so the step it was about may go on. */
export const saysYes = (text: string) => {
  const heard = hear(text);
  return (
    !refuses(heard) &&
    !sentences(text).some((line) => ASKS.test(line)) &&
    (bareYes(text) || heard.some((h) => h.kind === "go" && !UNSURE.test(h.words)))
  );
};
/** A yes to this question. "Continue without renting" is none to "May I rent the box?" */
export const agreesTo = (question: string, text: string) =>
  saysYes(text) &&
  (!strict(question) ||
    sentences(text).every(bareYes) ||
    hear(text).some(
      (h) =>
        h.kind === "go" &&
        (sameStep(question, h.words) || (SPENDS.test(question) && TRUSTS.test(h.words))),
    ));
/** The owner's answer to "Go on with it?", or null when it is neither yes nor no. */
export const goesOn = (text: string): boolean | null => {
  const heard = hear(text);
  if (
    /^\W*(?:no|nope|not|don['’]?t)\b|\b(?:later|tomorrow|paused?|wait|leave it)\b/i.test(text) ||
    heard.some((h) => h.kind === "pause" || h.kind === "before")
  )
    return false;
  return /^\W*(?:yes|yeah|yep|yup|sure)\b/i.test(text) ||
    sentences(text).every(bareYes) ||
    heard.some((h) => h.kind === "go" && resumes(h.words))
    ? true
    : null;
};
/** Whether these words approve finished work. "The last shot is too dark" doesn't. */
export const approvesWork = (text: string, title: string) => {
  const heard = hear(text);
  const lines = sentences(text);
  if (refuses(heard) || lines.some((line) => ASKS.test(line) || UNSURE.test(line))) return false;
  return (
    lines.some(
      (line) => bareYes(line) || /\b(?:approved?|accept(?:ed)?|sign(?:ed)? off)\b/i.test(line),
    ) ||
    (saysYes(text) && sameThing(title, text) > 0)
  );
};
/** A bare yes or go doesn't say which. */
const OPEN = /\b(?:which|what|how|who|where|when|or)\b/i;

/** Marks the board's own question whether a paused task goes on. */
const STILL_PAUSED = "paused";
export const asksToGoOn = (item: Pick<GoalItem, "kind" | "about">) =>
  item.kind === "question" && item.about === STILL_PAUSED;
/** An order in a paused task's chat doesn't say whether the task goes on, so the owner is asked once. */
export function askStillPaused(store: GoalStore, task: GoalTask): void {
  const { id } = store.addItem({
    ...{ goalId: task.goalId, taskId: task.id, kind: "question", about: STILL_PAUSED },
    text: `“${task.title}” is still paused. Go on with it?`,
  });
  store.updateTask(task.id, { pause: { ...task.pause!, asked: id } });
}
/** The button, a go or a newer pause answers it too. */
export function closeStillPaused(store: GoalStore, taskId: string, answer: string): void {
  const task = store.getTask(taskId);
  if (!task) return;
  for (const item of store.listItems(task.goalId))
    if (item.taskId === taskId && item.status === "open" && asksToGoOn(item))
      if (task.pause?.asked !== item.id) store.closeItem(item.id, answer);
}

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
const namesOnly = (a: string, words: string) => sameStep(a, words) && objects(words).size === 0;
/** Said in another chat, "publish it" is about something there. */
export const namesThing = (words: string) => !strict(words) || objects(words).size > 0;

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
          ((sameStep(item.text, h.words) &&
            shared(objects(item.text), objects(h.words)).length > 0) ||
            (SPENDS.test(item.text) && TRUSTS.test(h.words) && !strict(h.words))),
      )
    );
  return (
    (yes && told.some((h) => h.kind === "go") && lines.every(bareYes)) ||
    near.some(
      (h) =>
        (h.kind === "go" || !LEAVE.test(item.text) || CLEAR.test(h.words)) &&
        (first || sameThing(item.text, h.words) >= 2),
    )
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

// A reply to a list of open questions ------------------------------------------------------------

const RECOMMENDED = "(?:recommendations?|recommended(?: (?:ones|answers?|options?))?)";
const WHOLE = "(?:all|both|everything|them|these|those|each)";
/** "Proceed with recommendation on all" or "approve all", and nothing else. "Ok" alone is neither. */
const TAKES_ALL = new RegExp(
  `^(?:(?:ok|okay|yes|yeah|yep|sure|please|great|perfect|good|then|and|just) )*(?:${[
    `(?:(?:proceed|go|go ahead|continue|agreed?|do|use|follow)(?: with)?|approved?|accept|allow|yes to)(?: (?:all|both))?(?: of)?(?: (?:your|my|the|these|those))? ${RECOMMENDED}`,
    `(?:approved?|accept|allow|yes to|yes on) (?:all|both|everything)(?: of)?(?: (?:them|these|those))?`,
    `(?:all|both) (?:approved|allowed|accepted)`,
  ].join(
    "|",
  )})(?: (?:on|for|to) ${WHOLE}(?: of)?(?: (?:them|these|those))?)?(?: (?:cards|items|questions))?(?: (?:please|now|thanks|thank you))*$`,
);
const TAKES_ONE =
  /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|fine|please|allow(?:ed)?|approved?|accept(?:ed)?|go|go ahead|go for it|do it|proceed|agreed?|(?:as |with )?(?:your |the )?recommend(?:ed|ation)|it|this|that)(?: |$))+$/;
/** "Recommend Yes", but not "recommend yes if the tests pass". */
const FOR_IT =
  /\brecommend(?:s|ed|ing|ation)?\b(?: is)?[^\w\n]{1,4}(?:(?:to|a|you|we) )*(?:yes|allow|accept|approv)(?:e|ing)?\b([^.!?\n]*)/gi;
const AGAINST =
  /\b(?:not|never|no longer|n['’]t|nobody|cannot) (?:\w+ )?recommend|\brecommend(?:s|ed|ing|ation)?\b(?: is)?[^\w\n]{1,4}(?:(?:to|a|you|we) )*(?:no|not|against|reject|declin|keep|wait|hold|stop|paus|den[yi]|refus)\w*/i;
const DEPENDS =
  /\b(?:if|once|unless|until|till|after|when|but|except|provided|assuming|depending|later|only (?:if|after|once|when|for|the))\b/i;
const recommendsYes = (text: string) => {
  const found = [...text.matchAll(FOR_IT)];
  return found.length > 0 && !AGAINST.test(text) && !found.some((m) => DEPENDS.test(m[1]!));
};
/** A yes to "keep it as agreed?" allows no change. */
const KEEPS =
  /(?:^|[.!:,]\s+)\W*(?:(?:should|shall|do|may|can) (?:i|we|you) (?:want (?:me |us )?to )?)?(?:keep|stick|stay|leave)\b[^.!?\n]*\?/i;

interface Listed {
  readonly number: number | null;
  readonly head: string;
  readonly text: string;
}
/** The points of a list at its outer level, each with what is indented below it. */
function listed(message: string): readonly Listed[] {
  const points: Array<{ number: number | null; lines: string[] }> = [];
  let open = false;
  for (const raw of message.replace(/```[\s\S]*?(```|$)/g, "").split("\n")) {
    const line = raw.replaceAll(/[*`]/g, "");
    const point = /^ ?(?:(\d{1,2})[.)]|[-•])\s+(\S.*)$/.exec(
      // "* point" lost its mark above.
      /^ ?\*\s/.test(raw) ? `- ${line.trim()}` : line,
    );
    if (point) {
      points.push({ number: point[1] ? Number(point[1]) : null, lines: [point[2]!] });
      open = true;
    } else if (open && /^\s+\S/.test(raw)) points.at(-1)!.lines.push(line.trim());
    else if (line.trim() !== "") open = false;
  }
  return points.map(({ number, lines }) => ({ number, head: lines[0]!, text: lines.join("\n") }));
}

export interface Asked {
  readonly id: string;
  /** Its goal, its task and its text, for a list that calls it by name. */
  readonly name: string;
  readonly from: number;
  readonly until: number;
}
/** What the owner was asked and when, so that a list is read as it was when they answered it. */
export const askedOwner = (store: GoalStore): readonly Asked[] =>
  store.listGoals().flatMap((goal) =>
    goal.items
      .filter((i) => i.kind === "question" && !i.forManager)
      .map((i) => ({
        id: i.id,
        name: `${goal.title} ${goal.tasks.find((t) => t.id === i.taskId)?.title ?? ""} ${i.text}`,
        from: i.createdAt,
        until: i.status === "open" ? Infinity : (i.closedAt ?? 0),
      })),
  );

const ITEM = /\bi-[a-z0-9]{4,}\b/gi;
const idsIn = (text: string) => new Set((text.match(ITEM) ?? []).map((id) => id.toLowerCase()));
/** Whether this point asks about that item: by its id, or by a name that fits no other one of that time. */
function presents(point: Listed, id: string, asked: readonly Asked[]): boolean {
  const ids = idsIn(point.head).size > 0 ? idsIn(point.head) : idsIn(point.text);
  if (ids.size > 0) return ids.has(id) && (ids.size === 1 || idsIn(point.head).size > 0);
  const label = wordsIn(point.head.split(/[:(]|\s[–—-]\s/)[0]!);
  for (const word of ["card", "question", "decision", "check"]) label.delete(word);
  if (label.size === 0 || label.size > 6) return false;
  const fits = asked.filter((a) => shared(label, wordsIn(a.name)).length === label.size);
  return fits.length === 1 && fits[0]!.id === id;
}

/** The numbered lines of a reply such as "1. not home 2. allow". Null when anything else is in it. */
function numbered(text: string): ReadonlyMap<number, string> | null {
  const lines = text
    .split(/\n+|\s+(?=\d{1,2}[.)]\s)/)
    .map((line) => line.trim())
    .filter(Boolean);
  const found = new Map<number, string>();
  for (const line of lines) {
    const [, number, words] = /^#?(\d{1,2})\s*(?:[.):–-]\s*|\s)(\D.*)$/.exec(line) ?? [];
    if (!number || found.has(Number(number))) return null;
    found.set(Number(number), words!);
  }
  return found.size > 0 ? found : null;
}

const TAKES_BACK =
  /^\W*(?:no|nope|wait|stop|hold|cancel|undo|don['’]?t|do not|not|never ?mind|actually|scratch that|except)\b/i;

/**
 * The owner's yes to a list that a session had just given them: "proceed with recommendations", or
 * "2. allow" under its numbers. The list says what the yes is about, so it has to name the item,
 * recommend yes without a condition, and stand right above the reply. It never covers more than the
 * item's own parts.
 */
export function listedYes(
  said: readonly Said[],
  /** What passes the reply on. It has to quote it, as any other words of the owner. */
  text: string,
  item: Pick<GoalItem, "id" | "text" | "parts" | "createdAt" | "forManager">,
  asked: readonly Asked[],
): { readonly parts: readonly string[]; readonly words: string } | null {
  if (!item.parts?.length || item.forManager) return null;
  const question = sentences(item.text).filter((line) => line.endsWith("?"));
  if (KEEPS.test(item.text)) return null;
  const replies = said.flatMap((message) => {
    const { before } = message;
    // It was asked, then listed, then answered.
    if (!before || !(Date.parse(before.at) > item.createdAt) || !(message.at > before.at))
      return [];
    const all = TAKES_ALL.test(plain(message.text));
    const lines = all ? null : numbered(message.text);
    if (!all && !lines) return [];
    const at = Date.parse(before.at);
    const then = asked.filter((a) => a.from < at && a.until > at);
    const points = listed(before.text);
    const about = points.filter((point) => presents(point, item.id, then));
    return about.length > 0 ? [{ message, lines, points, about }] : [];
  });
  // Their newest reply about it counts, whatever it says.
  const last = replies.at(-1);
  if (!last || last.about.length !== 1) return null;
  const { message, lines, points } = last;
  const point = last.about[0]!;
  if (quotedFrom([message], text, item.createdAt, true).length === 0) return null;
  if (!recommendsYes(point.text) || KEEPS.test(point.text)) return null;
  const line = lines && point.number !== null ? lines.get(point.number) : undefined;
  if (lines) {
    if (!line || !TAKES_ONE.test(plain(line))) return null;
    // Two lists with the same numbers don't say which one is meant.
    if (points.filter((p) => p.number === point.number).length !== 1) return null;
  } else if (
    /\bboth\b/i.test(message.text) &&
    points.filter((p) => recommendsYes(p.text)).length !== 2
  )
    return null;
  // A part or a price to pay, publish or send has to be in the list in the same words.
  const named = (asks: string) =>
    STRICT.every((action) => {
      const steps = new Set(stems(asks, action));
      return steps.size === 0 || shared(steps, new Set(stems(point.text, action))).length > 0;
    });
  const costs = question.filter((q) => CONTACTS.test(q) || SPENDS.test(q));
  if (![...item.parts, ...costs].every(named)) return null;
  const later = said.findLast(
    (m) =>
      m.at > message.at &&
      ((m.thread === message.thread && TAKES_BACK.test(m.text)) ||
        m.text.toLowerCase().includes(item.id) ||
        sentences(m.text).some(
          (line) => !ASKS.test(line) && item.parts!.some((part) => names(part, line)),
        )),
  );
  if (later)
    throw new Error(
      `Nothing was saved. The owner wrote again after that list: “${cut(later.text, 300)}”. Quote what they decided on ${item.id} there, or ask them.`,
    );
  // Kept as the decision, so it has to read as a yes without the list.
  return {
    parts: item.parts,
    words: `Yes to all of it: “${line ?? message.text.trim()}”, to ${item.id} in the list right above it.${
      question.some((q) => PUBLISHES.test(q)) ? " Publishing still waits for its own yes." : ""
    }`,
  };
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
        ? (asked ? bothName(w.words, about) : sameStep(w.words, about)) &&
          (!ELSEWHERE.test(about) || ELSEWHERE.test(w.words)) &&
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
