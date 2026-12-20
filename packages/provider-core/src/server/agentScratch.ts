// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

/** Local opt-in. Keep socket paths short and never use a raw thread id as a path. */
export function agentScratch(
  thread: string,
  cwd?: string | null,
  root = process.env.T3CODE_WORK_ROOT,
): Record<string, string> {
  if (!root || !isAbsolute(root) || !thread) return {};
  const name = cwd && cwd !== process.env.HOME ? basename(cwd).toLowerCase() : "";
  const project = name.replace(/[^a-z0-9_-]/g, "-").slice(0, 24);
  const id = createHash("sha256").update(thread).digest("hex").slice(0, 16);
  let dir = resolve(root);
  try {
    for (const part of ["", /^[a-z0-9]/.test(project) ? project : "manager", "t3-" + id, "tmp"]) {
      dir = join(dir, part);
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const info = lstatSync(dir);
      if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) return {};
    }
    return { TMPDIR: dir, TMP: dir, TEMP: dir };
  } catch {
    // A read-only or missing scratch parent must not prevent a session from starting.
    return {};
  }
}
