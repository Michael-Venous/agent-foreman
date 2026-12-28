import * as DateTime from "effect/DateTime";
import type { GoalDevice, HardwareState } from "./GoalHardware.ts";
import type { GoalStore, GoalTask } from "./GoalStore.ts";

// Only the manager or owner writes a grant. A ready signal asks for a single
// exclusive slot in normal queue order. It never takes a lock or launches a job.
export interface BatchPolicy {
  readonly devices: readonly GoalDevice[];
  readonly minutes: number;
  readonly scope: string;
  readonly validMinutes: number;
  readonly portable?:
    | {
        readonly runner: string;
        readonly inputs: string;
        readonly output: string;
      }
    | undefined;
}

export interface BatchGrant extends BatchPolicy {
  readonly until: number;
  readonly unavailable?: string;
  readonly request?: {
    readonly minutes: number;
    readonly label: string;
    readonly at: number;
    readonly grantedAt?: number;
    readonly grantedDevice?: GoalDevice;
  } | null;
}

export function grantFor(policy: BatchPolicy, now: number): BatchGrant {
  if (
    !policy.scope.trim() ||
    !policy.devices.length ||
    !Number.isInteger(policy.minutes) ||
    policy.minutes < 1 ||
    policy.minutes > 60 ||
    !Number.isInteger(policy.validMinutes) ||
    policy.validMinutes < policy.minutes ||
    policy.validMinutes > 1440
  )
    throw new Error(
      "Give a batch scope, allowed devices, a 1–60 minute limit and validity up to 1440 minutes.",
    );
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
  return {
    ...policy,
    devices: [...new Set(policy.devices)],
    until: now + policy.validMinutes * 60000,
  };
}

export function batchInstructions(task: GoalTask) {
  const grant = task.progress.batch;
  if (!grant) return "";
  const pack = grant.portable;
  return [
    `Renewable device window through ${DateTime.formatIso(DateTime.makeUnsafe(grant.until))} for ${grant.scope} only. Prepare offline, then goal_report state ready, minutes up to ${grant.minutes}, devices from ${grant.devices.join(", ")}, text naming the prepared batch. Wait for assignment and use t3_resources. Drop immediately after verifying results. No new permissions or additional work.`,
    ...(pack
      ? [
          `Portable runner ${pack.runner}. Only ${pack.inputs}. Results ${pack.output}. Verify paid account and CUDA, check inputs and preserve originals. If Colab fails, confirm remote teardown or no allocation, drop colab, then report state unavailable with the reason to request an approved local alternative. No top-ups.`,
        ]
      : []),
    ...(task.wait?.startsWith("Batch expired") ? [task.wait] : []),
    ...(grant.unavailable ? [`Colab blocked for this window: ${grant.unavailable}`] : []),
  ].join("\n");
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
  if (
    !grant ||
    now >= grant.until ||
    task.status !== "working" ||
    task.kind !== "work" ||
    task.shared ||
    task.allDevices ||
    task.held ||
    task.pause ||
    task.has.length ||
    task.devices?.length
  )
    throw new Error("No available batch grant. Drop completed work first or ask the manager.");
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
  if (!requested.length || requested.some((id) => !grant.devices.includes(id)))
    throw new Error("This device was not approved for this task.");
  const unavailable = failed ? report.text.slice(0, 240) : grant.unavailable;
  const devices = [...new Set(requested)].filter((d) => d !== "colab" || !unavailable);
  const request = devices.length
    ? { minutes, label: failed ? grant.request!.label : report.text.slice(0, 240), at: now }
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
  return request
    ? `Queued ${request.label} for ${devices.join(" or ")}. End your turn until assigned. No device job yet.`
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
      batch.until,
      request.grantedAt === undefined ? Infinity : request.grantedAt + request.minutes * 60000,
    );
    if (now < expires) continue;
    if (
      task.has.some((d) => {
        const h = hardware.devices.get(d);
        return !h || h.held || h.user !== null || h.job || h.queue.length;
      })
    )
      continue;
    expired.push(task);
    store.updateTask(task.id, {
      devices: [],
      has: [],
      wait: "Batch expired without an active job",
      progress: { ...task.progress, batch: { ...batch, request: null } },
    });
  }
  return expired;
}
