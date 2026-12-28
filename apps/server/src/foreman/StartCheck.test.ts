import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { LIMITS, limitsProblem } from "./Limits.ts";
import { runStartCheck, startCheckOf } from "./StartCheck.ts";

let hub: string;
const write = (change: (text: string) => string = (text) => text) => {
  for (const { file, heading, text } of LIMITS) {
    mkdirSync(dirname(join(hub, file)), { recursive: true });
    writeFileSync(
      join(hub, file),
      `# Title\n\nFree text.\n\n${heading}\n\n${change(text)}\n\n## Next\n\nMore.\n`,
    );
  }
};
const check = (command: string, options = {}) =>
  runStartCheck({ command, prompt: "Review it." }, { hub, ...options });

beforeEach(() => {
  hub = mkdtempSync(join(tmpdir(), "hub-"));
  write();
});
afterEach(() => rmSync(hub, { recursive: true, force: true }));

it("reads the check from the first line only", () => {
  expect(startCheckOf("Only when: x.py --due 1\n\nReview it.")).toEqual({
    command: "x.py --due 1",
    prompt: "Review it.",
  });
  expect(startCheckOf("Review it.\nOnly when: x.py\n")).toBeNull();
});

it("starts nothing when there is nothing new", async () => {
  expect(await check("echo quiet; exit 75")).toEqual({ start: false, reason: "quiet" });
  expect(await check("exit 75")).toEqual({ start: false, reason: "nothing new" });
  expect(await check("exit 75", { deadline: true })).toEqual({
    start: true,
    prompt: expect.stringMatching(/^The scheduled check is still idle/),
  });
  expect(await check("exit 75", { force: true })).toEqual({ start: true, prompt: "Review it." });
});

it("hands over what it found, and says so when it broke or hung", async () => {
  const found = await check("echo 3 due");
  expect(found).toEqual({
    start: true,
    prompt: "Review it.\n\nThe start check found:\n3 due",
  });
  expect(await check("echo oops >&2; exit 1")).toMatchObject({
    start: true,
    prompt: expect.stringMatching(/failed \(1\)[^]*oops/),
  });
  expect(await check("no-such-command-here")).toMatchObject({ start: true });
  expect(await check("sleep 5", { timeoutMs: 50 })).toMatchObject({ start: true });
});

it("stops the review when what only the owner changes was changed", async () => {
  expect(await limitsProblem(hub)).toBeNull();
  write((text) => text.replace(/ /g, "\n"));
  expect(await limitsProblem(hub)).toBeNull();
  write((text) => `${text}\n- Except on Sundays.`);
  expect(await check("exit 75", { deadline: true })).toMatchObject({ start: false });
  expect(await check("exit 0")).toMatchObject({ start: false });
  rmSync(join(hub, LIMITS[0]!.file));
  expect(await limitsProblem(hub)).toContain("Limits");
});
