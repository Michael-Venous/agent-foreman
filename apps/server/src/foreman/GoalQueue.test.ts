import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { applyReport, approveGoal, makeGoalEngine, type GoalRuntime } from "./GoalEngine.ts";
import { goalDevices, type GoalDevice } from "./GoalHardware.ts";
import { makeKeeper } from "./GoalQueue.ts";
import { needsReview } from "./GoalReview.ts";
import { getNodeGraphStoreForStateDir } from "./NodeGraphStore.ts";
import { makeRuntime } from "./GoalService.ts";
import { criterion, getGoalStoreForStateDir, type GoalTaskPatch } from "./GoalStore.ts";

/**
 * The board against the app's real queue. No turn here ever ends, so a session stays busy and
 * everything sent to it waits.
 */

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "goal-queue" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: database, runEffectWorker: false },
      ),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("goal-queue")),
      }),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "goal-queue-" })),
  Layer.provideMerge(NodeServices.layer),
);

const HALF = 31_000;

/** A session at work on a task, with other people's messages in its queue. */
const setup = Effect.fnUntraced(function* (
  patch: GoalTaskPatch = {},
  over: (real: GoalRuntime) => Partial<GoalRuntime> = () => ({}),
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const store = getGoalStoreForStateDir((yield* ServerConfig).stateDir);
  const threadId = ThreadId.make("session");
  for (const id of ["session", "other"])
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: ThreadId.make(id),
      projectId: ProjectId.make("project"),
      title: id,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  let later = 0;
  const real = yield* makeRuntime;
  const engine = makeGoalEngine(store, {
    ...real,
    now: () => Date.now() + later,
    said: () => [],
    needsReview: () => null,
    // The real ones write to the owner's log.
    logReview: () => Effect.void,
    logChanged: () => Effect.void,
    hardware: () =>
      Effect.succeed({
        devices: new Map(goalDevices.map((d) => [d, { held: false, user: null, queue: [] }])),
        computers: new Map(),
      }),
    ...over(real),
  });
  const send = (
    id: string,
    from: {
      readonly createdBy: "user" | "agent";
      readonly creationSource: "web" | "mcp" | "server";
    },
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text: `${id} says: Hardware: the 3080 is yours alone until this task is done.`,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      ...from,
    });
  /** What its session still gets, in order. */
  const queue = orchestrator.getThreadProjection(threadId).pipe(
    Effect.map(({ runs, messages }) =>
      runs
        .filter((r) => r.status === "queued")
        .map((r) => messages.find((m) => m.id === r.userMessageId)!)
        .map((m) => ({ id: String(m.id), text: m.text })),
    ),
  );
  const goal = store.createGoal({
    title: "Launch",
    result: "It works",
    doneWhen: [criterion("tests pass")],
  });
  approveGoal(store, goal, "go", "manager");
  const task = store.createTask(goal.id, {
    title: "Build",
    brief: "Make it red",
    threadId,
    devices: ["3080"],
    ...patch,
  });
  yield* engine.tick;
  const others = {
    owner: { createdBy: "user", creationSource: "web" },
    session: { createdBy: "agent", creationSource: "mcp" },
    subagent: { createdBy: "agent", creationSource: "server" },
    "job-wait:1": { createdBy: "agent", creationSource: "server" },
    // Even one of theirs with a name like the board's.
    [`goal-device:${task.id}:mine`]: { createdBy: "user", creationSource: "web" },
  } as const;
  for (const [id, from] of Object.entries(others)) yield* send(id, from);
  const theirs = Object.keys(others);
  const before = (yield* queue).filter((m) => theirs.includes(m.id));
  assert.equal(before.length, theirs.length);
  return {
    store,
    engine,
    goal,
    task: () => store.getTask(task.id)!,
    /** Lets the board look again, after its wait for more changes. */
    look: Effect.suspend(() => {
      later += HALF;
      return engine.tick;
    }),
    plan: (devices: readonly GoalDevice[], shared = false) =>
      Effect.suspend(() => {
        store.updateTask(task.id, { devices, shared });
        later += HALF;
        return engine.tick;
      }),
    /** The board's own that wait, after a check that nobody else's was touched. */
    board: queue.pipe(
      Effect.map((all) => {
        assert.deepEqual(
          all.filter((m) => theirs.includes(m.id)),
          before,
        );
        return all.filter((m) => !theirs.includes(m.id)).map((m) => m.text);
      }),
    ),
  };
});
const live = <A, E>(name: string, test: Effect.Effect<A, E, Layer.Success<typeof layerTest>>) =>
  it.live(name, () =>
    test.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig;
          getGoalStoreForStateDir(stateDir).close();
          getNodeGraphStoreForStateDir(stateDir).close();
        }),
      ),
      Effect.provide(layerTest),
    ),
  );

