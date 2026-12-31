import { isHardwarePolicy, readHardwarePolicy } from "./HardwarePolicy.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyRenderRemoteHold,
  deviceJob,
  mergeUsage,
  parseComputerReading,
  parseRenderReservationStatus,
  renderOverdue,
  resourceCommand,
  sessionMode,
  updateBrief,
  type LocalDeviceStatus,
} from "./SessionBrief.ts";

describe("session context", () => {
  it("keeps bare chats isolated, even with a saved personal preference", () => {
    const personal = { getMeta: () => "personal" };
    expect(sessionMode(personal, "a", "qwen-bare")).toBe("bare");
    expect(sessionMode(null, "a", "opencode")).toBe("personal");
    expect(sessionMode(personal, "a", "opencode")).toBe("personal");
    expect(sessionMode(null, "a", "codex")).toBe("personal");
    expect(sessionMode({ getMeta: () => "lean" }, "a", "codex")).toBe("lean");
  });
  it("preserves the objective on a partial milestone update", () => {
    const data = new Map<string, string>();
    const store = {
      getMeta: (key: string) => data.get(key) ?? null,
      setMeta: (key: string, value: string) => data.set(key, value),
      listScratchlist: () => [],
    };
    updateBrief(store, "a", "Ship the patch");
    updateBrief(store, "a", undefined, "Tests passed");
    expect(JSON.parse(data.get("brief:a")!)).toMatchObject({
      objective: "Ship the patch",
      milestone: "Tests passed",
    });
  });
  it("quotes shell-sensitive task labels and contact ids", () => {
    expect(resourceCommand("test id", "4060", "Bob's $scene", "3m")).toBe(
      "gpu run 4060 --contact 'test id' -l 'Bob'\\''s $scene' --eta 3m --",
    );
  });
});

describe("session hardware", () => {
  it("rejects unknown, duplicate and contradictory assignments", () => {
    for (const bad of [
      { allowed: ["cpu"] },
      { allowed: ["fake"] },
      { allowed: ["3090", "3090"] },
      { allowed: ["4060"], priority: { "3090": 2 } },
      { priority: { "3080": 4 } },
      { profile: "yes" },
      { priority: { "7600": 1.5 } },
    ])
      expect(isHardwarePolicy(bad)).toBe(false);
    expect(
      isHardwarePolicy({
        allowed: ["4060", "7600"],
        priority: { "4060": 3 },
        profile: true,
      }),
    ).toBe(true);
    expect(isHardwarePolicy({})).toBe(true);
    expect(isHardwarePolicy({ allowed: [] })).toBe(true);
  });
  it("allows nothing when a saved limit can't be read", () => {
    expect(readHardwarePolicy(null)).toEqual({});
    for (const bad of ["{", '{"allowed":["cpu"]}', "null"])
      expect(readHardwarePolicy(bad)).toEqual({ allowed: [] });
  });
  it("returns a bounded asynchronous profile command with the caller attached", () => {
    expect(resourceCommand("root", "3090", "pass", "2m", true, true)).toBe(
      "gpu submit 3090 --profile --contact 'root' -l 'pass' --eta 2m --",
    );
  });
});

