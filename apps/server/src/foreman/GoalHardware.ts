import { devices as targets } from "./HardwarePolicy.ts";
import type { GoalTask } from "./GoalStore.ts";

/**
 * Plans which running goal task has which device. It is a plan, not a lock: every job still goes
 * through the `gpu` queue, so other sessions can use a device between jobs.
 */

export type GoalDevice = Exclude<(typeof targets)[number], "cpu">;
/** Main PC CPU work is planned with `heavy` instead. */
export const goalDevices = targets.filter((d): d is GoalDevice => d !== "cpu");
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
const either = (list: readonly GoalDevice[]) => list.map(deviceName).join(" or ");

/** Whether a heavy task loads the main PC when it runs on `device`. */
export const loadsMain = (task: GoalTask, device: GoalDevice | null) =>
  task.heavy &&
  (device === null || ON_MAIN.has(device) || !task.devices?.some((d) => ON_MAIN.has(d)));

export interface Plan {
  /** What running tasks have. */
  readonly used: ReadonlyMap<GoalDevice, GoalTask>;
  readonly heavy: GoalTask | null;
  readonly hardware: HardwareState;
  /** The devices a session is limited to, or null for all. */
  readonly pins: (threadId: string) => readonly string[] | null;
}

export function planOf(
  running: readonly GoalTask[],
  hardware: HardwareState,
  pins: Plan["pins"],
): Plan {
  const used = new Map<GoalDevice, GoalTask>();
  for (const task of running)
    if (task.device && !used.has(task.device)) used.set(task.device, task);
  return { used, heavy: running.find((t) => loadsMain(t, t.device)) ?? null, hardware, pins };
}

/** The task's devices that its session may use. */
export function allowedDevices(task: Pick<GoalTask, "devices" | "threadId">, pins: Plan["pins"]) {
  const limit = task.threadId === null ? null : pins(task.threadId);
  return (task.devices ?? []).filter((d) => limit === null || limit.includes(d));
}

export function freeDevices(plan: Plan, task: GoalTask): readonly GoalDevice[] {
  const blocked = plan.heavy !== null && plan.heavy.id !== task.id;
  return allowedDevices(task, plan.pins).filter(
    (d) =>
      !plan.used.has(d) && !plan.hardware.devices.get(d)?.held && !(blocked && loadsMain(task, d)),
  );
}

export type Choice =
  | { readonly start: true; readonly device: GoalDevice | null }
  | {
      readonly start: false;
      readonly wait: string;
      readonly devices: readonly GoalDevice[];
      readonly pinned?: true;
    };

/** Picks a device for a task that is ready to start, or says what it waits for. */
export function chooseDevice(
  plan: Plan,
  task: GoalTask,
  /** Ready tasks of lower rank. A device that is their only option goes to them if any other fits. */
  later: readonly GoalTask[],
  nameOf: (task: GoalTask) => string,
): Choice {
  const after = (tasks: readonly GoalTask[]) => {
    const list = [...new Set(tasks.map(nameOf))];
    return list.length > 0 ? `, after ${list.join(" and ")}` : "";
  };
  if (!task.devices?.length) {
    if (plan.heavy && loadsMain(task, null))
      return {
        start: false,
        wait: `Waiting for heavy work on the main PC${after([plan.heavy])}`,
        devices: [],
      };
    return { start: true, device: null };
  }
  const allowed = allowedDevices(task, plan.pins);
  if (allowed.length === 0)
    return {
      start: false,
      wait: `Its session's pins rule out the ${either(task.devices)}`,
      devices: [],
      pinned: true,
    };
  const free = freeDevices(plan, task);
  if (free.length > 0) {
    const onlyOption = new Set(
      later.flatMap((t) => {
        const options = freeDevices(plan, t);
        return options.length === 1 ? options : [];
      }),
    );
    return { start: true, device: free.find((d) => !onlyOption.has(d)) ?? free[0]! };
  }
  const planned = allowed.flatMap((d) => plan.used.get(d) ?? []);
  const open = allowed.filter((d) => !plan.used.has(d));
  // Free by itself, but the main PC already has its one heavy task.
  const heavy =
    plan.heavy && open.some((d) => !plan.hardware.devices.get(d)?.held) ? [plan.heavy] : [];
  const held = planned.length + heavy.length === 0 ? ", reserved by its owner" : "";
  return {
    start: false,
    wait: `Waiting for the ${either(allowed)}${held}${after([...planned, ...heavy])}`,
    devices: allowed,
  };
}

