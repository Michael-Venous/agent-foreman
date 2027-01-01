// @effect-diagnostics nodeBuiltinImport:off - also runs on its own, from scripts/disk-room.ts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** What the owner keeps free on the main, render and worker PC: 200 GiB. */
export const DISK_FLOOR = 200 * 1024 ** 3;

export interface PlannedFile {
  readonly path: string;
  /** Its size once finished. */
  readonly bytes: number;
}

const whole = (value: number, what: string) => {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${what} must be 0 or more bytes.`);
  return value;
};

/** Bytes a file takes on disk now. A reserved but empty file takes none. */
const written = (path: string): number => {
  try {
    const file = NodeFS.statSync(path);
    return Math.min(file.size, file.blocks * 512);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
};

/** What is still to write: finished files count nothing, half-written ones only their rest. */
export const remainingBytes = (
  files: readonly PlannedFile[],
  size: (path: string) => number = written,
): number =>
  [...new Map(files.map((f) => [NodePath.resolve(f.path), f.bytes]))].reduce(
    (sum, [path, bytes]) => sum + Math.max(0, whole(bytes, path) - size(path)),
    0,
  );

/** Whether these writes leave the floor free. `floor` can only make it stricter. */
export function diskRoom(input: {
  readonly free: number;
  readonly remaining: number;
  readonly floor?: number | undefined;
}) {
  const free = whole(input.free, "Free space");
  const remaining = whole(input.remaining, "What is left to write");
  const floor = Math.max(DISK_FLOOR, whole(input.floor ?? 0, "The floor"));
  const after = free - remaining;
  return { ok: after >= floor, free, remaining, floor, after, short: Math.max(0, floor - after) };
}

/** Free bytes for this user on the disk that holds `path`, which may not exist yet. */
export function freeBytes(path: string): number {
  let at = NodePath.resolve(path);
  while (!NodeFS.existsSync(at) && NodePath.dirname(at) !== at) at = NodePath.dirname(at);
  const { bavail, bsize } = NodeFS.statfsSync(at);
  return bavail * bsize;
}
