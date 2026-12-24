import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerConfig } from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { dispatchPriorityYields } from "./HardwareYieldService.ts";
import { warmResources } from "./SessionBrief.ts";
import {
  getNodeGraphStoreForStateDir,
  type HapiImportResult,
} from "./NodeGraphStore.ts";
import {
  AUTO_PRUNE_OFF_GRAPH_DAYS_KEY,
  AUTO_PRUNE_OFF_GRAPH_LAST_KEY,
  DEFAULT_OFF_GRAPH_INACTIVE_DAYS,
  previewPruneInactiveOffGraph,
  pruneSettledThreads,
} from "./SessionPruneService.ts";

export interface HapiFullMigrationResult {
  readonly graph: HapiImportResult | null;
  readonly projectsCreated: number;
  readonly projectsMatched: number;
  readonly threadsImported: number;
  readonly threadsAlreadyPresent: number;
  readonly threadsSkipped: number;
  readonly hapiDbFound: boolean;
}

const DEFAULT_HAPI_DB_PATH = join(homedir(), ".hapi", "hapi.db");
const IMPORT_PREFIX = "hapi-migration:v2";
const MAX_IMPORTED_MESSAGES = 80;
const CLAUDE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface MappedProvider {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly nativeId: string | null;
  readonly defaultModel: string;
}

function mapHapiFlavor(
  flavor: string,
  meta: Record<string, unknown>,
): MappedProvider | null {
  switch (flavor) {
    case "codex":
      return {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex"),
        nativeId: typeof meta.codexSessionId === "string" && meta.codexSessionId.trim()
          ? meta.codexSessionId.trim()
          : null,
        defaultModel: DEFAULT_MODEL_BY_PROVIDER.codex ?? DEFAULT_MODEL,
      };
    case "claude": {
      const raw = typeof meta.claudeSessionId === "string" ? meta.claudeSessionId.trim() : "";
      return {
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
        nativeId: CLAUDE_UUID_RE.test(raw) ? raw : null,
        defaultModel: DEFAULT_MODEL_BY_PROVIDER.claudeAgent ?? DEFAULT_MODEL,
      };
    }
    case "agy":
    case "antigravity":
      return {
        driver: ProviderDriverKind.make("antigravity"),
        instanceId: ProviderInstanceId.make("antigravity"),
        nativeId: typeof meta.agySessionId === "string" && meta.agySessionId.trim()
          ? meta.agySessionId.trim()
          : null,
        defaultModel: DEFAULT_MODEL_BY_PROVIDER.antigravity ?? DEFAULT_MODEL,
      };
    case "opencode":
      return {
        driver: ProviderDriverKind.make("opencode"),
        instanceId: ProviderInstanceId.make("opencode"),
        nativeId: typeof meta.opencodeSessionId === "string" && meta.opencodeSessionId.trim()
          ? meta.opencodeSessionId.trim()
          : null,
        defaultModel: DEFAULT_MODEL_BY_PROVIDER.opencode ?? DEFAULT_MODEL,
      };
    default:
      return null;
  }
}

function toIsoDate(ms: number | null | undefined): string {
  const safe =
    typeof ms === "number" && Number.isFinite(ms) && ms > 946_684_800_000
      ? ms
      : Date.now();
  return new Date(safe).toISOString();
}

