// @effect-diagnostics nodeBuiltinImport:off - measures real files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { DISK_FLOOR, diskRoom, freeBytes, remainingBytes } from "./GoalDisk.ts";

const GB = 1e9;

it("keeps 200 GiB free after what is really left to write", () => {
  // Film 47: a fixed 12.3 GB budget stopped it while 0.6 GB was left.
  const free = DISK_FLOOR + 5 * GB;
  expect(diskRoom({ free, remaining: 12.3 * GB })).toMatchObject({ ok: false, short: 7.3 * GB });
  expect(diskRoom({ free, remaining: 0.6 * GB }).ok).toBe(true);
  expect(diskRoom({ free: DISK_FLOOR, remaining: 0 }).ok).toBe(true);
  expect(diskRoom({ free: DISK_FLOOR, remaining: 1 }).ok).toBe(false);
});

it("takes a stricter floor and never a lower one, and refuses numbers it can't use", () => {
  expect(diskRoom({ free: DISK_FLOOR, remaining: 0, floor: 1 }).floor).toBe(DISK_FLOOR);
  expect(diskRoom({ free: DISK_FLOOR, remaining: 0, floor: 2 * DISK_FLOOR }).ok).toBe(false);
  for (const bad of [Number.NaN, -1, Infinity]) {
    expect(() => diskRoom({ free: bad, remaining: 0 })).toThrow();
    expect(() => diskRoom({ free: DISK_FLOOR, remaining: bad })).toThrow();
  }
});

it("subtracts what is on disk, not what is only reserved", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "disk-"));
  try {
    const [half, reserved, missing] = ["half", "reserved", "missing"].map((n) =>
      NodePath.join(dir, n),
    );
    NodeFS.writeFileSync(half!, Buffer.alloc(8192, 1));
    NodeFS.writeFileSync(reserved!, "");
    NodeFS.truncateSync(reserved!, 1_000_000);
    const plan = [half, reserved, missing].map((path) => ({ path: path!, bytes: 1_000_000 }));
    expect(remainingBytes(plan)).toBe(3_000_000 - 8192);
    expect(remainingBytes([...plan, plan[0]!])).toBe(3_000_000 - 8192);
    expect(remainingBytes([{ path: half!, bytes: 4096 }])).toBe(0);
    expect(() => remainingBytes([{ path: missing!, bytes: Number.NaN }])).toThrow();
    expect(freeBytes(NodePath.join(dir, "not", "there"))).toBeGreaterThan(0);
  } finally {
    NodeFS.rmSync(dir, { recursive: true });
  }
});