describe("render PC auto-hold display", () => {
  const idleDevices = (): LocalDeviceStatus[] => [
    {
      id: "3080",
      personal: null,
      given: null,
      temperature: 34,
      holder: null,
      waiting: [],
      used: 300,
      total: 12288,
      utilization: 0,
      busy: false,
    },
    {
      id: "7600",
      personal: null,
      given: null,
      temperature: 39,
      holder: null,
      waiting: [],
      used: 0,
      total: 8192,
      utilization: 0,
      busy: false,
    },
  ];

  it("marks SSH auto-hold only on the active GPU and distinguishes it from manual reservations", () => {
    const raw =
      JSON.stringify({
        owner: "mrbullcrap",
        task: "automatic: GPU in use over SSH (blender) — clears ~3 min after last use",
        mode: "auto",
        source: "ssh",
        devices: ["3080"],
        clears_at_utc: "2026-12-23T20:45:00+00:00",
      }) +
      "\nGuard: " +
      JSON.stringify({ owner_on_desktop: false, owner_gpu_devices: ["3080"] });
    const parsed = parseRenderReservationStatus(raw);
    expect(parsed.mode).toBe("auto");
    expect(parsed.holder?.autoHold).toBe(true);
    expect(parsed.holder?.clearsAt).toBe(Date.parse("2026-12-23T20:45:00+00:00"));

    const applied = applyRenderRemoteHold(idleDevices(), parsed);
    expect(applied.find((d) => d.id === "3080")?.holder?.autoHold).toBe(true);
    expect(applied.find((d) => d.id === "7600")?.holder).toBeNull();
  });

  it("keeps idle RX 7600 unreserved on legacy guard auto-holds when desktop is not active", () => {
    const raw =
      JSON.stringify({
        owner: "mrbullcrap",
        task: "automatic: owner is using the PC",
        mode: "auto",
      }) +
      "\nGuard: " +
      JSON.stringify({ owner_on_desktop: false, owner_gpu_processes: [] });
    const parsed = parseRenderReservationStatus(raw);
    const applied = applyRenderRemoteHold(idleDevices(), parsed);
    expect(applied.find((d) => d.id === "3080")?.holder?.autoHold).toBe(true);
    expect(applied.find((d) => d.id === "7600")?.holder).toBeNull();
  });

  it("applies desktop auto-holds and Nick manual reservations to both Render PC cards", () => {
    const deskRaw =
      JSON.stringify({
        owner: "mrbullcrap",
        task: "automatic: owner on desktop (seat0)",
        mode: "auto",
        source: "desktop",
        devices: ["3080", "7600"],
      }) +
      "\nGuard: " +
      JSON.stringify({ owner_on_desktop: true });
    const deskApplied = applyRenderRemoteHold(idleDevices(), parseRenderReservationStatus(deskRaw));
    expect(deskApplied.find((d) => d.id === "3080")?.holder?.autoHold).toBe(true);
    expect(deskApplied.find((d) => d.id === "7600")?.holder?.autoHold).toBe(true);

    const nickRaw = JSON.stringify({ owner: "Nick", task: "Blender render", mode: "manual" });
    const nickApplied = applyRenderRemoteHold(idleDevices(), parseRenderReservationStatus(nickRaw));
    expect(nickApplied.find((d) => d.id === "3080")?.holder?.autoHold).toBeUndefined();
    expect(nickApplied.find((d) => d.id === "7600")?.holder?.session).toBe("Nick");
  });
});

describe("reservations and GPU usage", () => {
  it("takes reservations from the locks and usage from the slower reading", () => {
    const device = (patch: Partial<LocalDeviceStatus>): LocalDeviceStatus => ({
      id: "4060",
      personal: null,
      given: null,
      temperature: null,
      holder: null,
      waiting: [],
      used: 0,
      total: 0,
      utilization: null,
      busy: false,
      ...patch,
    });
    const reading = device({ utilization: 90, busy: true });
    const reserved = device({ personal: 5 });
    expect(mergeUsage([reserved], [reading])).toEqual([
      device({ personal: 5, utilization: 90, busy: true }),
    ]);
    expect(mergeUsage([reserved])).toEqual([reserved]);
  });

  it("looks closer at the render PC only while a job there is late", () => {
    const holder = (eta: number | null) => ({
      lease: "12-34-1000.5",
      task: "Bake",
      session: "film",
      contact: "a",
      eta,
      borrowed: false,
      root: "a",
      priority: 0,
      position: undefined,
      profile: false,
      queued: null,
      duration: 60,
      waitSeconds: undefined,
      job: undefined,
    });
    const device = (id: string, eta: number | null) =>
      ({ id, holder: holder(eta) }) as LocalDeviceStatus;
    expect(renderOverdue([device("3080", 5000)], 6000)).toBe(true);
    expect(renderOverdue([device("7600", 7000), device("3090", 5000)], 6000)).toBe(false);
    expect(renderOverdue([device("3080", null)], 6000)).toBe(false);
    expect(renderOverdue(undefined, 6000)).toBe(false);
    expect(deviceJob(holder(5000))).toMatchObject({
      id: null,
      startedAt: 1_000_500,
      estimate: 60_000,
    });
  });

  it("keeps exact disk headroom separate from RAM", () => {
    const bytes = 205 * 1024 ** 3 + 4096;
    for (const fields of [
      { disk_free_bytes: bytes },
      { freeBytes: bytes },
      { bavail: bytes / 4096, frsize: 4096 },
      { freeGiB: bytes / 1024 ** 3 },
    ]) {
      expect(
        parseComputerReading({ ...fields, capacity: 4096, ram: 1024, disk_free: 22 }, 1),
      ).toMatchObject({ freeGiB: 3, diskFreeBytes: bytes, disk: 0.22 });
    }
    expect(parseComputerReading({ disk_free_bytes: -1 }, 1)).not.toHaveProperty("diskFreeBytes");
  });

  it("parses memory, disk, and swap usage from host monitor readings", () => {
    expect(
      parseComputerReading(
        { memory_free: 28, disk_free: 41, swap_used_gb: 14.5, swap_total_gb: 48 },
        1234,
      ),
    ).toEqual({
      at: 1234,
      memory: 0.28,
      disk: 0.41,
      swapUsedGb: 14.5,
      swapTotalGb: 48,
    });
    expect(parseComputerReading({ memory_free: 50, disk_free: null }, 5678)).toEqual({
      at: 5678,
      memory: 0.5,
      disk: null,
      swapUsedGb: null,
      swapTotalGb: null,
    });
  });
});
