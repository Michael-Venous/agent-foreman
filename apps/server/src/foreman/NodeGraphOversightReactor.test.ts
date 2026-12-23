import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as NodeGraphOversightReactor from "./NodeGraphOversightReactor.ts";
import { getNodeGraphStoreForStateDir } from "./NodeGraphStore.ts";
import { buildNodeGraphTeamRoster, buildNodeGraphTeamStatus } from "./NodeGraphTeamContext.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "foreman-oversight-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface MockThreadData {
  thread: OrchestrationV2AppThread;
  runs: OrchestrationV2Run[];
  messages: OrchestrationV2ConversationMessage[];
  runtimeRequests: OrchestrationV2RuntimeRequest[];
}

function makeThread(id: string, title: string, projectId = "proj-1"): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe("2026-12-23T05:00:00.000Z");
  return {
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title,
    branch: null,
    worktreePath: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      provider: "codex",
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, parentNodeId: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
  } as unknown as OrchestrationV2AppThread;
}

function makeRun(
  threadId: string,
  runId: string,
  status: OrchestrationV2Run["status"],
  ordinal = 1,
  error: string | null = null,
): OrchestrationV2Run {
  const now = DateTime.makeUnsafe("2026-12-23T05:00:00.000Z");
  return {
    id: RunId.make(runId),
    threadId: ThreadId.make(threadId),
    ordinal,
    status,
    userMessageId: MessageId.make(`msg-${runId}`),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    rootNodeId: NodeId.make(`root-${runId}`),
    activeAttemptId: null,
    modelSelection: {
      provider: "codex",
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    error,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    updatedAt: now,
  } as unknown as OrchestrationV2Run;
}

function makeAssistantMessage(
  threadId: string,
  runId: string,
  text: string,
): OrchestrationV2ConversationMessage {
  const now = DateTime.makeUnsafe("2026-12-23T05:00:01.000Z");
  return {
    id: MessageId.make(`assistant-${runId}`),
    threadId: ThreadId.make(threadId),
    runId: RunId.make(runId),
    nodeId: NodeId.make(`root-${runId}`),
    role: "assistant",
    text,
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: now,
    updatedAt: now,
  } as unknown as OrchestrationV2ConversationMessage;
}

function makeHarness(threadsMap: Map<string, MockThreadData>) {
  const stateDir = makeTempDir();
  const store = getNodeGraphStoreForStateDir(stateDir);
  const sentMessages: Array<{ threadId: string; text: string; commandId: string }> = [];

  const mockConfig = Layer.succeed(ServerConfig, { stateDir } as unknown as ServerConfig["Service"]);
  const mockOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    streamDomainEvents: Stream.empty,
  } as unknown as Orchestrator.OrchestratorV2["Service"]);
  const mockProjectionStore = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    getThread: (threadId: ThreadId) => {
      const entry = threadsMap.get(String(threadId));
      return entry
        ? Effect.succeed(entry.thread)
        : Effect.fail(new Error(`Missing thread ${threadId}`));
    },
    getThreadRecords: (threadId: ThreadId) => {
      const entry = threadsMap.get(String(threadId));
      return entry
        ? Effect.succeed({
            thread: entry.thread,
            runs: entry.runs,
            messages: entry.messages,
            runtimeRequests: entry.runtimeRequests,
          })
        : Effect.fail(new Error(`Missing thread ${threadId}`));
    },
    getRunMessage: (threadId: ThreadId, runId: RunId) => {
      const entry = threadsMap.get(String(threadId));
      const msg = entry?.messages.find(
        (m) => m.role === "user" && m.runId === runId,
      );
      return Effect.succeed(msg ?? null);
    },
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);
  const mockThreadManagement = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) => {
      sentMessages.push({
        threadId: String(input.threadId),
        text: input.text,
        commandId: String(input.commandId),
      });
      return Effect.succeed({
        delivery: "started",
        run: makeRun(String(input.threadId), `delivered-${sentMessages.length}`, "running"),
      } as unknown as ThreadManagementService.ThreadManagementSendResult);
    },
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const layer = NodeGraphOversightReactor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(mockConfig, mockOrchestrator, mockProjectionStore, mockThreadManagement),
    ),
  );

  return { store, sentMessages, layer };
}

function runUpdatedEvent(threadId: string, run: OrchestrationV2Run): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`evt-${threadId}-${run.id}`),
    type: "run.updated",
    threadId: ThreadId.make(threadId),
    runId: run.id,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    occurredAt: DateTime.makeUnsafe("2026-12-23T05:01:00.000Z"),
    payload: run,
  } as OrchestrationV2DomainEvent;
}

