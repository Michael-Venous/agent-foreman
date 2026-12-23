import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2AppThread, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  dispatchPriorityYields,
  planYieldRequests,
  readYieldRecord,
  YIELD_RETRY_COOLDOWN_MS,
  YIELD_SESSION_COOLDOWN_MS,
  yieldMetaKey,
  yieldSessionMetaKey,
  type YieldRecord,
} from "./HardwareYieldService.ts";
import type { HardwarePolicy } from "./HardwarePolicy.ts";
import type { LocalDeviceStatus, PublicJob } from "./SessionBrief.ts";

function makeJob(overrides: Partial<PublicJob> = {}): PublicJob {
  return {
    lease: "100-abc-1700000000",
    task: "batch",
    session: "Worker",
    contact: "thread-holder",
    eta: null,
    borrowed: false,
    root: "thread-holder",
    priority: 0,
    position: undefined,
    profile: false,
    queued: undefined,
    duration: 300,
    waitSeconds: undefined,
    job: undefined,
    ...overrides,
  };
}

function makeDevice(overrides: Partial<LocalDeviceStatus> = {}): LocalDeviceStatus {
  return {
    id: "4060",
    personal: null,
    temperature: null,
    holder: makeJob(),
    waiting: [],
    used: 0,
    total: 16380,
    utilization: 50,
    busy: true,
    ...overrides,
  };
}

function makeThread(
  id: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: id as ThreadId,
    projectId: "proj-1" as ProjectId,
    providerInstanceId: "codex" as OrchestrationV2AppThread["providerInstanceId"],
    archivedAt: null,
    deletedAt: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id as ThreadId,
    },
    ...overrides,
  } as OrchestrationV2AppThread;
}

