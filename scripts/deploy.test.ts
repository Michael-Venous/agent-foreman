import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vite-plus/test";

import { makeRuleReader } from "../apps/server/src/foreman/GoalLive.ts";
import {
  packRules,
  publishRules,
  updateKind,
  applyClientFiles,
  commandsOf,
  holdBack,
  recentInstall,
} from "./deploy.mjs";

const work = (command: string, agent = false) => ({ command, agent });
const left = (...commands: string[]) =>
  commandsOf(commands.map((command) => work(command))).map((p: { command: string }) => p.command);

it("waits for work, not for commands that only wait", () => {
  expect(
    left(
      "/bin/bash -c source /home/x/.claude/shell-snapshots/snapshot-bash.sh && eval 'gpu wait 1'",
      "python3 /home/x/.local/bin/gpu wait bf70fdb618227e05",
      "sleep 5",
      "tail -n0 -F chain.log",
      "cut -c1-120",
      "tee run.log",
      "sed -E s/a/b/",
      "awk {print $1}",
      "",
    ),
  ).toEqual([]);
  const busy = [
    "python3 /home/x/.local/bin/gpu run 3080 -l bake -- ./bake.sh",
    "ssh laptop bash -s",
    "node build.mjs",
    "blender -b scene.blend",
    "sed -i s/a/b/ notes.md",
    "/usr/bin/sed -n -Ei.bak s/a/b/ notes.md",
    "gawk -i inplace {print} notes.md",
  ];
  expect(left(...busy)).toEqual(busy);
  expect(commandsOf([work("claude --resume", true)])).toEqual([]);
});

it("counts only real installs of the last day", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const none = [
    "2026-12-24T10:00:00Z abc not installed: no quiet moment in 12 h",
    "2026-12-24T10:00:00Z abc failed to start; the earlier build runs again",
    "2026-12-24T10:00:00Z abc client files only",
    "2026-12-24T10:00:00Z abc client files installed live (server waiting)",
    "2026-12-23T10:00:00Z abc installed",
  ];
  expect(recentInstall(none, now)).toBeUndefined();
  expect(recentInstall([...none, "2026-12-24T10:00:00Z def installed"], now)).toContain("def");
});

it("holds the goal board back for 5 minutes at most, once only a turn or two is left", () => {
  const near = { turns: 1, helpers: 0, commands: [] as string[] };
  const minute = 60_000;
  expect(holdBack({ ...near, turns: 3 }, null, 0).hold).toBe(false);
  expect(holdBack({ ...near, helpers: 1 }, null, 0).hold).toBe(false);
  expect(holdBack({ ...near, commands: ["node build.mjs"] }, null, 0).hold).toBe(false);

  let since: number | null = null;
  const held: number[] = [];
  for (let at = 0; at < 45; at++) {
    // Work in between doesn't start the 5 minutes over.
    const step = holdBack(at === 2 ? { ...near, turns: 4 } : near, since, at * minute);
    since = step.since;
    if (step.hold) held.push(at);
  }
  expect(held).toEqual([0, 1, 3, 4, 35, 36, 37, 38, 39]);
});

/** A waiting build "new" beside a live one "old", and the step the service runs before each start. */
function copyOfTheService() {
  const root = fs.mkdtempSync(join(tmpdir(), "deploy-test-"));
  const dist = join(root, "live/apps/server/dist");
  const next = join(root, "deploy/next");
  for (const dir of [dist, next, join(root, "userdata")]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dist, "bin.mjs"), "old");
  fs.writeFileSync(join(dist, "part-abcd1234.mjs"), "part");
  fs.writeFileSync(join(next, "bin.mjs"), "new");
  const wait = (build: object) =>
    fs.writeFileSync(
      join(next, "build.json"),
      JSON.stringify({ commit: "abc", at: 1, names: ["bin.mjs", "part-abcd1234.mjs"], ...build }),
    );
  return {
    wait,
    start: () => {
      const { status } = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("./deploy.mjs", import.meta.url)), "before-start"],
        { env: { ...process.env, DEPLOY_LIVE: join(root, "live"), DEPLOY_BASE: root } },
      );
      return [status, fs.readFileSync(join(dist, "bin.mjs"), "utf8")];
    },
    silent: () => {
      const file = join(root, "deploy/trying.json");
      const tried = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...tried, silent: true }));
    },
    waiting: () => fs.existsSync(join(next, "build.json")),
    trying: () => fs.existsSync(join(root, "deploy/trying.json")),
    log: () => {
      const file = join(root, "userdata/deploys.log");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^\S+ /gm, "") : "";
    },
    remove: () => fs.rmSync(root, { recursive: true }),
  };
}

