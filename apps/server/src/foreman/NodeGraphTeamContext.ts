import {
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type {
  NodeEdge,
  NodeEdgeReportMode,
  NodeGraphAssignment,
  T3NodeGraphStore,
} from "./NodeGraphStore.ts";

export interface TeamThreadRecords {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
}

export interface NodeGraphTeamMemberStatus {
  readonly childId: string;
  readonly ownerId: string;
  readonly title: string;
  readonly provider: string;
  readonly model: string | null;
  readonly status: "working" | "waiting" | "idle" | "frozen" | "offline";
  readonly frozen: boolean;
  readonly frozenReason: string | null;
  readonly reportMode: NodeEdgeReportMode;
  readonly activeAssignment: {
    readonly id: string;
    readonly batchId: string;
    readonly elapsedMs: number;
    readonly prompt: string;
  } | null;
  readonly objective: string | null;
  readonly milestone: string | null;
  readonly latestReply: string | null;
  readonly pendingBlocker: {
    readonly requestId: string;
    readonly kind: string;
  } | null;
}

function compactExcerpt(raw: string | null | undefined, limit: number): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function readStoredBrief(
  store: Pick<T3NodeGraphStore, "getMeta">,
  threadId: string,
): { readonly objective: string | null; readonly milestone: string | null } {
  const directObjective = compactExcerpt(store.getMeta(`objective:${threadId}`), 160);
  const raw = store.getMeta(`brief:${threadId}`);
  if (!raw) return { objective: directObjective, milestone: null };
  try {
    const parsed = JSON.parse(raw) as { objective?: unknown; milestone?: unknown };
    return {
      objective:
        directObjective ??
        (typeof parsed.objective === "string" ? compactExcerpt(parsed.objective, 160) : null),
      milestone:
        typeof parsed.milestone === "string" ? compactExcerpt(parsed.milestone, 180) : null,
    };
  } catch {
    return { objective: directObjective, milestone: null };
  }
}

function deriveMemberLiveStatus(input: {
  readonly frozen: boolean;
  readonly record: TeamThreadRecords | null;
}): "working" | "waiting" | "idle" | "frozen" | "offline" {
  if (input.frozen) return "frozen";
  if (!input.record || input.record.thread.deletedAt !== null) return "offline";
  const runs = input.record.runs;
  if (
    runs.some(
      (r) =>
        r.status === "preparing" ||
        r.status === "queued" ||
        r.status === "starting" ||
        r.status === "running",
    )
  ) {
    return "working";
  }
  if (runs.some((r) => r.status === "waiting")) return "waiting";
  return "idle";
}

export function buildNodeGraphTeamStatus<E, R>(input: {
  readonly ownerId: string;
  readonly workspaceId?: string | null;
  readonly includeSubtree?: boolean;
  readonly store: T3NodeGraphStore;
  readonly loadRecords: (
    threadId: ThreadId,
  ) => Effect.Effect<TeamThreadRecords, E, R>;
}): Effect.Effect<ReadonlyArray<NodeGraphTeamMemberStatus>, never, R> {
  return Effect.gen(function* () {
    const directEdges = input.store.getChildren(input.ownerId, input.workspaceId);
    const edges: Array<NodeEdge> = [...directEdges];
    if (input.includeSubtree) {
      const seen = new Set(edges.map((e) => e.child));
      const queue = [...seen];
      while (queue.length > 0) {
        const nextOwner = queue.shift()!;
        for (const edge of input.store.getChildren(nextOwner, input.workspaceId)) {
          if (seen.has(edge.child) || edge.child === input.ownerId) continue;
          seen.add(edge.child);
          edges.push(edge);
          queue.push(edge.child);
        }
      }
    }
    if (edges.length === 0) return [];

    const now = Date.now();
    const results: Array<NodeGraphTeamMemberStatus> = [];
    for (const edge of edges) {
      const childId = edge.child;
      const frozen = input.store.getFrozen(childId);
      const recordOpt = yield* input.loadRecords(ThreadId.make(childId)).pipe(Effect.option);
      const record = Option.isSome(recordOpt) ? recordOpt.value : null;
      const activeAssignment: NodeGraphAssignment | null =
        input.store.getActiveAssignmentForChild(childId, edge.owner) ??
        input.store.getActiveAssignmentForChild(childId);
      const brief = readStoredBrief(input.store, childId);
      const latestAssistant = record?.messages
        ? [...record.messages]
            .reverse()
            .find((m) => m.role === "assistant" && m.text.trim().length > 0)
        : undefined;
      const pendingRequest = record?.runtimeRequests?.find(
        (req) => req.status === "pending" && (req.kind === "user_input" || req.kind === "approval"),
      );
      const latestRun = record?.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
      results.push({
        childId,
        ownerId: edge.owner,
        title: record?.thread.title?.trim() || childId.slice(0, 8),
        provider:
          latestRun?.providerInstanceId ??
          record?.thread.providerInstanceId ??
          "unknown",
        model:
          latestRun?.modelSelection.model ??
          record?.thread.modelSelection?.model ??
          null,
        status: deriveMemberLiveStatus({ frozen: frozen !== null, record }),
        frozen: frozen !== null,
        frozenReason: frozen?.reason ?? null,
        reportMode: edge.reportMode,
        activeAssignment: activeAssignment
          ? {
              id: activeAssignment.id,
              batchId: activeAssignment.batchId,
              elapsedMs: Math.max(0, now - activeAssignment.createdAt),
              prompt: compactExcerpt(activeAssignment.prompt, 140) ?? "",
            }
          : null,
        objective: brief.objective,
        milestone: brief.milestone,
        latestReply: compactExcerpt(latestAssistant?.text, 220),
        pendingBlocker: pendingRequest
          ? { requestId: String(pendingRequest.id), kind: pendingRequest.kind }
          : null,
      });
    }
    return results;
  });
}

/**
 * Builds a compact 1-line-per-child team roster for wired manager sessions.
 * Returns empty string (0 tokens) when the thread has no wired children.
 */
export function buildNodeGraphTeamRoster<E, R>(input: {
  readonly ownerId: string;
  readonly store: T3NodeGraphStore | null;
  readonly loadRecords: (
    threadId: ThreadId,
  ) => Effect.Effect<TeamThreadRecords, E, R>;
}): Effect.Effect<string, never, R> {
  return Effect.gen(function* () {
    if (!input.store) return "";
    const children = input.store.getChildren(input.ownerId);
    if (children.length === 0) return "";
    const members = yield* buildNodeGraphTeamStatus({
      ownerId: input.ownerId,
      store: input.store,
      loadRecords: input.loadRecords,
    });
    if (members.length === 0) return "";
    const lines = [
      `[Node Graph Team — ${members.length} wired worker${members.length === 1 ? "" : "s"}. Use foreman_node_graph action "dispatch" to assign work (results report back automatically as one combined report; failures/blockers escalate immediately — do not poll) and action "status" for team state.]`,
      ...members.map((member) => {
        const modelTag = member.model ? `${member.provider}/${member.model}` : member.provider;
        const assignmentTag = member.activeAssignment
          ? ` [assigned:${member.activeAssignment.id}]`
          : "";
        const blockerTag = member.pendingBlocker
          ? ` [blocked:${member.pendingBlocker.kind}]`
          : "";
        const milestoneTag = member.milestone ? ` — ${member.milestone}` : "";
        return `- ${member.title} (id: ${member.childId}, ${modelTag}, ${member.status}${assignmentTag}${blockerTag}, report: ${member.reportMode})${milestoneTag}`;
      }),
    ];
    return lines.join("\n");
  });
}