/** What a session is told about its hardware. Null when the plan doesn't say. */
export function hardwareLine(task: GoalTask): string | null {
  if (task.devices === null) return null;
  const heavy = task.heavy
    ? " It may load the main PC's memory or CPU; no other heavy goal task runs meanwhile."
    : "";
  if (task.device === null)
    return `Hardware: no device is planned for this task. Queue short jobs with \`gpu\`; if it needs a device for long, ask the manager.${heavy}`;
  const main = deviceName(task.device);
  const others = task.devices.filter((d) => d !== task.device).map(deviceName);
  if (others.length > 0)
    return `Hardware: the ${main} is this task's main device. You may also use the ${others.join(", ")} when free, between other tasks' jobs. Run everything through \`gpu\`, and don't change your pins for this.${heavy}`;
  return `Hardware: the ${main} is planned for you, so run this task's jobs there, still through \`gpu\`. Other tasks have the other devices.${heavy}`;
}

const IDLE_MS = 15 * 60_000;
const QUEUE_MS = 10 * 60_000;
const LOW = 0.08;
/** The owner keeps 200 GB free on the main PC, about 15% of its disk. */
const LOW_DISK: Record<string, number> = { main: 0.15 };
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

/** Notices hardware that is planned badly or running out. It keeps its timers in memory. */
export function makeHardwareWatch() {
  const usedAt = new Map<GoalDevice, number>();
  const plannedAt = new Map<string, number>();
  const queued = new Map<string, number>();
  const memory = new Map<string, { at: number; low: number }>();
  let last: number | null = null;

  return (input: {
    readonly now: number;
    readonly plan: Plan;
    readonly running: readonly GoalTask[];
    /** Tasks that wait only for a device, and the ones that would do. */
    readonly waiting: ReadonlyArray<{
      readonly task: GoalTask;
      readonly devices: readonly GoalDevice[];
    }>;
  }): { readonly notices: readonly Notice[]; readonly clear: readonly string[] } => {
    const { now, plan, running, waiting } = input;
    const passed = last === null ? 0 : Math.min(now - last, 60_000);
    last = now;
    const found = new Map<string, Notice>();
    const notices = { push: (n: Notice) => void (found.has(n.key) || found.set(n.key, n)) };
    const clear: string[] = [];

    const planned = new Set([...plan.used].map(([device, task]) => `${task.id}:${device}`));
    for (const key of plannedAt.keys()) if (!planned.has(key)) plannedAt.delete(key);
    for (const key of planned) if (!plannedAt.has(key)) plannedAt.set(key, now);
    for (const device of goalDevices) {
      const state = plan.hardware.devices.get(device);
      // Without a reading nobody can say it is unused.
      if (!state || state.held || state.user !== null || state.queue.length > 0)
        usedAt.set(device, now);
    }
    for (const { task, devices } of waiting)
      for (const device of devices) {
        const owner = plan.used.get(device);
        if (!owner) continue;
        const since = Math.max(
          usedAt.get(device) ?? 0,
          plannedAt.get(`${owner.id}:${device}`) ?? now,
        );
        if (now - since >= IDLE_MS)
          notices.push({
            key: `idle:${owner.id}:${device}`,
            text: `the ${deviceName(device)} planned for “${owner.title}” (${owner.id}) has sat unused for 15 minutes while “${task.title}” (${task.id}) waits for it. Change one's devices, or leave it if it is about to be used.`,
          });
      }

    const byThread = new Map(running.map((t) => [t.threadId, t]));
    for (const device of goalDevices) {
      const state = plan.hardware.devices.get(device);
      const holder = state?.user ? byThread.get(state.user) : undefined;
      if (!state || !holder) continue;
      for (const root of new Set(state.queue)) {
        const waiter = byThread.get(root);
        if (!waiter || waiter.id === holder.id) continue;
        const spare = [waiter, holder].flatMap((task) =>
          allowedDevices(task, plan.pins)
            .filter((d) => {
              const other = plan.hardware.devices.get(d);
              const owner = plan.used.get(d);
              return (
                d !== device &&
                other !== undefined &&
                !other.held &&
                other.user === null &&
                other.queue.length === 0 &&
                (!owner || owner.id === task.id)
              );
            })
            .map((d) => ({ task, device: d })),
        )[0];
        if (!spare) continue;
        const key = `queue:${device}:${[waiter.id, holder.id].toSorted().join(":")}`;
        const total = (queued.get(key) ?? 0) + passed;
        queued.set(key, total);
        if (total >= QUEUE_MS)
          notices.push({
            key,
            text: `“${holder.title}” (${holder.id}) and “${waiter.title}” (${waiter.id}) keep queueing for the ${deviceName(device)} while the ${deviceName(spare.device)} is free and suits “${spare.task.title}”.`,
          });
      }
    }

    for (const [host, reading] of plan.hardware.computers) {
      const name = COMPUTERS[host] ?? host;
      const check = (kind: "memory" | "disk", free: number | null, low: boolean, limit = LOW) => {
        const key = `${kind}:${host}`;
        if (free === null) return;
        if (low)
          notices.push({
            key,
            text: `the ${name} is low on ${kind}: ${Math.round(free * 100)}% free. ${
              kind === "disk"
                ? "Have old bakes and caches cleaned up before more bakes start."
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
    return { notices: [...found.values()], clear };
  };
}
