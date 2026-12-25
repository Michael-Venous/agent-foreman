#!/usr/bin/env node
/**
 * Installs this worktree's committed build as the live server, at a moment that interrupts nobody.
 *
 *   node scripts/deploy.mjs install      build, test the build apart, then wait and install
 *   node scripts/deploy.mjs status       what stands in the way now, and the last installs
 *
 *   --again "why"   a second install within a day needs a reason
 *   --with "cmd"    a command to run at that moment, for a change elsewhere that belongs to this build;
 *                   run again with UNDO=1 if the earlier build has to come back
 *   --hours 72      how long to look for a quiet moment before giving up
 *   --client        client files only; needs no restart, so it installs at once
 *
 * The waiting part runs in its own systemd unit, so it outlives the session that started it. Once
 * only a turn or two is left, it asks the goal board to start nothing for up to 5 minutes. What
 * the board had to send goes out afterwards; the owner's own messages always go through.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SERVICE = "agent-foreman.service";
const UNIT = "agent-foreman-deploy";
const URL = "http://127.0.0.1:3006/api/health";
const LIVE = join(homedir(), "Documents/code/agent-foreman");
const STATE = join(homedir(), ".local/state/agent-foreman/userdata");
const LOG = join(STATE, "deploys.log");
const DAY = 86_400_000;
const QUIET_CHECKS = 6;
/** Says until when the goal board starts nothing. `installing` in GoalService.ts reads it. */
const HOLD = join(STATE, "installing");
const MINUTE = 60_000;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const built = join(root, "apps/server/dist");
const live = join(LIVE, "apps/server/dist");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", cwd: root, ...options })?.trim();
const say = (text) => console.log(`${new Date().toLocaleTimeString("en-GB")} ${text}`);
const fail = (text) => {
  console.error(text);
  process.exit(1);
};

const [mode] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const option = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : (process.argv[at + 1] ?? "");
};

const installs = () =>
  fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean) : [];
