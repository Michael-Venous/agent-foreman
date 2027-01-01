import { DISK_FLOOR } from "./GoalDisk.ts";
import { devices as goalDevices } from "./HardwarePolicy.ts";
import type { GoalTask } from "./GoalStore.ts";
import type { DeviceJob } from "./HungJobs.ts";

/**
 * Decides which goal task has which device. A device belongs to one task at a time, and `gpu`
 * refuses every other session's jobs on it (see gpu_queue.py, which reads `has` from the board).
 */

export { goalDevices };
export type GoalDevice = (typeof goalDevices)[number];
const ON_MAIN: ReadonlySet<GoalDevice> = new Set(["4060", "3090"]);
const ON_RENDER: ReadonlySet<GoalDevice> = new Set(["3080", "7600"]);
const ON_WORKER: ReadonlySet<GoalDevice> = new Set(["5060"]);
export type HeavyHost = "main" | "render" | "worker";
/** The PC a card is in. Null for the Mac, the laptop and Colab. */
const hostOf = (device: GoalDevice): HeavyHost | null =>
  ON_MAIN.has(device)
    ? "main"
    : ON_RENDER.has(device)
      ? "render"
      : ON_WORKER.has(device)
        ? "worker"
        : null;

export interface HardwareState {
  readonly devices: ReadonlyMap<
    string,
    {
      /** Reserved for the owner. */
      readonly held: boolean;
      /** The session whose job has it now. */
      readonly user: string | null;
      readonly queue: readonly string[];
      readonly job?: DeviceJob | null;
      /** How busy the card was when it was last read. Missing when nobody knows. */
      readonly use?: { readonly at: number; readonly percent: number } | null;
      /** Colab only: what its controller last reported about the notebook, within the hour. */
      readonly notebook?: string | null;
    }
  >;
  /** Free share of memory and disk, and swap usage, per computer, from its latest reading. */
  readonly computers: ReadonlyMap<
    string,
    {
      readonly at: number;
      readonly memory: number | null;
      readonly freeGiB?: number;
      readonly disk: number | null;
      readonly diskFreeBytes?: number;
      readonly swapUsedGb?: number | null;
      readonly swapTotalGb?: number | null;
    }
  >;
}
export const unknownHardware: HardwareState = { devices: new Map(), computers: new Map() };

const names: Partial<Record<GoalDevice, string>> = { mac: "Mac", colab: "Colab" };
export const deviceName = (device: GoalDevice) => names[device] ?? device;
export const deviceList = (list: readonly GoalDevice[], word: "and" | "or") =>
  list.map(deviceName).join(` ${word} `);
/** Local batches use the same ranked spare capacity as flexible tasks. */
export const deviceLimit = (task: GoalTask) =>
  task.progress.batch?.request?.devices?.length ?? task.maxDevices;

/** The devices a task wants, in words. */
export const wants = (task: GoalTask) =>
  deviceLimit(task) > 1 && task.devices?.length
    ? `up to ${Math.min(deviceLimit(task), task.devices.length)} of ${task.devices.map(deviceName).join(", ")}`
    : deviceList(task.devices ?? [], task.allDevices ? "and" : "or");

type Needs = Pick<GoalTask, "devices" | "allDevices" | "shared" | "has">;
/** Whether it can work now. A task that shares never waits: the queue lets the other one go first. */
export function satisfied({ devices, allDevices, shared, has }: Needs): boolean {
  if (!devices?.length || shared) return true;
  return allDevices ? devices.every((d) => has.includes(d)) : devices.some((d) => has.includes(d));
}

/** What its session may use, to compare with what it was told. */
export const accessOf = ({ devices, shared, has }: Needs): readonly string[] =>
  shared ? (devices ?? []).map((d) => `shared ${d}`) : has;

/** Whether its session can't go on until a device is its own and it has been told so. */
export const waitsForDevice = (task: Needs & Pick<GoalTask, "told">) =>
  (task.devices?.length ?? 0) > 0 &&
  (!satisfied(task) || accessOf(task).join() !== task.told.join());

