#!/usr/bin/env node
/**
 * Applies committed web and goal-rule edits live. Changes to the server core
 * share a staged build and wait for a restart that interrupts nobody.
 *
 *   node scripts/deploy.mjs install      choose live updates or stage the whole build
 *   node scripts/deploy.mjs status       what waits, what stands in the way now, and the last installs
 *
 *   --again "why"   a second install within a day needs a reason
 *   --with "cmd"    a command to run at that moment, for a change elsewhere that belongs to this build;
 *                   run again with UNDO=1 if the earlier build has to come back
 *   --hours 72      how long to look for a quiet moment before giving up
 *   --full          force a staged server build even for a live-compatible update
 *   --client        client files only; needs no restart, so it installs at once (and updates any waiting build's client)
 *   --live-client   with a full install, also put backwards-compatible client files live right away while the server waits
 *
 * The waiting part runs in its own systemd unit, so it outlives the session that started it. Once
 * only a turn or two is left, it asks the goal board to start nothing for up to 5 minutes. What
 * the board had to send goes out afterwards; the owner's own messages always go through.
 *
 * The finished build lies in the app's state folder with a copy of this script, so nothing needs the
 * worktree any more. The service runs that copy around every start (`dropIn` below): `before-start`
 * puts a waiting build in, `after-start` sees whether it answers. If it doesn't, the service starts
 * once more and `before-start` puts the earlier build back.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as net from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

// The variables are for trying this on a copy of the service.
const SERVICE = process.env.DEPLOY_SERVICE ?? "agent-foreman.service";
const UNIT = `${SERVICE.replace(".service", "")}-deploy`;
const URL = `http://127.0.0.1:${process.env.DEPLOY_PORT ?? 3006}/api/health`;
const LIVE = process.env.DEPLOY_LIVE ?? join(homedir(), "Documents/code/agent-foreman");
const BASE = process.env.DEPLOY_BASE ?? join(homedir(), ".local/state/agent-foreman");
const SLICE = process.env.DEPLOY_SLICE ?? "app-t3code-agents";
const STATE = join(BASE, "userdata");
const LOG = join(STATE, "deploys.log");
/** `next` is the waiting build, `previous` the files it replaced, `trying.json` one not yet seen to answer. */
const DEPLOY = join(BASE, "deploy");
const NEXT = join(DEPLOY, "next");
const WAITING = join(NEXT, "build.json");
const TRYING = join(DEPLOY, "trying.json");
const PREVIOUS = join(DEPLOY, "previous");
const SCRIPT = join(DEPLOY, "deploy.mjs");
/** The exit code that makes the service start again. Any other failure leaves the server running. */
const NO_ANSWER = 75;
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
const WAITS =
  /^(\S*\/)?(ba|z|da)?sh( |$)|^(\S*\/)?(sleep|tail|head|cat|grep|ugrep|jq|timeout|cut|tee|tr|sed|awk|gawk)( |$)|gpu(\.py)? (wait|job) /;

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
    if (pid !== String(process.pid))
      try {
        const group = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
        if (!group.includes(SLICE)) continue;
        const parent = fs
          .readFileSync(`/proc/${pid}/stat`, "utf8")
          .split(") ")
          .at(-1)
          .split(" ")[1];
        const command = fs
          .readFileSync(`/proc/${pid}/cmdline`, "utf8")
          .replaceAll("\0", " ")
          .trim();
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
  lines.find(
    (line) => /^\S+ \S+ installed/.test(line) && now - Date.parse(line.split(" ")[0]) < DAY,
  );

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
const hashed = (name) => /-[\w-]{8}\.\w+(\.map)?$/.test(name) || /^client\/assets\//.test(name);

function copy(from, to) {
  fs.mkdirSync(dirname(to), { recursive: true });
  fs.copyFileSync(from, `${to}.new`);
  fs.renameSync(`${to}.new`, to);
}
const put = (name, from = built) => copy(join(from, name), join(live, name));
const wanted = (client) =>
  files(built)
    .filter((name) => !client || name.startsWith("client/"))
    // Whoever loads the page in between still gets a complete one.
    .toSorted((a, b) => Number(a.endsWith("index.html")) - Number(b.endsWith("index.html")));

/**
 * Installs built `client/` files directly to `liveDir` (hashed assets first, `index.html` last).
 * When a server build is waiting in `nextDir`/`waitingFile`, also replaces its staged `client/`
 * files and updates `build.json` so a later server restart keeps this newer client.
 */
export function applyClientFiles({
  from = built,
  liveDir = live,
  nextDir = NEXT,
  waitingFile = WAITING,
  commit,
} = {}) {
  const clientNames = files(from)
    .filter((name) => name.startsWith("client/"))
    // Whoever loads the page in between still gets a complete one.
    .toSorted((a, b) => Number(a.endsWith("index.html")) - Number(b.endsWith("index.html")));
  for (const name of clientNames) {
    const dest = join(liveDir, name);
    if (hashed(name) && fs.existsSync(dest)) fs.utimesSync(dest, new Date(), new Date());
    else copy(join(from, name), dest);
  }
  const waiting = read(waitingFile);
  if (waiting) {
    fs.rmSync(join(nextDir, "client"), { recursive: true, force: true });
    for (const name of clientNames.filter((n) => !hashed(n)))
      copy(join(from, name), join(nextDir, name));
    const serverNames = waiting.names.filter((n) => !n.startsWith("client/"));
    write(waitingFile, {
      ...waiting,
      ...(commit ? { clientCommit: commit } : {}),
      names: [...serverNames, ...clientNames],
    });
  }
  return { clientNames, waiting };
}

const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null);
function write(file, value) {
  fs.writeFileSync(`${file}.new`, JSON.stringify(value));
  fs.renameSync(`${file}.new`, file);
}

