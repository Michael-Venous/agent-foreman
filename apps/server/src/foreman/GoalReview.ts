import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { GoalTask } from "./GoalStore.ts";

/**
 * The one independent reviewer: a fresh Opus 5.6 that looks at costly work before it starts and at
 * work that stalled. It can read files but change nothing, and it only advises. When it runs, how
 * often it was wrong and what came of it: ~/Assistant/research/reviews.
 */

/** Tested on past tasks (~/Assistant/research/reviews/past), so change it only with a new test. */
export const PROMPT = `You're the independent reviewer. You didn't plan or do this work. Read only: change nothing, message nobody, start no device jobs. Take about 10 minutes.

Ask whether this work, as planned, will get the owner what they asked for, in the least time. Check what the plan depends on at its source; a summary isn't proof. Consider: the riskiest assumption and whether a cheap test comes first; whether it fixes the cause or patches a symptom; whether comparisons are fair and show every measure that got worse; whether it still fits the owner's latest words; what could be left out.

If the work has already started and has numbers: has the thing the owner asked for improved? "Change" needs two flat or worse rounds on it, or a plan that can't reach it.

"Nothing worth changing" is a good answer. Otherwise give at most three points, worst first, each with its source, what it costs if ignored, and what to do. Say what you couldn't check. Last line: \`VERDICT: GO\`, \`VERDICT: CHANGE\` or \`VERDICT: ASK OWNER\`.`;

export type Verdict = "go" | "change" | "ask owner";
// Only a verdict on its own final line counts. Examples and objections in the
// body of a review must not give a publishing task the go-ahead.
const VERDICT = /(?:^|\r?\n)[ \t]*\**`?VERDICT:[ \t]*(GO|CHANGE|ASK OWNER)`?\**\.?\s*$/;
export function verdictOf(answer: string): Verdict | null {
  const found = VERDICT.exec(answer);
  return found ? (found[1]!.toLowerCase() as Verdict) : null;
}
export const withoutVerdict = (answer: string) => answer.replace(VERDICT, "").trim();

