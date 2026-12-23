import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ProjectId,
} from "@t3tools/contracts";
import { readHardwarePolicy, type HardwarePolicy } from "./HardwarePolicy.ts";
import type { T3NodeGraphStore } from "./NodeGraphStore.ts";
import {
  localResourceStatus,
  sessionMode,
  type LocalDeviceStatus,
  type PublicJob,
} from "./SessionBrief.ts";

export const YIELD_META_PREFIX = "hardware-yield:";
export const YIELD_SESSION_META_PREFIX = "hardware-yield-session:";
export const YIELD_GRACE_MS = 30_000;
export const YIELD_SESSION_COOLDOWN_MS = 10 * 60_000;
export const YIELD_RETRY_COOLDOWN_MS = 5 * 60_000;

export interface YieldRecord {
  readonly level: number;
  readonly waiterRoot: string;
  readonly waiterSession: string;
  readonly waiterTask: string;
  readonly delivery: string | null;
  readonly sentAt: number;
  readonly status: "sent" | "skipped" | "failed";
  readonly reason?: string;
}

export interface YieldPlan {
  readonly device: string;
  readonly lease: string;
  readonly holder: PublicJob;
  readonly holderRoot: string;
  readonly holderPriority: number;
  readonly waiter: PublicJob;
  readonly waiterRoot: string;
  readonly waiterPriority: number;
  readonly commandId: string;
  readonly message: string;
}

type YieldDeviceSnapshot = Pick<LocalDeviceStatus, "id" | "personal" | "holder" | "waiting">;

export function yieldMetaKey(device: string, lease: string): string {
  return `${YIELD_META_PREFIX}${device}:${lease}`;
}

export function yieldSessionMetaKey(device: string, holderKey: string): string {
  return `${YIELD_SESSION_META_PREFIX}${device}:${holderKey}`;
}

export function encodeYieldRecord(record: YieldRecord): string {
  return JSON.stringify(record);
}

export function readYieldRecord(raw: string | null): YieldRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<YieldRecord>;
    if (
      typeof parsed.level !== "number" ||
      typeof parsed.sentAt !== "number" ||
      (parsed.status !== "sent" && parsed.status !== "skipped" && parsed.status !== "failed")
    ) {
      return null;
    }
    return {
      level: parsed.level,
      waiterRoot: typeof parsed.waiterRoot === "string" ? parsed.waiterRoot : "",
      waiterSession: typeof parsed.waiterSession === "string" ? parsed.waiterSession : "",
      waiterTask: typeof parsed.waiterTask === "string" ? parsed.waiterTask : "",
      delivery: typeof parsed.delivery === "string" ? parsed.delivery : null,
      sentAt: parsed.sentAt,
      status: parsed.status,
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
    };
  } catch {
    return null;
  }
}

function readPolicySafe(
  store: Pick<T3NodeGraphStore, "getMeta">,
  root: string,
): HardwarePolicy | null {
  const raw = store.getMeta("gpu-policy:" + root);
  if (!raw) return null;
  try {
    return readHardwarePolicy(raw);
  } catch {
    return null;
  }
}

function cleanId(value: string | null | undefined): string {
  if (!value || value === "unscoped") return "";
  return value.trim();
}

function priorityFor(
  device: string,
  root: string,
  fallback: number,
  getPolicy: (root: string) => HardwarePolicy | null,
): number {
  if (root) {
    const policy = getPolicy(root);
    if (policy !== null) {
      return policy.priority?.[device as keyof NonNullable<HardwarePolicy["priority"]>] ?? 0;
    }
  }
  return fallback;
}

function formatDuration(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "";
  const minutes = Math.ceil(seconds / 60);
  return minutes >= 60
    ? `, ~${(seconds / 3600).toFixed(1).replace(/\.0$/, "")}h ETA`
    : `, ~${minutes}m ETA`;
}

