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
    }
  >;
  /** Free share of memory and disk per computer, from its latest reading. */
  readonly computers: ReadonlyMap<
    string,
    { readonly at: number; readonly memory: number | null; readonly disk: number | null }
  >;
}
export const unknownHardware: HardwareState = { devices: new Map(), computers: new Map() };

const names: Partial<Record<GoalDevice, string>> = { mac: "Mac" };
export const deviceName = (device: GoalDevice) => names[device] ?? device;
export const deviceList = (list: readonly GoalDevice[], word: "and" | "or") =>
  list.map(deviceName).join(` ${word} `);
/** The devices a task wants, in words. */
export const wants = (task: Pick<GoalTask, "devices" | "allDevices">) =>
  deviceList(task.devices ?? [], task.allDevices ? "and" : "or");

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

/** Whether a heavy task takes the main PC's memory when it runs on `has`. */
export const loadsMain = (task: Pick<GoalTask, "heavy" | "devices">, has: readonly GoalDevice[]) =>
  task.heavy &&
  (has.length === 0 ||
    has.some((d) => ON_MAIN.has(d)) ||
    !task.devices?.some((d) => ON_MAIN.has(d)));

/** What running tasks have, and what is kept for the next in line. */
export interface Plan {
  readonly hardware: HardwareState;
  readonly owners: Map<GoalDevice, GoalTask>;
  readonly kept: Map<GoalDevice, { readonly task: GoalTask; readonly whole: boolean }>;
  /** The running task that takes the main PC's memory. */
  heavy: GoalTask | null;
  /** Running tasks that wait for other work, so that work may borrow their devices. */
  readonly lenders: ReadonlySet<string>;
  /** The work they wait for, directly or not. */
  readonly borrowers: ReadonlySet<string>;
}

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

export const heavyBlocks = (plan: Plan, task: GoalTask, has: readonly GoalDevice[]) =>
  plan.heavy !== null &&
  plan.heavy.id !== task.id &&
  !(plan.borrowers.has(task.id) && plan.lenders.has(plan.heavy.id)) &&
  loadsMain(task, has);

/** The devices a task would get now, or null when it has to wait. */
export function pick(
  plan: Plan,
  task: GoalTask,
  /** Waiting tasks of lower rank. What only they can use goes to them if anything else fits. */
  later: readonly GoalTask[] = [],
): readonly GoalDevice[] | null {
  const devices = task.shared ? [] : (task.devices ?? []);
  if (task.allDevices || devices.length === 0)
    return !heavyBlocks(plan, task, devices) && devices.every((d) => open(plan, task, d))
      ? devices
      : null;
  const free = devices.filter((d) => open(plan, task, d) && !heavyBlocks(plan, task, [d]));
  if (free.length === 0) return null;
  const spare = new Set(
    later.flatMap((t) => {
      if (t.allDevices) return t.devices ?? [];
      const options = (t.devices ?? []).filter((d) => open(plan, t, d));
      return options.length === 1 ? options : [];
    }),
  );
  const cost = (d: GoalDevice) =>
    (plan.owners.has(d) ? 4 : 0) +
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
  const devices = task.devices ?? [];
  const missing = devices.filter((d) => !open(plan, task, d));
  if (plan.heavy && (missing.length === 0 || (!task.allDevices && missing.length < devices.length)))
    return `Waiting for memory on the main PC${after([plan.heavy])}`;
  const others = missing.flatMap((d) => plan.owners.get(d) ?? plan.kept.get(d)?.task ?? []);
  const held = others.length === 0 ? ", reserved by its owner" : "";
  return `Waiting for the ${deviceList(missing, task.allDevices ? "and" : "or")}${held}${after(others)}`;
}

/** What a session is told about its hardware. Null when nobody planned any. */
export function hardwareLine(task: GoalTask): string | null {
  if (task.devices === null) return null;
  const heavy = task.heavy
    ? " It may take much of the main PC's memory; no other heavy goal task runs meanwhile."
    : "";
  if (task.devices.length === 0)
    return `Hardware: this task has no device, so run no \`gpu\` jobs, tests included. If it turns out to need one, ask the manager with goal_report.${heavy}`;
  if (!satisfied(task))
    return `Hardware: waiting for the ${wants(task)}. You get a message when it is yours. Until then run no \`gpu\` jobs: do other work, then end your turn.${heavy}`;
  if (task.shared)
    return `Hardware: the manager lets you share the ${wants(task)} with the task it belongs to. Run only jobs of a few minutes there, through \`gpu\`; the other session's jobs go first.${heavy}`;
  const mine = deviceList(task.has, "and");
  return `Hardware: the ${mine} ${task.has.length > 1 ? "are" : "is"} yours alone until this task is done. Run its jobs through \`gpu\`, which queues your own and refuses other sessions. If you finish with ${
    task.has.length > 1 ? "one" : "it"
  } earlier, run \`gpu drop ${task.has[0]}\` so the next task can start.${heavy}`;
}

/**
 * Nine in ten gaps between a session's jobs last under 21 minutes (1,645 gaps, December 2026).
 * Time spent in a turn doesn't count as idle either.
 */
export const IDLE_MS = 30 * 60_000;
const LOW = 0.08;
/** The owner keeps 200 GB free on the main PC, so the 12% backstop (~173 GB) wakes the manager only if the disk cleanup sweep didn't act first. */
const LOW_DISK: Record<string, number> = { main: 0.12 };
const COMPUTERS: Record<string, string> = {
  main: "main PC",
  render: "render PC",
  mac: "Mac",
  laptop: "laptop",
};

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

/** Notices computers that run out of memory or disk. */
export function makeComputerWatch() {
  const memory = new Map<string, { at: number; low: number }>();
  return (
    hardware: HardwareState,
  ): { readonly notices: readonly Notice[]; readonly clear: readonly string[] } => {
    const notices: Notice[] = [];
    const clear: string[] = [];
    for (const [host, reading] of hardware.computers) {
      const name = COMPUTERS[host] ?? host;
      const check = (kind: "memory" | "disk", free: number | null, low: boolean, limit = LOW) => {
        const key = `${kind}:${host}`;
        if (free === null) return;
        if (low)
          notices.push({
            key,
            text: `the ${name} is low on ${kind}: ${Math.round(free * 100)}% free. ${
              kind === "disk"
                ? "`python3 ~/Assistant/scripts/bakes.py` lists old bakes nobody uses. Have those and old caches cleaned up before more bakes start."
                : "Hold or move heavy work before jobs fail."
            }`,
          });
        else if (free >= limit + 0.04) clear.push(key);
      };
      const least = LOW_DISK[host] ?? LOW;
      check("disk", reading.disk, reading.disk !== null && reading.disk < least, least);
      // Memory can dip for a moment, so it takes two readings in a row.
      const before = memory.get(host) ?? { at: 0, low: 0 };
      if (reading.at !== before.at)
        memory.set(host, {
          at: reading.at,
          low: reading.memory !== null && reading.memory < LOW ? before.low + 1 : 0,
        });
      check("memory", reading.memory, (memory.get(host)?.low ?? 0) >= 2);
    }
    return { notices, clear };
  };
}
