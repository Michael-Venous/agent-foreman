import * as DateTime from "effect/DateTime";
import { deviceList, notebookOpen, type GoalDevice, type HardwareState } from "./GoalHardware.ts";
import type { GoalStore, GoalTask } from "./GoalStore.ts";

// Only the manager or owner writes a grant. A ready signal asks for free
// exclusive slots in normal queue order. It never takes a lock or launches a job.
export interface BatchPolicy {
  readonly devices: readonly GoalDevice[];
  readonly minutes: number;
  readonly scope: string;
  /** Ignored. A grant used to end by the clock; saved ones and older callers still name it. */
  readonly validMinutes?: number | undefined;
  readonly portable?:
    | {
        readonly runner: string;
        readonly inputs: string;
        readonly output: string;
      }
    | undefined;
}

export interface BatchGrant extends BatchPolicy {
  /** Only on grants saved before they lasted as long as the task. Those keep the end they had. */
  readonly until?: number;
  readonly unavailable?: string;
  readonly request?: {
    readonly minutes: number;
    readonly label: string;
    readonly at: number;
    readonly grantedAt?: number;
    /** Local hosts requested together. Older requests and portable alternatives use one slot. */
    readonly devices?: readonly GoalDevice[];
    readonly grantedDevice?: GoalDevice;
  } | null;
}

const lapsed = (grant: BatchGrant, now: number) => grant.until !== undefined && now >= grant.until;

/** A grant that no longer lets its session ask for a device. */
export const batchLapsed = (task: GoalTask, now: number) =>
  !!task.progress.batch && lapsed(task.progress.batch, now);

/** When it ends, in words. */
export const batchEnd = (grant: BatchGrant) =>
  grant.until === undefined
    ? "until this task ends, pauses or the manager revokes it"
    : `until ${DateTime.formatIso(DateTime.makeUnsafe(grant.until))}`;

/** The changes that end a grant with its task's work. A device it asked for goes back too. */
export const withoutBatch = (task: GoalTask) =>
  task.progress.batch
    ? {
        ...(task.progress.batch.request ? { devices: [], has: [] } : {}),
        progress: { ...task.progress, batch: null },
      }
    : {};

export function grantFor(policy: BatchPolicy): BatchGrant {
  if (
    !policy.scope.trim() ||
    !policy.devices.length ||
    !Number.isInteger(policy.minutes) ||
    policy.minutes < 1 ||
    policy.minutes > 60
  )
    throw new Error("Give a batch scope, allowed devices and a 1–60 minute limit per batch.");
  if (
    policy.devices.includes("colab") !== !!policy.portable ||
    (policy.portable &&
      ![policy.portable.runner, policy.portable.inputs, policy.portable.output].every((s) =>
        s.trim(),
      ))
  )
    throw new Error(
      "Colab requires an explicit portable runner, permitted inputs and output location.",
    );
  const { validMinutes: _, ...lasting } = policy;
  return { ...lasting, devices: [...new Set(policy.devices)] };
}

export function batchInstructions(task: GoalTask) {
  const grant = task.progress.batch;
  if (!grant) return "";
  const pack = grant.portable;
  return [
    `Repeat device batches are approved ${batchEnd(grant)}, for ${grant.scope} only. Prepare offline, then goal_report state ready, minutes up to ${grant.minutes}, devices from ${grant.devices.join(", ")}, text naming the prepared batch. Wait for assignment and use t3_resources. Drop unused devices promptly. No new permissions or additional work.`,
    ...(pack
      ? [
          `Portable runner ${pack.runner}. Only ${pack.inputs}. Results ${pack.output}. Verify paid account and CUDA, check inputs and preserve originals. If Colab fails, confirm remote teardown or no allocation, drop colab, then report state unavailable with the reason to request an approved local alternative. No top-ups.`,
        ]
      : []),
    ...(task.wait?.startsWith("Batch expired") ? [task.wait] : []),
    ...(grant.unavailable ? [`Colab blocked for this grant: ${grant.unavailable}`] : []),
  ].join("\n");
}

/** What keeps a task from asking for a batch now, and what ends that. Null when it can ask. */
function whyNoBatch(task: GoalTask, now: number): string | null {
  const grant = task.progress.batch;
  const ask = 'Ask the manager with "question".';
  if (!grant) return `The manager gave this task no batch grant. ${ask}`;
  if (task.kind !== "work" || task.shared || task.allDevices)
    return `Batches are for exclusive work${task.shared ? ", and this task shares its device" : task.allDevices ? ", and this task needs several at once" : ""}. ${ask}`;
  if (task.held) return `This task is on hold: ${task.held}`;
  if (task.pause) return "This task is paused.";
  if (task.status !== "working") return `This task is ${task.status}, not at work.`;
  if (lapsed(grant, now)) return `The grant for ${grant.scope} ended. ${ask}`;
  const label = grant.request ? ` for “${grant.request.label}”` : "";
  if (task.has.length > 0)
    return `You still have the ${deviceList(task.has, "and")}${label}. Verify the results, run \`gpu drop ${task.has.join(",")}\`, then report "ready" again.`;
  if (task.devices?.length)
    return `You already wait for the ${deviceList(task.devices, "or")}${label}. End your turn; you get a message when it is yours.`;
  return null;
}

