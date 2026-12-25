import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Reads the jobs of `gpu submit`, which run outside this server and outlive its restarts. */

const JOBS = join(homedir(), ".cache/gpu-queue-work/jobs");
export const JOB_ID = /\b[0-9a-f]{16}\b/g;
const LIVE = new Set(["starting", "queued", "running"]);

interface JobStatus {
  readonly state?: string;
  readonly label?: string;
  readonly code?: number | null;
  readonly pid?: number;
  /** When its process started, because the number is used again after a restart. */
  readonly start_key?: string;
  readonly note?: string;
}

const read = (id: string, root = JOBS): JobStatus | null => {
  try {
    return JSON.parse(readFileSync(join(root, id, "status.json"), "utf8")) as JobStatus;
  } catch {
    return null;
  }
};

/** Killed with the computer, a job never writes how it ended. */
const gone = ({ pid, start_key }: JobStatus) => {
  if (!pid) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ");
    return ["Z", "X"].includes(stat[0]!) || (start_key !== undefined && stat[19] !== start_key);
  } catch {
    return true;
  }
};

export const isJob = (id: string, root = JOBS) =>
  /^[0-9a-f]{16}$/.test(id) && read(id, root) !== null;

export const isLiveJob = (id: string, root = JOBS) => {
  const job = read(id, root);
  return job !== null && LIVE.has(job.state ?? "") && !gone(job);
};

const nameOf = (id: string, job: JobStatus | null) => `“${job?.label ?? id}”`;
export const jobNames = (ids: readonly string[], root = JOBS) =>
  ids
    .filter((id) => isLiveJob(id, root))
    .map((id) => nameOf(id, read(id, root)))
    .join(" and ") || "its device job";

/** The last line a job printed, shortened, and when. */
export function lastOutput(id: string, root = JOBS) {
  const log = join(root, id, "output.log");
  try {
    const file = openSync(log, "r");
    try {
      const { size, mtimeMs } = fstatSync(file);
      const end = Buffer.alloc(Math.min(size, 4096));
      readSync(file, end, 0, end.length, size - end.length);
      const lines = end.toString("utf8").split(/[\r\n]+/);
      const line = lines.findLast((l) => l.trim() !== "")?.trim() ?? "";
      return { at: mtimeMs, line: line.length > 200 ? `${line.slice(0, 200)}…` : line, log };
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
}

/** A line per job once all have ended, or null while one still runs. */
export function jobsEnded(ids: readonly string[], root = JOBS): readonly string[] | null {
  if (ids.some((id) => isLiveJob(id, root))) return null;
  return ids.map((id) => {
    const job = read(id, root);
    const end = !job
      ? "no record left"
      : LIVE.has(job.state ?? "")
        ? "stopped without a result"
        : `${job.state}${job.code ? ` with exit code ${job.code}` : ""}${job.note ? `, ${job.note}` : ""}`;
    return `${nameOf(id, job)} (${id}): ${end}. Output: ${join(root, id, "output.log")}`;
  });
}

/**
 * The live jobs that all of these stopped waits were for, or null when any waited for something
 * else. A cut-off command may name more jobs than it shows, so it doesn't count.
 */
export function jobsOnlyWaitedFor(
  commands: readonly string[],
  root = JOBS,
): readonly string[] | null {
  const found = commands.map((command) =>
    command.endsWith("…") ? [] : (command.match(JOB_ID) ?? []).filter((id) => isJob(id, root)),
  );
  if (found.length === 0 || found.some((ids) => !ids.some((id) => isLiveJob(id, root))))
    return null;
  return [...new Set(found.flat())];
}