/** Which host PCs' memory a heavy task takes when it runs on `has`. */
export function loadsHosts(
  task: Pick<GoalTask, "heavy" | "devices"> & { readonly shared?: boolean },
  has: readonly GoalDevice[],
): readonly HeavyHost[] {
  if (!task.heavy) return [];
  const active = has.length > 0 ? has : task.shared ? (task.devices ?? []) : [];
  if (active.length === 1 && active[0] === "colab") return [];
  const hosts = (["main", "render", "worker"] as const).filter((host) =>
    active.some((d) => hostOf(d) === host),
  );
  if (hosts.length > 0) return hosts;
  if (has.length === 0 || !task.devices?.some((d) => hostOf(d) !== null)) return ["main"];
  return [];
}

/** Whether a heavy task takes the main PC's memory when it runs on `has`. */
export const loadsMain = (
  task: Pick<GoalTask, "heavy" | "devices"> & { readonly shared?: boolean },
  has: readonly GoalDevice[],
) => loadsHosts(task, has).includes("main");

/** What running tasks have, and what is kept for the next in line. */
export interface Plan {
  readonly hardware: HardwareState;
  readonly owners: Map<GoalDevice, GoalTask>;
  /** Still granted until a ready task actually takes them. */
  readonly extras?: Map<GoalDevice, GoalTask>;
  readonly kept: Map<GoalDevice, { readonly task: GoalTask; readonly whole: boolean }>;
  /** The running task that takes each host PC's memory (main, render and worker PC). */
  readonly heavy: Map<HeavyHost, GoalTask>;
  /** Running tasks that wait for other work, so that work may borrow their devices. */
  readonly lenders: ReadonlySet<string>;
  /** The work they wait for, directly or not. */
  readonly borrowers: ReadonlySet<string>;
}

/** Whether a notebook may still run there. A closed one, or a sign-in that failed, is gone. */
export const notebookOpen = (hardware: HardwareState, device: GoalDevice) => {
  const state = device === "colab" ? hardware.devices.get(device)?.notebook : null;
  return !!state && state !== "closed" && state !== "blocked";
};

/** Another session's job still running on a device keeps the next task off it. */
export function isClear(hardware: HardwareState, device: GoalDevice, threadId: string | null) {
  const user = hardware.devices.get(device)?.user ?? null;
  return user === null || user === threadId;
}

/**
 * Whether a task could have a device now. Borrowing keeps two tasks from waiting for each other:
 * whoever waits for other work lends its devices to that work, and nobody else.
 */
function open(plan: Plan, task: GoalTask, device: GoalDevice): boolean {
  if (plan.hardware.devices.get(device)?.held) return false;
  const borrows = plan.borrowers.has(task.id);
  const owner = plan.owners.get(device);
  if (owner && owner.id !== task.id && !(borrows && plan.lenders.has(owner.id))) return false;
  const kept = plan.kept.get(device);
  return !kept || kept.task.id === task.id || (borrows && !kept.whole);
}

export const heavyBlocker = (
  plan: Plan,
  task: GoalTask,
  has: readonly GoalDevice[],
): { readonly host: HeavyHost; readonly task: GoalTask } | null => {
  for (const host of loadsHosts(task, has)) {
    const holder = plan.heavy.get(host);
    if (
      holder &&
      holder.id !== task.id &&
      !(plan.borrowers.has(task.id) && plan.lenders.has(holder.id))
    )
      return { host, task: holder };
  }
  return null;
};

export const heavyBlocks = (plan: Plan, task: GoalTask, has: readonly GoalDevice[]) =>
  heavyBlocker(plan, task, has) !== null;

/** An admission gate only. The job itself must recheck immediately before starting. */
export function memoryWait(task: GoalTask, hardware: HardwareState, now: number): string | null {
  const minimum = task.progress.minFreeGiB;
  if (!minimum) return null;
  const device = task.devices?.[0];
  if (!device || task.devices?.length !== 1 || device === "colab")
    return "Waiting for a memory-qualified device";
  const host = hostOf(device) ?? device;
  const sample = hardware.computers.get(host);
  const free =
    sample && now >= sample.at && now - sample.at < 6 * 60_000 ? sample.freeGiB : undefined;
  if (free !== undefined && free >= minimum) return null;
  return `Waiting for ${minimum} GiB free on the ${COMPUTERS[host] ?? host} (${free === undefined ? "awaiting a fresh reading" : free.toFixed(2) + " GiB free"})`;
}