const healthy = async (seconds, url = URL, alive = () => true) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end && alive();) {
    await sleep(1000);
    const answer = fetch(url, { signal: AbortSignal.timeout(5000) });
    if (
      await answer.then(
        (r) => r.ok,
        () => false,
      )
    )
      return true;
  }
  return false;
};

/** Starts the new build on an empty state, without the owner's settings or any agent. */
async function starts(revision) {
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
  const ok = await healthy(30, `http://127.0.0.1:${port}/api/health`);
  const ready = read(join(home, "userdata", "goal-rules-status.json"));
  child.kill();
  await sleep(1000);
  fs.rmSync(home, { recursive: true, force: true });
  return ok && ready?.base === revision && ready.pid === child.pid;
}

/** Leaves the build where every start of the service finds it. */
function stage(build) {
  for (const name of build.names.filter(hashed)) {
    // Its date says when a build last used it, for the cleanup.
    if (fs.existsSync(join(live, name))) fs.utimesSync(join(live, name), new Date(), new Date());
    else put(name);
  }
  fs.rmSync(NEXT, { recursive: true, force: true });
  for (const name of build.names.filter((n) => !hashed(n)))
    copy(join(built, name), join(NEXT, name));
  copy(fileURLToPath(import.meta.url), SCRIPT);
  // The service asks for it from now on.
  const unit = join(homedir(), ".config/systemd/user", `${SERVICE}.d`, "deploy.conf");
  if (!fs.existsSync(unit) || fs.readFileSync(unit, "utf8") !== dropIn) {
    fs.mkdirSync(dirname(unit), { recursive: true });
    fs.writeFileSync(unit, dropIn);
    run("systemctl", ["--user", "daemon-reload"]);
  }
  write(WAITING, build);
}

/** None of it may keep the server from starting, so only a build that doesn't answer fails here. */
const dropIn = `# Written by scripts/deploy.mjs of agent-foreman: puts a waiting build in at any start.
[Service]
TimeoutStartSec=180
ExecStartPre=-/usr/bin/node ${SCRIPT} before-start
ExecStartPost=/bin/sh -c 'test ! -e ${TRYING} || /usr/bin/node ${SCRIPT} after-start; test $$? -ne ${NO_ANSWER}'
`;

const also = (build, env = {}) =>
  build.also &&
  run("bash", ["-c", build.also], {
    cwd: homedir(),
    stdio: "inherit",
    timeout: MINUTE,
    env: { ...process.env, ...env },
  });

function putBack(build, why) {
  try {
    for (const name of files(PREVIOUS)) put(name, PREVIOUS);
    also(build, { UNDO: "1" });
  } catch (error) {
    why += `; putting the earlier build back failed: ${error.message}`;
  }
  // Also when that failed, or every start would try it again.
  fs.rmSync(TRYING, { force: true });
  record(`${build.commit} ${why}`);
}

