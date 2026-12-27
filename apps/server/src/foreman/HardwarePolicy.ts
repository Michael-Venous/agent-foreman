import { reservationDevices as devices } from "@t3tools/shared/reservationDevices";

export { devices };
type Device = (typeof devices)[number];
export interface HardwarePolicy {
  allowed?: Device[];
  priority?: Partial<Record<Device, number>>;
  profile?: boolean;
}

export function isHardwarePolicy(value: unknown): value is HardwarePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => !["allowed", "priority", "profile"].includes(key)))
    return false;
  const { allowed = devices, priority = {}, profile = false } = value as HardwarePolicy;
  return (
    typeof profile === "boolean" &&
    Array.isArray(allowed) &&
    allowed.length <= devices.length &&
    new Set(allowed).size === allowed.length &&
    allowed.every((d) => devices.includes(d)) &&
    !!priority &&
    typeof priority === "object" &&
    !Array.isArray(priority) &&
    Object.entries(priority).every(
      ([id, level]) =>
        allowed.includes(id as Device) && Number.isInteger(level) && level >= 1 && level <= 3,
    )
  );
}

/** A limit nobody can read allows nothing, rather than everything. */
export function readHardwarePolicy(value: string | null): HardwarePolicy {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (isHardwarePolicy(parsed)) return parsed;
  } catch {
    // Not even JSON, so nothing it allows is known.
  }
  return { allowed: [] };
}