it("puts a waiting build in at a start, and the earlier one back when it doesn't answer", () => {
  const service = copyOfTheService();
  expect(service.start()).toEqual([0, "old"]);
  service.wait({});
  expect(service.start()).toEqual([0, "new"]);
  expect(service.waiting()).toBe(false);
  service.silent();
  expect(service.start()).toEqual([0, "old"]);
  expect(service.log()).toBe("abc failed to start; the earlier build runs again\n");
  expect(service.start()).toEqual([0, "old"]);
  expect(service.trying()).toBe(false);
  service.remove();
});

it("tries a build once more when the start was cut off, then gives up on it", () => {
  const service = copyOfTheService();
  service.wait({});
  expect([service.start(), service.start(), service.start()]).toEqual([
    [0, "new"],
    [0, "new"],
    [0, "old"],
  ]);
  service.remove();
});

it("keeps the earlier build when the waiting one is incomplete or its command fails", () => {
  const service = copyOfTheService();
  service.wait({ names: ["bin.mjs", "gone-abcd1234.mjs"] });
  expect(service.start()).toEqual([0, "old"]);
  service.remove();
  const other = copyOfTheService();
  other.wait({ also: 'test -n "$UNDO"' });
  expect(other.start()).toEqual([0, "old"]);
  expect(other.log()).toMatch(/^abc not installed: Command failed/);
  expect([other.waiting(), other.trying()]).toEqual([false, false]);
  other.remove();
});

it("installs client files live and updates a waiting build so a restart keeps the newer client", () => {
  const service = copyOfTheService();
  const root = fs.mkdtempSync(join(tmpdir(), "deploy-client-test-"));
  const liveDir = join(root, "live/apps/server/dist");
  const nextDir = join(root, "deploy/next");
  const builtDir = join(root, "built");
  for (const dir of [
    join(liveDir, "client/assets"),
    join(nextDir, "client"),
    join(builtDir, "client/assets"),
    join(root, "userdata"),
  ])
    fs.mkdirSync(dir, { recursive: true });

  // Live has old server + v1 client; deploy/next has new server + v1 client staged.
  fs.writeFileSync(join(liveDir, "bin.mjs"), "old-server");
  fs.writeFileSync(join(liveDir, "part-abcd1234.mjs"), "server-chunk");
  fs.writeFileSync(join(liveDir, "client/index.html"), "<html>v1</html>");
  fs.writeFileSync(join(liveDir, "client/assets/app-11111111.js"), "v1-js");
  fs.writeFileSync(join(nextDir, "bin.mjs"), "new-server");
  fs.writeFileSync(join(nextDir, "client/index.html"), "<html>v1</html>");
  fs.writeFileSync(join(nextDir, "client/obsolete.html"), "old-extra");
  const waitingFile = join(nextDir, "build.json");
  fs.writeFileSync(
    waitingFile,
    JSON.stringify({
      commit: "abc",
      at: 1,
      names: [
        "bin.mjs",
        "part-abcd1234.mjs",
        "client/assets/app-11111111.js",
        "client/obsolete.html",
        "client/index.html",
      ],
    }),
  );

  // Built v2 client in worktree.
  fs.writeFileSync(join(builtDir, "bin.mjs"), "ignored-server");
  fs.writeFileSync(join(builtDir, "client/index.html"), "<html>v2</html>");
  fs.writeFileSync(join(builtDir, "client/assets/app-22222222.js"), "v2-js");

  const { waiting } = applyClientFiles({
    from: builtDir,
    liveDir,
    nextDir,
    waitingFile,
    commit: "def",
  });
  expect(waiting?.commit).toBe("abc");

  // Live immediately gets v2 client while server stays untouched.
  expect(fs.readFileSync(join(liveDir, "bin.mjs"), "utf8")).toBe("old-server");
  expect(fs.readFileSync(join(liveDir, "client/index.html"), "utf8")).toBe("<html>v2</html>");
  expect(fs.readFileSync(join(liveDir, "client/assets/app-22222222.js"), "utf8")).toBe("v2-js");

  // Waiting build's staged client and manifest are updated to v2 without losing server entries.
  expect(fs.readFileSync(join(nextDir, "client/index.html"), "utf8")).toBe("<html>v2</html>");
  expect(fs.existsSync(join(nextDir, "client/obsolete.html"))).toBe(false);
  const updated = JSON.parse(fs.readFileSync(waitingFile, "utf8"));
  expect(updated.clientCommit).toBe("def");
  expect(updated.names).toEqual([
    "bin.mjs",
    "part-abcd1234.mjs",
    "client/assets/app-22222222.js",
    "client/index.html",
  ]);

  // A subsequent server restart installs the new server AND keeps the v2 client.
  const { status } = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./deploy.mjs", import.meta.url)), "before-start"],
    { env: { ...process.env, DEPLOY_LIVE: join(root, "live"), DEPLOY_BASE: root } },
  );
  expect(status).toBe(0);
  expect(fs.readFileSync(join(liveDir, "bin.mjs"), "utf8")).toBe("new-server");
  expect(fs.readFileSync(join(liveDir, "client/index.html"), "utf8")).toBe("<html>v2</html>");

  // Even a rollback preserves the v2 client.
  const tryingFile = join(root, "deploy/trying.json");
  const tried = JSON.parse(fs.readFileSync(tryingFile, "utf8"));
  fs.writeFileSync(tryingFile, JSON.stringify({ ...tried, silent: true }));
  const rollback = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./deploy.mjs", import.meta.url)), "before-start"],
    { env: { ...process.env, DEPLOY_LIVE: join(root, "live"), DEPLOY_BASE: root } },
  );
  expect(rollback.status).toBe(0);
  expect(fs.readFileSync(join(liveDir, "bin.mjs"), "utf8")).toBe("old-server");
  expect(fs.readFileSync(join(liveDir, "client/index.html"), "utf8")).toBe("<html>v2</html>");

  // Without a waiting build, applyClientFiles only updates live client files.
  fs.writeFileSync(join(builtDir, "client/index.html"), "<html>v3</html>");
  const solo = applyClientFiles({
    from: builtDir,
    liveDir,
    nextDir,
    waitingFile,
    commit: "ghi",
  });
  expect(solo.waiting).toBeNull();
  expect(fs.readFileSync(join(liveDir, "client/index.html"), "utf8")).toBe("<html>v3</html>");
  expect(fs.existsSync(waitingFile)).toBe(false);

  fs.rmSync(root, { recursive: true });
  service.remove();
});