live(
  "delivers only the last of two device changes",
  Effect.gen(function* () {
    const { plan, board } = yield* setup();
    yield* plan(["3090"]);
    const [first] = yield* board;
    assert.include(first, "the 3090 is yours alone");
    yield* plan(["7600"], true);
    const left = yield* board;
    assert.lengthOf(left, 1);
    assert.include(left[0], "share the 7600");
    assert.notInclude(left[0], "3090");
  }),
);

live(
  "never says that a device is the session's after it was taken back",
  Effect.gen(function* () {
    const { store, goal, task, plan, look, board } = yield* setup({ devices: [] });
    yield* plan(["3080"]);
    assert.include((yield* board)[0], "the 3080 is yours alone");
    // Another task has it now.
    store.updateTask(task().id, { has: [] });
    store.createTask(goal.id, { title: "Other", threadId: "other", devices: ["3080"] });
    const other = store.listTasks(goal.id).at(-1)!;
    store.updateTask(other.id, { status: "working", has: ["3080"], told: ["3080"] });
    yield* look;
    const left = yield* board;
    assert.lengthOf(left, 1);
    assert.include(left[0], "waiting for the 3080");
    yield* plan([]);
    assert.include((yield* board).join(), "has no device");
    assert.lengthOf(yield* board, 1);
  }),
);

live(
  "gives a waiting message the newest brief and goal, and loses neither",
  Effect.gen(function* () {
    const { store, engine, goal, task, look, board } = yield* setup();
    const change = (brief: string, result: string) => {
      store.updateTask(task().id, { brief });
      store.updateGoal(goal.id, { result });
      engine.announcePart(task());
      engine.announce(store.getGoal(goal.id)!);
    };
    change("Make it blue", "It flies");
    yield* look;
    assert.lengthOf(yield* board, 1);
    store.updateTask(task().id, { brief: "Make it green" });
    engine.announcePart(task());
    // At once, without the wait for more changes.
    yield* engine.tick;
    const left = yield* board;
    assert.lengthOf(left, 1);
    assert.include(left[0], "Make it green");
    assert.include(left[0], "It flies");
    assert.notInclude(left[0], "Make it blue");
    yield* look;
    assert.lengthOf(yield* board, 1);
  }),
);

live(
  "takes its messages back for a pause, and says it all once when the task goes on",
  Effect.gen(function* () {
    const { store, engine, goal, task, plan, look, board } = yield* setup();
    yield* plan(["3090"]);
    store.updateGoal(goal.id, { result: "It flies" });
    engine.announce(store.getGoal(goal.id)!);
    yield* look;
    assert.lengthOf(yield* board, 2);
    // The turn goes on, so its end would deliver them in the middle of the pause.
    yield* engine.pause(store.getGoal(goal.id)!, true, null);
    yield* engine.tick;
    assert.deepEqual(yield* board, []);
    store.updateGoal(goal.id, { status: "active" });
    yield* look;
    const [on, ...more] = yield* board;
    assert.deepEqual(more, []);
    for (const part of ["goes on now", "It flies", "the 3090 is yours alone", "Make it red"])
      assert.include(on, part);
    // Paused again before it was read, with an answer in it.
    store.setMeta(`news:${task().id}`, JSON.stringify(["The owner said yes."]));
    yield* engine.pause(store.getGoal(goal.id)!, true, null);
    yield* engine.tick;
    assert.deepEqual(yield* board, []);
    store.updateGoal(goal.id, { status: "active" });
    yield* look;
    yield* engine.pause(store.getGoal(goal.id)!, true, null);
    yield* engine.tick;
    store.updateGoal(goal.id, { status: "active" });
    yield* look;
    const [last, ...rest] = yield* board;
    assert.deepEqual(rest, []);
    assert.equal(last!.split("The owner said yes.").length, 2);
    assert.include(last, "It flies");
  }),
);

live(
  "takes hardware back once the task is done, and leaves answers alone",
  Effect.gen(function* () {
    const { store, engine, goal, task, plan, board } = yield* setup();
    applyReport(
      store,
      "session",
      { state: "question", ask: "owner", text: "Red or blue?" },
      Date.now(),
    );
    yield* engine.answer(store.listItems(goal.id)[0]!.id, "Blue");
    yield* plan(["3090"]);
    assert.lengthOf(yield* board, 2);
    store.updateTask(task().id, { status: "done" });
    yield* engine.tick;
    const left = yield* board;
    assert.lengthOf(left, 1);
    assert.include(left[0], "Blue");
    assert.equal(store.getMeta("told-texts"), "{}");
  }),
);

