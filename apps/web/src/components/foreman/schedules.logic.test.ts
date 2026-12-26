import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import {
  cadenceLine,
  groupScheduledTasks,
  hasFailedSchedule,
  lastResultLine,
} from "./schedules.logic";

const makeTask = (id: string, patch: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: ScheduledTaskId.make(id),
  title: id,
  prompt: `Run ${id}`,
  enabled: true,
  schedule: { type: "interval", everyMs: 3 * 60 * 60_000 },
  projectId: ProjectId.make("p1"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-12-25T00:00:00.000Z",
  updatedAt: "2026-12-25T00:00:00.000Z",
  nextRunAt: "2026-12-26T04:00:00.000Z",
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  ...patch,
});

describe("scheduleLabel whole-hour intervals", () => {
  it("formats whole-hour intervals in hours and keeps non-whole-hour intervals in minutes", () => {
    expect(scheduleLabel({ type: "interval", everyMs: 180 * 60_000 }, "12-hour")).toBe("Every 3 h");
    expect(scheduleLabel({ type: "interval", everyMs: 60 * 60_000 }, "12-hour")).toBe("Every 1 h");
    expect(scheduleLabel({ type: "interval", everyMs: 90 * 60_000 }, "12-hour")).toBe(
      "Every 90 min",
    );
    expect(scheduleLabel({ type: "interval", everyMs: 15 * 60_000 }, "12-hour")).toBe(
      "Every 15 min",
    );
  });
});

describe("schedules grouping and sorting", () => {
  it("groups failed, repeating, one-time, and paused tasks and sorts each group cleanly", () => {
    const failedOlder = makeTask("failed-old", {
      lastRunStatus: "failed",
      lastRunAt: "2026-12-26T01:00:00.000Z",
    });
    const failedNewer = makeTask("failed-new", {
      lastRunStatus: "failed",
      lastRunAt: "2026-12-26T02:00:00.000Z",
    });
    const repeatLater = makeTask("repeat-later", {
      nextRunAt: "2026-12-26T08:00:00.000Z",
    });
    const repeatSoon = makeTask("repeat-soon", {
      schedule: { type: "fixed_time", timeOfDay: "09:00" },
      nextRunAt: "2026-12-26T03:00:00.000Z",
    });
    const webhook = makeTask("webhook-hook", {
      schedule: { type: "webhook", signature: null },
      nextRunAt: null,
    });
    const onceLater = makeTask("once-later", {
      schedule: { type: "once", runAt: "2026-12-27T10:00:00.000Z" },
      nextRunAt: "2026-12-27T10:00:00.000Z",
    });
    const onceSoon = makeTask("once-soon", {
      schedule: { type: "once", runAt: "2026-12-26T05:00:00.000Z" },
      nextRunAt: "2026-12-26T05:00:00.000Z",
    });
    const pausedB = makeTask("paused-b", { enabled: false, lastRunStatus: "failed" });
    const pausedA = makeTask("paused-a", { enabled: false });

    const groups = groupScheduledTasks([
      failedOlder,
      repeatLater,
      webhook,
      onceLater,
      pausedB,
      repeatSoon,
      failedNewer,
      onceSoon,
      pausedA,
    ]);

    expect(groups.attention.map((t) => t.id)).toEqual(["failed-new", "failed-old"]);
    expect(groups.repeating.map((t) => t.id)).toEqual([
      "repeat-soon",
      "repeat-later",
      "webhook-hook",
    ]);
    expect(groups.oneTime.map((t) => t.id)).toEqual(["once-soon", "once-later"]);
    expect(groups.paused.map((t) => t.id)).toEqual(["paused-a", "paused-b"]);

    expect(hasFailedSchedule([pausedB, repeatSoon])).toBe(false);
    expect(hasFailedSchedule([pausedB, failedOlder])).toBe(true);
  });

  it("formats skipped start checks without losing failure or running states", () => {
    const nowMs = Date.parse("2026-12-26T06:00:00.000Z");
    const task = makeTask("sweep", {
      lastRunStatus: "succeeded",
      lastRunAt: "2026-12-26T03:00:00.000Z",
    });
    expect(
      lastResultLine(
        task,
        { at: "2026-12-26T05:55:00.000Z", note: "nothing to do" },
        nowMs,
        "12-hour",
      ),
    ).toMatch(/^Checked .+ · nothing to do$/);

    // A newer actual run takes precedence over an older skipped check.
    expect(
      lastResultLine(
        task,
        { at: "2026-12-26T02:00:00.000Z", note: "nothing to do" },
        nowMs,
        "12-hour",
      ),
    ).toMatch(/^Last ran /);

    // Failed and running states stay prominent.
    expect(
      lastResultLine(
        makeTask("bad", { lastRunStatus: "failed", lastRunError: "exit 1" }),
        { at: "2026-12-26T05:55:00.000Z", note: "nothing to do" },
        nowMs,
        "12-hour",
      ),
    ).toBe("Failed · exit 1");
    expect(
      lastResultLine(makeTask("live", { lastRunStatus: "running" }), undefined, nowMs, "12-hour"),
    ).toBe("Running now");

    // Webhook cadence line shows listening.
    const hook = makeTask("hook", {
      schedule: { type: "webhook", signature: null },
      nextRunAt: null,
    });
    expect(cadenceLine(hook, "12-hour", undefined, nowMs)).toBe("On webhook · listening");
  });
});
