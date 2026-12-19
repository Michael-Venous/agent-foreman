export const devices = ["4060", "3090", "3080", "7600", "mac", "laptop", "cpu"] as const;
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
    allowed.length > 0 &&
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

export function readHardwarePolicy(value: string | null): HardwarePolicy {
  if (!value) return {};
  const parsed: unknown = JSON.parse(value);
  if (!isHardwarePolicy(parsed)) throw new Error("Invalid saved device policy");
  return parsed;
}
