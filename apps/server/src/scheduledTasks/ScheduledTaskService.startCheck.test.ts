import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import { readScheduleChecks } from "../foreman/GoalService.ts";
import { GoalStore } from "../foreman/GoalStore.ts";
import { LIMITS } from "../foreman/Limits.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
let hub: string;
let goalStore: GoalStore;

vi.mock("../foreman/GoalService.ts", async (original) => ({
  ...(await original()),
  getPrimaryGoals: () => (goalStore ? { store: goalStore } : null),
}));

beforeEach(() => {
  hub = mkdtempSync(join(tmpdir(), "hub-"));
  goalStore = new GoalStore(join(hub, "goals.sqlite"));
  for (const { file, heading, text } of LIMITS) {
    mkdirSync(dirname(join(hub, file)), { recursive: true });
    writeFileSync(join(hub, file), `${heading}\n\n${text}\n`);
  }
  vi.stubEnv("FOREMAN_HUB", hub);
});
afterEach(() => {
  goalStore?.close();
  vi.unstubAllEnvs();
  rmSync(hub, { recursive: true, force: true });
});

// The check is a real process, so this runs on the real clock and drives each poll itself.
it.live("starts a due task only when its own check finds something", () =>
  Effect.gen(function* () {
    const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const prompts: string[] = [];
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Effect.suspend(() => {
            prompts.push(input.initialMessage?.text ?? "");
            return Effect.die("no session in a test");
          }),
        isNonGitProject: () => Effect.succeed(false),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    const answer = join(hub, "answer");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (more: object) =>
        Effect.flatMap(
          decodeInput({
            id: "scheduled-task:loop",
            title: "Loop",
            prompt: `Only when: echo looked; exit $(cat ${answer})\n\nReview it.`,
            enabled: true,
            schedule: { type: "interval", everyMs: 3_600_000 },
            projectId: "project-loop",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            ...more,
          }),
          service.upsert,
        );
      yield* save({});
      const due = Effect.gen(function* () {
        // Pausing and resuming also drops the poll's memory of when the next run is due.
        yield* service.setEnabled({ id: "scheduled-task:loop" as never, enabled: false });
        yield* service.setEnabled({ id: "scheduled-task:loop" as never, enabled: true });
        yield* sql`UPDATE scheduled_tasks SET next_run_at = '2026-01-01T00:00:00.000Z'`;
        yield* Effect.flatten(Ref.get(poll));
        for (let i = 0; i < 100; i++) {
          yield* Effect.sleep("30 millis");
          const [task] = (yield* service.list()).tasks;
          if (task!.lastRunStatus !== "running" && task!.nextRunAt! > "2026-06") return task!;
        }
        return yield* Effect.die("the task never moved on");
      });

      writeFileSync(answer, "75");
      expect(yield* due).toMatchObject({ runCount: 0, lastRunStatus: "never", lastRunAt: null });
      expect(prompts).toEqual([]);
      const skipped = readScheduleChecks(goalStore)["scheduled-task:loop"];
      expect(skipped).toMatchObject({ note: "looked" });
      expect(Date.parse(skipped!.at)).toBeGreaterThan(0);

      writeFileSync(answer, "0");
      expect(yield* due).toMatchObject({ runCount: 1 });
      expect(prompts).toEqual(["Review it.\n\nThe start check found:\nlooked"]);

      // A later skipped check records its own timestamp without overwriting the previous run stats.
      const beforeSkip = (yield* service.list()).tasks[0]!;
      writeFileSync(answer, "75");
      expect(yield* due).toMatchObject({
        runCount: beforeSkip.runCount,
        lastRunStatus: beforeSkip.lastRunStatus,
        lastRunAt: beforeSkip.lastRunAt,
      });
      const skippedAgain = readScheduleChecks(goalStore)["scheduled-task:loop"];
      expect(Date.parse(skippedAgain!.at)).toBeGreaterThanOrEqual(Date.parse(skipped!.at));

      // Started by hand, it runs although nothing is new.
      writeFileSync(answer, "75");
      yield* service.runNow({ id: "scheduled-task:loop" as never });
      expect(prompts).toHaveLength(2);

      // A task that may not run commands freely doesn't get to through its check either.
      yield* save({ runtimeMode: "approval-required" });
      yield* due;
      expect(prompts.at(-1)).toContain("Only when: echo looked");
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