function beforeStart() {
  let build = read(TRYING);
  if (build && (build.silent || build.tries > 1))
    return putBack(build, "failed to start; the earlier build runs again");
  if (!build) {
    build = read(WAITING);
    if (!build) return;
    const gone = build.names.filter((name) => hashed(name) && !fs.existsSync(join(live, name)));
    if (gone.length > 0) {
      fs.rmSync(NEXT, { recursive: true, force: true });
      return record(`${build.commit} not installed: ${gone.length} of its files are gone`);
    }
    fs.rmSync(PREVIOUS, { recursive: true, force: true });
    for (const name of build.names)
      if (!hashed(name) && fs.existsSync(join(live, name)))
        copy(join(live, name), join(PREVIOUS, name));
    fs.renameSync(WAITING, TRYING);
  }
  // A second time only when the start was cut off before anyone saw whether the build answers.
  write(TRYING, { ...build, tries: (build.tries ?? 0) + 1 });
  try {
    if (!build.tries) also(build);
    for (const name of build.names) if (!hashed(name)) put(name, NEXT);
  } catch (error) {
    putBack(build, `not installed: ${error.message}`);
  }
}

async function afterStart() {
  const build = read(TRYING);
  const pid = process.env.MAINPID;
  if (!build) return;
  if (await healthy(120, URL, () => !pid || fs.existsSync(`/proc/${pid}`))) {
    fs.rmSync(TRYING);
    record(`${build.commit} installed${build.why ? `, again because ${build.why}` : ""}`);
    prune(new Set(build.names));
    return;
  }
  write(TRYING, { ...build, silent: true });
  process.exit(NO_ANSWER);
}

/** Restarts the service at a moment that interrupts nobody, unless another restart comes first. */
async function wait(hours) {
  const build = read(WAITING);
  const waits = () => build && read(WAITING)?.at === build.at;
  const until = Date.now() + hours * 3_600_000;
  let quiet = 0;
  let last = "";
  let since = null;
  process.on("exit", () => fs.rmSync(HOLD, { force: true }));
  process.on("SIGTERM", () => process.exit(1));
  while (quiet < QUIET_CHECKS) {
    if (!waits()) return say("Nothing waits any more: another restart took it.");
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
      record(
        `${build.commit} not installed yet: no quiet moment in ${hours} h; the next restart brings it`,
      );
      return;
    }
    if (quiet < QUIET_CHECKS) await sleep(5000);
  }
  if (!waits()) return say("Nothing waits any more: another restart took it.");
  try {
    run("systemctl", ["--user", "restart", SERVICE]);
  } catch {
    // It didn't answer, and the service starts once more with the earlier build.
    await sleep(5000);
  }
  if (!(await healthy(120))) record("the server does not answer after a restart");
  say(installs().at(-1));
}

/** Open tabs may still load the files of a build from this week. */
function prune(keep) {
  for (const name of files(live))
    if (
      hashed(name) &&
      !keep.has(name) &&
      Date.now() - fs.statSync(join(live, name)).mtimeMs > 7 * DAY
    )
      fs.rmSync(join(live, name));
}

const CLIENT_STATUS = join(DEPLOY, "live-client.json");
const RULE_STATUS = join(STATE, "goal-rules-status.json");
const isWeb = (path) => path.startsWith("apps/web/src/") || path.startsWith("apps/web/public/");
const RULE_FILE =
  /^apps\/server\/src\/foreman\/Goal(Agreed|Owner|Review|Rounds|Routing|Words)\.ts$/;

/** Only these paths have a live boundary. Shared contracts, dependencies, state,
 * tool schemas and all unknown changes go through the normal startup checks. */
export function updateKind(changes, waiting = false) {
  let web = false;
  let rules = false;
  for (const path of changes) {
    if (isWeb(path)) web = true;
    else if (RULE_FILE.test(path)) rules = true;
    else if (
      !path.startsWith("docs/") &&
      !/^(?:AGENTS|README)\.md$/.test(path) &&
      !/\.test\.tsx?$/.test(path)
    )
      return "server";
  }
  if (rules) return waiting ? "server" : web ? "both" : "rules";
  return web ? "client" : "none";
}

function activeRules() {
  const current = read(RULE_STATUS);
  if (!current || !/^[a-f0-9]{40}$/.test(current.base) || !/^[a-f0-9]{40}$/.test(current.revision))
    return null;
  const pid = run("systemctl", ["--user", "show", SERVICE, "-p", "MainPID", "--value"]);
  return Number(pid) > 0 && Number(pid) === current.pid ? current : null;
}

