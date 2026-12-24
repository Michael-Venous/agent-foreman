import { readFileSync } from "node:fs";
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
const gone = (pid: number | undefined) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};

export const isJob = (id: string, root = JOBS) => /^[0-9a-f]{16}$/.test(id) && read(id, root) !== null;

export const isLiveJob = (id: string, root = JOBS) => {
  const job = read(id, root);
  return job !== null && LIVE.has(job.state ?? "") && !gone(job.pid);
};

const nameOf = (id: string, job: JobStatus | null) => `“${job?.label ?? id}”`;
export const jobNames = (ids: readonly string[], root = JOBS) =>
  ids
    .filter((id) => isLiveJob(id, root))
    .map((id) => nameOf(id, read(id, root)))
    .join(" and ") || "its device job";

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
  if (found.length === 0 || found.some((ids) => !ids.some((id) => isLiveJob(id, root)))) return null;
  return [...new Set(found.flat())];
}
