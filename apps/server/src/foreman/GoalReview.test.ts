import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { noProgress } from "./GoalStore.ts";
import {
  csvRows,
  folderFor,
  logChanged,
  logReview,
  needsReview,
  ownerWords,
  pointsOf,
  sendersTo,
  runReview,
  verdictOf,
  withoutVerdict,
  workIn,
} from "./GoalReview.ts";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "review-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("which work is reviewed", () => {
  const why = (title: string, hours?: number, kind: "work" | "check" = "work") =>
    needsReview({ kind, title, judge: hours === undefined ? null : { measure: "x", hours } });

  it("always takes what publishes, however short", () => {
    for (const title of [
      "Upload the Unreal reel to YouTube",
      "Publish on Gumroad and check it",
      "Submit 1.2.1 to Superhive",
      "Release Aquaris",
      "Put 1.2.1 in both stores",
      "Push the add-on to Superhive",
      "Make 1.2 public on Gumroad",
      "Test and deploy the site",
      "Send the newsletter",
      "Ship 1.3",
      "Build, test & release 1.3",
      "Put Fumaris on Fab",
      "Put the reel on Patreon",
      "Add the reel to the website",
      "Email customers the update",
      "Reply to the Superhive reviewer",
      "Post the clip",
      "Render and post it on Reddit",
      "Change prices on both stores",
      "Lower the price of Aquaris",
      "Email Alice",
      "Contact the studio",
    ])
      expect(why(title, 0.5)).toBe("publishes");
    for (const title of [
      "Improve the compost and poster scene",
      "Post-processing pass",
      "Speed up launch of the app",
      "Test on Linux and pack the release",
      "Add live preview to the viewport",
      "Make the live link faster",
      "Set up public variables",
      "Film 22 DLSS, post, fresh 4K review",
      "Denoise, post and audio",
      "Fix grading, post fx",
      "Contact sheet of the looks",
      "Contact shadows on the tyres",
      "Fix the email template",
    ])
      expect(why(title, 1)).toBeNull();
  });

  it("takes renders and bakes, but not work on the computer that does them", () => {
    expect(why("Render the large-scale hero shot", 1)).toBe("renders");
    expect(why("Light, rebake and render the film", 1)).toBe("renders");
    expect(why("Cars R2 • 4K renders, post & fresh 4K reviews (Films 29, 30)", 1)).toBe("renders");
    expect(why("Clean the render PC, Mac and laptop", 1)).toBeNull();
  });

  it("does not treat a missing estimate alone as a risk", () => {
    expect(why("Build the solver", 6)).toBe("long");
    expect(why("Build the solver")).toBeNull();
    const task = {
      kind: "work" as const,
      title: "Review Part B",
      devices: [],
      judge: { measure: "checks", hours: 3 },
    };
    const batch = { devices: ["7600"] as const, minutes: 10, scope: "Screens" };
    expect(needsReview({ ...task, progress: { ...noProgress, batch } })).toBe("long");
    expect(needsReview({ ...task, progress: { ...noProgress, qualification: true } })).toBe("long");
    const start = { at: 2, asked: 1, plan: "plan", verdict: "change" as const, itemId: "open" };
    expect(needsReview({ ...task, progress: { ...noProgress, start } })).toBe("long");
    expect(needsReview(task)).toBeNull();
    expect(needsReview({ ...task, heavy: true })).toBe("long");
    expect(needsReview({ ...task, devices: ["7600"] })).toBe("long");
    expect(needsReview({ ...task, judge: null, devices: ["7600"] })).toBe("unknown");
    expect(needsReview({ ...task, title: "Publish Part B" })).toBe("publishes");
    expect(needsReview({ ...task, title: "Bake clouds" })).toBe("renders");
    expect(needsReview({ ...task, title: "Film 30" }, [{ path: "story.md" }])).toBe("story");
    // Passes over finished pictures change no story. Making pictures may.
    const story = (title: string) => needsReview({ ...task, title }, [{ path: "story.md" }]);
    expect(story("Film 22 DLSS, post, fresh 4K review")).toBeNull();
    expect(story("Film 30 audio mix and captions")).toBeNull();
    expect(story("Animate and grade scene 3")).toBe("story");
    expect(why("Fix a label", 1)).toBeNull();
    expect(why("Publish it", 6, "check")).toBeNull();
  });
});