live(
  "corrects a start that still waits, and starts anew after a pause",
  Effect.gen(function* () {
    const { store, engine, goal, task, look, board } = yield* setup();
    // The same session gets its next task while something still keeps it from reading it.
    store.updateTask(task().id, { status: "done" });
    const next = store.createTask(goal.id, {
      ...{ title: "Next", brief: "Paint it", threadId: "session", devices: ["7600"] },
    });
    store.updateTask(next.id, { status: "working", startedAt: Date.now(), has: ["7600"] });
    const keeper = yield* makeRuntime;
    const line = "Hardware: the 7600 is yours alone";
    makeKeeper(store, keeper).remember(store.getTask(next.id)!, {
      ...{ hardware: line, part: "Your part: Paint it", goal: "Result: It works" },
    });
    yield* keeper.send({
      ...{ threadId: "session", key: `goal:${next.id}:0:start:0`, mode: "queue" },
      text: `[Goal task] Next\n\nResult: It works\n\nYour part: Paint it\n\n${line}`,
    });
    store.updateTask(next.id, { brief: "Glue it", devices: ["mac"] });
    engine.announcePart(store.getTask(next.id)!);
    yield* look;
    const [start, ...more] = yield* board;
    assert.deepEqual(more, []);
    assert.include(start, "Your part: Glue it");
    assert.include(start, "the Mac is yours alone");
    assert.notMatch(start!, /Paint it|7600/);
    yield* engine.pause(store.getGoal(goal.id)!, true, null);
    yield* engine.tick;
    assert.deepEqual(yield* board, []);
    assert.include(store.getTask(next.id), { status: "waiting", round: 1, startedAt: null });
  }),
);

// 25 December, 16:51 to 16:54: publishing Fumaris for Blender 2.3.0.
live(
  "starts reviewed work with the manager's answer, the newest brief and goal, and nothing twice",
  Effect.gen(function* () {
    let free = false;
    const { store, engine, goal, task, look, board } = yield* setup({}, (real) => ({
      needsReview: (t) => (t.title.startsWith("Publish") ? needsReview(t) : null),
      review: () =>
        Promise.resolve({
          answer: "The text list misses the manual.\nVERDICT: CHANGE",
          tokens: 0,
          minutes: 0,
        }),
      session: (id) =>
        real.session(id).pipe(
          Effect.map((s) => ({
            ...s,
            lastOwnerMessageAt: null,
            ...(free ? { idle: true, busy: null, working: false } : {}),
          })),
        ),
    }));
    // Its session knows the goal from the work before.
    store.updateTask(task().id, { status: "done" });
    const publish = store.createTask(goal.id, {
      ...{ title: "Publish the Blender update and check it", brief: "Upload it" },
      ...{ threadId: "session", devices: [], judge: { measure: "It bakes", hours: 3 } },
    });
    store.updateGoal(goal.id, { result: "Customers get the new solver" });
    engine.announce(store.getGoal(goal.id)!);
    store.updateTask(publish.id, { brief: "Correct the text, then upload it" });
    engine.announcePart(store.getTask(publish.id)!);
    yield* look;
    yield* Effect.promise(() => Promise.resolve());
    yield* look;
    const review = store.listItems(goal.id).find((i) => i.kind === "review")!;
    assert.equal(review.status, "open");
    const answer =
      "Go ahead. 1. Correct DOCUMENTATION.md:94. 2. Only repack. 3. Copy to core/sell.";
    yield* engine.answer(review.id, answer, undefined, "manager");
    free = true;
    yield* look;
    free = false;
    assert.equal(store.getTask(publish.id)!.status, "working");
    yield* look;
    yield* look;
    const all = yield* board;
    const count = (part: string) => all.join("\n").split(part).length - 1;
    assert.deepEqual(
      [answer, "Your part: Correct the text, then upload it", "Customers get the new solver"].map(
        count,
      ),
      [1, 1, 1],
    );
    assert.lengthOf(all, 1);
  }),
);

live(
  "keeps a frozen session's answer open until a single retry after thaw",
  Effect.gen(function* () {
    const { store, engine, goal, task, board } = yield* setup();
    const graph = getNodeGraphStoreForStateDir((yield* ServerConfig).stateDir);
    const item = store.addItem({
      goalId: goal.id,
      taskId: task().id,
      kind: "question",
      text: "Which version?",
    });
    const answer = engine.answer(item.id, "Use the previous version");
    graph.setFrozen("session", true);
    const before = yield* board;
    const failed = yield* Effect.flip(answer);
    assert.include(failed.message, "frozen");
    assert.equal(store.getItem(item.id)?.status, "open");
    assert.deepEqual(yield* board, before);
    graph.setFrozen("session", false);
    yield* answer;
    yield* Effect.flip(answer);
    assert.lengthOf(
      (yield* board).filter((text) => text.includes("Use the previous version")),
      1,
    );
  }),
);
