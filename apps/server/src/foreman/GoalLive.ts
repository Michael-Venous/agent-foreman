// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous local module validation at the tick boundary.
import { createHash } from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous local module validation at the tick boundary.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous local module validation at the tick boundary.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as bundled from "./GoalRuleSet.ts";

// A build from the local installer has its own namespace. A rollback, a packaged
// CLI or a source checkout never imports code meant for another server build.
declare const __T3_GOAL_BASE__: string;
const installed = typeof __T3_GOAL_BASE__ === "string" ? __T3_GOAL_BASE__ : "";
type Rules = typeof bundled;
export let goalRules: Rules = bundled;

export function makeRuleReader(
  base: string,
  dist: string,
  stateDir: string,
  apply: (next: Rules) => void,
) {
  const manifest = join(dist, `goal-rules-${base}.json`);
  const status = join(stateDir, "goal-rules-status.json");
  const load = createRequire(import.meta.url);
  let last: string | undefined;
  return () => {
    let revision = base;
    let digest = "";
    let raw = "";
    try {
      if (existsSync(manifest)) raw = readFileSync(manifest, "utf8");
      if (last === raw) return null;
      let next = bundled;
      if (raw) {
        const update = JSON.parse(raw);
        if (
          typeof update.digest !== "string" ||
          typeof update.revision !== "string" ||
          !/^[a-f0-9]{64}$/.test(update.digest) ||
          !/^[a-f0-9]{40}$/.test(update.revision) ||
          update.base !== base
        )
          throw new Error("Invalid goal rules manifest");
        digest = update.digest;
        revision = update.revision;
        const path = join(dist, `goal-rules-${digest}.cjs`);
        if (createHash("sha256").update(readFileSync(path)).digest("hex") !== digest)
          throw new Error("Incorrect goal rules digest");
        const candidate = load(path);
        delete load.cache[path];
        for (const [name, value] of Object.entries(bundled)) {
          if (!Object.hasOwn(candidate, name) || typeof candidate[name] !== typeof value)
            throw new Error(`Incompatible goal rule: ${name}`);
        }
        next = candidate;
      }
      apply(next);
      last = raw;
      writeFileSync(status + ".new", JSON.stringify({ base, revision, digest, pid: process.pid }));
      renameSync(status + ".new", status);
      return null;
    } catch (cause) {
      // Never interrupt the tick. The installer will revert an unacknowledged update.
      last = raw;
      return String(cause);
    }
  };
}

export function installedRuleReader(stateDir: string) {
  if (!/^[a-f0-9]{40}$/.test(installed)) return () => null;
  return makeRuleReader(installed, dirname(fileURLToPath(import.meta.url)), stateDir, (next) => {
    goalRules = next;
  });
}
