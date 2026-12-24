import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { getPrimaryGoalStore } from "./GoalStore.ts";
import {
  getNodeGraphStoreForStateDir,
  type NodeGraphAssignment,
  type NodeGraphAssignmentStatus,
  type T3NodeGraphStore,
} from "./NodeGraphStore.ts";

const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/** An edge that reports every turn. Goal work reports to its board instead, which wakes no one. */
function alwaysEdge(store: T3NodeGraphStore, childId: string) {
  const edge = store.getEdgeForChild(childId);
  if (!edge || edge.reportMode !== "always") return null;
  return getPrimaryGoalStore()?.taskForThread(childId) ? null : edge;
}

const GRAPH_REPORT_INLINE_BYTES = 12_000;
const GRAPH_SINGLE_EXCERPT_CHARS = 2_400;

export function terminalAssignmentStatusFromRun(
  status: OrchestrationV2Run["status"],
): Exclude<NodeGraphAssignmentStatus, "active" | "blocked_frozen"> | null {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    default:
      return null;
  }
}

function compactText(raw: string | null | undefined, maxChars: number): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export interface NodeGraphReportEntry {
  readonly assignment: NodeGraphAssignment;
  readonly childTitle: string;
  readonly milestone?: string | undefined;
}

export function formatNodeGraphReport(input: {
  readonly batchId: string;
  readonly entries: ReadonlyArray<NodeGraphReportEntry>;
  readonly escalatedFailure?: boolean;
  readonly pendingSiblingCount?: number;
}): string {
  const header = input.escalatedFailure
    ? `[Node Graph Assignment Failed — batch ${input.batchId}${
        input.pendingSiblingCount && input.pendingSiblingCount > 0
          ? `, ${input.pendingSiblingCount} sibling(s) still running`
          : ""
      }]`
    : input.entries.length > 1
      ? `[Node Graph Batch Report — ${input.entries.length} wired workers finished (batch ${input.batchId})]`
      : `[Node Graph Report — wired worker finished (batch ${input.batchId})]`;

  let remainingBytes = GRAPH_REPORT_INLINE_BYTES;
  const sections = input.entries.map(({ assignment, childTitle, milestone }) => {
    const label = `- ${childTitle} (thread ${assignment.childId}, assignment ${assignment.id}) [${assignment.status}]`;
    const milestoneLine = milestone ? `\n  Milestone: ${milestone}` : "";
    const body =
      assignment.error && assignment.status !== "completed"
        ? `Error: ${compactText(assignment.error, GRAPH_SINGLE_EXCERPT_CHARS)}`
        : compactText(assignment.resultSummary, GRAPH_SINGLE_EXCERPT_CHARS);
    if (body) {
      const candidate = `${label}${milestoneLine}\n  ${body.replaceAll("\n", "\n  ")}`;
      const bytes = Buffer.byteLength(candidate);
      if (bytes <= remainingBytes) {
        remainingBytes -= bytes;
        return candidate;
      }
    }
    return `${label}${milestoneLine}\n  Use t3_thread_read with threadId ${assignment.childId} to inspect full output.`;
  });

  return `${header}\n\n${sections.join("\n\n")}`;
}

export function formatNodeGraphAlwaysUpdate(input: {
  readonly childId: string;
  readonly childTitle: string;
  readonly runId: string;
  readonly status: string;
  readonly summary: string | null;
  readonly milestone?: string | undefined;
}): string {
  const body = compactText(input.summary, 1_500);
  const lines = [
    `[Node Graph Update — ${input.childTitle} (thread ${input.childId}) finished run ${input.runId} [${input.status}]]`,
    ...(input.milestone ? [`Milestone: ${input.milestone}`] : []),
    body || `Use t3_thread_read with threadId ${input.childId} to inspect full output.`,
  ];
  return lines.join("\n");
}

export function formatNodeGraphBlocker(input: {
  readonly childId: string;
  readonly childTitle: string;
  readonly assignmentId: string | null;
  readonly request: OrchestrationV2RuntimeRequest;
}): string {
  const kindLabel =
    input.request.kind === "user_input" ? "a question" : `an ${input.request.kind} request`;
  const blocking = input.request.responseCapability.type !== "message";
  const scopeTag = input.assignmentId ? ` (assignment ${input.assignmentId})` : "";
  const situation = blocking
    ? `Wired worker ${input.childTitle} (thread ${input.childId})${scopeTag} is blocked on ${kindLabel} and cannot continue until it is answered.`
    : `Wired worker ${input.childTitle} (thread ${input.childId})${scopeTag} raised ${kindLabel} while working.`;
  return `[Node Graph Blocker] ${situation} Read it with t3_pending_request action "read", threadId ${input.childId}, and requestId ${input.request.id}. Answer it with action "respond" when the answer follows from the task or the owner's instructions; otherwise ask the user.`;
}