function extractHapiMessages(
  src: DatabaseSync,
  sessionId: string,
): ReadonlyArray<ImportedHistory.ImportedHistoryMessage> {
  const rows = src
    .prepare(
      `SELECT content, created_at
       FROM messages
       WHERE session_id = ?
       ORDER BY seq ASC`,
    )
    .all(sessionId) as Array<{ content: string; created_at: number }>;

  interface PendingMsg {
    readonly key: string | null;
    role: "user" | "assistant";
    text: string;
    createdAt: string;
  }

  const ordered: PendingMsg[] = [];
  const byKey = new Map<string, PendingMsg>();

  const pushOrUpdate = (
    key: string | null,
    role: "user" | "assistant",
    rawText: string,
    createdAtMs: number,
  ) => {
    const text = rawText.trim();
    if (!text) return;
    if (key && byKey.has(key)) {
      const existing = byKey.get(key)!;
      existing.text = text;
      return;
    }
    const entry: PendingMsg = { key, role, text, createdAt: toIsoDate(createdAtMs) };
    ordered.push(entry);
    if (key) byKey.set(key, entry);
  };

  for (const row of rows) {
    const parsed = safeJsonParse<Record<string, unknown>>(row.content, {});
    const role = parsed.role;
    const content =
      parsed.content && typeof parsed.content === "object"
        ? (parsed.content as Record<string, unknown>)
        : null;
    if (!content) continue;

    if (role === "user" && content.type === "text" && typeof content.text === "string") {
      pushOrUpdate(null, "user", content.text, row.created_at);
      continue;
    }

    if (role === "agent") {
      const data =
        content.data && typeof content.data === "object"
          ? (content.data as Record<string, unknown>)
          : null;
      if (!data) continue;

      if (content.type === "codex" && data.type === "message" && typeof data.message === "string") {
        const key = typeof data.id === "string" && data.id ? `codex:${data.id}` : null;
        pushOrUpdate(key, "assistant", data.message, row.created_at);
        continue;
      }

      if (content.type === "output" && data.type === "agy_message") {
        const text =
          typeof data.content === "string"
            ? data.content
            : Array.isArray(data.content)
              ? data.content
                  .map((part) =>
                    part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
                      ? (part as { text: string }).text
                      : "",
                  )
                  .join("")
              : "";
        const key = typeof data.id === "string" && data.id ? `agy:${data.id}` : null;
        pushOrUpdate(key, "assistant", text, row.created_at);
        continue;
      }

      if (content.type === "output" && data.type === "assistant") {
        const message =
          data.message && typeof data.message === "object"
            ? (data.message as Record<string, unknown>)
            : null;
        const blocks = Array.isArray(message?.content) ? message.content : [];
        const text = blocks
          .map((block) =>
            block &&
            typeof block === "object" &&
            (block as { type?: unknown }).type === "text" &&
            typeof (block as { text?: unknown }).text === "string"
              ? (block as { text: string }).text
              : "",
          )
          .join("\n");
        const key = typeof message?.id === "string" && message.id ? `claude:${message.id}` : null;
        pushOrUpdate(key, "assistant", text, row.created_at);
      }
    }
  }

  return ordered.slice(-MAX_IMPORTED_MESSAGES).map(({ role, text, createdAt }) => ({
    role,
    text,
    createdAt,
  }));
}

export class HapiMigrationService extends Context.Service<
  HapiMigrationService,
  {
    readonly migrateFromHapi: (
      hapiDbPath?: string,
    ) => Effect.Effect<HapiFullMigrationResult>;
  }