export function requestBatch(
  store: GoalStore,
  task: GoalTask,
  now: number,
  report: {
    minutes?: number | undefined;
    devices?: readonly GoalDevice[] | undefined;
    text: string;
    state: string;
  },
) {
  const grant = task.progress.batch;
  const refusal = whyNoBatch(task, now);
  if (!grant || refusal) throw new Error(`No batch was requested. ${refusal}`);
  const failed = report.state === "unavailable";
  if (
    failed &&
    (!grant.portable ||
      !grant.request ||
      !grant.request.grantedAt ||
      grant.request.grantedDevice !== "colab" ||
      !task.dropped?.includes("colab") ||
      grant.unavailable)
  )
    throw new Error("Only report unavailable after releasing an assigned Colab batch.");
  const minutes = failed ? grant.request?.minutes : report.minutes;
  if (!minutes || !Number.isInteger(minutes) || minutes < 1 || minutes > grant.minutes)
    throw new Error(`Give minutes from 1 to ${grant.minutes} for this batch.`);
  const requested = report.devices ?? grant.devices;
  const other = requested.filter((id) => !grant.devices.includes(id));
  if (!requested.length || other.length > 0)
    throw new Error(
      `No batch was requested. ${other.length > 0 ? `The ${deviceList(other, "and")} ${other.length > 1 ? "are" : "is"} not in your grant` : "Name a device"}. It covers ${grant.scope}, on the ${deviceList(grant.devices, "or")}, up to ${grant.minutes} minutes a batch. Ask the manager for anything else.`,
    );
  const unavailable = failed ? report.text.slice(0, 240) : grant.unavailable;
  const devices = [...new Set(requested)].filter((d) => d !== "colab" || !unavailable);
  const request = devices.length
    ? {
        minutes,
        label: failed ? grant.request!.label : report.text.slice(0, 240),
        at: now,
        ...(!devices.includes("colab") ? { devices } : {}),
      }
    : null;
  if (!request && !failed) throw new Error("No eligible device remains. Ask the manager.");
  const batch = { ...grant, ...(unavailable ? { unavailable } : {}), request };
  store.updateTask(task.id, {
    devices,
    holdUntil: null,
    announced: null,
    nudges: 0,
    wait: request ? "Waiting for an assigned device" : "Waiting for Colab access",
    progress: { ...task.progress, batch },
  });
  store.audit?.decision(
    "batch_request",
    { ...task, progress: { ...task.progress, batch } },
    failed ? "unavailable" : "ready",
    [],
    devices,
    requested,
  );
  return request
    ? `Queued ${request.label} for ${devices.join(request.devices ? ", " : " or ")}. End your turn until assigned. No device job yet.`
    : "Colab unavailable. Manager notified. No other device was authorized.";
}

// Reclaim only unused reservations. On stale/unknown readings keep the grant.
// Never stop an active process, cancel a queued job, or revoke an owner's hold.
export function expireBatches(
  store: GoalStore,
  running: readonly GoalTask[],
  hardware: HardwareState,
  now: number,
) {
  const expired: GoalTask[] = [];
  for (const task of running) {
    const batch = task.progress.batch;
    const request = batch?.request;
    if (!batch || !request || task.pause || task.status !== "working" || !task.devices?.length)
      continue;
    const expires = Math.min(
      batch.until ?? Infinity,
      request.grantedAt === undefined ? Infinity : request.grantedAt + request.minutes * 60000,
    );
    if (now < expires) continue;
    const keep = task.has.filter((d) => {
      const h = hardware.devices.get(d);
      return (
        !h || h.held || h.user !== null || h.job || h.queue.length || notebookOpen(hardware, d)
      );
    });
    // Close the window to new assignments, even while another job finishes.
    if (keep.length && keep.length === task.devices.length) continue;
    expired.push(task);
    store.updateTask(task.id, {
      devices: keep,
      has: keep,
      ...(keep.length
        ? {}
        : {
            wait: "Batch expired without an active job",
            progress: { ...task.progress, batch: { ...batch, request: null } },
          }),
    });
  }
  return expired;
}
