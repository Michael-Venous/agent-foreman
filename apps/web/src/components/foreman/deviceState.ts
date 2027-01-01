import { gpuName } from "./deviceNames";
import type { Device } from "./SessionOverview";

export type Reading = {
  utilization?: number | null;
  temperature?: number | null;
  used?: number;
  total?: number;
};
export type Machine = {
  cpu?: number;
  ram?: number;
  capacity?: number;
  gpu?: number;
  cards?: Record<string, Reading>;
};
/** The last reading of each computer. Null when it didn't answer, missing before the first one. */
export type Metrics = Record<string, Machine | null>;

export const machines = [
  { key: "main", name: "Main PC", ids: ["3090", "4060"] },
  { key: "render", name: "Render PC", ids: ["3080", "7600"] },
  { key: "worker", name: "Worker PC", ids: ["5060"] },
  { key: "mac", name: "Mac mini", ids: ["mac"] },
  { key: "laptop", name: "Laptop", ids: ["laptop"] },
  { key: "colab", name: "Google Colab", ids: ["colab"] },
];

/** The main PC's cards come with the reservations. The others come from their computer's reading. */
export function deviceReading(device: Device, metrics: Metrics | undefined): Reading | undefined {
  const key = machines.find((m) => m.ids.includes(device.id))?.key;
  if (key === "main") return device;
  const host = key ? metrics?.[key] : undefined;
  return host?.cards?.[device.id] ?? (host?.gpu != null ? { utilization: host.gpu } : undefined);
}

export interface DeviceState {
  readonly label: string;
  readonly color: string;
}

/** Who has a device, and whether anything runs on it. A grant from the board is not a job. */
export function deviceState(device: Device, reading: Reading | undefined): DeviceState {
  const { holder } = device;
  const busy = device.busy || (reading?.utilization ?? 0) > 5;
  if (device.personal)
    return {
      label: holder ? "Waiting for handoff" : busy ? "Yours · In use" : "Yours",
      color: "text-sky-500",
    };
  if (holder)
    return holder.autoHold === true
      ? { label: "Auto-hold", color: "text-amber-400" }
      : { label: "Reserved", color: "text-violet-400" };
  return {
    label: busy ? "In use" : device.given ? "Assigned · no job" : "Unreserved",
    color: device.given ? "text-sky-500" : "text-muted-foreground",
  };
}

export interface DeviceNote {
  readonly id: string;
  /** "3090 Ti idle", for the strip on Nodes. */
  readonly text: string;
  readonly name: string;
  readonly state: DeviceState;
  readonly given: string | null;
  /** Its computer didn't answer, so its state is the last known one. */
  readonly offline: boolean;
}

/** Older than this, a reading may no longer be true. It covers a few missed polls. */
const STALE_MS = 90_000;

export const staleMinutes = (at: number | null | undefined, now: number): number | null =>
  at != null && now - at > STALE_MS ? Math.round((now - at) / 60_000) : null;

/**
 * Devices worth a look: idle while a task has them, held without a job, or out of reach while
 * something needs them. A computer that is off and unused stays quiet, and so does all normal work.
 */
export function deviceNotes(
  devices: readonly Device[],
  metrics: Metrics | undefined,
): readonly DeviceNote[] {
  return devices.flatMap((device) => {
    const name = gpuName(device.id);
    const reading = deviceReading(device, metrics);
    const state = deviceState(device, reading);
    const host = machines.find((m) => m.ids.includes(device.id))?.key;
    const wanted =
      !!device.given || !!device.personal || !!device.holder || device.waiting.length > 0;
    const word =
      wanted && host && metrics?.[host] === null
        ? "offline"
        : device.personal || device.holder?.autoHold
          ? "held"
          : state.label === "Assigned · no job"
            ? "idle"
            : null;
    return word
      ? [
          {
            id: device.id,
            text: `${name} ${word}`,
            name,
            state,
            given: device.given ?? null,
            offline: word === "offline",
          },
        ]
      : [];
  });
}
