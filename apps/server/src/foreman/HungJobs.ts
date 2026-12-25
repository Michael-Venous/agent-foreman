import type { GoalStore, GoalTask } from "./GoalStore.ts";
import { deviceName, goalDevices, type GoalDevice, type HardwareState } from "./GoalHardware.ts";

/**
 * Finds a job that hangs: far past its estimate, on a card that stands idle while other work wants
 * it. It only tells people. Some jobs use the processor alone for a while, so it never stops one.
 */

/** A job that runs on a device now. */
export interface DeviceJob {
  /** Its reservation, which no other job ever has: process, start of that process, start. */
  readonly lease: string;
  /** Null for `gpu run`, which keeps its session's shell until it ends. */
  readonly id: string | null;
  readonly label: string;
  /** Its session's title. */
  readonly session: string;
  readonly startedAt: number;
  /** Null without an estimate. Nobody can say when such a job is late. */
  readonly estimate: number | null;
  /** The last line it printed, read only when somebody is told. */
  readonly output: () => {
    readonly at: number;
    readonly line: string;
    readonly log: string;
  } | null;
}

const MINUTE = 60_000;
/** The desktop draws on these cards too, so a card at rest can read a few percent. */
const IDLE_BELOW = 5;
const HUNG_MS = 10 * MINUTE;
export const ANSWER_MS = 10 * MINUTE;
/** Nobody saw what the card did in a longer gap between two readings. */
const GAP_MS = 3 * MINUTE;
const KEPT = 200;

/**
 * Far past is once and a half the estimate too late, or half an hour. In the reservation log of
 * 24 and 25 December 2026, 7 of 896 jobs were (and ran the ten minutes that a wake takes).
 */
export const isFarPast = (job: DeviceJob, now: number) =>
  job.estimate !== null &&
  now - job.startedAt - job.estimate > Math.min(1.5 * job.estimate, 30 * MINUTE);

/** Since when each card has stood idle under the job it has now. In memory only. */
export function makeCardWatch() {
  const seen = new Map<GoalDevice, { lease: string; at: number; since: number | null }>();
  return (hardware: HardwareState): ReadonlyMap<GoalDevice, { since: number; at: number }> => {
    for (const device of goalDevices) {
      const { job, use } = hardware.devices.get(device) ?? {};
      const last = seen.get(device);
      if (last && job && last.lease !== job.lease) seen.delete(device);
      // Without a reading nobody knows what the card does.
      if (!job || !use || use.at < job.startedAt) continue;
      const before = seen.get(device);
      if (before?.at === use.at) continue;
      const went = before && use.at - before.at <= GAP_MS ? before.since : null;
      seen.set(device, {
        lease: job.lease,
        at: use.at,
        since: use.percent < IDLE_BELOW ? (went ?? use.at) : null,
      });
    }
    return new Map(
      [...seen].flatMap(([device, { lease, since, at }]) =>
        since !== null && hardware.devices.get(device)?.job?.lease === lease
          ? [[device, { since, at }] as const]
          : [],
      ),
    );
  };
}

/** One job that somebody was told about, kept so that false alarms can be counted later. */
export interface HungRow {
  readonly lease: string;
  readonly device: GoalDevice;
  readonly job: string | null;
  readonly label: string;
  readonly session: string;
  readonly name: string;
  readonly startedAt: number;
  readonly estimate: number;
  readonly idleSince: number;
  /** What wanted the card. */
  readonly wanted: string;
  readonly sessionTold: number | null;
  readonly managerTold: number | null;
  readonly wake?: string;
  /** Its session ended a turn after the message and let the job run. */
  readonly left?: number;
  /** The card worked again, so it was a false alarm. */
  readonly usedAgain?: number;
  readonly ended?: number;
}

const KEY = "hung-jobs";
export const hungRows = (store: Pick<GoalStore, "getMeta">) =>
  JSON.parse(store.getMeta(KEY) || "[]") as readonly HungRow[];
export const saveHungRow = (store: Pick<GoalStore, "getMeta" | "setMeta">, row: HungRow) =>
  store.setMeta(
    KEY,
    JSON.stringify([...hungRows(store).filter((r) => r.lease !== row.lease), row].slice(-KEPT)),
  );

/** Whether the card worked after the spell that somebody was told about. */
export const isUsed = (
  use: { readonly at: number; readonly percent: number } | null | undefined,
  row: HungRow,
) => !!use && use.at > row.idleSince && use.percent >= IDLE_BELOW;
export const hungLongEnough = (idle: { since: number; at: number }) =>
  idle.at - idle.since >= HUNG_MS;

/** The other work that wants a device, in words, or null when none does. */
export function wantedBy(
  device: GoalDevice,
  /** The session whose job runs there. */
  user: string,
  {
    queue,
    lacking,
    holders,
  }: {
    readonly queue: readonly string[];
    readonly lacking: readonly GoalTask[];
    /** The task that the device belongs to, or is kept for. */
    readonly holders: ReadonlyArray<GoalTask | undefined>;
  },
): string | null {
  const tasks = new Set([
    ...lacking.filter((t) => t.devices?.includes(device) && !t.has.includes(device)),
    // It often looks whether the device is free before it asks, so it is in no queue.
    ...holders.filter((t) => t !== undefined && t.threadId !== user),
  ]);
  const names = [...new Map([...tasks].map((t) => [t!.id, `“${t!.title}”`])).values()];
  if (queue.length > 0) names.push(`${queue.length} queued job${queue.length > 1 ? "s" : ""}`);
  return names.length > 0 ? names.join(", ") : null;
}

const minutes = (ms: number) => Math.round(ms / MINUTE);
const clock = (at: number) =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

const facts = (row: HungRow, now: number) =>
  `“${row.label}”${row.job ? ` (${row.job})` : ""} on the ${deviceName(row.device)} has run ${minutes(now - row.startedAt)} min of an estimated ${minutes(row.estimate) || 1}, and the card has done nothing since ${clock(row.idleSince)}`;

export function sessionText(row: HungRow, job: DeviceJob, now: number): string {
  const last = job.output();
  const output = last
    ? ` Last output at ${clock(last.at)}${last.line ? `: ${last.line}` : ""}. Log: ${last.log}.`
    : "";
  return `[Goals] Your job may hang. ${facts(row, now)}.${output} Waiting for that card: ${row.wanted}. If it hangs, stop it with \`kill ${row.lease.split("-")[0]}\` and check that its programs ended too. If it works without the card for now, just end your turn; you won't be asked again.`;
}

export const managerText = (row: HungRow, now: number) =>
  `a job may hang. ${facts(row, now)}. Waiting for that card: ${row.wanted}. ${
    row.sessionTold === null
      ? `Its session ${row.name} can't be woken now, because it waits for the job itself, is stopped or is gone.`
      : `Its session ${row.name} was told at ${clock(row.sessionTold)} and hasn't settled it.`
  } Look whether it still works, and if not, have it stopped. Nothing was stopped by itself.`;