it("takes the last verdict and leaves it out of the message", () => {
  const answer = "Not VERDICT: GO yet.\nScores are flat.\n**VERDICT: CHANGE**";
  expect(verdictOf(answer)).toBe("change");
  expect(withoutVerdict("Scores are flat.\n\n`VERDICT: ASK OWNER`")).toBe("Scores are flat.");
  expect(verdictOf("VERDICT: ASK OWNER")).toBe("ask owner");
  expect(verdictOf("no idea")).toBeNull();
});

it("does not promote a quoted or provisional verdict to a final go", () => {
  for (const answer of [
    "Not VERDICT: GO yet.",
    "> VERDICT: GO",
    "VERDICT: GO\nStill waiting for evidence.",
    "VERDICT: GO if the plan changes",
  ])
    expect(verdictOf(answer)).toBeNull();
});

it("keeps the evidence at the end of a long Go as well as a Change", () => {
  const file = join(dir, "log.csv");
  const found = 'Checks passed, "yes". '.repeat(70) + "Restart coverage still unknown.";
  for (const verdict of ["go", "change"])
    logReview(file, {
      at: 0,
      taskId: "t-1",
      title: "Build",
      trigger: "before start",
      tokens: 9,
      minutes: 1,
      verdict,
      found,
    });
  const rows = csvRows(readFileSync(file, "utf8"));
  expect(rows.slice(1).map((r) => r[4])).toEqual([found, found]);
});

it("logs each review on its own line and adds what came of it once", () => {
  const file = join(dir, "log.csv");
  const old =
    'time,work,trigger,verdict,found,tokens,minutes,changed,outcome\n1,"a, b",x,GO,"says ""hi""",1,2,,\n';
  writeFileSync(file, old);
  const row = { at: 0, taskId: "t-1", title: "Film, long", trigger: "before start" };
  logReview(file, { ...row, verdict: "change", found: "One.\n\nTwo", tokens: 5, minutes: 1.5 });
  expect(readFileSync(file, "utf8").startsWith(old)).toBe(true);
  logChanged(file, 0, "t-1", "Brief rewritten,\nshorter");
  logChanged(file, 0, "t-1", "again");
  logChanged(file, 0, "t-none", "nobody");
  const rows = csvRows(readFileSync(file, "utf8"));
  expect(rows).toHaveLength(3);
  expect(rows[1]).toEqual(["1", "a, b", "x", "GO", 'says "hi"', "1", "2", "", ""]);
  expect(rows[2]!.slice(1)).toEqual([
    ...["Film, long (t-1)", "before start", "CHANGE", "One. Two", "5", "1.5"],
    ...["Brief rewritten, shorter", ""],
  ]);
});

it("keeps the log whole when it is missing or edited by hand", () => {
  const file = join(dir, "log.csv");
  const row = { at: 0, taskId: "t-1", title: "Film", trigger: "before start" };
  const more = { verdict: "go", found: "Fine", tokens: 5, minutes: 1.5 };
  logReview(file, { ...row, ...more });
  expect(csvRows(readFileSync(file, "utf8"))[0]![8]).toBe("outcome");
  const byHand = `2026-12-24 20:49,x,y,GO,The 24" screen "hero" is fine,1,2,,`;
  writeFileSync(file, `${readFileSync(file, "utf8")}${byHand}`);
  logReview(file, { ...row, ...more, taskId: "t-2" });
  logChanged(file, 0, "t-1", "Done");
  const lines = readFileSync(file, "utf8").split("\n");
  expect(lines).toHaveLength(5);
  expect(lines[1]).toMatch(/,Done,$/);
  expect(lines[2]).toBe(byHand);
});

it("says why the reviewer failed instead of repeating its command", async () => {
  mkdirSync(join(dir, ".local/bin"), { recursive: true });
  const claude = join(dir, ".local/bin/claude");
  const home = process.env.HOME;
  process.env.HOME = dir;
  try {
    const answer = '{"is_error":true,"result":"usage limit reached"}';
    writeFileSync(claude, `#!/bin/sh\necho '${answer}'; exit 1\n`, { mode: 0o755 });
    await expect(runReview("x", dir, [dir])).rejects.toThrow("failed: usage limit reached");
    writeFileSync(claude, "#!/bin/sh\necho broken >&2; exit 1\n", { mode: 0o755 });
    await expect(runReview("x", dir, [dir])).rejects.toThrow("failed: broken");
  } finally {
    process.env.HOME = home;
  }
});

