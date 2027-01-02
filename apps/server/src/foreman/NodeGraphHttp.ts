import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthEnvironmentMaintainScope,
  CommandId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import type { NodeAnnotation, NodeJunction, NodeVisualState } from "@t3tools/shared/nodeFrames";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { devices, isHardwarePolicy } from "./HardwarePolicy.ts";
import {
  currentHolder,
  monitorSystems,
  personalHold,
  resourceStatus,
  sessionBriefs,
} from "./SessionBrief.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import {
  getPrimaryGoals,
  goalAction,
  GoalActionInput,
  readScheduleChecks,
  type Goals,
} from "./GoalService.ts";
import { coverageOf } from "./GoalPlatforms.ts";
import { latestProofs } from "./GoalProof.ts";
import { goalRules } from "./GoalLive.ts";
import { getPrimaryPush } from "./PushNotifications.ts";
import * as HapiMigrationService from "./HapiMigrationService.ts";
import {
  getNodeGraphStoreForStateDir,
  isNodeEdgeReportMode,
  type T3NodeGraphStore,
  type NodeEdgeReportMode,
  type NodeGraphAssignment,
} from "./NodeGraphStore.ts";
import { CLEANUP_APPROVED_KEY, CLEANUP_LAST_KEY, previewCleanup } from "./SessionCleanup.ts";
import {
  archiveOffGraphThreads,
  AUTO_PRUNE_OFF_GRAPH_DAYS_KEY,
  AUTO_PRUNE_OFF_GRAPH_LAST_KEY,
  DEFAULT_OFF_GRAPH_INACTIVE_DAYS,
  listArchivedThreadIds,
  previewArchiveOffGraph,
  previewPruneInactiveOffGraph,
  previewPruneSettled,
  pruneSettledThreads,
  type OffGraphArchiveScope,
  type PruneScope,
} from "./SessionPruneService.ts";

class BriefReadError extends Schema.TaggedError<BriefReadError>()("BriefReadError", {
  message: Schema.String,
}) {}

const requireAuthenticatedSession = Effect.fn("foreman.nodeGraph.auth")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  return yield* serverAuth.authenticateHttpRequest(request);
});

const readJsonBody = Effect.fn("foreman.nodeGraph.body")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const raw = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
});

/** The graph a page showed when its edit began. */
const isVisualState = (value: unknown): value is NodeVisualState => {
  const graph = value as Partial<NodeVisualState> | null | undefined;
  return (
    typeof graph?.positions === "object" &&
    graph.positions !== null &&
    Array.isArray(graph.annotations) &&
    Array.isArray(graph.junctions)
  );
};

const encodeHardware = (value: unknown) => JSON.stringify(value);