// The server never imports from the checkout. Only a committed, self-contained
// bundle under dist can be activated, and only by the server it was built for.
export async function packRules(entry) {
  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node26",
    write: false,
  });
  const bytes = result.outputFiles[0].contents;
  const digest = createHash("sha256").update(bytes).digest("hex");
  return { bytes, digest };
}

export async function publishRules({ dir, base, revision, bundle, confirm }) {
  const { bytes, digest } = bundle;
  const file = join(dir, `goal-rules-${digest}.cjs`);
  const pointer = join(dir, `goal-rules-${base}.json`);
  const previous = read(pointer);
  fs.writeFileSync(file + ".new", bytes);
  fs.renameSync(file + ".new", file);
  const request = { base, revision, digest };
  write(pointer, request);
  try {
    if (await confirm(request)) return;
    throw new Error("No live goal-rule acknowledgement. Restored the previous selection.");
  } catch (cause) {
    if (read(pointer)?.revision === revision) {
      if (previous) write(pointer, previous);
      else fs.rmSync(pointer, { force: true });
    }
    throw cause;
  }
}

async function updateRules(current, revision) {
  say("Checking goal and review rules");
  run(
    "pnpm",
    ["--filter", "t3", "exec", "vp", "test", "run", "src/foreman/Goal", "--maxWorkers=3"],
    { stdio: "inherit" },
  );
  const bundle = await packRules(join(root, "apps/server/src/foreman/GoalRuleSet.ts"));
  if (run("git", ["rev-parse", "HEAD"]) !== revision || run("git", ["status", "--porcelain"]))
    fail("The worktree changed during the checks. Retry from a clean commit.");
  if (
    fs.existsSync(TRYING) ||
    fs.existsSync(WAITING) ||
    activeRules()?.revision !== current.revision
  )
    fail("The running or waiting build changed. Retry this install.");
  await publishRules({
    dir: live,
    base: current.base,
    revision,
    bundle,
    confirm: async ({ base, digest }) => {
      for (let attempt = 0; attempt < 30; attempt++) {
        await sleep(1000);
        const reply = read(RULE_STATUS);
        if (
          reply?.base === base &&
          reply.pid === current.pid &&
          reply.digest === digest &&
          reply.revision === revision
        )
          return activeRules()?.revision === revision;
      }
      return false;
    },
  });
  record(`${revision.slice(0, 7)} goal rules live on ${current.base.slice(0, 7)}`);
  say("Goal rules active. No service restart.");
}

