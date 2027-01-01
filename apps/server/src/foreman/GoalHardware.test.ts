import { describe, expect, it } from "vite-plus/test";
import {
  hardwareLine,
  heavyBlocks,
  loadsHosts,
  makeComputerWatch,
  pick,
  waitText,
  type HardwareState,
  type Plan,
} from "./GoalHardware.ts";
import { noProgress, type GoalTask } from "./GoalStore.ts";

const makeTask = (patch: Partial<GoalTask> = {}): GoalTask => ({
  id: "t-1",
  goalId: "g-1",
  kind: "work",
  title: "Bake",
  brief: "",
  threadId: "thread-1",
  temporary: false,
  after: [],
  ownerGate: false,
  devices: [],
  allDevices: false,
  maxDevices: 1,
  shared: false,
  heavy: false,
  dropped: [],
  has: [],
  told: [],
  held: null,
  pause: null,
  judge: null,
  phase: null,
  under: null,
  context: "auto",
  words: [],
  prepRunId: null,
  announced: null,
  createdAt: 0,
  model: null,
  status: "waiting",
  round: 0,
  nudges: 0,
  holdUntil: null,
  wait: null,
  note: null,
  summary: null,
  files: [],
  build: null,
  progress: noProgress,
  startedAt: null,
  updatedAt: 0,
  ...patch,
});