const record = (text) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${text}\n`);

/** Shell words that only wait. A restart tells their session, which carries on by itself. */
const WAITS = /^(\S*\/)?(ba|z|da)?sh( |$)|^(\S*\/)?(sleep|tail|head|cat|grep|ugrep|jq|timeout|cut|tee|tr|sed|awk|gawk)( |$)|gpu(\.py)? (wait|job) /;

/** These change files instead: `sed -i`, `sed -Ei.bak`, `gawk -i inplace`. */
const EDITS = /^(\S*\/)?(sed|g?awk) (.* )?(-[a-zA-Z]*i|--in-place|--include)/;

/** Work that sessions started from their shells, which a restart would end. */
export function commandsOf(processes) {
  return processes.filter(
    (p) => p.command && !p.agent && (!WAITS.test(p.command) || EDITS.test(p.command)),
  );
}

function processes() {
  const found = [];
  for (const pid of fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)))
    if (pid !== String(process.pid)) try {
      const group = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
      if (!group.includes("app-t3code-agents")) continue;
      const parent = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")[1];
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      found.push({ pid, parent, group, command });
    } catch {
      // It ended meanwhile.
    }
  // A session's own commands run below a shell that loads its snapshot; the rest is the agent.
  const byPid = new Map(found.map((p) => [p.pid, p]));
  const inShell = (p) =>
    !!p && (/shell-snapshots|bash -l?c /.test(p.command) || inShell(byPid.get(p.parent)));
  return found.map((p) => ({ ...p, agent: !inShell(p) }));
}

/** Installs of the last day. "not installed" is no install. */
export const recentInstall = (lines, now = Date.now()) =>
  lines.find((line) => /^\S+ \S+ installed/.test(line) && now - Date.parse(line.split(" ")[0]) < DAY);

/** Whether the goal board should start nothing now: 5 minutes at most, then half an hour not. */
export function holdBack({ turns, helpers, commands }, since, now) {
  const near = turns <= 2 && helpers === 0 && commands.length === 0;
  const over = since !== null && now - since >= 5 * MINUTE;
  const again = since === null || now - since >= 35 * MINUTE;
  if (!near || (over && !again)) return { hold: false, since: again ? null : since };
  return { hold: true, since: again ? now : since };
}

/** What a restart would interrupt now. */
function inTheWay() {
  const db = new DatabaseSync(join(STATE, "statev2.sqlite"), { readOnly: true });
  const turns = db
    .prepare(
      `SELECT count(*) AS n FROM orchestration_v2_projection_runs
       WHERE status IN ('preparing', 'starting', 'running', 'waiting')`,
    )
    .get().n;
  // Helpers can go on in the background after the turn that started them.
  const helpers = db
    .prepare(
      `SELECT updated_at AS at FROM orchestration_v2_projection_subagents
       WHERE status IN ('pending', 'preparing', 'starting', 'running', 'waiting')`,
    )
    .all()
    // An older one lost its end.
    .filter((row) => Date.now() - Date.parse(row.at) < DAY).length;
  db.close();
  return { turns, helpers, commands: commandsOf(processes()).map((p) => p.command.slice(0, 100)) };
}
const listed = ({ turns, helpers, commands }) => [
  ...(turns > 0 ? [`${turns} session${turns > 1 ? "s" : ""} in a turn`] : []),
  ...(helpers > 0 ? [`${helpers} helper${helpers > 1 ? "s" : ""} at work`] : []),
  ...commands,
];

const files = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => relative(dir, join(f.parentPath, f.name)));
/** Names with a hash never change, so they can go in beside the ones in use. */
const hashed = (name) =>
  /-[\w-]{8}\.\w+(\.map)?$/.test(name) || /^client\/assets\//.test(name);

function put(name) {
  const to = join(live, name);
  fs.mkdirSync(dirname(to), { recursive: true });
  fs.copyFileSync(join(built, name), `${to}.new`);
  fs.renameSync(`${to}.new`, to);
}
const wanted = (client) =>
  files(built)
    .filter((name) => !client || name.startsWith("client/"))
    // Whoever loads the page in between still gets a complete one.
    .toSorted((a, b) => Number(a.endsWith("index.html")) - Number(b.endsWith("index.html")));

const healthy = async (url, tries = 40) => {
  for (let i = 0; i < tries; i++) {
    await sleep(1000);
    if (await fetch(url).then((r) => r.ok, () => false)) return true;
  }
  return false;
};

/** Starts the new build on an empty state, without the owner's settings or any agent. */
async function starts() {
  const home = fs.mkdtempSync(join(tmpdir(), "deploy-check-"));
  const port = await new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  const child = spawn(
    process.execPath,
    [join(built, "bin.mjs"), "serve", "--base-dir", home, "--host", "127.0.0.1", "--port", port],
    { env: { HOME: home, PATH: "/usr/bin", T3CODE_TELEMETRY_ENABLED: "false" }, stdio: "ignore" },
  );
  const ok = await healthy(`http://127.0.0.1:${port}/api/health`, 30);
  child.kill();
  await sleep(1000);
  fs.rmSync(home, { recursive: true, force: true });
  return ok;
}

async function install(commit, hours, why, also) {
  const until = Date.now() + hours * 3_600_000;
  let quiet = 0;
  let last = "";
  let since = null;
  process.on("exit", () => fs.rmSync(HOLD, { force: true }));
  process.on("SIGTERM", () => process.exit(1));
  while (quiet < QUIET_CHECKS) {
    const found = inTheWay();
    const held = holdBack(found, since, Date.now());
    since = held.since;
    // It runs out by itself, so the board goes on if this process is killed.
    if (held.hold) fs.writeFileSync(HOLD, String(Date.now() + MINUTE / 2));
    else fs.rmSync(HOLD, { force: true });
    const blockers = listed(found);
    quiet = blockers.length === 0 ? quiet + 1 : 0;
    const now = blockers.join("; ");
    if (now && now !== last) say(`Waiting for: ${now}`);
    last = now;
    if (Date.now() > until) {
      record(`${commit} not installed: no quiet moment in ${hours} h`);
      fail(`No quiet moment in ${hours} hours. Nothing changed.`);
    }
    if (quiet < QUIET_CHECKS) await sleep(5000);
  }
  if (also) run("bash", ["-c", also], { stdio: "inherit" });
  const names = wanted(false);
  const fixed = names.filter((name) => !hashed(name));
  const backup = join(live, ".previous");
  fs.rmSync(backup, { recursive: true, force: true });
  for (const name of fixed.filter((name) => fs.existsSync(join(live, name)))) {
    fs.mkdirSync(dirname(join(backup, name)), { recursive: true });
    fs.copyFileSync(join(live, name), join(backup, name));
  }
  for (const name of fixed) put(name);
  run("systemctl", ["--user", "restart", SERVICE]);
  if (await healthy(URL)) {
    record(`${commit} installed${why ? `, again because ${why}` : ""}`);
    prune(new Set(names));
    say(`Installed ${commit}.`);
    return;
  }
  for (const name of files(backup)) fs.copyFileSync(join(backup, name), join(live, name));
  if (also)
    try {
      run("bash", ["-c", also], { stdio: "inherit", env: { ...process.env, UNDO: "1" } });
    } catch (error) {
      say(`Could not undo “${also}”: ${error.message}`);
    }
  run("systemctl", ["--user", "restart", SERVICE]);
  const back = await healthy(URL);
  record(`${commit} failed to start; the earlier build ${back ? "runs again" : "FAILED TOO"}`);
  fail(`The new build did not start. ${back ? "The earlier one runs again." : "Nor did the earlier one."}`);
}