/** The devices a task would get now, or null when it has to wait. */
export function pick(
  plan: Plan,
  task: GoalTask,
  /** Waiting tasks of lower rank. What only they can use goes to them if anything else fits. */
  later: readonly GoalTask[] = [],
  eligible?: (devices: readonly GoalDevice[]) => void,
): readonly GoalDevice[] | null {
  const devices = task.shared ? [] : (task.devices ?? []);
  if (task.allDevices || devices.length === 0) {
    const grant =
      !heavyBlocks(plan, task, devices) && devices.every((d) => open(plan, task, d))
        ? devices
        : null;
    eligible?.(grant ?? []);
    return grant;
  }
  const free = devices.filter((d) => open(plan, task, d) && !heavyBlocks(plan, task, [d]));
  eligible?.(free);
  if (free.length === 0) return null;
  const spare = new Set(
    later.flatMap((t) => {
      if (t.allDevices) return t.devices ?? [];
      const options = (t.devices ?? []).filter((d) => open(plan, t, d));
      return options.length === 1 ? options : [];
    }),
  );
  // Opted-in portable work prefers Colab, unless it is busy or the only option for another task.
  const cost = (d: GoalDevice) =>
    (d === "colab" ? -0.5 : 0) +
    (plan.owners.has(d) ? 4 : 0) +
    (plan.extras?.has(d) ? 0.25 : 0) +
    (isClear(plan.hardware, d, task.threadId) ? 0 : 2) +
    (spare.has(d) ? 1 : 0);
  return [free.toSorted((a, b) => cost(a) - cost(b))[0]!];
}

/** What a task that needs several devices keeps until the rest are free too. */
export function keep(plan: Plan, task: GoalTask): readonly GoalDevice[] {
  const devices = task.devices ?? [];
  if (!task.allDevices || heavyBlocks(plan, task, devices)) return [];
  // The owner may keep theirs all day, so nothing waits idle for it.
  if (devices.some((d) => plan.hardware.devices.get(d)?.held)) return [];
  return devices.filter((d) => open(plan, task, d) && !plan.owners.has(d));
}

/** Says what a ready task waits for. */
export function waitText(plan: Plan, task: GoalTask, nameOf: (task: GoalTask) => string): string {
  const after = (tasks: readonly GoalTask[]) => {
    const list = [...new Set(tasks.map(nameOf))];
    return list.length > 0 ? `, after ${list.join(" and ")}` : "";
  };
  const devices = task.shared ? [] : (task.devices ?? []);
  const missing = devices.filter((d) => !open(plan, task, d));
  if (missing.length === 0 || (!task.allDevices && missing.length < devices.length)) {
    const openDevices =
      task.allDevices || devices.length === 0
        ? [devices]
        : devices.filter((d) => open(plan, task, d)).map((d) => [d]);
    const blockers = openDevices
      .map((candidate) => heavyBlocker(plan, task, candidate))
      .filter((b): b is NonNullable<typeof b> => b !== null);
    if (blockers.length > 0) {
      const hosts = [...new Set(blockers.map((b) => COMPUTERS[b.host] ?? b.host))];
      return `Waiting for memory on the ${hosts.join(" and ")}${after(blockers.map((b) => b.task))}`;
    }
  }
  const others = missing.flatMap((d) => plan.owners.get(d) ?? plan.kept.get(d)?.task ?? []);
  const held = others.length === 0 ? ", reserved by its owner" : "";
  return `Waiting for the ${deviceList(missing, task.allDevices ? "and" : "or")}${held}${after(others)}`;
}