describe("GoalHardware heavy host serialization", () => {
  it("maps heavy tasks to main PC, render PC, or both based on their devices", () => {
    expect(loadsHosts({ heavy: false, devices: ["3090"] }, ["3090"])).toEqual([]);
    expect(loadsHosts({ heavy: true, devices: [] }, [])).toEqual(["main"]);
    expect(loadsHosts({ heavy: true, devices: null }, [])).toEqual(["main"]);
    expect(loadsHosts({ heavy: true, devices: ["3090"] }, ["3090"])).toEqual(["main"]);
    expect(loadsHosts({ heavy: true, devices: ["4060"] }, ["4060"])).toEqual(["main"]);
    expect(loadsHosts({ heavy: true, devices: ["3080"] }, ["3080"])).toEqual(["render"]);
    expect(loadsHosts({ heavy: true, devices: ["7600"] }, ["7600"])).toEqual(["render"]);
    expect(loadsHosts({ heavy: true, devices: ["3080"], shared: true }, [])).toEqual(["render"]);
    expect(loadsHosts({ heavy: true, devices: ["3090", "3080"] }, ["3090"])).toEqual(["main"]);
    expect(loadsHosts({ heavy: true, devices: ["3090", "3080"] }, ["3080"])).toEqual(["render"]);
    expect(loadsHosts({ heavy: true, devices: ["3090", "3080"] }, ["3090", "3080"])).toEqual([
      "main",
      "render",
    ]);
    expect(loadsHosts({ heavy: true, devices: ["5060"] }, ["5060"])).toEqual(["worker"]);
    expect(loadsHosts({ heavy: true, devices: ["3090", "5060"] }, ["5060"])).toEqual(["worker"]);
    expect(loadsHosts({ heavy: true, devices: ["5060", "mac"] }, ["mac"])).toEqual([]);
    expect(loadsHosts({ heavy: true, devices: ["3080", "mac"] }, ["mac"])).toEqual([]);
    expect(loadsHosts({ heavy: true, devices: ["mac"] }, ["mac"])).toEqual(["main"]);
  });

  it("reserves Colab only for eligible work and leaves local memory available", () => {
    const plan: Plan = {
      hardware: { devices: new Map(), computers: new Map() },
      owners: new Map(),
      kept: new Map(),
      heavy: new Map(),
      lenders: new Set(),
      borrowers: new Set(),
    };
    const portable = makeTask({ devices: ["colab", "4060"], heavy: true });
    const local = makeTask({ id: "local", devices: ["4060"] });
    expect(pick(plan, portable)).toEqual(["colab"]);
    expect(pick(plan, { ...portable, devices: ["4060", "colab"] })).toEqual(["colab"]);
    const notebook = makeTask({ id: "notebook", devices: ["colab"] });
    expect(pick(plan, portable, [notebook])).toEqual(["4060"]);
    expect(pick({ ...plan, owners: new Map([["colab", notebook]]) }, portable)).toEqual(["4060"]);
    const instructions = hardwareLine({ ...portable, has: ["colab"] });
    expect(instructions).toContain("L4 first");
    expect(instructions).toContain("Never overlap profiling");
    expect(pick(plan, portable, [local])).toEqual(["colab"]);
    const busy: Plan = { ...plan, owners: new Map([["4060", local]]) };
    expect(pick(busy, portable)).toEqual(["colab"]);
    expect(pick(busy, makeTask({ devices: ["4060"] }))).toBeNull();
    expect(
      pick({ ...busy, owners: new Map([...busy.owners, ["colab", local]]) }, portable),
    ).toBeNull();
    expect(loadsHosts({ heavy: true, devices: ["colab"] }, ["colab"])).toEqual([]);
    expect(hardwareLine({ ...portable, has: ["colab"] })).toContain("COLAB.md");
  });

  it("serializes render PC heavy tasks independently of main PC heavy tasks", () => {
    const mainHeavy = makeTask({
      id: "t-main",
      title: "Main bake",
      devices: ["3090"],
      has: ["3090"],
      heavy: true,
    });
    const renderHeavy = makeTask({
      id: "t-render",
      title: "Render bake",
      devices: ["3080"],
      has: ["3080"],
      heavy: true,
    });
    const renderNext = makeTask({
      id: "t-render-2",
      title: "Second render bake",
      devices: ["7600"],
      heavy: true,
    });
    const plan: Plan = {
      hardware: { devices: new Map(), computers: new Map() },
      owners: new Map([
        ["3090", mainHeavy],
        ["3080", renderHeavy],
      ]),
      kept: new Map(),
      heavy: new Map([
        ["main", mainHeavy],
        ["render", renderHeavy],
      ]),
      lenders: new Set(),
      borrowers: new Set(),
    };

    expect(heavyBlocks(plan, renderNext, ["7600"])).toBe(true);
    expect(waitText(plan, renderNext, (t) => `“${t.title}”`)).toBe(
      "Waiting for memory on the render PC, after “Render bake”",
    );
    expect(hardwareLine(renderHeavy)).toContain("the render PC's memory");
    expect(hardwareLine(mainHeavy)).toContain("the main PC's memory");
    const worker = makeTask({ devices: ["5060"], has: ["5060"], heavy: true });
    expect(heavyBlocks(plan, worker, ["5060"])).toBe(false);
    expect(hardwareLine(worker)).toContain("the worker PC's memory");
    expect(
      hardwareLine({
        ...worker,
        devices: ["3090", "3080"],
        has: ["3090", "3080"],
        allDevices: true,
      }),
    ).toContain("the main PC's and render PC's memory");

    // Without a render heavy holder, a main heavy holder does not block a render heavy task.
    plan.heavy.delete("render");
    expect(heavyBlocks(plan, renderNext, ["7600"])).toBe(false);
  });
});