describe("NodeGraphOversightReactor", () => {
  it("waits for all siblings in a barrier batch and sends one combined report", async () => {
    const threads = new Map<string, MockThreadData>([
      ["mgr", { thread: makeThread("mgr", "Fumaris Manager"), runs: [], messages: [], runtimeRequests: [] }],
      [
        "w1",
        {
          thread: makeThread("w1", "Blender"),
          runs: [makeRun("w1", "r1", "completed")],
          messages: [makeAssistantMessage("w1", "r1", "Rendered 120 EXR frames.")],
          runtimeRequests: [],
        },
      ],
      [
        "w2",
        {
          thread: makeThread("w2", "Testing"),
          runs: [makeRun("w2", "r2", "completed")],
          messages: [makeAssistantMessage("w2", "r2", "All 42 unit tests passed.")],
          runtimeRequests: [],
        },
      ],
    ]);
    const { store, sentMessages, layer } = makeHarness(threads);
    store.connectEdge("mgr", "w1");
    store.connectEdge("mgr", "w2");
    const batch = store.createBatch({ ownerId: "mgr", barrier: true });
    store.createAssignment({
      batchId: batch.id,
      ownerId: "mgr",
      childId: "w1",
      childRunId: "r1",
      prompt: "Render shot",
      title: "Blender",
    });
    store.createAssignment({
      batchId: batch.id,
      ownerId: "mgr",
      childId: "w2",
      childRunId: "r2",
      prompt: "Run tests",
      title: "Testing",
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const reactor = yield* NodeGraphOversightReactor.NodeGraphOversightReactor;
        // First worker finishes -> held behind batch barrier.
        yield* reactor.handle(runUpdatedEvent("w1", makeRun("w1", "r1", "completed")));
        expect(sentMessages).toHaveLength(0);

        // Second worker finishes -> ONE combined report for both!
        yield* reactor.handle(runUpdatedEvent("w2", makeRun("w2", "r2", "completed")));
        expect(sentMessages).toHaveLength(1);
        expect(sentMessages[0]?.threadId).toBe("mgr");
        expect(sentMessages[0]?.text).toContain("Node Graph Batch Report");
        expect(sentMessages[0]?.text).toContain("Rendered 120 EXR frames.");
        expect(sentMessages[0]?.text).toContain("All 42 unit tests passed.");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("escalates assignment failures and pending blockers immediately even in a barrier batch", async () => {
    const threads = new Map<string, MockThreadData>([
      ["mgr", { thread: makeThread("mgr", "Fumaris Manager"), runs: [], messages: [], runtimeRequests: [] }],
      [
        "w1",
        {
          thread: makeThread("w1", "Blender"),
          runs: [makeRun("w1", "r1", "failed", 1, "CUDA OOM")],
          messages: [],
          runtimeRequests: [],
        },
      ],
      [
        "w2",
        {
          thread: makeThread("w2", "Research"),
          runs: [makeRun("w2", "r2", "running")],
          messages: [],
          runtimeRequests: [],
        },
      ],
    ]);
    const { store, sentMessages, layer } = makeHarness(threads);
    store.connectEdge("mgr", "w1");
    store.connectEdge("mgr", "w2");
    const batch = store.createBatch({ ownerId: "mgr", barrier: true });
    store.createAssignment({
      batchId: batch.id,
      ownerId: "mgr",
      childId: "w1",
      childRunId: "r1",
      prompt: "Render shot",
      title: "Blender",
    });
    store.createAssignment({
      batchId: batch.id,
      ownerId: "mgr",
      childId: "w2",
      childRunId: "r2",
      prompt: "Research API",
      title: "Research",
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const reactor = yield* NodeGraphOversightReactor.NodeGraphOversightReactor;
        // w1 fails while w2 is still running -> escalates immediately!
        yield* reactor.handle(runUpdatedEvent("w1", makeRun("w1", "r1", "failed", 1, "CUDA OOM")));
        expect(sentMessages).toHaveLength(1);
        expect(sentMessages[0]?.text).toContain("Node Graph Assignment Failed");
        expect(sentMessages[0]?.text).toContain("CUDA OOM");
        expect(sentMessages[0]?.text).toContain("1 sibling(s) still running");

        // w2 asks a blocking question -> escalates immediately!
        const req: OrchestrationV2RuntimeRequest = {
          id: RuntimeRequestId.make("req-42"),
          threadId: ThreadId.make("w2"),
          runId: RunId.make("r2"),
          nodeId: NodeId.make("root-r2"),
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live" },
          createdAt: DateTime.makeUnsafe("2026-12-23T05:02:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-23T05:02:00.000Z"),
        } as unknown as OrchestrationV2RuntimeRequest;
        yield* reactor.handle({
          id: EventId.make("evt-req-42"),
          type: "runtime-request.updated",
          threadId: ThreadId.make("w2"),
          runId: RunId.make("r2"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          occurredAt: DateTime.makeUnsafe("2026-12-23T05:02:00.000Z"),
          payload: req,
        } as OrchestrationV2DomainEvent);

        expect(sentMessages).toHaveLength(2);
        expect(sentMessages[1]?.text).toContain("[Node Graph Blocker]");
        expect(sentMessages[1]?.text).toContain("req-42");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("ignores manual worker chats by default (on_assignment), respects Freeze, and supports always/off modes", async () => {
    const threads = new Map<string, MockThreadData>([
      ["mgr", { thread: makeThread("mgr", "Manager"), runs: [], messages: [], runtimeRequests: [] }],
      [
        "w1",
        {
          thread: makeThread("w1", "Worker"),
          runs: [makeRun("w1", "r-manual", "completed")],
          messages: [makeAssistantMessage("w1", "r-manual", "Manual chat reply")],
          runtimeRequests: [],
        },
      ],
    ]);
    const { store, sentMessages, layer } = makeHarness(threads);
    store.connectEdge("mgr", "w1"); // default reportMode: on_assignment

    await Effect.runPromise(
      Effect.gen(function* () {
        const reactor = yield* NodeGraphOversightReactor.NodeGraphOversightReactor;
        // Manual chat with no active assignment -> does NOT wake manager.
        yield* reactor.handle(runUpdatedEvent("w1", makeRun("w1", "r-manual", "completed")));
        expect(sentMessages).toHaveLength(0);

        // Switch edge to "always" -> wakes manager on ordinary finished run.
        store.setEdgeReportMode("w1", "always");
        yield* reactor.handle(runUpdatedEvent("w1", makeRun("w1", "r-manual", "completed")));
        expect(sentMessages).toHaveLength(1);
        expect(sentMessages[0]?.text).toContain("[Node Graph Update");

        // Freeze owner -> suppresses wake!
        store.setFrozen("mgr", true, "Manual pause");
        yield* reactor.handle(runUpdatedEvent("w1", makeRun("w1", "r-manual", "completed")));
        expect(sentMessages).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("recovers and delivers unsettled assignments after restart", async () => {
    const threads = new Map<string, MockThreadData>([
      ["mgr", { thread: makeThread("mgr", "Manager"), runs: [], messages: [], runtimeRequests: [] }],
      [
        "w1",
        {
          thread: makeThread("w1", "Worker"),
          runs: [makeRun("w1", "r1", "completed")],
          messages: [makeAssistantMessage("w1", "r1", "Finished while server was down")],
          runtimeRequests: [],
        },
      ],
    ]);
    const { store, sentMessages, layer } = makeHarness(threads);
    store.connectEdge("mgr", "w1");
    const batch = store.createBatch({ ownerId: "mgr", barrier: false });
    store.createAssignment({
      batchId: batch.id,
      ownerId: "mgr",
      childId: "w1",
      childRunId: "r1",
      prompt: "Do work",
      title: "Worker",
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const reactor = yield* NodeGraphOversightReactor.NodeGraphOversightReactor;
        yield* reactor.recoverUnsettled();
        expect(sentMessages).toHaveLength(1);
        expect(sentMessages[0]?.text).toContain("Finished while server was down");

        // Running recovery a second time is idempotent (already marked delivered).
        yield* reactor.recoverUnsettled();
        expect(sentMessages).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("produces zero tokens for unwired threads and a compact team roster + status for wired managers", async () => {
    const threads = new Map<string, MockThreadData>([
      ["solo", { thread: makeThread("solo", "Solo"), runs: [], messages: [], runtimeRequests: [] }],
      ["mgr", { thread: makeThread("mgr", "Manager"), runs: [], messages: [], runtimeRequests: [] }],
      [
        "w1",
        {
          thread: makeThread("w1", "Blender"),
          runs: [makeRun("w1", "r1", "running")],
          messages: [makeAssistantMessage("w1", "r1", "Working on lighting")],
          runtimeRequests: [],
        },
      ],
    ]);
    const { store } = makeHarness(threads);
    store.connectEdge("mgr", "w1");
    store.setMeta("brief:w1", JSON.stringify({ milestone: "Lighting pass 2" }));
    const batch = store.createBatch({ ownerId: "mgr", barrier: false });
    store.createAssignment({
      batchId: batch.id,
      ownerId: "mgr",
      childId: "w1",
      childRunId: "r1",
      prompt: "Tune lighting",
    });

    const loadRecords = (tid: ThreadId) => {
      const entry = threads.get(String(tid));
      return entry
        ? Effect.succeed({
            thread: entry.thread,
            runs: entry.runs,
            messages: entry.messages,
            runtimeRequests: entry.runtimeRequests,
          })
        : Effect.fail(new Error("missing"));
    };

    const soloRoster = await Effect.runPromise(
      buildNodeGraphTeamRoster({ ownerId: "solo", store, loadRecords }),
    );
    expect(soloRoster).toBe("");

    const mgrRoster = await Effect.runPromise(
      buildNodeGraphTeamRoster({ ownerId: "mgr", store, loadRecords }),
    );
    expect(mgrRoster).toContain("Node Graph Team — 1 wired worker");
    expect(mgrRoster).toContain("Blender");
    expect(mgrRoster).toContain("working");
    expect(mgrRoster).toContain("Lighting pass 2");

    const status = await Effect.runPromise(
      buildNodeGraphTeamStatus({ ownerId: "mgr", store, loadRecords }),
    );
    expect(status).toHaveLength(1);
    expect(status[0]).toMatchObject({
      childId: "w1",
      title: "Blender",
      status: "working",
      reportMode: "on_assignment",
      milestone: "Lighting pass 2",
    });
    expect(status[0]?.activeAssignment?.prompt).toBe("Tune lighting");
  });
});