/** Open tabs may still load the files of a build from this week. */
function prune(keep) {
  for (const name of files(live))
    if (hashed(name) && !keep.has(name) && Date.now() - fs.statSync(join(live, name)).mtimeMs > 7 * DAY)
      fs.rmSync(join(live, name));
}

async function main() {
  if (mode === "status") {
    const blockers = listed(inTheWay());
    console.log(blockers.length ? `In the way now:\n- ${blockers.join("\n- ")}` : "Quiet now.");
    console.log(`Last installs:\n${installs().slice(-5).join("\n") || "none recorded"}`);
    return;
  }
  if (mode !== "install" && mode !== "wait") {
    const [, help] = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\/\*\*|\*\//);
    return console.log(help.replace(/^ \* ?/gm, "").trim());
  }
  // The waiting part names the commit that was built, also when the worktree has moved on.
  const commit = option("commit") ?? run("git", ["rev-parse", "--short", "HEAD"]);
  const hours = Number(option("hours") ?? 72);
  const why = option("again");
  const also = option("with");
  if (mode === "wait") return install(commit, hours, why, also);

  if (root === LIVE) fail("Run it from a worktree: a build here would replace the files in use.");
  if (run("git", ["status", "--porcelain"])) fail("Commit first, so the installed build has a name.");
  const client = process.argv.includes("--client");
  const recent = recentInstall(installs());
  if (recent && !why && !client)
    fail(`Already installed within a day: ${recent}\nCollect changes for the next one, or give --again "why".`);
  if (run("git", ["diff", "--stat", "HEAD", "--", "pnpm-lock.yaml"], { cwd: LIVE }) ||
      fs.readFileSync(join(LIVE, "pnpm-lock.yaml"), "utf8") !== fs.readFileSync(join(root, "pnpm-lock.yaml"), "utf8"))
    fail(`Dependencies differ. Update ${LIVE} and run pnpm install there first.`);

  say("Building");
  // Through a shell, because pnpm can be a script without a first line that names one.
  run("bash", ["-c", "pnpm build"], { stdio: ["ignore", "ignore", "inherit"], maxBuffer: 1e9 });
  if (client) {
    for (const name of wanted(true)) put(name);
    record(`${commit} client files only`);
    return say(`Installed the client of ${commit}. Open tabs get it on reload.`);
  }
  say("Starting the build on an empty state");
  if (!(await starts())) fail("The build does not start. Nothing changed.");
  for (const name of wanted(false).filter(hashed)) {
    // Its date says when a build last used it, for the cleanup.
    if (fs.existsSync(join(live, name))) fs.utimesSync(join(live, name), new Date(), new Date());
    else put(name);
  }
  const args = [fileURLToPath(import.meta.url), "wait", "--commit", commit, "--hours", String(hours)];
  run("systemd-run", [
    ...["--user", "--collect", `--unit=${UNIT}`, `--working-directory=${root}`],
    ...[`--setenv=PATH=${process.env.PATH}`, process.execPath, ...args, ...(why ? ["--again", why] : []), ...(also ? ["--with", also] : [])],
  ]);
  say(`Ready. ${UNIT} installs it at the first quiet moment within ${hours} hours. End your turn: yours counts too.
Follow it with: journalctl --user -u ${UNIT} -f`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
