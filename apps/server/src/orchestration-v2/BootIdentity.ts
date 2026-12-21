// @effect-diagnostics-next-line nodeBuiltinImport:off -- Sync read of Linux kernel boot_id and local state marker.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local state file path.
import { join } from "node:path";

const KERNEL_BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";
const STATE_BOOT_ID_FILE = "last-boot-id";

export function readCurrentBootId(path = KERNEL_BOOT_ID_PATH): string | null {
  try {
    const value = readFileSync(path, "utf8").trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function readSavedBootId(stateDir: string): string | null {
  try {
    const file = join(stateDir, STATE_BOOT_ID_FILE);
    if (!existsSync(file)) return null;
    const value = readFileSync(file, "utf8").trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function detectHostReboot(
  stateDir: string,
  currentBootId: string | null = readCurrentBootId(),
): {
  readonly rebooted: boolean;
  readonly currentBootId: string | null;
  readonly previousBootId: string | null;
} {
  if (currentBootId === null) {
    return { rebooted: false, currentBootId: null, previousBootId: null };
  }
  const previousBootId = readSavedBootId(stateDir);
  return {
    rebooted: previousBootId !== null && previousBootId !== currentBootId,
    currentBootId,
    previousBootId,
  };
}

export function recordCurrentBootId(
  stateDir: string,
  currentBootId: string | null = readCurrentBootId(),
): void {
  if (currentBootId === null) return;
  try {
    mkdirSync(stateDir, { recursive: true });
    const file = join(stateDir, STATE_BOOT_ID_FILE);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${currentBootId}\n`, "utf8");
    renameSync(tmp, file);
  } catch {
    // Non-fatal: startup recovery still completes.
  }
}