/** What a session is told about its hardware. Null when nobody planned any. */
export function hardwareLine(task: GoalTask): string | null {
  if (task.devices === null) return null;
  const window = task.progress.batch;
  const heavyHosts = loadsHosts(task, task.has.length > 0 ? task.has : task.devices);
  const hostMemory = `the ${heavyHosts.map((host) => `${COMPUTERS[host]}'s`).join(" and ")} memory`;
  const heavy =
    task.heavy && heavyHosts.length > 0
      ? ` It may take much of ${hostMemory}; no other heavy goal task runs there meanwhile.`
      : "";
  if (task.devices.length === 0)
    return window
      ? "Hardware: no device held. For prepared work within your grant use goal_report ready with devices, minutes and text. Otherwise ask the manager."
      : `Hardware: this task has no device, so run no \`gpu\` jobs, tests included. If it turns out to need one, ask the manager with goal_report.${heavy}`;
  if (!satisfied(task))
    return `Hardware: waiting for the ${wants(task)}. You get a message when it is yours. Until then run no \`gpu\` jobs: do other work, then end your turn.${heavy}`;
  if (task.shared)
    return `Hardware: the manager lets you share the ${wants(task)} with the task it belongs to. Run only jobs of a few minutes there, through \`gpu\`; the other session's jobs go first.${heavy}`;
  const flexible =
    deviceLimit(task) > 1
      ? " Idle extras can be reassigned between jobs. Check t3_resources before each job and use gpu drop for finished cards."
      : "";
  const limit = window?.request
    ? ` Approved batch: ${window.request.label}. Use --eta up to ${window.request.minutes}m.`
    : "";
  if (task.has.includes("colab"))
    return `Hardware: assigned ${deviceList(task.has, "and")}. Request an L4 first on the paid account. Verify actual CUDA hardware and units. Keep one notebook controller under gpu run colab through cleanup. From the holding session record gpu notebook active --gpu L4 --rate RATE (use actual values), then gpu notebook closed after verification and teardown, or blocked on sign-in failure. Batch compatible jobs with measured headroom and throughput gains. Never overlap profiling. Follow ~/Assistant/guides/COLAB.md. Release on refusal and request a fallback. No top-ups.${limit}${flexible}`;
  const mine = deviceList(task.has, "and");
  if (window?.request?.devices)
    return `Hardware: assigned ${mine}.${limit} Each host returns after its last queued job. Drop unused hosts with gpu drop.${heavy}`;
  return `Hardware: the ${mine} ${task.has.length > 1 ? "are" : "is"} yours alone${limit ? "." + limit : flexible ? "." + flexible : " until this task is done."} Run its jobs through \`gpu\`, which queues your own and refuses other sessions. If you finish with ${
    task.has.length > 1 ? "one" : "it"
  } earlier, run \`gpu drop ${task.has[0]}\` so the next task can start.${heavy}`;
}

/**
 * Nine in ten gaps between a session's jobs last under 21 minutes (1,645 gaps, December 2026).
 * Time spent in a turn doesn't count as idle either.
 */
export const IDLE_MS = 30 * 60_000;
/** Sooner for a task that can't go on before the owner answers: no job of its own is coming. */
export const HANDOFF_MS = 5 * 60_000;
/** How long a task that needs several devices keeps the free ones from work that needs only those. */
export const KEEP_MS = 30 * 60_000;
const LOW = 0.08;
const LOW_MEMORY = 0.15;
const SWAP_PRESSURE_GB = 14;
const SWAP_MEMORY_CEILING = 0.3;
const SWAP_SEVERE_GB = 18;
const SWAP_CLEAR_GB = 10;
/** The owner keeps 200 GB free on the main PC, so the 12% backstop (~173 GB) wakes the manager only if the disk cleanup sweep didn't act first. */
const LOW_DISK: Record<string, number> = { main: 0.12 };
/** The PCs the owner keeps 200 GiB free on. */
const HOST_PCS: Record<HeavyHost, string> = {
  main: "main PC",
  render: "render PC",
  worker: "worker PC",
};
const COMPUTERS: Record<string, string> = {
  ...HOST_PCS,
  mac: "Mac",
  laptop: "laptop",
};
const round1 = (value: number) => Math.round(value * 10) / 10;

export interface Notice {
  /** The same key is reported once, until `clear` names it. */
  readonly key: string;
  readonly text: string;
}

/** Keeps the timers that tell a pause between jobs from a device nobody uses. In memory only. */
export function makeIdleWatch() {
  const since = new Map<GoalDevice, { readonly task: string; at: number }>();
  const reported = new Map<GoalDevice, number>();
  return {
    /** Since when each device has had no job of the task it belongs to. */
    read: (now: number, hardware: HardwareState, owners: ReadonlyMap<GoalDevice, GoalTask>) => {
      for (const device of goalDevices) {
        const state = hardware.devices.get(device);
        const task = owners.get(device)?.id;
        const last = since.get(device);
        // Without a reading nobody can say it is unused.
        const used = !state || state.held || state.user !== null || state.queue.length > 0;
        if (!task) since.delete(device);
        else if (used || last?.task !== task) since.set(device, { task, at: now });
      }
      return new Map([...since].map(([device, { at }]) => [device, at]));
    },
    /** One idle spell is worth one message, whoever else starts to wait during it. */
    isNew: (device: GoalDevice, at: number) => reported.get(device) !== at,
    report: (device: GoalDevice, at: number) => void reported.set(device, at),
  };
}