describe("planYieldRequests", () => {
  const now = 1_700_000_060_000;

  it("steers a lower-priority holder when a higher-priority waiter has waited past grace", () => {
    const plans = planYieldRequests({
      devices: [
        makeDevice({
          waiting: [
            makeJob({
              lease: null,
              contact: "prio-child",
              root: "prio-root",
              session: "Fumaris Unreal",
              task: "SVT test",
              priority: 3,
              queued: now - 35_000,
              duration: 180,
            }),
          ],
        }),
      ],
      now,
      getPolicy: (root) =>
        root === "prio-root" ? { allowed: ["4060"], priority: { "4060": 3 } } : null,
      resolveRoot: (j) => j.root || j.contact,
      getStopDelivery: () => null,
      getPreviousYield: () => null,
    });

    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      device: "4060",
      lease: "100-abc-1700000000",
      holderPriority: 0,
      waiterPriority: 3,
      commandId: "hardware-yield:4060:100-abc-1700000000:p3",
    });
    expect(plans[0]!.message).toContain("P3");
    expect(plans[0]!.message).toContain("Fumaris Unreal");
    expect(plans[0]!.message).toContain("not a kill or personal owner reservation");
  });

  it("ignores transient waits inside the grace period", () => {
    const plans = planYieldRequests({
      devices: [
        makeDevice({
          waiting: [
            makeJob({
              root: "prio-root",
              contact: "prio-root",
              priority: 2,
              queued: now - 15_000,
            }),
          ],
        }),
      ],
      now,
      getPolicy: () => null,
      resolveRoot: (j) => j.root || j.contact,
      getStopDelivery: () => null,
      getPreviousYield: () => null,
    });
    expect(plans).toHaveLength(0);
  });

  it("ignores equal priority, shared waiters, same family, owner holds, and owner stops", () => {
    const waiter = makeJob({
      root: "prio-root",
      contact: "prio-root",
      priority: 2,
      queued: now - 35_000,
    });
    const base = {
      now,
      getPolicy: () => null,
      resolveRoot: (j: PublicJob) => j.root || j.contact,
      getPreviousYield: () => null,
    };

    expect(
      planYieldRequests({
        ...base,
        devices: [makeDevice({ holder: makeJob({ priority: 2 }), waiting: [waiter] })],
        getStopDelivery: () => null,
      }),
    ).toHaveLength(0);

    expect(
      planYieldRequests({
        ...base,
        devices: [makeDevice({ waiting: [{ ...waiter, priority: 0 }] })],
        getStopDelivery: () => null,
      }),
    ).toHaveLength(0);

    expect(
      planYieldRequests({
        ...base,
        devices: [
          makeDevice({
            holder: makeJob({ root: "same-root", contact: "child-a" }),
            waiting: [{ ...waiter, root: "same-root", contact: "child-b" }],
          }),
        ],
        getStopDelivery: () => null,
      }),
    ).toHaveLength(0);

    expect(
      planYieldRequests({
        ...base,
        devices: [makeDevice({ personal: now - 60_000, waiting: [waiter] })],
        getStopDelivery: () => null,
      }),
    ).toHaveLength(0);

    expect(
      planYieldRequests({
        ...base,
        devices: [makeDevice({ waiting: [waiter] })],
        getStopDelivery: () => "steered",
      }),
    ).toHaveLength(0);
  });

  it("deduplicates per lease and priority level, escalating only for strictly higher priority", () => {
    const deviceWith = (priority: number) =>
      makeDevice({
        waiting: [
          makeJob({
            root: "prio-root",
            contact: "prio-root",
            priority,
            queued: now - 35_000,
          }),
        ],
      });
    const previous: YieldRecord = {
      level: 1,
      waiterRoot: "old-root",
      waiterSession: "Old",
      waiterTask: "task",
      delivery: "steered",
      sentAt: now - 30_000,
      status: "sent",
    };

    expect(
      planYieldRequests({
        devices: [deviceWith(1)],
        now,
        getPolicy: () => null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => previous,
      }),
    ).toHaveLength(0);

    const escalated = planYieldRequests({
      devices: [deviceWith(3)],
      now,
      getPolicy: () => null,
      resolveRoot: (j) => j.root || j.contact,
      getStopDelivery: () => null,
      getPreviousYield: () => previous,
    });
    expect(escalated).toHaveLength(1);
    expect(escalated[0]!.commandId).toBe("hardware-yield:4060:100-abc-1700000000:p3");
  });

  it("re-checks live policies for both holder and waiter and respects retry cooldown", () => {
    const policies = new Map<string, HardwarePolicy>([
      ["thread-holder", { allowed: ["4060"], priority: { "4060": 3 } }],
      ["prio-root", { allowed: ["4060"], priority: { "4060": 2 } }],
    ]);
    const devices = [
      makeDevice({
        waiting: [
          makeJob({
            root: "prio-root",
            contact: "prio-root",
            priority: 2,
            queued: now - 35_000,
          }),
        ],
      }),
    ];
    expect(
      planYieldRequests({
        devices,
        now,
        getPolicy: (r) => policies.get(r) ?? null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => null,
      }),
    ).toHaveLength(0);

    // Lower holder back to 0 and waiter to 0 -> still suppressed
    policies.set("thread-holder", { allowed: ["4060"] });
    policies.set("prio-root", { allowed: ["4060"] });
    expect(
      planYieldRequests({
        devices,
        now,
        getPolicy: (r) => policies.get(r) ?? null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => null,
      }),
    ).toHaveLength(0);

    // Restore waiter P2 with recent failure -> suppressed during cooldown, retried after
    policies.set("prio-root", { allowed: ["4060"], priority: { "4060": 2 } });
    const recentFail: YieldRecord = {
      level: 2,
      waiterRoot: "prio-root",
      waiterSession: "Prio",
      waiterTask: "task",
      delivery: null,
      sentAt: now - 10_000,
      status: "failed",
    };
    expect(
      planYieldRequests({
        devices,
        now,
        getPolicy: (r) => policies.get(r) ?? null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => recentFail,
      }),
    ).toHaveLength(0);

    expect(
      planYieldRequests({
        devices,
        now: now + YIELD_RETRY_COOLDOWN_MS + 1_000,
        getPolicy: (r) => policies.get(r) ?? null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => recentFail,
      }),
    ).toHaveLength(1);
  });

  it("rate-limits repeat steers across new leases for the same session and device", () => {
    const newLeaseDevice = (priority: number) =>
      makeDevice({
        holder: makeJob({ lease: "200-def-1700000035", root: "thread-holder" }),
        waiting: [
          makeJob({
            root: "prio-root",
            contact: "prio-root",
            priority,
            queued: now - 35_000,
          }),
        ],
      });
    const recentSessionYield: YieldRecord = {
      level: 2,
      waiterRoot: "prio-root",
      waiterSession: "Aquaris",
      waiterTask: "task",
      delivery: "steered",
      sentAt: now - 60_000,
      status: "sent",
    };

    // Suppressed during the 10-minute per-session cooldown for same/lower priority
    expect(
      planYieldRequests({
        devices: [newLeaseDevice(2)],
        now,
        getPolicy: () => null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => null,
        getPreviousSessionYield: () => recentSessionYield,
      }),
    ).toHaveLength(0);

    // Still escalates immediately if a strictly higher priority tier arrives
    expect(
      planYieldRequests({
        devices: [newLeaseDevice(3)],
        now,
        getPolicy: () => null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => null,
        getPreviousSessionYield: () => recentSessionYield,
      }),
    ).toHaveLength(1);

    // Allowed again once the per-session cooldown expires
    expect(
      planYieldRequests({
        devices: [newLeaseDevice(2)],
        now: now + YIELD_SESSION_COOLDOWN_MS,
        getPolicy: () => null,
        resolveRoot: (j) => j.root || j.contact,
        getStopDelivery: () => null,
        getPreviousYield: () => null,
        getPreviousSessionYield: () => recentSessionYield,
      }),
    ).toHaveLength(1);
  });
});