it("chooses live boundaries conservatively, including mixed and pending updates", () => {
  const web = "apps/web/src/components/foreman/Goals.tsx";
  const rules = "apps/server/src/foreman/GoalAgreed.ts";
  expect(updateKind([web])).toBe("client");
  expect(updateKind([web], true)).toBe("client");
  expect(updateKind([rules, "apps/server/src/foreman/GoalAgreed.test.ts"])).toBe("rules");
  expect(updateKind([rules, web])).toBe("both");
  expect(updateKind([rules], true)).toBe("server");
  expect(updateKind(["AGENTS.md"])).toBe("none");
  for (const other of [
    "apps/server/src/foreman/GoalStore.ts",
    "apps/server/src/foreman/GoalEngine.ts",
    "packages/contracts/src/index.ts",
    "pnpm-lock.yaml",
    "apps/web/package.json",
  ])
    expect(updateKind([web, rules, other])).toBe("server");
});

it("swaps a full rules bundle without a process restart and rolls back a rejected update", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "deploy-rules-"));
  try {
    const entry = fileURLToPath(
      new URL("../apps/server/src/foreman/GoalRuleSet.ts", import.meta.url),
    );
    const base = "1".repeat(40);
    const revision = "2".repeat(40);
    const status = () => JSON.parse(fs.readFileSync(join(root, "goal-rules-status.json"), "utf8"));
    const marker = join(root, `goal-rules-${base}.json`);
    const seen: string[] = [];
    const refresh = makeRuleReader(base, root, root, (api) => seen.push(api.plain("Status")));
    expect(refresh()).toBeNull();
    expect(status()).toMatchObject({ base, revision: base, pid: process.pid });
    const testEntry = join(root, "updated.ts");
    fs.writeFileSync(
      testEntry,
      `export * from ${JSON.stringify(entry)}; export const plain = () => 'updated';`,
    );
    const bundle = await packRules(testEntry);
    await publishRules({
      dir: root,
      base,
      revision,
      bundle,
      confirm: async () => {
        expect(refresh()).toBeNull();
        expect(status()).toMatchObject({ base, revision, pid: process.pid });
        return true;
      },
    });
    refresh();
    expect(seen).toEqual(["status", "updated"]);
    const accepted = fs.readFileSync(marker, "utf8");
    fs.writeFileSync(testEntry, 'export const plain = () => "incomplete";');
    await expect(
      publishRules({
        dir: root,
        base,
        revision: "3".repeat(40),
        bundle: await packRules(testEntry),
        confirm: async () => {
          expect(refresh()).toContain("Incompatible goal rule");
          return false;
        },
      }),
    ).rejects.toThrow(/acknowledgement/);
    expect(fs.readFileSync(marker, "utf8")).toBe(accepted);
    expect(status().revision).toBe(revision);
    expect(seen).toEqual(["status", "updated"]);
    fs.writeFileSync(
      marker,
      JSON.stringify({ base: "4".repeat(40), revision, digest: bundle.digest }),
    );
    expect(refresh()).toContain("Invalid goal rules manifest");
    fs.writeFileSync(marker, accepted);
    fs.writeFileSync(
      join(root, `goal-rules-${bundle.digest}.cjs`),
      "throw new Error('must never load')",
    );
    expect(refresh()).toContain("Incorrect goal rules digest");
    fs.rmSync(marker);
    expect(refresh()).toBeNull();
    expect(seen).toEqual(["status", "updated", "status"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