/** Notices computers that run out of memory, swap, or disk. */
export function makeComputerWatch() {
  const memory = new Map<string, { at: number; low: number }>();
  return (
    hardware: HardwareState,
  ): { readonly notices: readonly Notice[]; readonly clear: readonly string[] } => {
    const notices: Notice[] = [];
    const clear: string[] = [];
    for (const [host, reading] of hardware.computers) {
      const name = COMPUTERS[host] ?? host;
      const least = LOW_DISK[host] ?? LOW;
      const bytes = host in HOST_PCS ? reading.diskFreeBytes : undefined;
      if (reading.disk !== null || bytes !== undefined) {
        const key = `disk:${host}`;
        const margin = bytes === undefined ? undefined : (bytes - DISK_FLOOR) / 1024 ** 3;
        const space =
          margin === undefined
            ? `${Math.round(reading.disk! * 100)}% free`
            : `${round1(Math.abs(margin))} GiB ${margin < 0 ? "below" : "above"} the ${DISK_FLOOR / 1024 ** 3} GiB floor`;
        if (
          (reading.disk !== null && reading.disk < least) ||
          (margin !== undefined && margin <= 10)
        )
          notices.push({
            key,
            text: `the ${name} is low on disk: ${space}. \`python3 ~/Assistant/scripts/bakes.py\` lists old bakes nobody uses. Have those and old caches cleaned up before more bakes start.`,
          });
        else if (
          (reading.disk === null || reading.disk >= least + 0.04) &&
          (margin === undefined || margin >= 20)
        )
          clear.push(key);
      }

      const swapUsed = reading.swapUsedGb ?? null;
      const swapTotal = reading.swapTotalGb ?? null;
      if (reading.memory === null && swapUsed === null) continue;
      const lowMemory = reading.memory !== null && reading.memory < LOW_MEMORY;
      const severeSwap =
        swapUsed !== null &&
        (swapUsed >= SWAP_SEVERE_GB ||
          (swapUsed >= SWAP_PRESSURE_GB &&
            reading.memory !== null &&
            reading.memory < SWAP_MEMORY_CEILING));
      const pressured = lowMemory || severeSwap;
      // Memory and swap can spike for a moment, so it takes two readings in a row.
      const before = memory.get(host) ?? { at: 0, low: 0 };
      if (reading.at !== before.at)
        memory.set(host, {
          at: reading.at,
          low: pressured ? before.low + 1 : 0,
        });
      const key = `memory:${host}`;
      if ((memory.get(host)?.low ?? 0) >= 2) {
        const swapDesc =
          swapUsed !== null
            ? swapTotal && swapTotal > 0
              ? `${round1(swapUsed)}/${round1(swapTotal)} GiB swap used`
              : `${round1(swapUsed)} GiB swap used`
            : null;
        const text =
          lowMemory && severeSwap && swapDesc
            ? `the ${name} is low on memory: ${Math.round(reading.memory! * 100)}% free, ${swapDesc}. Hold or move heavy work before jobs fail.`
            : lowMemory
              ? `the ${name} is low on memory: ${Math.round(reading.memory! * 100)}% free. Hold or move heavy work before jobs fail.`
              : `the ${name} is under swap pressure: ${swapDesc}${
                  reading.memory !== null
                    ? `, ${Math.round(reading.memory * 100)}% memory free`
                    : ""
                }. Hold or move heavy work before jobs fail.`;
        notices.push({ key, text });
      } else {
        const memoryClear = reading.memory === null || reading.memory >= LOW_MEMORY + 0.04;
        const swapClear =
          swapUsed === null ||
          swapUsed < SWAP_CLEAR_GB ||
          (swapUsed < SWAP_PRESSURE_GB &&
            (reading.memory === null || reading.memory >= SWAP_MEMORY_CEILING + 0.04));
        if (memoryClear && swapClear) clear.push(key);
      }
    }
    return { notices, clear };
  };
}