describe("dispatchPriorityYields", () => {
  const now = 1_700_000_060_000;

  it("falls back from an archived subagent to its parent and steers with system provenance", async () => {
    const meta = new Map<string, string>();
    const sent: Array<Record<string, unknown>> = [];
    const threads = new Map<string, OrchestrationV2AppThread>([
      [
        "holder-child",
        makeThread("holder-child", {
          archivedAt: "2026-12-19T10:00:00Z" as OrchestrationV2AppThread["archivedAt"],
          lineage: {
            parentThreadId: "holder-root" as ThreadId,
            relationshipToParent: "subagent",
            rootThreadId: "holder-root" as ThreadId,
          },
        }),
      ],
      ["holder-root", makeThread("holder-root")],
    ]);

    const result = await Effect.runPromise(
      dispatchPriorityYields({
        store: {
          getMeta: (k) => meta.get(k) ?? null,
          setMeta: (k, v) => meta.set(k, v),
          getFrozen: () => null,
        },
        orchestrator: {
          getThreadRecords: (id) => {
            const thread = threads.get(id);
            return thread ? Effect.succeed({ thread }) : Effect.fail(new Error("not found"));
          },
        },
        threadManagement: {
          sendToThread: (input) => {
            sent.push(input as unknown as Record<string, unknown>);
            return Effect.succeed({ delivery: "steered" });
          },
        },
        loadDevices: async () => [
          makeDevice({
            // Pre-upgrade holder with no explicit root
            holder: makeJob({ contact: "holder-child", root: "" }),
            waiting: [
              makeJob({
                contact: "prio-root",
                root: "prio-root",
                session: "Priority Lead",
                task: "timing check",
                priority: 3,
                queued: now - 35_000,
              }),
            ],
          }),
        ],
        now: () => now,
      }),
    );

    expect(result).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      threadId: "holder-root",
      mode: "auto",
      createdBy: "system",
      creationSource: "server",
    });
    const stored = readYieldRecord(meta.get(yieldMetaKey("4060", "100-abc-1700000000")) ?? null);
    expect(stored).toMatchObject({ level: 3, status: "sent", delivery: "steered" });
    const storedSession = readYieldRecord(
      meta.get(yieldSessionMetaKey("4060", "holder-root")) ?? null,
    );
    expect(storedSession).toMatchObject({ level: 3, status: "sent", delivery: "steered" });

    // A brand-new lease 40 seconds later from the same session must not spam another steer.
    const second = await Effect.runPromise(
      dispatchPriorityYields({
        store: {
          getMeta: (k) => meta.get(k) ?? null,
          setMeta: (k, v) => meta.set(k, v),
          getFrozen: () => null,
        },
        orchestrator: {
          getThreadRecords: (id) => {
            const thread = threads.get(id);
            return thread ? Effect.succeed({ thread }) : Effect.fail(new Error("not found"));
          },
        },
        threadManagement: {
          sendToThread: (input) => {
            sent.push(input as unknown as Record<string, unknown>);
            return Effect.succeed({ delivery: "steered" });
          },
        },
        loadDevices: async () => [
          makeDevice({
            holder: makeJob({
              lease: "101-def-1700000040",
              contact: "holder-root",
              root: "holder-root",
            }),
            waiting: [
              makeJob({
                contact: "prio-root",
                root: "prio-root",
                session: "Priority Lead",
                task: "timing check 2",
                priority: 3,
                queued: now + 5_000,
              }),
            ],
          }),
        ],
        now: () => now + 40_000,
      }),
    );
    expect(second).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  it("does not steer a pre-upgrade subagent on behalf of its own parent family", async () => {
    const meta = new Map<string, string>();
    const sent: unknown[] = [];
    const threads = new Map<string, OrchestrationV2AppThread>([
      [
        "holder-child",
        makeThread("holder-child", {
          lineage: {
            parentThreadId: "same-root" as ThreadId,
            relationshipToParent: "subagent",
            rootThreadId: "same-root" as ThreadId,
          },
        }),
      ],
      ["same-root", makeThread("same-root")],
    ]);

    const result = await Effect.runPromise(
      dispatchPriorityYields({
        store: {
          getMeta: (k) => meta.get(k) ?? null,
          setMeta: (k, v) => meta.set(k, v),
          getFrozen: () => null,
        },
        orchestrator: {
          getThreadRecords: (id) => {
            const thread = threads.get(id);
            return thread ? Effect.succeed({ thread }) : Effect.fail(new Error("not found"));
          },
        },
        threadManagement: {
          sendToThread: (input) => {
            sent.push(input);
            return Effect.succeed({ delivery: "steered" });
          },
        },
        loadDevices: async () => [
          makeDevice({
            holder: makeJob({ contact: "holder-child", root: "" }),
            waiting: [
              makeJob({
                contact: "same-root",
                root: "same-root",
                priority: 3,
                queued: now - 35_000,
              }),
            ],
          }),
        ],
        now: () => now,
      }),
    );

    expect(result).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(sent).toHaveLength(0);
  });

  it("respects frozen sessions and skips bare sessions", async () => {
    const meta = new Map<string, string>();
    const sent: unknown[] = [];
    const result = await Effect.runPromise(
      dispatchPriorityYields({
        store: {
          getMeta: (k) => meta.get(k) ?? null,
          setMeta: (k, v) => meta.set(k, v),
          getFrozen: (id) =>
            id === "holder-frozen"
              ? { nodeId: id, reason: "paused", frozenAt: now }
              : null,
        },
        orchestrator: {
          getThreadRecords: (id) =>
            Effect.succeed({
              thread:
                id === "holder-bare"
                  ? makeThread(id, {
                      providerInstanceId:
                        "qwen-bare" as OrchestrationV2AppThread["providerInstanceId"],
                    })
                  : makeThread(id),
            }),
        },
        threadManagement: {
          sendToThread: (input) => {
            sent.push(input);
            return Effect.succeed({ delivery: "steered" });
          },
        },
        loadDevices: async () => [
          makeDevice({
            id: "4060",
            holder: makeJob({ lease: "1-a-1", contact: "holder-frozen", root: "holder-frozen" }),
            waiting: [
              makeJob({ contact: "p", root: "p", priority: 3, queued: now - 35_000 }),
            ],
          }),
          makeDevice({
            id: "3090",
            holder: makeJob({ lease: "2-b-2", contact: "holder-bare", root: "holder-bare" }),
            waiting: [
              makeJob({ contact: "p", root: "p", priority: 3, queued: now - 35_000 }),
            ],
          }),
        ],
        now: () => now,
      }),
    );

    expect(result).toEqual({ sent: 0, skipped: 2, failed: 0 });
    expect(sent).toHaveLength(0);
    expect(readYieldRecord(meta.get(yieldMetaKey("4060", "1-a-1")) ?? null)?.reason).toBe("frozen");
    expect(readYieldRecord(meta.get(yieldMetaKey("3090", "2-b-2")) ?? null)?.reason).toBe(
      "no_live_thread",
    );
  });
});