async function main() {
  if (mode === "status") {
    const blockers = listed(inTheWay());
    const active = activeRules();
    if (active)
      console.log(
        `Server: ${active.base.slice(0, 7)}. Live goal rules: ${active.revision.slice(0, 7)}.`,
      );
    const build = read(WAITING);
    if (build) {
      const clientNote =
        build.clientCommit && build.clientCommit !== build.commit
          ? ` (client already live at ${build.clientCommit})`
          : build.liveClient
            ? " (client already live)"
            : "";
      console.log(`Waiting: ${build.commit}${clientNote}. Any restart of ${SERVICE} puts it in.`);
    }
    console.log(blockers.length ? `In the way now:\n- ${blockers.join("\n- ")}` : "Quiet now.");
    console.log(`Last installs:\n${installs().slice(-5).join("\n") || "none recorded"}`);
    return;
  }
  if (mode === "before-start") return beforeStart();
  if (mode === "after-start") return afterStart();
  const hours = Number(option("hours") ?? 72);
  if (mode === "wait") return wait(hours);
  if (mode !== "install") {
    const [, help] = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\/\*\*|\*\//);
    return console.log(help.replace(/^ \* ?/gm, "").trim());
  }
  const commit = run("git", ["rev-parse", "--short", "HEAD"]);
  const why = option("again");

  if (root === LIVE) fail("Run it from a worktree: a build here would replace the files in use.");
  if (run("git", ["status", "--porcelain"]))
    fail("Commit first, so the installed build has a name.");
  const revision = run("git", ["rev-parse", "HEAD"]);
  if (fs.existsSync(TRYING)) fail("A build is starting. Retry after its health check.");
  const waiting = read(WAITING);
  const current = activeRules();
  const clientStatus = read(CLIENT_STATUS);
  const requestedClient = process.argv.includes("--client");
  const full =
    process.argv.includes("--full") ||
    option("with") !== undefined ||
    process.argv.includes("--live-client");
  if (requestedClient && full) fail("Choose either --client or a full install.");
  let kind = requestedClient ? "client" : "server";
  if (!full && !requestedClient) {
    // A staged server may include API changes absent from the running server.
    // Only follow it for client edits if its client has already been put live.
    const baseline = waiting
      ? (waiting.clientCommit ?? (waiting.liveClient ? waiting.commit : null))
      : current?.revision;
    const diff = (from) =>
      run("git", ["diff", "--name-only", "-z", "--no-renames", from, revision])
        .split("\0")
        .filter(Boolean);
    if (baseline && /^[a-f0-9]{7,40}$/.test(baseline)) {
      let changes = diff(baseline);
      // A client install must never advance the baseline for server code.
      if (
        !waiting &&
        clientStatus?.base === current?.base &&
        /^[a-f0-9]{40}$/.test(clientStatus?.revision)
      ) {
        changes = changes
          .filter((path) => !isWeb(path))
          .concat(diff(clientStatus.revision).filter(isWeb));
      }
      kind = updateKind(changes, !!waiting);
      if (kind === "none") return say("No runtime changes since the last build.");
    }
  }
  const client = kind === "client" || kind === "both";
  const liveClient = process.argv.includes("--live-client");
  if (kind === "server" && waiting?.also && !option("with"))
    fail("The waiting build has a companion command. Preserve it with --with before replacing it.");
  const recent = recentInstall(installs());
  if (recent && !why && kind === "server")
    fail(
      `Already installed within a day: ${recent}\nCollect changes for the next one, or give --again "why".`,
    );
  if (
    run("git", ["diff", "--stat", "HEAD", "--", "pnpm-lock.yaml"], { cwd: LIVE }) ||
    fs.readFileSync(join(LIVE, "pnpm-lock.yaml"), "utf8") !==
      fs.readFileSync(join(root, "pnpm-lock.yaml"), "utf8")
  )
    fail(`Dependencies differ. Update ${LIVE} and run pnpm install there first.`);

  if (kind === "rules") return updateRules(current, revision);
  say("Building");
  // Through a shell, because pnpm can be a script without a first line that names one.
  run("bash", ["-c", "pnpm build"], {
    stdio: ["ignore", "ignore", "inherit"],
    maxBuffer: 1e9,
    env: { ...process.env, T3_GOAL_BASE: revision },
  });
  if (client) {
    if (fs.existsSync(TRYING) || read(WAITING)?.at !== waiting?.at)
      fail("The staged server changed during the build. Retry this install.");
    if (kind === "both") await updateRules(current, revision);
    applyClientFiles({ commit });
    if (current) write(CLIENT_STATUS, { base: current.base, revision });
    if (waiting) copy(fileURLToPath(import.meta.url), SCRIPT);
    record(
      waiting
        ? `${commit} client files only (updated waiting ${waiting.commit})`
        : `${commit} client files only`,
    );
    return say(
      waiting
        ? `Installed the client of ${commit} and updated waiting ${waiting.commit}. Open tabs get it on reload.`
        : `Installed the client of ${commit}. Open tabs get it on reload.`,
    );
  }
  say("Starting the build on an empty state");
  if (!(await starts(revision))) fail("The build does not start. Nothing changed.");
  // An earlier one that still waits makes way for this one.
  try {
    run("systemctl", ["--user", "stop", UNIT], { stdio: "ignore" });
  } catch {
    // None was waiting.
  }
  stage({
    commit,
    why,
    also: option("with"),
    at: Date.now(),
    names: wanted(false),
    ...(liveClient ? { liveClient: true } : {}),
  });
  if (liveClient) {
    if (current) write(CLIENT_STATUS, { base: current.base, revision });
    for (const name of wanted(true).filter((n) => !hashed(n))) put(name);
    record(`${commit} client files installed live (server waiting)`);
  }
  const env = ["PATH", ...Object.keys(process.env).filter((name) => name.startsWith("DEPLOY_"))];
  run("systemd-run", [
    "--user",
    "--collect",
    `--unit=${UNIT}`,
    `--working-directory=${DEPLOY}`,
    ...env.map((name) => `--setenv=${name}=${process.env[name]}`),
    process.execPath,
    SCRIPT,
    "wait",
    "--hours",
    String(hours),
  ]);
  say(
    `${liveClient ? `Client of ${commit} is live on reload. ` : ""}Ready. Any restart of ${SERVICE} puts ${commit} in. ${UNIT} restarts it at the first quiet moment within ${hours} hours; your turn counts too.
Follow it with: journalctl --user -u ${UNIT} -f`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
