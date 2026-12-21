import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { detectHostReboot, readSavedBootId, recordCurrentBootId } from "./BootIdentity.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("BootIdentity", () => {
  it("detects when host boot_id changed across a PC reboot and stays quiet on same-boot restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "boot-identity-test-"));
    tempDirs.push(dir);

    expect(detectHostReboot(dir, "boot-1")).toEqual({
      rebooted: false,
      currentBootId: "boot-1",
      previousBootId: null,
    });

    recordCurrentBootId(dir, "boot-1");
    expect(readSavedBootId(dir)).toBe("boot-1");

    // Same boot (normal server restart)
    expect(detectHostReboot(dir, "boot-1")).toEqual({
      rebooted: false,
      currentBootId: "boot-1",
      previousBootId: "boot-1",
    });

    // Different boot_id (PC rebooted!)
    expect(detectHostReboot(dir, "boot-2")).toEqual({
      rebooted: true,
      currentBootId: "boot-2",
      previousBootId: "boot-1",
    });

    recordCurrentBootId(dir, "boot-2");
    expect(detectHostReboot(dir, "boot-2").rebooted).toBe(false);
  });
});