export function formatYieldMessage(input: {
  device: string;
  lease: string;
  holderTask: string;
  holderPriority: number;
  waiterSession: string;
  waiterTask: string;
  waiterPriority: number;
  waiterDuration?: number | undefined;
}): string {
  const waiterLabel = [input.waiterSession || "A higher-priority session", input.waiterTask]
    .filter(Boolean)
    .join(" — ");
  const holderRank = input.holderPriority > 0 ? `P${input.holderPriority}` : "Shared priority";
  const holderTask = input.holderTask ? ` — ${input.holderTask}` : "";
  const waiterEta = formatDuration(input.waiterDuration);
  return (
    `[Manager GPU scheduler] ${waiterLabel} (P${input.waiterPriority}${waiterEta}) is waiting on ${input.device}, ` +
    `which this session currently holds (reservation ${input.lease}${holderTask}). ` +
    `Your session has ${holderRank} on ${input.device}. ` +
    `Please finish or reach a safe checkpoint at the earliest good opportunity, save results, and release the lock — ` +
    `do not start another batch on ${input.device} while higher-priority work is waiting. ` +
    `(This is an automated priority yield request, not a kill or personal owner reservation; if this reservation already ended, ignore it.)`
  );
}

export function planYieldRequests(input: {
  readonly devices: readonly YieldDeviceSnapshot[];
  readonly now: number;
  readonly getPolicy: (root: string) => HardwarePolicy | null;
  readonly resolveRoot: (job: PublicJob) => string;
  readonly getStopDelivery: (device: string, lease: string) => string | null;
  readonly getPreviousYield: (device: string, lease: string) => YieldRecord | null;
  readonly getPreviousSessionYield?: (device: string, holderKey: string) => YieldRecord | null;
  readonly graceMs?: number;
  readonly sessionCooldownMs?: number;
  readonly retryCooldownMs?: number;
}): YieldPlan[] {
  const graceMs = input.graceMs ?? YIELD_GRACE_MS;
  const sessionCooldownMs = input.sessionCooldownMs ?? YIELD_SESSION_COOLDOWN_MS;
  const retryCooldownMs = input.retryCooldownMs ?? YIELD_RETRY_COOLDOWN_MS;
  const plans: YieldPlan[] = [];

  for (const device of input.devices) {
    if (device.personal !== null) continue;
    const holder = device.holder;
    if (!holder || !holder.lease) continue;
    if (input.getStopDelivery(device.id, holder.lease)) continue;

    const holderRoot = cleanId(input.resolveRoot(holder));
    const holderPriority = priorityFor(device.id, holderRoot, holder.priority ?? 0, input.getPolicy);

    let chosen: { waiter: PublicJob; waiterRoot: string; waiterPriority: number } | null = null;
    for (const waiter of device.waiting) {
      if (typeof waiter.queued !== "number" || input.now - waiter.queued < graceMs) continue;
      if (!waiter.priority || waiter.priority <= 0) continue;

      const waiterRoot = cleanId(input.resolveRoot(waiter));
      if (!waiterRoot) continue;
      if (holderRoot && waiterRoot === holderRoot) continue;
      if (
        cleanId(waiter.contact) &&
        cleanId(holder.contact) &&
        cleanId(waiter.contact) === cleanId(holder.contact)
      ) {
        continue;
      }

      const waiterPolicy = input.getPolicy(waiterRoot);
      const liveWaiterPriority =
        waiterPolicy !== null
          ? Math.min(
              waiter.priority,
              waiterPolicy.priority?.[device.id as keyof NonNullable<HardwarePolicy["priority"]>] ??
                0,
            )
          : waiter.priority;
      if (liveWaiterPriority <= holderPriority || liveWaiterPriority <= 0) continue;

      chosen = { waiter, waiterRoot, waiterPriority: liveWaiterPriority };
      break;
    }

    if (!chosen) continue;

    const previous = input.getPreviousYield(device.id, holder.lease);
    if (previous) {
      if (previous.status === "sent" && chosen.waiterPriority <= previous.level) continue;
      if (
        previous.status !== "sent" &&
        chosen.waiterPriority <= previous.level &&
        input.now - previous.sentAt < retryCooldownMs
      ) {
        continue;
      }
    }

    const holderKey = holderRoot || cleanId(holder.contact);
    const previousSession =
      holderKey && input.getPreviousSessionYield
        ? input.getPreviousSessionYield(device.id, holderKey)
        : null;
    if (
      previousSession &&
      previousSession.status === "sent" &&
      chosen.waiterPriority <= previousSession.level &&
      input.now - previousSession.sentAt < sessionCooldownMs
    ) {
      continue;
    }

    plans.push({
      device: device.id,
      lease: holder.lease,
      holder,
      holderRoot,
      holderPriority,
      waiter: chosen.waiter,
      waiterRoot: chosen.waiterRoot,
      waiterPriority: chosen.waiterPriority,
      commandId: `hardware-yield:${device.id}:${holder.lease}:p${chosen.waiterPriority}`,
      message: formatYieldMessage({
        device: device.id,
        lease: holder.lease,
        holderTask: holder.task,
        holderPriority,
        waiterSession: chosen.waiter.session,
        waiterTask: chosen.waiter.task,
        waiterPriority: chosen.waiterPriority,
        waiterDuration: chosen.waiter.duration,
      }),
    });
  }

  return plans;
}

