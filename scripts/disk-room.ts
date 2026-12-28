// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a small command for jobs and sessions.
// Says whether a job may still write what it has left, with 200 GiB kept free.
//
//   node scripts/disk-room.ts OUTPUT_DIR --remaining BYTES
//   node scripts/disk-room.ts OUTPUT_DIR --plan files.json   [{"path": "...", "bytes": 123}, ...]
//
// A plan gives finished sizes; what is on disk already is subtracted, so run it again before each
// phase instead of reserving a fixed budget. --free BYTES takes a reading from another computer,
// which needs --remaining. --floor BYTES is for a stricter guard. Exit: 0 room, 1 no room, 2 usage.
import * as NodeFS from "node:fs";
import { parseArgs } from "node:util";

import { diskRoom, freeBytes, remainingBytes } from "../apps/server/src/foreman/GoalDisk.ts";

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      remaining: { type: "string" },
      plan: { type: "string" },
      free: { type: "string" },
      floor: { type: "string" },
    },
  });
  const bytes = (text: string, name: string) => {
    if (!/^\d+$/.test(text)) throw new Error(`--${name} takes whole bytes.`);
    return Number(text);
  };
  const [dir] = positionals;
  if (!dir || positionals.length > 1 || (values.remaining === undefined) === !values.plan)
    throw new Error("Give the output folder and either --remaining BYTES or --plan FILE.");
  if (values.free !== undefined && values.plan)
    throw new Error("A plan reads files on this computer, so --free needs --remaining.");
  const room = diskRoom({
    free: values.free === undefined ? freeBytes(dir) : bytes(values.free, "free"),
    remaining: values.plan
      ? remainingBytes(JSON.parse(NodeFS.readFileSync(values.plan, "utf8")))
      : bytes(values.remaining!, "remaining"),
    floor: values.floor === undefined ? undefined : bytes(values.floor, "floor"),
  });
  console.log(
    `${room.ok ? "Room" : `No room, ${gib(room.short)} short`}: ${gib(room.free)} free, ${gib(room.remaining)} left to write, ${gib(room.floor)} stays free.`,
  );
  process.exitCode = room.ok ? 0 : 1;
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 2;
}