const POINT = /^[ \t>#*_-]*\d{1,2}[.)][*_]*\s+\S/;
const TO_DO =
  /\b(points?|fix(es)?|gaps?|things?|corrections?|additions?)\b.*\b(to (fix|close|do|add|fold)|before|minor|worst first)\b|\b(fold|add) (this|these|in)\b|^[ \t>*_-]*(do|to do|fix|what to do)\b[*_]*:/i;
const ADVICE_LENGTH = 2500;

/** What a reviewer who said go would still have done, or null when it only says why it is good. */
export function pointsOf(answer: string): string | null {
  const said = withoutVerdict(answer);
  if (verdictOf(answer) !== "go") return null;
  const lines = said.split(/\r?\n/);
  const first = lines.findIndex((line) => POINT.test(line) || TO_DO.test(line));
  if (first < 0) return null;
  const points = lines.slice(first).join("\n").trim();
  if (points.length <= ADVICE_LENGTH) return points;
  const end = points.lastIndexOf("\n", ADVICE_LENGTH);
  return `${points.slice(0, end > 0 ? end : ADVICE_LENGTH).trimEnd()}\n… The rest is in ~/Assistant/research/reviews/log.csv.`;
}

/** Lines of a brief that are for the board's own order, such as "Admin: moved from Film 49". */
const ADMIN = /^\s*(?:[-*]\s*)?\**(?:admin|administrative|board note)\**\s*:/i;
/** A brief as far as the work goes, so that tidying it up doesn't ask for another review. */
export const workIn = (brief: string) =>
  brief
    .split(/\r?\n/)
    .filter((line) => !ADMIN.test(line))
    .map((line) => line.replace(/^\s*(?:#{1,6}|[-*•])\s+/, ""))
    .join(" ")
    .replaceAll("**", "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Work that leaves the owner's machines. A wrong catch costs one review, a miss could publish the
 * wrong build. "Pack the release" and "post-processing" publish nothing.
 */
const PLACES =
  "stores?|gumroad|superhive|fab|patreon|blender extensions|youtube|instagram|tiktok|reddit|discord|(web)?site|customers?";
const PUBLISHES = [
  /\b(publish|upload|submit|announc|newsletter|go(es)? (live|public))/i,
  /(^|\band |, |& )(re-?)?(release|launch|deploy|ship)\b(?!-)/i,
  // "DLSS, post, fresh 4K review" is post-processing. "Post the clip" isn't.
  /(^|\band |, |& )(re-?)?post\b(?!-)(?!\s*(?:$|[,;&+/()•·|–—]|and\b|process|fx\b|effects?\b|work\b|passe?s?\b|production\b|grad|stack\b|chain\b))/i,
  /\b(put|push|post|list|send|release|deploy|ship|update|replace|change|swap)\b.*\b(public|live)\b/i,
  /\b(make|set)\b.*\b(public|live)$/i,
  new RegExp(
    `\\b(put|push|post|list|send|release|deploy|ship|update|replace|change|add|make|set|swap|email|message|reply)\\b.*\\b(${PLACES})\\b`,
    "i",
  ),
  /\b(email|message|reply|write to|contact)\b.*\b(buyers?|reviewers?)\b/i,
  /^\W*(?:e-?mail|dm|contact|invite)\s+(?!(?:sheets?|points?|forces?|shadows?|template|field|form|solver|patch|areas?)\b)\w/i,
  /\b(?:change|raise|lower|cut|drop|set|update|increase|reduce|discount)\b.*\b(?:pric(?:e|es|ing)|discount)\b/i,
];
/** A title that starts a render or bake, not one that names the render PC or its settings. */
const RENDERS = /(^|\band |, |[•·] )(?:4k )?(re-?)?(render|bake)s?\b(?! (?:pc|review|check)s?\b)/i;
const LONG_HOURS = 2;
/** A kept file, or a part of one, that says what a film tells. */
const STORY =
  /(?:^|[\s_.#-])(?:story(?:board)?|script|screenplay|treatment|plot|shot[ _-]?list)s?(?=$|[\s_.#-])/i;
const PROSE = /\.(?:md|txt|fountain|rst|html?|pdf|docx)(?:#|$)/i;
export const isStory = ({ path }: { readonly path: string }) =>
  PROSE.test(path) && STORY.test(path.slice(path.replace(/#.*$/, "").lastIndexOf("/") + 1));
/** Work that turns the story into pictures, not the writing of it. */
const PRODUCES =
  /\b(?:(?:re-?)?(?:renders?|bake)|animat\w*|film|shoot|produc(?:e|tion)|scenes?|shots?|sequences?|composit\w*|final (?:cut|edit))\b/i;
const WRITES = /^\W*(?:re-?)?(?:write|draft|outline|plan|review|research|storyboard)\b/i;
/** Passes over pictures that are there already. They change no story, unless the title also makes some. */
const FINISHES =
  /\b(?:dlss|denois\w*|upscal\w*|post(?:-?process\w*)?|grad(?:e|ing)|encod\w*|audio|sound|mix|captions?|subtitles?|staging)\b/i;
const NUMBERED = /\b(?:films?|scenes?|shots?|sequences?)\s*#?\d+/gi;
const produces = (title: string) =>
  PRODUCES.test(title) &&
  !WRITES.test(title) &&
  !(FINISHES.test(title) && !PRODUCES.test(title.replace(NUMBERED, " ")));
const FILM = /\b(?:films?|movies?|cinematic|episodes?|short (?:film|animation)|animated short)\b/i;
/** A film that is about to be made while the board keeps no story to compare it with. */
export const lacksStory = (
  goal: { readonly title: string; readonly result: string },
  task: Pick<GoalTask, "kind" | "title">,
  agreed: ReadonlyArray<{ readonly path: string }>,
) =>
  task.kind === "work" &&
  produces(task.title) &&
  FILM.test(`${goal.title} ${goal.result}`) &&
  !agreed.some(isStory);

/** The reviewer's account has nothing left, so asking again soon only fails again. */
export const outOfQuota = (error: Error) =>
  /\b(?:hit|reached|exceeded)\b[^.]*\b(?:limit|quota)\b|\b(?:usage|rate|weekly|session) limit\b|\bcredit balance\b/i.test(
    error.message,
  );

export type Reason = "publishes" | "story" | "renders" | "long" | "unknown";
/** Why a task is reviewed before it starts, or null for ordinary work. */
export function needsReview(
  task: Pick<GoalTask, "kind" | "title" | "judge"> &
    Partial<Pick<GoalTask, "devices" | "heavy" | "progress">>,
  /** The files kept of what the owner agreed. */
  agreed: ReadonlyArray<{ readonly path: string }> = [],
): Reason | null {
  if (task.kind === "check") return null;
  if (PUBLISHES.some((words) => words.test(task.title))) return "publishes";
  if (produces(task.title) && agreed.some(isStory)) return "story";
  if (RENDERS.test(task.title)) return "renders";
  const hours = task.judge?.hours;
  // Respect a decision already sent to the manager across a live policy change.
  if (task.progress?.start?.itemId) return hours === undefined ? "unknown" : "long";
  // A missing estimate alone says nothing about cost. A long deadline for a
  // device-free task (including a review) needn't trigger another reviewer.
  const costly = task.heavy || task.progress?.batch || task.progress?.qualification;
  if (hours === undefined) return costly || task.devices?.length ? "unknown" : null;
  if (!costly && task.devices?.length === 0) return null;
  return hours >= LONG_HOURS ? "long" : null;
}

const WHY: Record<Reason, string> = {
  publishes: `It hasn't started, and it publishes something. Also check the exact build, version and files it would put out against the owner's latest decision. "Go" needs both to match.`,
  story: `It hasn't started, and it makes part of a film whose story the owner agreed. Open the agreed story files named below and compare them with what the session will be told: the story, the characters, the ending and the visual direction. If any of those would change, or a refusal or policy limit was worked around with something else, answer "ask owner" and name what would change.`,
  renders: "It hasn't started, and it holds a long render or bake.",
  long: "It hasn't started, and it is planned to take hours.",
  unknown: `It hasn't started, and nobody said how long it takes. If it is clearly under ${LONG_HOURS} hours of work, answer "go" at once without looking further.`,
};

export const stamp = (at: number) =>
  `${new Date(at).toLocaleDateString("sv-SE")} ${new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;

/** What the board knows about a task that hasn't started. */
export const planSheet = (reason: Reason, told: string, now: number) =>
  [`It is ${stamp(now)}. ${WHY[reason]}`, `What its session will be told:\n<<<\n${told}\n>>>`].join(
    "\n\n",
  );

/** What the board knows about a task whose numbers stopped getting better. */
export const stallSheet = (rounds: string, told: string, now: number) =>
  [
    `It is ${stamp(now)}. This work has started, and it stopped getting better or used half its time.`,
    rounds,
    `What its session was told:\n<<<\n${told}\n>>>`,
  ].join("\n\n");

export interface Said {
  /** The message and the chat it is in, with a link to that chat. */
  readonly id?: string;
  readonly thread?: string;
  readonly link?: string;
  readonly at: string;
  readonly where: string;
  readonly text: string;
  /** What the session wrote right before it, when this is short enough to be a reply to that. */
  readonly before?: { readonly at: string; readonly text: string };
}
/** A longer message says itself what it is about. */
const REPLY_LENGTH = 400;
const cut = (line: string, length: number) =>
  line.length > length ? `${line.slice(0, length).trimEnd()}…` : line;

/** The owner's own messages in these chats, oldest first, so that nobody chooses among them. */
export function ownerWords(
  stateDir: string,
  threads: readonly string[],
  count = 25,
  since = 0,
): readonly Said[] {
  const db = new DatabaseSync(join(stateDir, "statev2.sqlite"), { readOnly: true });
  try {
    const rows = threads.flatMap((id) =>
      db
        .prepare(
          `SELECT m.message_id AS id, m.created_at AS at, json_extract(t.payload_json,'$.title') AS place,
            json_extract(m.payload_json,'$.text') AS body
          FROM orchestration_v2_projection_messages m
          JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
          WHERE m.thread_id = ? AND m.role = 'user'
            AND json_extract(m.payload_json,'$.createdBy') = 'user'
            AND json_extract(m.payload_json,'$.senderThreadId') IS NULL
            AND m.created_at > ? AND body NOT LIKE '[%' AND body NOT LIKE 'Background command%' AND trim(body) != ''
          ORDER BY m.created_at DESC LIMIT ?`,
        )
        .all(id, new Date(since).toISOString(), count)
        .map((r) => ({ ...r, thread: id })),
    );
    // The last thing the session wrote before it. Not when it was still being written, because the
    // owner can't have read all of it, and not when another message of theirs came in between.
    const above = db.prepare(
      `SELECT a.created_at AS at, a.updated_at AS written, a.streaming AS streaming,
          json_extract(a.payload_json,'$.text') AS body,
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages o
            WHERE o.thread_id = a.thread_id AND o.role = 'user' AND o.message_id != ?2
              AND o.created_at >= a.created_at AND o.created_at <= ?3
              AND json_extract(o.payload_json,'$.createdBy') = 'user'
              AND json_extract(o.payload_json,'$.senderThreadId') IS NULL
          ) AS spoken
        FROM orchestration_v2_projection_messages a
        WHERE a.thread_id = ?1 AND a.role = 'assistant' AND a.created_at < ?3
          AND trim(coalesce(json_extract(a.payload_json,'$.text'), '')) != ''
        ORDER BY a.created_at DESC LIMIT 1`,
    );
    const before = (said: Said): Pick<Said, "before"> => {
      if (said.text.length > REPLY_LENGTH) return {};
      const row = above.get(said.thread!, said.id!, said.at);
      return !row || row.streaming || row.spoken || String(row.written) > said.at
        ? {}
        : { before: { at: String(row.at), text: String(row.body) } };
    };
    return rows
      .map((r: Record<string, unknown>) => ({
        ...{ id: String(r.id), thread: String(r.thread) },
        ...{ at: String(r.at), where: String(r.place), text: String(r.body) },
      }))
      .toSorted((a, b) => a.at.localeCompare(b.at))
      .slice(-count)
      .map((said) => ({ ...said, ...before(said) }));
  } finally {
    db.close();
  }
}

/** The sessions that wrote to this one, which may pass on what the owner told them. */
export function sendersTo(stateDir: string, thread: string, since: number): readonly string[] {
  const db = new DatabaseSync(join(stateDir, "statev2.sqlite"), { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT DISTINCT json_extract(payload_json,'$.senderThreadId') AS sender
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ? AND role = 'user' AND created_at > ? AND sender IS NOT NULL`,
      )
      .all(thread, new Date(since).toISOString())
      .map((r) => String(r.sender));
  } finally {
    db.close();
  }
}

/** Everything the reviewer gets: always the same prompt, the board, and the owner's own words. */
export const reviewText = (sheet: string, said: readonly Said[], folder: string) =>
  [
    PROMPT,
    sheet,
    ...(said.length > 0
      ? [
          `The owner's latest messages in this session's chat and the manager's:\n${said
            .map(
              (s) =>
                `- ${stamp(Date.parse(s.at))}, ${s.where}: ${cut(s.text.replace(/\s+/g, " "), 500)}`,
            )
            .join("\n")}`,
        ]
      : []),
    `You start in ${folder}. You can read there, in ~/Assistant (INDEX.md says where things are), ~/Documents and ~/.cache/agent-work (worktrees and scratch). Commands that only read, such as ls and grep, work, and git log, show and diff for the repository you start in; anything else is refused.`,
  ].join("\n\n");

/**
 * Where the reviewer starts, which is the only place it can read Git history: the session's project,
 * or for sessions that start in the home folder the code project that the task names most.
 */
export function folderFor(
  stateDir: string,
  thread: string | null,
  text: string,
  home = homedir(),
): string {
  const db = new DatabaseSync(join(stateDir, "statev2.sqlite"), { readOnly: true });
  let root = "";
  try {
    const row =
      thread === null
        ? undefined
        : db
            .prepare(
              `SELECT p.workspace_root AS root FROM orchestration_v2_projection_threads t
              JOIN projection_projects p ON p.project_id = t.project_id WHERE t.thread_id = ?`,
            )
            .get(thread);
    root = String(row?.root ?? "");
  } finally {
    db.close();
  }
  const code = join(home, "Documents/code");
  if (root.startsWith(`${code}/`) && existsSync(root)) return root;
  const words = text.toLowerCase();
  const named = readdirSync(code, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => ({ name, count: words.split(name.toLowerCase()).length - 1 }))
    .filter(({ count }) => count > 0)
    .toSorted((a, b) => b.count - a.count)[0];
  return named ? join(code, named.name) : join(home, "Assistant");
}

export interface Review {
  readonly answer: string;
  /** New ones only; what it read again from its own cache costs little. */
  readonly tokens: number;
  readonly minutes: number;
}

const LONGEST_MS = 14 * 60_000;
/** Starts the reviewer without anyone's instructions, tools that change things or a saved session. */
export const runReview = (
  text: string,
  folder: string,
  places: readonly string[] = ["Assistant", "Documents", ".cache/agent-work"].map((p) =>
    join(homedir(), p),
  ),
): Promise<Review> =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const child = execFile(
      "claude",
      [
        ...["-p", "--model", "claude-opus-5-6", "--effort", "medium", "--setting-sources", ""],
        ...["--strict-mcp-config", "--no-session-persistence", "--output-format", "json"],
        ...["--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob,Bash"],
        ...["--allowedTools", ...places.map((p) => `Read(/${p}/**)`)],
        ...["--disallowedTools", "Read(**/.env)", "Read(**/.env.*)", "Read(**/*.key)"],
        ...["Read(**/*.pem)", "Read(**/credentials.json)", "Read(**/auth.json)"],
      ],
      {
        cwd: folder,
        env: { ...process.env, PATH: `${homedir()}/.local/bin:${process.env.PATH ?? ""}` },
        timeout: LONGEST_MS,
        maxBuffer: 10_000_000,
      },
      (error, stdout, stderr) => {
        try {
          let out: {
            readonly result?: string;
            readonly is_error?: boolean;
            readonly usage?: Readonly<Record<string, number>>;
          } = {};
          try {
            out = JSON.parse(stdout) as typeof out;
          } catch {
            // It ended before it could answer.
          }
          if (error || out.is_error || !out.result) {
            // The error itself only repeats the command.
            const why = error?.killed ? "it took too long" : out.result || stderr.trim();
            throw new Error(`The reviewer failed: ${why || "no answer"}`);
          }
          const used = (key: string) => out.usage?.[key] ?? 0;
          resolve({
            answer: out.result.trim(),
            tokens:
              used("input_tokens") + used("cache_creation_input_tokens") + used("output_tokens"),
            minutes: Math.round((Date.now() - started) / 6_000) / 10,
          });
        } catch (cause) {
          reject(cause as Error);
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);
  });

/** One line of the review log. `outcome` is left for the weekly look. */
export interface ReviewRow {
  readonly at: number;
  readonly taskId: string;
  readonly title: string;
  readonly trigger: string;
  readonly verdict: string;
  readonly found: string;
  readonly tokens: number;
  readonly minutes: number;
}
export const reviewLog = (home = homedir()) => join(home, "Assistant/research/reviews/log.csv");

const field = (value: string) =>
  /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** Splits CSV text into rows of fields; a quoted field may hold commas, quotes and line breaks. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [[]];
  for (const [, quoted, plain = "", end] of text.matchAll(
    /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/g,
  )) {
    rows.at(-1)!.push(quoted?.replaceAll('""', '"') ?? plain);
    if (end === "") break;
    if (end !== ",") rows.push([]);
  }
  return rows.filter((row) => row.length > 1);
}

const COLUMNS = "time,work,trigger,verdict,found,tokens,minutes,changed,outcome";

export function logReview(file: string, row: ReviewRow): void {
  const line = [
    stamp(row.at),
    `${oneLine(row.title)} (${row.taskId})`,
    row.trigger,
    row.verdict.toUpperCase(),
    oneLine(row.found),
    String(row.tokens),
    String(row.minutes),
    "",
    "",
  ];
  const log = existsSync(file) ? readFileSync(file, "utf8") : "";
  const before = log === "" ? `${COLUMNS}\n` : log.endsWith("\n") ? "" : "\n";
  appendFileSync(file, `${before}${line.map(field).join(",")}\n`);
}

/** Adds what came of a review to its line, unless someone wrote that already. */
export function logChanged(file: string, at: number, taskId: string, changed: string): void {
  const lines = readFileSync(file, "utf8").split("\n");
  const row = (line: string) => csvRows(line)[0] ?? [];
  // Other lines stay as they are, also when someone wrote them by hand.
  const found = lines.findLastIndex((line) => {
    const r = line.startsWith(stamp(at)) ? row(line) : [];
    return r.length === 9 && r[1]!.endsWith(`(${taskId})`);
  });
  if (found < 0 || row(lines[found]!)[7]) return;
  lines[found] = row(lines[found]!)
    .with(7, cut(oneLine(changed), 400))
    .map(field)
    .join(",");
  writeFileSync(`${file}.new`, lines.join("\n"));
  renameSync(`${file}.new`, file);
}
