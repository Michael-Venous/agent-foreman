import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { isJob, jobNames, jobsEnded, jobsOnlyWaitedFor, lastOutput } from "./SubmittedJobs.ts";

const root = mkdtempSync(join(tmpdir(), "jobs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const job = (id: string, status: object) => {
  mkdirSync(join(root, id));
  writeFileSync(join(root, id, "status.json"), JSON.stringify(status));
  return id;
};
const bake = job("aaaaaaaaaaaaaaaa", { state: "running", label: "Bake", pid: process.pid });
// The number of its process belongs to another one since a restart.
const reused = job("ffffffffffffffff", { state: "running", pid: process.pid, start_key: "1" });
const done = job("bbbbbbbbbbbbbbbb", { state: "done", label: "Clip", code: 0, pid: 1 });
const failed = job("cccccccccccccccc", { state: "failed", label: "Test", code: 143 });
// Its process is gone without a result, as after a power cut.
const lost = job("dddddddddddddddd", { state: "running", label: "Film", pid: 2 ** 22 + 1 });

describe("submitted jobs", () => {
  it("says how they ended once all have", () => {
    expect(jobsEnded([bake, done], root)).toBeNull();
    expect(jobNames([bake, done], root)).toBe("“Bake”");
    expect(jobsEnded([reused], root)?.[0]).toContain("stopped without a result");
    expect(jobsEnded([done, failed, lost], root)?.map((l) => l.split(". Output")[0])).toEqual([
      `“Clip” (${done}): done`,
      `“Test” (${failed}): failed with exit code 143`,
      `“Film” (${lost}): stopped without a result`,
    ]);
  });

  it("knows a wait for jobs only from one that needs its session", () => {
    expect(isJob("eeeeeeeeeeeeeeee", root)).toBe(false);
    expect(jobsOnlyWaitedFor([`gpu wait ${bake} ${done}`], root)).toEqual([bake, done]);
    expect(jobsOnlyWaitedFor([`gpu wait ${done}`], root)).toBeNull();
    expect(jobsOnlyWaitedFor([`gpu wait ${bake}`, "bash chain.sh"], root)).toBeNull();
    expect(jobsOnlyWaitedFor([`for j in ${bake} dddddd…`], root)).toBeNull();
    expect(jobsOnlyWaitedFor([], root)).toBeNull();
  });

  it("gives the last line that a job printed", () => {
    expect(lastOutput(bake, root)).toBeNull();
    writeFileSync(join(root, bake, "output.log"), `${"x".repeat(9000)}\nframe 1\rframe 2\n\n`);
    expect(lastOutput(bake, root)).toMatchObject({ line: "frame 2" });
    writeFileSync(join(root, bake, "output.log"), "");
    expect(lastOutput(bake, root)).toMatchObject({ line: "" });
  });
});