export class NodeGraphOversightReactor extends Context.Service<
  NodeGraphOversightReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly recoverUnsettled: () => Effect.Effect<void>;
  }
>()("foreman/NodeGraphOversightReactor") {}

function readBriefMilestone(store: T3NodeGraphStore, threadId: string): string | undefined {
  const raw = store.getMeta(`brief:${threadId}`);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { milestone?: unknown };
    return typeof parsed.milestone === "string" && parsed.milestone.trim()
      ? parsed.milestone.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const store = getNodeGraphStoreForStateDir(config.stateDir);

  const summarizeRunOutput = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    runId: OrchestrationV2Run["id"],
  ) {
    const records = yield* projections
      .getThreadRecords(childThreadId, ["messages", "runs"], {
        messageRunIds: [runId],
        runIds: [runId],
      })
      .pipe(Effect.option);
    if (Option.isNone(records)) {
      return { title: String(childThreadId).slice(0, 8), summary: null as string | null, error: null as string | null };
    }
    const { thread, messages, runs } = records.value;
    const title = thread.title?.trim() || String(childThreadId).slice(0, 8);
    const run = runs.find((candidate) => candidate.id === runId);
    const assistantMsg = [...messages]
      .reverse()
      .find((m) => m.role === "assistant" && m.text.trim().length > 0);
    const summary = assistantMsg ? compactText(assistantMsg.text, GRAPH_SINGLE_EXCERPT_CHARS) : null;
    const error = run?.error ? compactText(run.error, 600) : null;
    return { title, summary, error };
  });

  const wakeOwner = Effect.fnUntraced(function* (input: {
    readonly ownerId: string;
    readonly commandKey: string;
    readonly text: string;
  }) {
    if (store.getFrozen(input.ownerId) !== null) {
      return { delivered: false as const, reason: "owner_frozen" as const };
    }
    const ownerThreadId = ThreadId.make(input.ownerId);
    const ownerRecord = yield* projections
      .getThreadRecords(ownerThreadId, [])
      .pipe(Effect.option);
    if (
      Option.isNone(ownerRecord) ||
      ownerRecord.value.thread.deletedAt !== null ||
      ownerRecord.value.thread.archivedAt !== null
    ) {
      return { delivered: false as const, reason: "owner_unavailable" as const };
    }
    yield* threadManagement
      .sendToThread({
        projectId: ownerRecord.value.thread.projectId,
        threadId: ownerThreadId,
        commandId: CommandId.make(input.commandKey),
        messageId: MessageId.make(input.commandKey),
        text: input.text,
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("foreman.nodeGraphOversight.wakeOwnerFailed", {
            ownerId: input.ownerId,
            commandKey: input.commandKey,
            cause,
          }),
        ),
      );
    return { delivered: true as const };
  });

  const tryDeliverBatch = Effect.fnUntraced(function* (
    batchId: string,
    escalatedFailureAssignment?: NodeGraphAssignment,
  ) {
    const bundle = store.getBatchWithAssignments(batchId);
    if (!bundle || bundle.batch.status !== "active") return;
    const { batch, assignments } = bundle;

    // Immediate escalation for a failed assignment even while batch siblings are still running.
    if (
      escalatedFailureAssignment &&
      escalatedFailureAssignment.status === "failed" &&
      escalatedFailureAssignment.deliveredAt === null
    ) {
      const edge = store.getEdgeForChild(escalatedFailureAssignment.childId, batch.workspaceId);
      if (edge && edge.reportMode === "off") {
        store.markAssignmentsDelivered([escalatedFailureAssignment.id]);
      } else {
        const pendingSiblingCount = assignments.filter((a) => a.status === "active").length;
        const childRecord = yield* projections
          .getThread(ThreadId.make(escalatedFailureAssignment.childId))
          .pipe(Effect.option);
        const childTitle =
          Option.isSome(childRecord) && childRecord.value.title?.trim()
            ? childRecord.value.title.trim()
            : escalatedFailureAssignment.title || escalatedFailureAssignment.childId.slice(0, 8);
        const reportText = formatNodeGraphReport({
          batchId: batch.id,
          entries: [
            {
              assignment: escalatedFailureAssignment,
              childTitle,
              milestone: readBriefMilestone(store, escalatedFailureAssignment.childId),
            },
          ],
          escalatedFailure: true,
          pendingSiblingCount,
        });
        const allTerminal = pendingSiblingCount === 0;
        const undeliveredOther = assignments.filter(
          (a) =>
            a.id !== escalatedFailureAssignment.id &&
            a.status !== "active" &&
            a.status !== "blocked_frozen" &&
            a.deliveredAt === null,
        );
        // If this failure happened to be the last sibling in the batch, deliver everything together.
        if (allTerminal && undeliveredOther.length > 0) {
          // Fall through to full batch delivery below.
        } else {
          const woke = yield* wakeOwner({
            ownerId: batch.ownerId,
            commandKey: `foreman-graph-fail:${escalatedFailureAssignment.id}`,
            text: reportText,
          });
          if (woke.delivered || woke.reason === "owner_unavailable") {
            store.markAssignmentsDelivered(
              [escalatedFailureAssignment.id],
              batch.id,
              allTerminal && undeliveredOther.length === 0,
            );
          }
          return;
        }
      }
    }

    const activeCount = assignments.filter((a) => a.status === "active").length;
    if (batch.barrier && activeCount > 0) {
      return;
    }

    const readyToDeliver = assignments.filter((a) => {
      if (a.status === "active" || a.status === "blocked_frozen" || a.deliveredAt !== null) {
        return false;
      }
      const edge = store.getEdgeForChild(a.childId, batch.workspaceId);
      if (edge && edge.reportMode === "off") {
        store.markAssignmentsDelivered([a.id]);
        return false;
      }
      return true;
    });

    if (readyToDeliver.length === 0) {
      if (activeCount === 0) {
        store.markAssignmentsDelivered([], batch.id, true);
      }
      return;
    }

    const entries: Array<NodeGraphReportEntry> = [];
    for (const assignment of readyToDeliver) {
      const childRecord = yield* projections
        .getThread(ThreadId.make(assignment.childId))
        .pipe(Effect.option);
      const childTitle =
        Option.isSome(childRecord) && childRecord.value.title?.trim()
          ? childRecord.value.title.trim()
          : assignment.title || assignment.childId.slice(0, 8);
      entries.push({
        assignment,
        childTitle,
        milestone: readBriefMilestone(store, assignment.childId),
      });
    }

    const reportText = formatNodeGraphReport({
      batchId: batch.id,
      entries,
    });
    const deliveryIds = readyToDeliver.map((a) => a.id);
    const commandKey = batch.barrier
      ? `foreman-graph-batch:${batch.id}`
      : `foreman-graph-report:${deliveryIds.join(",")}`;
    const woke = yield* wakeOwner({
      ownerId: batch.ownerId,
      commandKey,
      text: reportText,
    });
    if (woke.delivered || woke.reason === "owner_unavailable") {
      store.markAssignmentsDelivered(deliveryIds, batch.id, activeCount === 0);
    }
  });

  const handleTerminalRun = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const terminalStatus = terminalAssignmentStatusFromRun(run.status);
    if (terminalStatus === null) return;
    const childId = String(childThreadId);

    // 1. Check if this run belongs to an active Node Graph assignment.
    const assignment = store.getAssignmentForChildRun(childId, String(run.id));
    if (assignment) {
      const { summary, error } = yield* summarizeRunOutput(childThreadId, run.id);
      const updated = store.recordAssignmentTerminal(
        assignment.id,
        terminalStatus,
        summary,
        error ?? (terminalStatus === "failed" ? "Child run failed" : null),
      );
      if (updated) {
        yield* tryDeliverBatch(
          updated.batchId,
          terminalStatus === "failed" ? updated : undefined,
        );
      }
      return;
    }

    // 2. Otherwise check if the child has a wired edge configured with reportMode === "always".
    const edge = alwaysEdge(store, childId);
    if (!edge) return;

    // Avoid feedback loops from server-generated graph reports or cancelled/rolled_back runs.
    if (terminalStatus === "cancelled") return;
    const runMessage = yield* projections.getRunMessage(childThreadId, run.id).pipe(Effect.option);
    if (
      Option.isSome(runMessage) &&
      runMessage.value?.creationSource === "server" &&
      runMessage.value.text.startsWith("[Node Graph ")
    ) {
      return;
    }

    const { title, summary } = yield* summarizeRunOutput(childThreadId, run.id);
    const text = formatNodeGraphAlwaysUpdate({
      childId,
      childTitle: title,
      runId: String(run.id),
      status: terminalStatus,
      summary,
      milestone: readBriefMilestone(store, childId),
    });
    yield* wakeOwner({
      ownerId: edge.owner,
      commandKey: `foreman-graph-always:${edge.owner}:${childId}:${run.id}`,
      text,
    });
  });

  const handlePendingRequest = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (request.status !== "pending") return;
    if (request.kind !== "user_input" && request.kind !== "approval") return;
    const childId = String(childThreadId);
    const activeAssignment = store.getActiveAssignmentForChild(childId);
    const edge = store.getEdgeForChild(childId, activeAssignment?.workspaceId);

    let ownerId: string | null = null;
    if (activeAssignment) {
      if (edge && edge.reportMode === "off") return;
      ownerId = activeAssignment.ownerId;
    } else ownerId = alwaysEdge(store, childId)?.owner ?? null;
    if (!ownerId) return;

    const childRecord = yield* projections.getThread(childThreadId).pipe(Effect.option);
    const childTitle =
      Option.isSome(childRecord) && childRecord.value.title?.trim()
        ? childRecord.value.title.trim()
        : activeAssignment?.title || childId.slice(0, 8);
    const text = formatNodeGraphBlocker({
      childId,
      childTitle,
      assignmentId: activeAssignment?.id ?? null,
      request,
    });
    yield* wakeOwner({
      ownerId,
      commandKey: `foreman-graph-blocker:${ownerId}:${request.id}`,
      text,
    });
  });

  const handle: NodeGraphOversightReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (!TERMINAL_RUN_STATUSES.has(event.payload.status)) return;
        yield* handleTerminalRun(event.threadId, event.payload);
        return;
      }
      if (event.type === "runtime-request.updated") {
        if (event.payload.status !== "pending") return;
        yield* handlePendingRequest(event.threadId, event.payload);
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("foreman.nodeGraphOversight.handleFailed", {
            threadId: event.threadId,
            eventType: event.type,
            cause,
          }),
        ),
      ),
  );

  const ownerKeyForEvent = (event: OrchestrationV2DomainEvent): ThreadId | null => {
    if (event.type === "run.updated") {
      if (!TERMINAL_RUN_STATUSES.has(event.payload.status)) return null;
      const childId = String(event.threadId);
      const assignment = store.getAssignmentForChildRun(childId, String(event.payload.id));
      if (assignment) return ThreadId.make(assignment.ownerId);
      const edge = alwaysEdge(store, childId);
      if (edge) return ThreadId.make(edge.owner);
      return null;
    }
    if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
      const childId = String(event.threadId);
      const assignment = store.getActiveAssignmentForChild(childId);
      if (assignment) return ThreadId.make(assignment.ownerId);
      const edge = alwaysEdge(store, childId);
      if (edge) return ThreadId.make(edge.owner);
      return null;
    }
    return null;
  };

  const recoverUnsettled: NodeGraphOversightReactor["Service"]["recoverUnsettled"] = Effect.fn(
    "NodeGraphOversightReactor.recoverUnsettled",
  )(
    function* () {
      const unsettled = store.listUnsettledAssignments();
      if (unsettled.length === 0) return;
      const touchedBatches = new Set<string>();
      for (const assignment of unsettled) {
        if (assignment.status === "active" && assignment.childRunId) {
          const childThreadId = ThreadId.make(assignment.childId);
          const records = yield* projections
            .getThreadRecords(childThreadId, ["runs"])
            .pipe(Effect.option);
          const run = Option.isSome(records)
            ? records.value.runs.find((candidate) => String(candidate.id) === assignment.childRunId)
            : undefined;
          const terminalStatus = run ? terminalAssignmentStatusFromRun(run.status) : null;
          if (run && terminalStatus !== null) {
            const { summary, error } = yield* summarizeRunOutput(childThreadId, run.id);
            store.recordAssignmentTerminal(
              assignment.id,
              terminalStatus,
              summary,
              error ?? (terminalStatus === "failed" ? "Child run failed" : null),
            );
            touchedBatches.add(assignment.batchId);
          }
        } else if (assignment.status !== "active" && assignment.deliveredAt === null) {
          touchedBatches.add(assignment.batchId);
        }
      }
      for (const batchId of touchedBatches) {
        yield* tryDeliverBatch(batchId);
      }
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("foreman.nodeGraphOversight.recoverFailed", { cause }),
        ),
      ),
  );

  const start: NodeGraphOversightReactor["Service"]["start"] = Effect.fn(
    "NodeGraphOversightReactor.start",
  )(function* () {
    const ownerReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* recoverUnsettled();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        const ownerId = ownerKeyForEvent(event);
        if (ownerId === null) return Effect.void;
        return ownerReactions.run(ownerId, handle(event));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("foreman.nodeGraphOversight.streamFailed", { cause }),
        ),
      ),
    );
  });

  return { start, handle, recoverUnsettled } satisfies NodeGraphOversightReactor["Service"];
});

export const layer = Layer.effect(NodeGraphOversightReactor, make);
