import { expect, it } from "vite-plus/test";

import { commandsOf } from "./deploy.mjs";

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
      "",
    ),
  ).toEqual([]);
  const busy = [
    "python3 /home/x/.local/bin/gpu run 3080 -l bake -- ./bake.sh",
    "ssh laptop bash -s",
    "node build.mjs",
    "blender -b scene.blend",
  ];
  expect(left(...busy)).toEqual(busy);
  expect(commandsOf([work("claude --resume", true)])).toEqual([]);
});