function jsonOk(payload: unknown, status = 200) {
  return HttpServerResponse.jsonUnsafe(payload, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function handleError(error: unknown) {
  const tag =
    error && typeof error === "object" && "_tag" in error
      ? String((error as { _tag?: unknown })._tag)
      : "";
  if (tag.includes("Credential") || tag.includes("Auth")) {
    return Effect.succeed(jsonOk({ error: "Unauthorized" }, 401));
  }
  const message = error instanceof Error ? error.message : String(error);
  return Effect.succeed(jsonOk({ error: message }, 400));
}

const handleRoute = Effect.fn("foreman.nodeGraph.route")(function* <A>(
  run: (store: T3NodeGraphStore, body: Record<string, unknown>, url: URL) => A,
) {
  yield* requireAuthenticatedSession();
  const config = yield* ServerConfig;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.url, "http://127.0.0.1");
  const body = request.method === "GET" ? {} : yield* readJsonBody();
  const store = getNodeGraphStoreForStateDir(config.stateDir);
  const result = run(store, body, url);
  return jsonOk(result);
}, Effect.catch(handleError));

const runningGoals = Effect.suspend(() => {
  const goals = getPrimaryGoals();
  return goals
    ? Effect.succeed(goals)
    : Effect.fail(new BriefReadError({ message: "The goal board is not running." }));
});
const goalBoard = (goals: Goals, graph: T3NodeGraphStore) => {
  const rawOffGraphDays = graph.getMeta(AUTO_PRUNE_OFF_GRAPH_DAYS_KEY);
  const offGraphEnabled = rawOffGraphDays !== "0";
  const parsedOffGraphDays = rawOffGraphDays
    ? Number(rawOffGraphDays)
    : DEFAULT_OFF_GRAPH_INACTIVE_DAYS;
  const offGraphMinInactiveDays =
    Number.isFinite(parsedOffGraphDays) && parsedOffGraphDays >= 1
      ? Math.floor(parsedOffGraphDays)
      : DEFAULT_OFF_GRAPH_INACTIVE_DAYS;
  let offGraphLast: unknown = null;
  try {
    offGraphLast = JSON.parse(graph.getMeta(AUTO_PRUNE_OFF_GRAPH_LAST_KEY) ?? "null") as unknown;
  } catch {
    offGraphLast = null;
  }
  return {
    queueOrder: goals.engine.queueOrder(),
    goals: goals.store.listGoals({ finished: 30 }).map((goal) => ({
      ...goal,
      proofs: latestProofs(goal),
      coverage: coverageOf(goal),
      tasks: goal.tasks.map(({ progress, ...task }) => ({
        ...task,
        standing: goalRules.standing({ judge: task.judge, progress }),
      })),
    })),
    managerId: goals.store.getMeta("manager"),
    cleanup: {
      approved: goals.store.getMeta(CLEANUP_APPROVED_KEY) !== null,
      running: goals.cleaning(),
      last: JSON.parse(goals.store.getMeta(CLEANUP_LAST_KEY) ?? "null") as unknown,
      offGraph: {
        enabled: offGraphEnabled,
        minInactiveDays: offGraphMinInactiveDays,
        last: offGraphLast,
      },
    },
    scheduleChecks: readScheduleChecks(goals.store),
  };
};
const requireOwner = Effect.fn("foreman.goals.owner")(function* () {
  const session = yield* requireAuthenticatedSession();
  if (!session.scopes.includes(AuthOrchestrationOperateScope))
    return yield* new BriefReadError({ message: "Owner access required." });
});

const runningPush = Effect.suspend(() => {
  const push = getPrimaryPush();
  return push
    ? Effect.succeed(push)
    : Effect.fail(new BriefReadError({ message: "Notifications are not available." }));
});

/** Notifications for the owner's own browsers, one at a time. */
export const layerPushRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/api/foreman/push",
    Effect.gen(function* () {
      yield* requireOwner();
      return jsonOk({ publicKey: (yield* runningPush).publicKey });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/push",
    Effect.gen(function* () {
      yield* requireOwner();
      const push = yield* runningPush;
      const { action, endpoint, subscription } = yield* readJsonBody();
      if (action === "subscribe")
        return push.subscribe(subscription)
          ? jsonOk({ on: true })
          : jsonOk({ error: "This browser's notification service is not supported." }, 400);
      if (typeof endpoint !== "string") return jsonOk({ error: "Expected a browser." }, 400);
      if (action === "unsubscribe") push.unsubscribe(endpoint);
      else if (action !== "status") return jsonOk({ error: "Unknown action." }, 400);
      return jsonOk({ on: push.has(endpoint) });
    }).pipe(Effect.catch(handleError)),
  ),
);

export const layerT3NodeGraphRoutes = Layer.mergeAll(
  layerPushRoutes,
  HttpRouter.add(
    "GET",
    "/api/foreman/goals",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationReadScope))
        return jsonOk({ error: "Read access required" }, 403);
      const config = yield* ServerConfig;
      const graph = getNodeGraphStoreForStateDir(config.stateDir);
      return jsonOk(goalBoard(yield* runningGoals, graph));
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/goals",
    Effect.gen(function* () {
      yield* requireOwner();
      const goals = yield* runningGoals;
      const config = yield* ServerConfig;
      const graph = getNodeGraphStoreForStateDir(config.stateDir);
      const input = yield* Schema.decodeUnknownEffect(GoalActionInput)(yield* readJsonBody());
      yield* goalAction(goals, input, { kind: "owner" });
      return jsonOk(goalBoard(goals, graph));
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "GET",
    "/api/foreman/cleanup",
    Effect.gen(function* () {
      yield* requireOwner();
      const config = yield* ServerConfig;
      const graph = getNodeGraphStoreForStateDir(config.stateDir);
      const now = yield* Clock.currentTimeMillis;
      return jsonOk({
        candidates: previewCleanup(config.stateDir, graph, now).map(
          ({ native: _native, ...candidate }) => candidate,
        ),
      });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/cleanup",
    Effect.gen(function* () {
      yield* requireOwner();
      const goals = yield* runningGoals;
      const config = yield* ServerConfig;
      const graph = getNodeGraphStoreForStateDir(config.stateDir);
      const body = yield* readJsonBody();
      if (!Array.isArray(body.ids)) return jsonOk({ error: "Expected the reviewed list." }, 400);
      const ids = body.ids.filter((id): id is string => typeof id === "string");
      yield* goals.startCleanup(ids);
      return jsonOk(goalBoard(goals, graph));
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "GET",
    "/api/foreman/systems",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationReadScope))
        return jsonOk({ error: "Read access required" }, 403);
      return jsonOk({
        ...monitorSystems(),
        canManage:
          session.scopes.includes(AuthEnvironmentMaintainScope) &&
          session.scopes.includes(AuthOrchestrationOperateScope),
      });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/resources/control",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (
        !session.scopes.includes(AuthEnvironmentMaintainScope) ||
        !session.scopes.includes(AuthOrchestrationOperateScope)
      )
        return jsonOk({ error: "Owner access required." }, 403);
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!request.headers["content-type"]?.startsWith("application/json"))
        return jsonOk({ error: "Expected JSON" }, 400);
      const body = yield* readJsonBody();
      const device = devices.find((id) => id === body.device);
      if (!device) return jsonOk({ error: "Unknown device." }, 400);
      const action = body.action;
      if (action === "reserve" || action === "release") {
        yield* Effect.tryPromise({
          try: () => personalHold(device, action),
          catch: () =>
            new BriefReadError({
              message: "Could not change the reservation. Check the device and refresh.",
            }),
        });
        return jsonOk({ ok: true });
      }
      if (action !== "stop" || typeof body.lease !== "string")
        return jsonOk({ error: "Expected a current job." }, 400);
      const holder = yield* Effect.tryPromise({
        try: () => currentHolder(device),
        catch: () => new BriefReadError({ message: "Unable to verify this job." }),
      });
      if (!holder || holder.lease !== body.lease)
        return jsonOk({ error: "The job has changed. Refresh and try again." }, 409);
      const config = yield* ServerConfig;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const orchestrator = yield* OrchestratorV2;
      const management = yield* ThreadManagementService;
      const key = "hardware-stop:" + device + ":" + holder.lease;
      const previous = store.getMeta(key);
      if (previous) return jsonOk({ delivery: previous });
      const ids = [holder.contact, holder.root].filter((id) => id && id !== "unscoped");
      // If a detached command has no Manager contact, the owner selects its session.
      if (typeof body.recipient === "string" && body.recipient.length < 1024 && body.recipient)
        ids.push(body.recipient);
      for (const id of new Set(ids)) {
        const threadId = ThreadId.make(id);
        const row = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
        if (row._tag === "None" || row.value.thread.archivedAt || row.value.thread.deletedAt)
          continue;
        if (store.getFrozen(id))
          return jsonOk({ error: "Session frozen. Unfreeze it before sending." }, 409);
        const result = yield* management
          .sendToThread({
            projectId: row.value.thread.projectId,
            threadId,
            commandId: CommandId.make(key),
            messageId: MessageId.make(key),
            text:
              "I requested a stop on " +
              device +
              " from Manager (reservation " +
              holder.lease +
              "). Please stop this job at the earliest safe point, preserve results and release the lock. Do not start another job there while it is reserved for me. Confirm when released. If this reservation already ended, leave subsequent jobs alone.",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError(
              () =>
                new BriefReadError({
                  message: "Could not send the stop request. Check the session.",
                }),
            ),
          );
        store.setMeta(key, result.delivery);
        return jsonOk({ delivery: result.delivery });
      }
      return jsonOk({ error: "No linked session. Choose the session holding this device." }, 409);
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/briefs",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationReadScope))
        return jsonOk({ error: "Read access required" }, 403);
      const config = yield* ServerConfig;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const body = yield* readJsonBody();
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((v): v is string => typeof v === "string" && v.length < 1024)
        : [];
      if (ids.length > 100) return jsonOk({ error: "Too many sessions" }, 400);
      const rows = yield* Effect.try({
        try: () => sessionBriefs(config.stateDir, store, ids),
        catch: () => new BriefReadError({ message: "Could not load session briefs" }),
      });
      return jsonOk({ rows });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "GET",
    "/api/foreman/resources",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationReadScope))
        return jsonOk({ error: "Read access required" }, 403);
      const config = yield* ServerConfig;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const status = yield* Effect.promise(resourceStatus);
      return jsonOk({
        ...status,
        devices:
          status.devices?.map((d) => ({
            ...d,
            stopDelivery: d.holder?.lease
              ? store.getMeta("hardware-stop:" + d.id + ":" + d.holder.lease)
              : null,
          })) ?? null,
      });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/brief",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return jsonOk({ error: "Write access required" }, 403);
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!request.headers["content-type"]?.startsWith("application/json"))
        return jsonOk({ error: "Expected JSON" }, 400);
      const config = yield* ServerConfig;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const { id, objective, mode, home, hardware } = yield* readJsonBody();
      if (typeof id !== "string" || !id || id.length > 1024)
        return jsonOk({ error: "Missing session" }, 400);
      const [row] = yield* Effect.try({
        try: () => sessionBriefs(config.stateDir, store, [id]),
        catch: () => new BriefReadError({ message: "Could not load session" }),
      });
      if (!row) return jsonOk({ error: "Session unavailable" }, 404);
      if (
        hardware !== undefined &&
        (!isHardwarePolicy(hardware) || (mode ?? row.mode) !== "personal" || row.mode === "bare")
      )
        return jsonOk({ error: "Choose valid devices, in Personal mode." }, 400);
      if (mode !== undefined) {
        if (row.started || row.mode === "bare" || (mode !== "lean" && mode !== "personal"))
          return jsonOk({ error: "Choose context before the first message." }, 409);
        store.setMeta("context:" + id, mode);
      }
      if (hardware !== undefined) store.setMeta("gpu-policy:" + id, encodeHardware(hardware));
      if (typeof objective === "string")
        store.setMeta("objective:" + id, objective.trim().slice(0, 200));
      if (typeof home === "string" && ["", ...devices].includes(home))
        store.setMeta("home:" + id, home);
      return jsonOk({ ok: true });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "GET",
    "/api/foreman/node-graph",
    handleRoute((store, _body, url) => store.getSnapshot(url.searchParams.get("workspaceId"))),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/nodes",
    handleRoute((store, body) =>
      store.addNode(String(body.nodeId ?? ""), {
        workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : null,
        x: typeof body.x === "number" ? body.x : null,
        y: typeof body.y === "number" ? body.y : null,
        // The owner asks for it here, so a session listed on another card gets its own.
        card: true,
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/nodes/fold",
    handleRoute((store, body) =>
      store.foldNode(
        String(body.nodeId ?? ""),
        String(body.lead ?? ""),
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/nodes/remove",
    handleRoute((store, body) =>
      store.removeNodes(
        Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [],
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/layout",
    handleRoute((store, body) =>
      store.setLayout(
        (body.positions as Record<string, { x: number; y: number }>) ?? {},
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/visual",
    handleRoute((store, body) =>
      store.applyVisualEdit(
        {
          ...(body.positions && typeof body.positions === "object"
            ? { positions: body.positions as Record<string, { x: number; y: number }> }
            : {}),
          ...(Array.isArray(body.annotations)
            ? { annotations: body.annotations as readonly NodeAnnotation[] }
            : {}),
          ...(Array.isArray(body.junctions)
            ? { junctions: body.junctions as readonly NodeJunction[] }
            : {}),
          ...(isVisualState(body.base) ? { base: body.base } : {}),
        },
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/auto-layout",
    handleRoute((store, body) =>
      store.autoLayout(typeof body.workspaceId === "string" ? body.workspaceId : null),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/edges",
    handleRoute((store, body) =>
      store.connectEdge(String(body.owner ?? ""), String(body.child ?? ""), {
        workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : null,
        via: typeof body.via === "string" ? body.via : null,
        createdBy: typeof body.createdBy === "string" ? body.createdBy : "user",
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/edges/remove",
    handleRoute((store, body) =>
      store.disconnectEdge(
        String(body.child ?? ""),
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/edges/report-mode",
    handleRoute((store, body) => {
      const mode: NodeEdgeReportMode = isNodeEdgeReportMode(body.reportMode)
        ? body.reportMode
        : "on_assignment";
      return store.setEdgeReportMode(
        String(body.child ?? ""),
        mode,
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      );
    }),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/assignments/cancel",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return jsonOk({ error: "Write access required" }, 403);
      const config = yield* ServerConfig;
      const orchestrator = yield* OrchestratorV2;
      const body = yield* readJsonBody();
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : null;
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Assignment cancelled from Node Graph";
      const cancelled: Array<NodeGraphAssignment> = [];
      if (typeof body.assignmentId === "string" && body.assignmentId.trim()) {
        const item = store.cancelAssignment(body.assignmentId.trim(), reason);
        if (item) cancelled.push(item);
      } else if (typeof body.batchId === "string" && body.batchId.trim()) {
        cancelled.push(...store.cancelBatch(body.batchId.trim(), reason));
      } else if (typeof body.childId === "string" && body.childId.trim()) {
        cancelled.push(
          ...store.cancelActiveAssignmentsForChild(body.childId.trim(), reason, workspaceId),
        );
      } else {
        return jsonOk({ error: "Provide assignmentId, batchId, or childId." }, 400);
      }
      if (body.interrupt !== false) {
        const stamp = yield* Clock.currentTimeMillis;
        for (const item of cancelled) {
          const threadId = ThreadId.make(item.childId);
          const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
          if (existing._tag === "Some" && existing.value.thread.deletedAt === null) {
            yield* orchestrator
              .dispatch({
                type: "thread.stop",
                commandId: CommandId.make(`foreman-assignment-cancel:${item.id}:${stamp}`),
                threadId,
                reason,
                stopDelegatedTasks: false,
              })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("foreman.nodeGraph.cancelAssignmentStopFailed", {
                    assignmentId: item.id,
                    childId: item.childId,
                    cause,
                  }),
                ),
              );
          }
        }
      }
      return jsonOk(store.getSnapshot(workspaceId));
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/junctions",
    handleRoute((store, body) =>
      store.upsertJunction(
        body.junction as NodeJunction,
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/junctions/delete",
    handleRoute((store, body) =>
      store.deleteJunction(
        String(body.id ?? ""),
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/annotations",
    handleRoute((store, body) =>
      store.upsertAnnotation(
        body.annotation as NodeAnnotation,
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/annotations/delete",
    handleRoute((store, body) =>
      store.deleteAnnotation(
        String(body.id ?? ""),
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces",
    handleRoute((store, body) =>
      store.createWorkspace(
        String(body.name ?? ""),
        typeof body.cloneFromWorkspaceId === "string" ? body.cloneFromWorkspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces/activate",
    handleRoute((store, body) => store.activateWorkspace(String(body.id ?? ""))),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces/rename",
    handleRoute((store, body) =>
      store.renameWorkspace(String(body.id ?? ""), String(body.name ?? "")),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces/delete",
    handleRoute((store, body) => store.deleteWorkspace(String(body.id ?? ""))),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/freeze",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return jsonOk({ error: "Write access required" }, 403);
      const config = yield* ServerConfig;
      const orchestrator = yield* OrchestratorV2;
      const body = yield* readJsonBody();
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const nodeId = String(body.nodeId ?? "");
      const frozen = Boolean(body.frozen);
      const reason = typeof body.reason === "string" ? body.reason : null;
      const snapshot = store.setFrozen(nodeId, frozen, reason);
      if (frozen && nodeId) {
        const threadId = ThreadId.make(nodeId);
        const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
        if (existing._tag === "Some" && existing.value.thread.deletedAt === null) {
          const stamp = yield* Clock.currentTimeMillis;
          yield* orchestrator
            .dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`foreman-freeze-stop:${nodeId}:${stamp}`),
              threadId,
              reason: reason ?? "Frozen",
              stopDelegatedTasks: true,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("foreman.nodeGraph.freezeStopFailed", { nodeId, cause }),
              ),
            );
        }
      }
      return jsonOk(snapshot);
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/stop",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return jsonOk({ error: "Write access required" }, 403);
      const orchestrator = yield* OrchestratorV2;
      const body = yield* readJsonBody();
      const rawIds = Array.isArray(body.nodeIds)
        ? body.nodeIds.filter((v): v is string => typeof v === "string" && v.length > 0)
        : typeof body.nodeId === "string" && body.nodeId.length > 0
          ? [body.nodeId]
          : [];
      const reason = typeof body.reason === "string" ? body.reason : "Stopped from Node Graph";
      const stoppedIds: string[] = [];
      const skippedIds: string[] = [];
      const stamp = yield* Clock.currentTimeMillis;
      for (const nodeId of new Set(rawIds)) {
        const threadId = ThreadId.make(nodeId);
        const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
        if (existing._tag === "None" || existing.value.thread.deletedAt !== null) {
          skippedIds.push(nodeId);
          continue;
        }
        const ok = yield* orchestrator
          .dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`foreman-graph-stop:${nodeId}:${stamp}`),
            threadId,
            reason,
            stopDelegatedTasks: true,
          })
          .pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning("foreman.nodeGraph.stopFailed", { nodeId, cause }).pipe(
                Effect.as(false),
              ),
            ),
          );
        if (ok) stoppedIds.push(nodeId);
        else skippedIds.push(nodeId);
      }
      return jsonOk({ stoppedIds, skippedIds });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/link",
    handleRoute((store, body) =>
      store.linkLegacyNode(String(body.nodeId ?? ""), String(body.threadId ?? "")),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/import-hapi",
    Effect.gen(function* () {
      yield* requireAuthenticatedSession();
      const config = yield* ServerConfig;
      const body = yield* readJsonBody();
      const migrator = yield* HapiMigrationService.HapiMigrationService;
      const hapiDbPath = typeof body.hapiDbPath === "string" ? body.hapiDbPath : undefined;
      const migration = yield* migrator.migrateFromHapi(hapiDbPath);
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      return jsonOk({ result: migration.graph, migration, snapshot: store.getSnapshot() });
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/migrate-hapi",
    Effect.gen(function* () {
      yield* requireAuthenticatedSession();
      const config = yield* ServerConfig;
      const body = yield* readJsonBody();
      const migrator = yield* HapiMigrationService.HapiMigrationService;
      const hapiDbPath = typeof body.hapiDbPath === "string" ? body.hapiDbPath : undefined;
      const migration = yield* migrator.migrateFromHapi(hapiDbPath);
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      return jsonOk({ migration, snapshot: store.getSnapshot() });
    }).pipe(Effect.catch(handleError)),
  ),
  // Scratchlist endpoints
  HttpRouter.add(
    "GET",
    "/api/foreman/scratchlist",
    handleRoute((store, _body, url) => ({
      items: store.listScratchlist(url.searchParams.get("threadId") ?? ""),
    })),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/scratchlist",
    handleRoute((store, body) => ({
      item: store.upsertScratchItem(
        String(body.threadId ?? ""),
        String(body.text ?? ""),
        typeof body.id === "string" ? body.id : null,
      ),
    })),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/scratchlist/delete",
    handleRoute((store, body) => store.deleteScratchItem(String(body.id ?? ""))),
  ),
  // Scheduled Sends endpoints
  HttpRouter.add(
    "GET",
    "/api/foreman/scheduled-sends",
    handleRoute((store, _body, url) => ({
      items: store.listScheduledSends(url.searchParams.get("threadId")),
    })),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/scheduled-sends",
    handleRoute((store, body) => ({
      item: store.createScheduledSend(
        String(body.threadId ?? ""),
        String(body.text ?? ""),
        Number(body.scheduledAt ?? 0),
      ),
    })),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/scheduled-sends/cancel",
    handleRoute((store, body) => store.cancelScheduledSend(String(body.id ?? ""))),
  ),
  // Bulk archive active top-level sessions that are not on the Node Graph
  HttpRouter.add(
    "GET",
    "/api/foreman/archive-off-graph/preview",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationReadScope))
        return jsonOk({ error: "Read access required" }, 403);
      const config = yield* ServerConfig;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, "http://127.0.0.1");
      const scope: OffGraphArchiveScope =
        url.searchParams.get("scope") === "off_graph_active" ? "off_graph_active" : "off_graph_all";
      const workspaceId = url.searchParams.get("workspaceId");
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      return jsonOk(previewArchiveOffGraph(config.stateDir, store, { scope, workspaceId }));
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/archive-off-graph",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return jsonOk({ error: "Write access required" }, 403);
      const config = yield* ServerConfig;
      const orchestrator = yield* OrchestratorV2;
      const body = yield* readJsonBody();
      const threadIds = Array.isArray(body.threadIds)
        ? body.threadIds.filter((id): id is string => typeof id === "string")
        : [];
      const result = yield* archiveOffGraphThreads({
        stateDir: config.stateDir,
        orchestrator,
        threadIds,
      });
      return jsonOk(result);
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/archived/clear",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return jsonOk({ error: "Write access required" }, 403);
      const config = yield* ServerConfig;
      const orchestrator = yield* OrchestratorV2;
      const body = yield* readJsonBody();
      const deleteProviderHistory = body.deleteProviderHistory === true;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const threadIds = listArchivedThreadIds(config.stateDir);
      const result = yield* pruneSettledThreads({
        stateDir: config.stateDir,
        store,
        orchestrator,
        threadIds,
        deleteProviderHistory,
      });
      return jsonOk({ ...result, snapshot: store.getSnapshot() });
    }).pipe(Effect.catch(handleError)),
  ),
  // Full prune of off-graph sessions inactive for >= N days (default 7)
  HttpRouter.add(
    "GET",
    "/api/foreman/prune-inactive-off-graph/preview",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationReadScope))
        return jsonOk({ error: "Read access required" }, 403);
      const config = yield* ServerConfig;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, "http://127.0.0.1");
      const rawDays = Number(url.searchParams.get("days") ?? DEFAULT_OFF_GRAPH_INACTIVE_DAYS);
      const minInactiveDays =
        Number.isFinite(rawDays) && rawDays >= 1
          ? Math.floor(rawDays)
          : DEFAULT_OFF_GRAPH_INACTIVE_DAYS;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      return jsonOk(previewPruneInactiveOffGraph(config.stateDir, store, { minInactiveDays }));
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/prune-inactive-off-graph",
    Effect.gen(function* () {
      const session = yield* requireAuthenticatedSession();
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return jsonOk({ error: "Write access required" }, 403);
      const config = yield* ServerConfig;
      const orchestrator = yield* OrchestratorV2;
      const body = yield* readJsonBody();
      const rawDays = Number(body.days ?? DEFAULT_OFF_GRAPH_INACTIVE_DAYS);
      const minInactiveDays =
        Number.isFinite(rawDays) && rawDays >= 1
          ? Math.floor(rawDays)
          : DEFAULT_OFF_GRAPH_INACTIVE_DAYS;
      const deleteProviderHistory = body.deleteProviderHistory !== false;
      const dryRun = body.dryRun === true;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const preview = previewPruneInactiveOffGraph(config.stateDir, store, { minInactiveDays });
      if (dryRun) return jsonOk({ dryRun: true, preview });
      const result = yield* pruneSettledThreads({
        stateDir: config.stateDir,
        store,
        orchestrator,
        threadIds: preview.candidates.map((c) => c.threadId),
        deleteProviderHistory,
      });
      return jsonOk({
        dryRun: false,
        minInactiveDays: preview.minInactiveDays,
        cutoffAt: preview.cutoffAt,
        ...result,
        snapshot: store.getSnapshot(),
      });
    }).pipe(Effect.catch(handleError)),
  ),
  // Settled session pruning (T3 Code + native provider chat cleanup)
  HttpRouter.add(
    "GET",
    "/api/foreman/prune-settled/preview",
    Effect.gen(function* () {
      yield* requireAuthenticatedSession();
      const config = yield* ServerConfig;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, "http://127.0.0.1");
      const rawScope = url.searchParams.get("scope");
      const scope: PruneScope =
        rawScope === "off_graph_active" || rawScope === "on_graph" ? rawScope : "off_graph_all";
      const workspaceId = url.searchParams.get("workspaceId");
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      return jsonOk(previewPruneSettled(config.stateDir, store, { scope, workspaceId }));
    }).pipe(Effect.catch(handleError)),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/prune-settled",
    Effect.gen(function* () {
      yield* requireAuthenticatedSession();
      const config = yield* ServerConfig;
      const orchestrator = yield* OrchestratorV2;
      const body = yield* readJsonBody();
      const threadIds = Array.isArray(body.threadIds)
        ? body.threadIds.filter((id): id is string => typeof id === "string")
        : [];
      const deleteProviderHistory = body.deleteProviderHistory !== false;
      const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : null;
      const store = getNodeGraphStoreForStateDir(config.stateDir);
      const result = yield* pruneSettledThreads({
        stateDir: config.stateDir,
        store,
        orchestrator,
        threadIds,
        deleteProviderHistory,
      });
      return jsonOk({ ...result, snapshot: store.getSnapshot(workspaceId) });
    }).pipe(Effect.catch(handleError)),
  ),
);