it("reads the owner's own words and starts in the project the task names", () => {
  const db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec(`CREATE TABLE orchestration_v2_projection_messages (message_id, thread_id, role, created_at, payload_json, updated_at, streaming);
    CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id, payload_json);
    CREATE TABLE projection_projects (project_id, workspace_root);`);
  const code = join(dir, "Documents/code");
  for (const name of ["aquaris", "fumaris"]) mkdirSync(join(code, name), { recursive: true });
  db.prepare("INSERT INTO projection_projects VALUES ('home', ?), ('water', ?)").run(
    dir,
    join(code, "aquaris"),
  );
  const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)");
  thread.run("a", "home", '{"title":"film"}');
  thread.run("w", "water", '{"title":"sea"}');
  thread.run("l", "home", '{"title":"list"}');
  const say = (id: string, at: string, text: string, more: object = {}) =>
    db
      .prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 'user', ?, ?, ?, 0)")
      .run(at, id, at, JSON.stringify({ text, createdBy: "user", ...more }), at);
  const reply = (id: string, at: string, text: string, written = at, streaming = 0) =>
    db
      .prepare(
        "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 'assistant', ?, ?, ?, ?)",
      )
      .run(at, id, at, JSON.stringify({ text, createdBy: "agent" }), written, streaming);
  say("a", "2026-12-24T10:00:00Z", "make it blue");
  say("a", "2026-12-24T11:00:00Z", "[Goals] carry on", { createdBy: "agent" });
  say("a", "2026-12-24T12:00:00Z", "from a session", { senderThreadId: "b" });
  say("m", "2026-12-24T09:00:00Z", "elsewhere");
  // Below a list, below a list with board news in between, and three that don't follow one.
  reply("l", "2026-12-24T10:00:00Z", "1. A");
  say("l", "2026-12-24T10:01:00Z", "first");
  say("l", "2026-12-24T10:02:00Z", "second");
  reply("l", "2026-12-24T11:00:00Z", "2. B");
  say("l", "2026-12-24T11:01:00Z", "[Goals] news", {
    createdBy: "agent",
    creationSource: "server",
  });
  say("l", "2026-12-24T11:02:00Z", "third");
  reply("l", "2026-12-24T12:00:00Z", "3. C", "2026-12-24T12:05:00Z");
  say("l", "2026-12-24T12:01:00Z", "while it was written");
  reply("l", "2026-12-24T13:00:00Z", "4. D");
  say("l", "2026-12-24T13:01:00Z", `long ${"x".repeat(400)}`);
  say("m", "2026-12-24T08:00:00Z", "passed on", { senderThreadId: "a", createdBy: "agent" });
  db.close();
  expect(ownerWords(dir, ["l"]).map((s) => s.before?.text)).toEqual([
    ...["1. A", undefined, "2. B", undefined, undefined],
  ]);
  expect(sendersTo(dir, "m", Date.parse("2026-12-24T07:00:00Z"))).toEqual(["a"]);
  expect(sendersTo(dir, "m", Date.parse("2026-12-24T08:30:00Z"))).toEqual([]);
  expect(ownerWords(dir, ["a"]).map((s) => [s.where, s.text])).toEqual([["film", "make it blue"]]);
  expect(ownerWords(dir, ["a", "m"], 9, Date.parse("2026-12-24T09:30:00Z"))).toMatchObject([
    { id: "2026-12-24T10:00:00Z", thread: "a", text: "make it blue" },
  ]);
  expect(folderFor(dir, "w", "about fumaris", dir)).toBe(join(code, "aquaris"));
  expect(folderFor(dir, "a", "fumaris and Aquaris and Fumaris", dir)).toBe(join(code, "fumaris"));
  expect(folderFor(dir, "a", "nothing named", dir)).toBe(join(dir, "Assistant"));
  expect(folderFor(dir, null, "nothing named", dir)).toBe(join(dir, "Assistant"));
});

describe("the small points of a go", () => {
  it("are what is left without the praise and the verdict", () => {
    expect(pointsOf("Looks right to me.\nVERDICT: GO")).toBeNull();
    const points = pointsOf("Good plan.\n\n1. Fix sdk_native_definitions.\nVERDICT: GO");
    expect(points).toContain("Fix sdk_native_definitions.");
    expect(points).not.toMatch(/VERDICT|Good plan/);
  });
});

describe("what a review is about", () => {
  it("leaves out layout and administrative lines, never the work", () => {
    const brief = "Bake the smoke.\n- Use the dec27 edit.";
    for (const same of [
      "**Bake** the smoke.\n\n- Use the dec27 edit.",
      `Admin: moved from Film 49\n${brief}\nBoard note: the owner is away`,
    ])
      expect(workIn(same)).toBe(workIn(brief));
    for (const other of [brief.replace("dec27", "dec28"), `${brief}\nRun the admin: page test`])
      expect(workIn(other)).not.toBe(workIn(brief));
  });
});
