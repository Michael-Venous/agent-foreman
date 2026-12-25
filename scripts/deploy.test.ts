import { expect, it } from "vite-plus/test";

import { commandsOf, recentInstall } from "./deploy.mjs";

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
    "2026-12-23T10:00:00Z abc installed",
  ];
  expect(recentInstall(none, now)).toBeUndefined();
  expect(recentInstall([...none, "2026-12-24T10:00:00Z def installed"], now)).toContain("def");
});
