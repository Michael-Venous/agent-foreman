import { mkdtempSync, rmSync, symlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { agentScratch } from "@t3tools/provider-core/server/agentScratch";

test("temporary paths are stable, private and isolated across threads", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-"));
  try {
    const a = agentScratch("../a", "/projects/demo", root);
    expect(a.TMPDIR).toMatch(/demo\/t3-[a-f0-9]{16}\/tmp$/);
    expect(statSync(a.TMPDIR!).isDirectory()).toBe(true);
    expect(a.TMP).toEqual(a.TEMP);
    expect(a).toEqual(agentScratch("../a", "/projects/demo", root));
    expect(a).not.toEqual(agentScratch("b", "/projects/demo", root));
    expect(agentScratch("a", "/projects/demo", "")).toEqual({});
    symlinkSync(root, join(root, "redirect"), "junction");
    expect(agentScratch("a", "/projects/redirect", root)).toEqual({});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