>()("foreman/HapiMigrationService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;

  const store = getNodeGraphStoreForStateDir(config.stateDir);

  const ensureProjectForPath = Effect.fn("foreman.hapiMigration.ensureProject")(function* (
    rawPath: string | null,
    cache: Map<string, ProjectId>,
    counters: { created: number; matched: number },
  ) {
    const candidate =
      rawPath && rawPath.trim() && existsSync(rawPath.trim()) ? rawPath.trim() : homedir();
    const cached = cache.get(candidate);
    if (cached) return cached;

    const existing = yield* projects
      .getByWorkspaceRoot(candidate)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(existing)) {
      cache.set(candidate, existing.value.id);
      counters.matched += 1;
      return existing.value.id;
    }

    const title = basename(candidate) || "Workspace";
    const projectId = ProjectId.make(randomUUID());
    const result = yield* projects
      .bootstrap({
        commandId: CommandId.make(`hapi-migrate-project:${projectId}`),
        projectId,
        title,
        workspaceRoot: candidate,
      })
      .pipe(
        Effect.catch(() =>
          projects
            .getByWorkspaceRoot(candidate)
            .pipe(
              Effect.map(
                Option.match({
                  onNone: () => null,
                  onSome: (project) => ({ project, created: false }),
                }),
              ),
              Effect.orElseSucceed(() => null),
            ),
        ),
      );
    if (result === null) return null;
    if (result.created) counters.created += 1;
    else counters.matched += 1;
    cache.set(candidate, result.project.id);
    return result.project.id;
  });

  const migrateFromHapi = Effect.fn("foreman.hapiMigration.run")(function* (
    hapiDbPath?: string,
  ): Effect.fn.Return<HapiFullMigrationResult> {
    const sourcePath = hapiDbPath ?? DEFAULT_HAPI_DB_PATH;
    if (!existsSync(sourcePath)) {
      return {
        graph: null,
        projectsCreated: 0,
        projectsMatched: 0,
        threadsImported: 0,
        threadsAlreadyPresent: 0,
        threadsSkipped: 0,
        hapiDbFound: false,
      };
    }

    const graphResult = yield* Effect.try(() => store.importFromHapiDb(sourcePath)).pipe(
      Effect.orElseSucceed(() => null),
    );

    const src = new DatabaseSync(sourcePath, { readOnly: true });
    let threadsImported = 0;
    let threadsAlreadyPresent = 0;
    let threadsSkipped = 0;
    const projectCounters = { created: 0, matched: 0 };
    const projectCache = new Map<string, ProjectId>();

    try {
      const cutoffMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const sessions = src
        .prepare(
          `SELECT s.id, s.created_at, s.updated_at, s.metadata, s.model, s.pinned, s.global_pinned, s.active
           FROM sessions s
           WHERE s.id IN (SELECT DISTINCT session_id FROM node_members)
              OR s.pinned = 1
              OR s.global_pinned = 1
              OR s.active = 1
              OR s.updated_at >= ?
           ORDER BY s.updated_at DESC`,
        )
        .all(cutoffMs) as Array<{
        id: string;
        created_at: number;
        updated_at: number;
        metadata: string | null;
        model: string | null;
        pinned: number | null;
        global_pinned: number | null;
        active: number | null;
      }>;

      for (const session of sessions) {
        const meta = safeJsonParse<Record<string, unknown>>(session.metadata, {});
        const flavor = typeof meta.flavor === "string" ? meta.flavor : "";
        const mapped = mapHapiFlavor(flavor, meta);
        if (!mapped) {
          threadsSkipped += 1;
          continue;
        }

        const threadId = ThreadId.make(session.id);
        const existingThread = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
        if (Option.isSome(existingThread) && existingThread.value.thread.deletedAt === null) {
          store.linkLegacyNode(session.id, threadId);
          threadsAlreadyPresent += 1;
          continue;
        }

        const rawPath = typeof meta.path === "string" ? meta.path : null;
        const projectId = yield* ensureProjectForPath(rawPath, projectCache, projectCounters);
        if (!projectId) {
          threadsSkipped += 1;
          continue;
        }

        const summaryObj =
          meta.summary && typeof meta.summary === "object"
            ? (meta.summary as Record<string, unknown>)
            : null;
        const title =
          (typeof meta.name === "string" && meta.name.trim()) ||
          (typeof summaryObj?.text === "string" && summaryObj.text.trim()) ||
          (rawPath ? basename(rawPath) : null) ||
          `Migrated ${flavor} session`;

        const model =
          (typeof session.model === "string" && session.model.trim()) ||
          (typeof meta.model === "string" && meta.model.trim()) ||
          mapped.defaultModel;

        const createdAt = DateTime.makeUnsafe(toIsoDate(session.created_at));
        const updatedAt = DateTime.makeUnsafe(toIsoDate(session.updated_at));
        const isPinned = Boolean(session.pinned) || Boolean(session.global_pinned);

        const providerThreadId = mapped.nativeId
          ? idAllocator.derive.providerThread({
              driver: mapped.driver,
              providerInstanceId: mapped.instanceId,
              nativeThreadId: mapped.nativeId,
            })
          : null;

        const appThread: OrchestrationV2AppThread = {
          createdBy: "system",
          creationSource: "server",
          id: threadId,
          projectId,
          title,
          providerInstanceId: mapped.instanceId,
          modelSelection: { instanceId: mapped.instanceId, model },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          linkedPullRequest: null,
          branchPullRequest: null,
          activeProviderThreadId: providerThreadId,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt,
          updatedAt,
          archivedAt: null,
          settledOverride: "settled",
          settledAt: updatedAt,
          unsettledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          pinnedAt: isPinned ? updatedAt : null,
          pinOrderKey: null,
          activeOrderKey: null,
          lastVisitedAt: null,
          deletedAt: null,
        };

        const providerThread: OrchestrationV2ProviderThread | null =
          mapped.nativeId && providerThreadId
            ? {
                id: providerThreadId,
                driver: mapped.driver,
                providerInstanceId: mapped.instanceId,
                providerSessionId: null,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: mapped.driver,
                  nativeId: mapped.nativeId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt,
                updatedAt,
              }
            : null;

        const importedMessages = extractHapiMessages(src, session.id);
        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make(`${IMPORT_PREFIX}:thread:${threadId}:created`),
            type: "thread.created",
            threadId,
            providerInstanceId: mapped.instanceId,
            occurredAt: createdAt,
            payload: appThread,
          },
          ...importedMessages.flatMap((message, index) =>
            ImportedHistory.importedMessageEvents({
              prefix: IMPORT_PREFIX,
              threadId,
              index,
              message,
            }),
          ),
          ...(providerThread
            ? [
                {
                  id: EventId.make(`${IMPORT_PREFIX}:provider-thread:${providerThread.id}`),
                  type: "provider-thread.updated" as const,
                  threadId,
                  driver: mapped.driver,
                  providerInstanceId: mapped.instanceId,
                  occurredAt: updatedAt,
                  payload: providerThread,
                },
              ]
            : []),
        ];

        const committed = yield* eventSink
          .write({
            ...(providerThread ? { unlessNativeThreadOwned: providerThread } : {}),
            events,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("foreman.hapiMigration.threadWriteFailed", {
                sessionId: session.id,
                flavor,
                cause,
              }).pipe(Effect.as(null)),
            ),
          );

        if (committed === null || committed.length === 0) {
          threadsSkipped += 1;
          continue;
        }

        if (mapped.nativeId) {
          const cwd =
            rawPath && existsSync(rawPath) ? rawPath : homedir();
          yield* runtimes
            .upsert(
              {
                threadId,
                providerName: mapped.driver,
                providerInstanceId: mapped.instanceId,
                adapterKey: mapped.driver,
                runtimeMode: "full-access",
                status: "stopped",
                lastSeenAt: toIsoDate(session.updated_at),
                resumeCursor:
                  mapped.driver === "claudeAgent"
                    ? { threadId, resume: mapped.nativeId }
                    : { threadId: mapped.nativeId },
                runtimePayload: { cwd },
              },
              { onConflict: "ignore" },
            )
            .pipe(Effect.ignore);
        }

        store.linkLegacyNode(session.id, threadId);
        threadsImported += 1;
      }

      store.setMeta("hapi_full_migrated_at", String(Date.now()));
    } finally {
      src.close();
    }

    const summary: HapiFullMigrationResult = {
      graph: graphResult,
      projectsCreated: projectCounters.created,
      projectsMatched: projectCounters.matched,
      threadsImported,
      threadsAlreadyPresent,
      threadsSkipped,
      hapiDbFound: true,
    };
    yield* Effect.logInfo("foreman.hapiMigration.completed", summary);
    return summary;
  });

  // Auto-migrate once at startup if ~/.hapi/hapi.db exists and hasn't been full-migrated yet.
  yield* Effect.gen(function* () {
    yield* Effect.sleep("2 seconds");
    if (!store.getMeta("hapi_full_migrated_at") && existsSync(DEFAULT_HAPI_DB_PATH)) {
      yield* migrateFromHapi(DEFAULT_HAPI_DB_PATH).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("foreman.hapiMigration.autoRunFailed", { cause }),
        ),
      );
    }
  }).pipe(Effect.forkScoped);

  // Background Scheduled Send Dispatcher (honors Node Graph Freeze!)
  const dispatchDueScheduledSends = Effect.gen(function* () {
    const due = store.claimDueScheduledSends(Date.now());
    for (const item of due) {
      const frozen = store.getFrozen(item.threadId);
      if (frozen !== null) {
        store.markScheduledSend(
          item.id,
          "blocked_frozen",
          `Blocked: thread is frozen${frozen.reason ? ` (${frozen.reason})` : ""}.`,
        );
        continue;
      }
      const threadId = ThreadId.make(item.threadId);
      const record = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
      if (Option.isNone(record) || record.value.thread.deletedAt !== null) {
        store.markScheduledSend(item.id, "failed", "Target thread not found.");
        continue;
      }
      const sendResult = yield* threadManagement
        .sendToThread({
          projectId: record.value.thread.projectId,
          commandId: CommandId.make(`foreman-scheduled:${item.id}`),
          threadId,
          messageId: MessageId.make(`foreman-scheduled:${item.id}`),
          text: item.text,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.as({ ok: true as const }),
          Effect.catch((cause) =>
            Effect.succeed({
              ok: false as const,
              error: cause instanceof Error ? cause.message : String(cause),
            }),
          ),
        );
      if (sendResult.ok) {
        store.markScheduledSend(item.id, "sent", null);
      } else {
        store.markScheduledSend(item.id, "failed", sendResult.error);
      }
    }
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("foreman.scheduledSends.tickFailed", { cause }),
    ),
  );

  const dispatchHardwareYields = dispatchPriorityYields({
    store,
    orchestrator,
    threadManagement,
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("foreman.hardwareYield.tickFailed", { cause }),
    ),
  );

  // Have reservations ready before anyone opens Systems.
  warmResources();
  yield* Effect.forever(
    Effect.sleep("5 seconds").pipe(
      Effect.andThen(dispatchDueScheduledSends),
      Effect.andThen(dispatchHardwareYields),
    ),
    {
      disableYield: true,
    },
  ).pipe(Effect.forkScoped);

  // Daily full prune of off-graph sessions inactive for >= 7 days (T3 Code + native provider chats).
  // Set foreman_meta['auto-prune-off-graph-days'] = '0' to disable, or another integer >= 1 to override.
  const runDailyOffGraphPrune = Effect.gen(function* () {
    const rawSetting = store.getMeta(AUTO_PRUNE_OFF_GRAPH_DAYS_KEY);
    if (rawSetting === "0") return;
    const parsedDays = rawSetting ? Number(rawSetting) : DEFAULT_OFF_GRAPH_INACTIVE_DAYS;
    const minInactiveDays =
      Number.isFinite(parsedDays) && parsedDays >= 1
        ? Math.floor(parsedDays)
        : DEFAULT_OFF_GRAPH_INACTIVE_DAYS;
    const preview = previewPruneInactiveOffGraph(config.stateDir, store, { minInactiveDays });
    if (preview.candidates.length === 0) return;
    const result = yield* pruneSettledThreads({
      stateDir: config.stateDir,
      store,
      orchestrator,
      threadIds: preview.candidates.map((c) => c.threadId),
      deleteProviderHistory: true,
    });
    store.setMeta(
      AUTO_PRUNE_OFF_GRAPH_LAST_KEY,
      JSON.stringify({
        at: new Date().toISOString(),
        minInactiveDays,
        deleted: result.deletedThreads.length,
        skipped: result.skippedThreads.length,
        providerFilesDeleted: result.providerFilesDeleted,
        providerDbRowsDeleted: result.providerDbRowsDeleted,
        attachmentFilesDeleted: result.attachmentFilesDeleted,
      }),
    );
    yield* Effect.logInfo("foreman.autoPruneOffGraph.completed", {
      minInactiveDays,
      deleted: result.deletedThreads.length,
      providerFilesDeleted: result.providerFilesDeleted,
      providerDbRowsDeleted: result.providerDbRowsDeleted,
      attachmentFilesDeleted: result.attachmentFilesDeleted,
      errors: result.errors.length,
    });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("foreman.autoPruneOffGraph.failed", { cause }),
    ),
  );

  yield* Effect.gen(function* () {
    yield* Effect.sleep("5 minutes");
    yield* runDailyOffGraphPrune;
    yield* Effect.forever(Effect.sleep("24 hours").pipe(Effect.andThen(runDailyOffGraphPrune)), {
      disableYield: true,
    });
  }).pipe(Effect.forkScoped);

  return HapiMigrationService.of({ migrateFromHapi });
});

export const layer = Layer.effect(HapiMigrationService, make);