type ThreadLookup = {
  readonly getThreadRecords: (
    threadId: ThreadId,
    include: readonly [],
  ) => Effect.Effect<{ readonly thread: OrchestrationV2AppThread }, unknown>;
};

type ThreadSender = {
  readonly sendToThread: (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly text: string;
    readonly attachments: readonly [];
    readonly mode: "auto";
    readonly createdBy: "system";
    readonly creationSource: "server";
  }) => Effect.Effect<{ readonly delivery: string }, unknown>;
};

function inheritsPolicyFromParent(thread: OrchestrationV2AppThread): boolean {
  const { parentThreadId, relationshipToParent, sideChat } = thread.lineage;
  return Boolean(parentThreadId) && (relationshipToParent === "subagent" || sideChat === true);
}

const resolveLineageChain = Effect.fn("foreman.hardwareYield.resolveLineage")(function* (
  orchestrator: ThreadLookup,
  startId: string,
  cache: Map<string, readonly string[]>,
) {
  const cached = cache.get(startId);
  if (cached) return cached;

  const chain: string[] = [];
  const seen = new Set<string>();
  let current = cleanId(startId);
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    const row = yield* Effect.option(orchestrator.getThreadRecords(ThreadId.make(current), []));
    if (Option.isNone(row) || !inheritsPolicyFromParent(row.value.thread)) break;
    current = cleanId(row.value.thread.lineage.parentThreadId);
  }
  cache.set(startId, chain);
  return chain;
});