describe("makeComputerWatch memory and swap pressure", () => {
  const hw = (
    host: string,
    reading: {
      at: number;
      memory: number | null;
      disk: number | null;
      diskFreeBytes?: number;
      swapUsedGb?: number | null;
      swapTotalGb?: number | null;
    },
  ): HardwareState => ({
    devices: new Map(),
    computers: new Map([[host, reading]]),
  });

  it("warns near the 200 GiB floor on main and render with a recovery margin", () => {
    const watch = makeComputerWatch();
    const read = (host: string, gib: number, disk: number | null = 0.22) =>
      watch(hw(host, { at: 1, memory: null, disk, diskFreeBytes: gib * 1024 ** 3 }));
    expect(read("render", 205).notices[0]?.text).toContain("5 GiB above");
    expect(read("main", 199, null).notices[0]?.text).toContain("1 GiB below");
    expect(read("main", 210 + 1 / 1024 ** 3).notices).toEqual([]);
    expect(read("render", 219).clear).not.toContain("disk:render");
    expect(read("render", 220).clear).toContain("disk:render");
    expect(read("render", 300, 0.07).notices).toHaveLength(1);
    expect(read("worker", 205).notices[0]?.text).toContain("the worker PC is low on disk: 5 GiB");
    expect(read("mac", 99).notices).toEqual([]);
  });

  it("alerts below 15% free memory after two readings and clears once recovered", () => {
    const watch = makeComputerWatch();
    // 16% is healthy.
    expect(watch(hw("main", { at: 1, memory: 0.16, disk: 0.5 })).notices).toEqual([]);
    expect(watch(hw("main", { at: 2, memory: 0.16, disk: 0.5 })).notices).toEqual([]);
    // Single dip to 14% does not alert yet.
    expect(watch(hw("main", { at: 3, memory: 0.14, disk: 0.5 })).notices).toEqual([]);
    // Second consecutive reading below 15% alerts.
    const alerted = watch(hw("main", { at: 4, memory: 0.14, disk: 0.5 }));
    expect(alerted.notices).toEqual([
      {
        key: "memory:main",
        text: expect.stringContaining("main PC is low on memory: 14% free"),
      },
    ]);
    // 17% is within hysteresis band (< 19%), so notice does not clear yet.
    expect(watch(hw("main", { at: 5, memory: 0.17, disk: 0.5 })).clear).not.toContain(
      "memory:main",
    );
    // 19% clears the notice.
    expect(watch(hw("main", { at: 6, memory: 0.19, disk: 0.5 })).clear).toContain("memory:main");
  });

  it("alerts on swap pressure (>= 14 GiB with < 30% RAM, or >= 18 GiB swap)", () => {
    const watch = makeComputerWatch();
    // 14 GiB swap with 35% free memory is below the pressure threshold.
    expect(
      watch(hw("render", { at: 1, memory: 0.35, disk: 0.5, swapUsedGb: 14, swapTotalGb: 32 }))
        .notices,
    ).toEqual([]);
    expect(
      watch(hw("render", { at: 2, memory: 0.35, disk: 0.5, swapUsedGb: 14, swapTotalGb: 32 }))
        .notices,
    ).toEqual([]);

    // 14 GiB swap with 25% free memory triggers on 2nd consecutive reading.
    expect(
      watch(hw("render", { at: 3, memory: 0.25, disk: 0.5, swapUsedGb: 14.2, swapTotalGb: 32 }))
        .notices,
    ).toEqual([]);
    const swapAlert = watch(
      hw("render", { at: 4, memory: 0.25, disk: 0.5, swapUsedGb: 14.5, swapTotalGb: 32 }),
    );
    expect(swapAlert.notices).toEqual([
      {
        key: "memory:render",
        text: expect.stringContaining("render PC is under swap pressure: 14.5/32 GiB swap used"),
      },
    ]);

    // Still doesn't clear while swap is high (12 GiB) and memory is only 28%.
    expect(
      watch(hw("render", { at: 5, memory: 0.28, disk: 0.5, swapUsedGb: 12, swapTotalGb: 32 }))
        .clear,
    ).not.toContain("memory:render");

    // Clears once swap drops under 10 GiB and memory >= 19%.
    expect(
      watch(hw("render", { at: 6, memory: 0.28, disk: 0.5, swapUsedGb: 8, swapTotalGb: 32 })).clear,
    ).toContain("memory:render");

    // Severe swap (>= 18 GiB) triggers even when RAM free is >= 30%.
    expect(
      watch(hw("main", { at: 7, memory: 0.4, disk: 0.5, swapUsedGb: 18.4, swapTotalGb: 48 }))
        .notices,
    ).toEqual([]);
    const severeAlert = watch(
      hw("main", { at: 8, memory: 0.4, disk: 0.5, swapUsedGb: 19.0, swapTotalGb: 48 }),
    );
    expect(severeAlert.notices).toEqual([
      {
        key: "memory:main",
        text: expect.stringContaining("main PC is under swap pressure: 19/48 GiB swap used"),
      },
    ]);
  });
});
