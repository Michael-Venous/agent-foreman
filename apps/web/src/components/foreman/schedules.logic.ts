import type { ScheduledTask } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";

import type { MessageResolver } from "../../i18n/messages";
import { formatRelativeTime, formatShortTimestamp } from "../../timestampFormat";
import { scheduleLabel, scheduledRelativeLabel } from "../settings/scheduledTasksSettings.logic";
import type { ScheduleCheckRecord } from "./goalsStore";

export interface ScheduleGroups {
  readonly attention: readonly ScheduledTask[];
  readonly repeating: readonly ScheduledTask[];
  readonly oneTime: readonly ScheduledTask[];
  readonly paused: readonly ScheduledTask[];
}

const nextRunMs = (task: ScheduledTask) =>
  task.nextRunAt ? Date.parse(task.nextRunAt) : Number.POSITIVE_INFINITY;

const byNextRun = (a: ScheduledTask, b: ScheduledTask) =>
  nextRunMs(a) - nextRunMs(b) || a.title.localeCompare(b.title);

const byLastRunDesc = (a: ScheduledTask, b: ScheduledTask) => {
  const aAt = a.lastRunAt ? Date.parse(a.lastRunAt) : 0;
  const bAt = b.lastRunAt ? Date.parse(b.lastRunAt) : 0;
  return bAt - aAt || byNextRun(a, b);
};

export function hasFailedSchedule(tasks: readonly ScheduledTask[]): boolean {
  return tasks.some((task) => task.enabled && task.lastRunStatus === "failed");
}

export function groupScheduledTasks(tasks: readonly ScheduledTask[]): ScheduleGroups {
  const attention: ScheduledTask[] = [];
  const repeating: ScheduledTask[] = [];
  const oneTime: ScheduledTask[] = [];
  const paused: ScheduledTask[] = [];

  for (const task of tasks) {
    if (!task.enabled) {
      paused.push(task);
    } else if (task.lastRunStatus === "failed") {
      attention.push(task);
    } else if (task.schedule.type === "once") {
      oneTime.push(task);
    } else {
      repeating.push(task);
    }
  }

  return {
    attention: attention.toSorted(byLastRunDesc),
    repeating: repeating.toSorted(byNextRun),
    oneTime: oneTime.toSorted(byNextRun),
    paused: paused.toSorted((a, b) => a.title.localeCompare(b.title)),
  };
}

export function cadenceLine(
  task: ScheduledTask,
  timestampFormat: TimestampFormat,
  timeZone: string | undefined,
  nowMs: number,
  resolve?: MessageResolver,
  locale?: string,
): string {
  const base = scheduleLabel(
    task.schedule,
    timestampFormat,
    timeZone,
    task.nextRunAt,
    resolve,
    locale,
  );
  if (task.blockedByPolicy !== undefined) return `${base} · ${task.blockedByPolicy}`;
  if (!task.enabled) return `${base} · paused`;
  if (task.schedule.type === "webhook") return `${base} · listening`;
  if (task.nextRunAt)
    return `${base} · next ${scheduledRelativeLabel(task.nextRunAt, nowMs, resolve)}`;
  return base;
}

export function lastResultLine(
  task: ScheduledTask,
  check: ScheduleCheckRecord | undefined,
  nowMs: number,
  timestampFormat: TimestampFormat,
  resolve?: MessageResolver,
): string {
  if (task.lastRunStatus === "running") return "Running now";
  if (task.lastRunStatus === "failed") {
    return task.lastRunError ? `Failed · ${task.lastRunError}` : "Last run failed";
  }
  const checkMs = check ? Date.parse(check.at) : Number.NaN;
  const runMs = task.lastRunAt ? Date.parse(task.lastRunAt) : Number.NaN;
  if (check && Number.isFinite(checkMs) && (!Number.isFinite(runMs) || checkMs >= runMs)) {
    const time = formatShortTimestamp(check.at, timestampFormat);
    const note = check.note.trim() || "nothing to do";
    return `Checked ${time} · ${note}`;
  }
  if (task.lastRunAt) {
    const relative = formatRelativeTime(task.lastRunAt, nowMs, resolve);
    return relative
      ? `Last ran ${relative.label}`
      : `Last ran ${formatShortTimestamp(task.lastRunAt, timestampFormat)}`;
  }
  return task.schedule.type === "webhook" ? "No deliveries yet" : "Not run yet";
}