export function dispatchPriorityYields(input: {
  readonly store: Pick<T3NodeGraphStore, "getMeta" | "setMeta" | "getFrozen">;
  readonly orchestrator: ThreadLookup;
  readonly threadManagement: ThreadSender;
  readonly loadDevices?: () => Promise<LocalDeviceStatus[] | null>;
  readonly now?: () => number;
}) {
  return Effect.gen(function* () {
    const devices = yield* Effect.promise(input.loadDevices ?? localResourceStatus);
    if (!devices || devices.length === 0) return { sent: 0, skipped: 0, failed: 0 };

    const hasCandidate = devices.some(
      (d) =>
        d.personal === null &&
        d.holder?.lease &&
        d.waiting.some((w) => (w.priority ?? 0) > 0),
    );
    if (!hasCandidate) return { sent: 0, skipped: 0, failed: 0 };

    const lineageCache = new Map<string, readonly string[]>();
    const resolvedRoots = new Map<string, string>();
    const resolveJobRoot = (job: PublicJob): string => {
      const explicit = cleanId(job.root);
      if (explicit) return explicit;
      const contact = cleanId(job.contact);
      if (!contact) return "";
      return resolvedRoots.get(contact) ?? contact;
    };

    for (const device of devices) {
      if (device.personal !== null || !device.holder?.lease) continue;
      if (!device.waiting.some((w) => (w.priority ?? 0) > 0)) continue;
      for (const job of [device.holder, ...device.waiting]) {
        const contact = cleanId(job.contact);
        if (!cleanId(job.root) && contact && !resolvedRoots.has(contact)) {
          const chain = yield* resolveLineageChain(input.orchestrator, contact, lineageCache);
          resolvedRoots.set(contact, chain[chain.length - 1] ?? contact);
        }
      }
    }

    const now = input.now ? input.now() : yield* Clock.currentTimeMillis;
    const plans = planYieldRequests({
      devices,
      now,
      getPolicy: (root) => readPolicySafe(input.store, root),
      resolveRoot: resolveJobRoot,
      getStopDelivery: (device, lease) => input.store.getMeta(`hardware-stop:${device}:${lease}`),
      getPreviousYield: (device, lease) =>
        readYieldRecord(input.store.getMeta(yieldMetaKey(device, lease))),
      getPreviousSessionYield: (device, holderKey) =>
        readYieldRecord(input.store.getMeta(yieldSessionMetaKey(device, holderKey))),
    });

    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const plan of plans) {
      const key = yieldMetaKey(plan.device, plan.lease);
      const baseRecord = {
        level: plan.waiterPriority,
        waiterRoot: plan.waiterRoot,
        waiterSession: plan.waiter.session,
        waiterTask: plan.waiter.task,
        sentAt: now,
      };
      const candidates = new Set<string>();
      for (const id of [plan.holder.contact, plan.holder.root, plan.holderRoot]) {
        const cleaned = cleanId(id);
        if (!cleaned) continue;
        const chain = yield* resolveLineageChain(input.orchestrator, cleaned, lineageCache);
        for (const member of chain) candidates.add(member);
      }

      let delivered = false;
      let frozenBlocked = false;

      for (const candidateId of candidates) {
        const threadId = ThreadId.make(candidateId);
        const row = yield* Effect.option(input.orchestrator.getThreadRecords(threadId, []));
        if (
          Option.isNone(row) ||
          row.value.thread.archivedAt !== null ||
          row.value.thread.deletedAt !== null
        ) {
          continue;
        }
        if (input.store.getFrozen(candidateId) !== null) {
          frozenBlocked = true;
          break;
        }
        if (sessionMode(input.store, candidateId, row.value.thread.providerInstanceId) === "bare") {
          continue;
        }

        const sendResult = yield* input.threadManagement
          .sendToThread({
            projectId: row.value.thread.projectId,
            threadId,
            commandId: CommandId.make(plan.commandId),
            messageId: MessageId.make(plan.commandId),
            text: plan.message,
            attachments: [],
            mode: "auto",
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.map((result) => ({ ok: true as const, delivery: result.delivery })),
            Effect.catch((cause) =>
              Effect.succeed({
                ok: false as const,
                error: cause instanceof Error ? cause.message : String(cause),
              }),
            ),
          );

        if (sendResult.ok) {
          const record: YieldRecord = {
            ...baseRecord,
            delivery: sendResult.delivery,
            status: "sent",
          };
          const encoded = encodeYieldRecord(record);
          input.store.setMeta(key, encoded);
          const holderKey = plan.holderRoot || cleanId(plan.holder.contact);
          if (holderKey) {
            input.store.setMeta(yieldSessionMetaKey(plan.device, holderKey), encoded);
          }
          sent += 1;
        } else {
          const record: YieldRecord = {
            ...baseRecord,
            delivery: null,
            status: "failed",
            reason: sendResult.error.slice(0, 200),
          };
          input.store.setMeta(key, encodeYieldRecord(record));
          yield* Effect.logWarning("foreman.hardwareYield.sendFailed", {
            device: plan.device,
            lease: plan.lease,
            threadId: candidateId,
            error: sendResult.error,
          });
          failed += 1;
        }
        delivered = true;
        break;
      }

      if (!delivered) {
        const record: YieldRecord = {
          ...baseRecord,
          delivery: null,
          status: "skipped",
          reason: frozenBlocked ? "frozen" : "no_live_thread",
        };
        input.store.setMeta(key, encodeYieldRecord(record));
        skipped += 1;
      }
    }

    return { sent, skipped, failed };
  });
}
