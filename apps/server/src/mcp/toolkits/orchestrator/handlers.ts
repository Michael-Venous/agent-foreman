import {
  CommandId,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadBrief,
  type OrchestratorMcpThreadListItem,
  ThreadId,
} from "@t3tools/contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { updateBrief, resourceReport, resourceCommand } from "../../../foreman/SessionBrief.ts";
import {
  getPrimaryNodeGraphStore,
  type NodeGraphAssignment,
  type NodeGraphSnapshot,
} from "../../../foreman/NodeGraphStore.ts";
import { goalRules } from "../../../foreman/GoalLive.ts";
import { STARTED, applyReport, taskReferences } from "../../../foreman/GoalEngine.ts";
import { isJob } from "../../../foreman/SubmittedJobs.ts";
import { deviceSession } from "../../../foreman/DeviceLineage.ts";
import { loansOf } from "../../../foreman/GoalLoans.ts";
import { hardwareLine } from "../../../foreman/GoalHardware.ts";
import {
  describeChange,
  describeGoals,
  getPrimaryGoals,
  goalAction,
  goalBatch,
} from "../../../foreman/GoalService.ts";
import { archivedNodes, removeArchivedNodes } from "../../../foreman/ArchivedNodes.ts";
import { buildNodeGraphTeamStatus } from "../../../foreman/NodeGraphTeamContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const groupsHidden = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.threadGroups !== true,
);
const withoutGroup = <T extends { readonly group?: unknown }>({ group: _, ...thread }: T): T =>
  // Group is optional, so what is left is still a T.
  thread as unknown as T;

type ListedThread = OrchestratorMcpThreadListItem | OrchestratorMcpThreadBrief;
/** Cuts a listed thread down to what finding it needs. An older linked machine sends all of it. */
export const briefThread = (
  thread: ListedThread,
  allProjects: boolean,
): OrchestratorMcpThreadBrief => ({
  threadId: thread.threadId,
  // A Markdown link already shows the title.
  ...(thread.link?.startsWith("[") ? {} : { title: thread.title }),
  ...(thread.link === undefined ? {} : { link: thread.link }),
  ...(allProjects && thread.projectId ? { projectId: thread.projectId } : {}),
  status: thread.status,
  model: thread.model,
  updatedAt: thread.updatedAt,
  ...(thread.waitingForInput ? { waitingForInput: true } : {}),
  ...(thread.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
  ...(thread.pinned ? { pinned: true } : {}),
  ...(thread.settled ? { settled: true } : {}),
  ...(thread.snoozed ? { snoozed: true } : {}),
  ...(thread.group ? { group: thread.group } : {}),
  ...(thread.parentThreadId ? { parentThreadId: thread.parentThreadId } : {}),
  ...(thread.openPullRequestCount ? { openPullRequestCount: thread.openPullRequestCount } : {}),
});

const goalsFailure = (error: unknown) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: error instanceof Error ? error.message : String(error),
  });
const goalsCaller = Effect.fnUntraced(function* (tool: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = yield* McpInvocationContext.requireThreadScope(scope, tool);
  const goals = getPrimaryGoals();
  if (!goals) return yield* goalsFailure("The goal board is not running.");
  return { goals, threadId: String(caller.thread.threadId) };
});

const handlers = {
  goals: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { goals, threadId } = yield* goalsCaller("goals");
      const { changes = [], ...change } = input;
      const { action } = change;
      if (action === "board" && input.taskId && !input.goalId) {
        const result = taskReferences(goals.store, threadId, input.taskId, input.text);
        return result === null
          ? yield* goalsFailure("Choose a task assigned to this session.")
          : { result };
      }
      if (action === "board") {
        const globalManager = goals.store.getMeta("manager");
        const list = input.goalId
          ? goals.store.listGoals({ goalId: input.goalId })
          : goals.store.listGoals({ finished: 5 });
        const forManager =
          threadId === globalManager ||
          (input.goalId !== undefined && list.some((g) => g.managerId === threadId));
        return {
          result: describeGoals(
            list,
            yield* goals.sessionNames,
            input.goalId !== undefined,
            loansOf(goals.store),
            forManager,
          ),
        };
      }
      if (action === "agreed") {
        const goal = goals.store.getGoal(input.goalId ?? "");
        return goal
          ? { result: goalRules.describeAgreed(goals.store, goal) }
          : yield* goalsFailure("Choose a goal with goalId.");
      }
      const actor = { kind: "session", threadId } as const;
      const saved = yield* (
        action === "batch"
          ? goalBatch(goals, changes, actor)
          : Effect.map(goalAction(goals, { ...change, action }, actor), (one) => [one])
      ).pipe(Effect.mapError(goalsFailure));
      const names = yield* goals.sessionNames;
      return {
        result: saved
          .map((one, i) =>
            [...(saved.length > 1 ? [`#${i + 1}`] : []), describeChange(goals.store, one, names)].join(" "),
          )
          .join("\n"),
      };
    }),
  ),
  goal_report: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { goals, threadId } = yield* goalsCaller("goal_report");
      const report = Effect.try({
        try: () => {
          const goalId = goals.store.taskForThread(threadId)?.goalId;
          const manager =
            (goalId && goals.store.getGoal(goalId)?.managerId) || goals.store.getMeta("manager");
          const chats = [...new Set([threadId, ...(manager ? [manager] : [])])];
          return applyReport(goals.store, threadId, input, Date.now(), goals.said(chats));
        },
        catch: goalsFailure,
      });
      const result = yield* goals.together(report);
      yield* goals.kick;
      return { result };
    }),
  ),
  update_brief: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "update_brief");
      const store = getPrimaryNodeGraphStore();
      if (!store || (!input.objective && !input.milestone))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Supply an objective or milestone for this session.",
        });
      return updateBrief(store, caller.thread.threadId, input.objective, input.milestone);
    }),
  ),
  t3_resources: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_resources");
      const id = caller.thread.threadId;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const owner = yield* deviceSession(id, (threadId) =>
        threads
          .getThreadShell(ThreadId.make(threadId))
          .pipe(Effect.map((shell) => shell?.lineage ?? null)),
      ).pipe(Effect.orElseSucceed(() => id));
      const task = getPrimaryGoals()?.store.taskForThread(owner);
      const running = task && STARTED.has(task.status) ? task : null;
      const planned = running && hardwareLine(running);
      const report = yield* Effect.promise(() => resourceReport(id, planned !== null));
      const mine = running?.shared ? running.devices : running?.has;
      if (planned && !mine?.length)
        return { status: `${planned}\n${report}`, run: "None: this session has no device now." };
      return {
        status: planned ? `${planned}\n${report}` : report,
        run: resourceCommand(
          id,
          input.target ?? (planned ? mine!.join(",") : undefined),
          input.task,
          input.eta,
          input.profile,
          input.background,
        ),
      };
    }),
  ),

  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.delegateTask(scope, input);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      const awaited = input.waiting ?? true;
      const store = getPrimaryGoals()?.store;
      const threadId = caller.thread.threadId;
      const pending = !awaited && store ? store.jobWaitsOf(threadId) : [];
      const jobs = store ? input.taskIds.filter((id) => pending.includes(id) || isJob(id)) : [];
      const taskIds = input.taskIds.filter((id) => !jobs.includes(id));
      // A failed mixed request must not leave an unexpected wake behind.
      const saveJobs = () => {
        if (!store || !jobs.length) return;
        if (awaited) store.addJobWait(threadId, jobs);
        else store.dropJobWaits(threadId, jobs);
      };
      if (taskIds.length === 0) {
        saveJobs();
        return { matched: jobs, unmatched: [] };
      }
      if (!scope.capabilities.has("background-wait"))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "This provider supports submitted job IDs only. Check the job IDs and board availability.",
        });
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds,
          awaited,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.map((found) => {
            saveJobs();
            return { ...found, matched: [...jobs, ...found.matched] };
          }),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unmatched"
                    ? "task_not_found"
                    : cause.reason === "unsupported" || cause.reason === "user_action_unsupported"
                      ? "invalid_request"
                      : "orchestration_error",
                message: cause.message,
              }),
          ),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(
      ({ scheduledTaskId, prompt, title, schedule, enabled, freshSession, bindToCurrentThread }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            prompt,
            title,
            schedule,
            enabled,
            freshSession,
            bindToCurrentThread,
          });
        }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const { detail, ...query } = input;
        const listed = yield* service.listThreads(scope, {
          ...query,
          includeSubagents: input.includeSubagents === true,
        });
        const threads: ReadonlyArray<ListedThread> =
          detail === "full"
            ? listed.threads
            : listed.threads.map((t) => briefThread(t, input.allProjects === true));
        return { ...listed, threads };
      }),
    ),
    (input, _environmentId, listed) =>
      Effect.map(groupsHidden, (hidden) => {
        const threads: ReadonlyArray<ListedThread> = hidden
          ? listed.threads.map((t) => withoutGroup(t))
          : listed.threads;
        return {
          ...listed,
          threads:
            input.detail === "full"
              ? threads
              : threads.map((t) => briefThread(t, input.allProjects === true)),
        };
      }),
  ),
  t3_thread_read: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.readThread(scope, input);
      }),
    ),
    (_input, _environmentId, read) =>
      Effect.map(groupsHidden, (hidden) =>
        hidden ? { ...read, thread: withoutGroup(read.thread) } : read,
      ),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        return yield* remote.followUp(scope, environmentId, input, sent);
      }),
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_thread_handoff: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const handoff = yield* ThreadHandoff.ThreadHandoff;
        // An agent only asks: the user confirms in the thread and picks the machine.
        const proposed = yield* handoff
          .propose(scope, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error.reason === "not_found"
                      ? "thread_not_found"
                      : error.reason === "refused"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        return {
          state: "proposed" as const,
          environmentId: proposed.environmentId ?? null,
          label: proposed.label ?? null,
          message: `The user was asked to confirm the move${
            proposed.label === undefined ? "" : ` to ${proposed.label}`
          } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
        };
      }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
  t3_thread_force_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.forceStopThread(scope, input);
      }),
  ),
  foreman_node_graph: McpToolAccess.either(
    (input) =>
      input.action === "snapshot" ||
      input.action === "subtree" ||
      input.action === "status" ||
      input.action === "archived",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const store = getPrimaryNodeGraphStore();
        if (!store) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "T3 Code Node Graph store is not initialized.",
          });
        }
        const wsId = input.workspaceId ?? null;
        const snap = store.getSnapshot(wsId);
        const ownerId = input.ownerId ?? (scope.thread?.threadId ? String(scope.thread.threadId) : "");
        const baseResult = (currentSnap: NodeGraphSnapshot) => ({
          workspaceId: currentSnap.workspaceId,
          activeWorkspaceId: currentSnap.activeWorkspaceId,
          nodes: currentSnap.nodes.map((n) => n.nodeId),
          edges: currentSnap.edges.map((e) => ({
            owner: e.owner,
            child: e.child,
            reportMode: e.reportMode,
          })),
          frozenIds: Object.keys(currentSnap.frozen),
          activeAssignments: currentSnap.assignments
            .filter((a) => a.status === "active")
            .map((a) => ({
              id: a.id,
              batchId: a.batchId,
              ownerId: a.ownerId,
              childId: a.childId,
              status: a.status,
            })),
        });

        if (input.action === "subtree") {
          const subtreeIds = ownerId ? [...store.getSubtree(ownerId, wsId)] : [];
          return { ...baseResult(snap), subtreeIds };
        }
        if (input.action === "archived") {
          const archived = yield* Effect.try({
            try: () => archivedNodes(store, getPrimaryGoals()?.store ?? null, wsId),
            catch: goalsFailure,
          });
          return { ...baseResult(snap), archived };
        }
        if (input.action === "status") {
          if (!ownerId) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "status requires ownerId when called outside a thread.",
            });
          }
          const team = yield* buildNodeGraphTeamStatus({
            ownerId,
            workspaceId: wsId,
            includeSubtree: input.includeSubtree === true,
            store,
            loadRecords: (childThreadId) =>
              threadManagement.getThreadRecords(childThreadId, [
                "runs",
                "messages",
                "runtimeRequests",
              ]),
          });
          return {
            ...baseResult(snap),
            team: [...team],
          };
        }
        return baseResult(snap);
      }),
    ),
    McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const store = getPrimaryNodeGraphStore();
        if (!store) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "T3 Code Node Graph store is not initialized.",
          });
        }
        const wsId = input.workspaceId ?? null;
        const ownerId = input.ownerId ?? (scope.thread?.threadId ? String(scope.thread.threadId) : "");
        const baseResult = (currentSnap: NodeGraphSnapshot) => ({
          workspaceId: currentSnap.workspaceId,
          activeWorkspaceId: currentSnap.activeWorkspaceId,
          nodes: currentSnap.nodes.map((n) => n.nodeId),
          edges: currentSnap.edges.map((e) => ({
            owner: e.owner,
            child: e.child,
            reportMode: e.reportMode,
          })),
          frozenIds: Object.keys(currentSnap.frozen),
          activeAssignments: currentSnap.assignments
            .filter((a) => a.status === "active")
            .map((a) => ({
              id: a.id,
              batchId: a.batchId,
              ownerId: a.ownerId,
              childId: a.childId,
              status: a.status,
            })),
        });

        if (input.action === "connect") {
          const child = input.childId ?? "";
          if (!ownerId || !child) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "connect requires ownerId and childId.",
            });
          }
          const snap = store.connectEdge(ownerId, child, {
            workspaceId: wsId,
            ...(input.reportMode === undefined ? {} : { reportMode: input.reportMode }),
            createdBy: "agent",
          });
          return baseResult(snap);
        }

        if (input.action === "disconnect") {
          const child = input.childId ?? "";
          if (!child) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "disconnect requires childId.",
            });
          }
          const snap = store.disconnectEdge(child, wsId);
          return baseResult(snap);
        }

        if (input.action === "remove_archived") {
          if (!input.childIds?.length)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "remove_archived requires childIds, taken from the archived preview.",
            });
          const { archived, removedIds } = yield* Effect.try({
            try: () =>
              removeArchivedNodes(store, getPrimaryGoals()?.store ?? null, {
                workspaceId: wsId,
                nodeIds: input.childIds!,
              }),
            catch: goalsFailure,
          });
          return { ...baseResult(store.getSnapshot(wsId)), archived, removedIds };
        }

        if (input.action === "set_report_mode") {
          const child = input.childId ?? "";
          if (!child || !input.reportMode) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "set_report_mode requires childId and reportMode.",
            });
          }
          const snap = yield* Effect.try({
            try: () => store.setEdgeReportMode(child, input.reportMode!, wsId),
            catch: (error) =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error instanceof Error ? error.message : String(error),
              }),
          });
          return baseResult(snap);
        }

        if (input.action === "freeze" || input.action === "unfreeze") {
          const nodeId = input.nodeId ?? input.childId ?? "";
          if (!nodeId) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `${input.action} requires nodeId.`,
            });
          }
          const snap = store.setFrozen(nodeId, input.action === "freeze", input.reason ?? null);
          return baseResult(snap);
        }

        if (input.action === "cancel_assignment") {
          const cancelled: Array<NodeGraphAssignment> = [];
          const reason = input.reason ?? "Cancelled by manager";
          if (input.assignmentId) {
            const item = store.cancelAssignment(input.assignmentId, reason);
            if (item) cancelled.push(item);
          } else if (input.batchId) {
            cancelled.push(...store.cancelBatch(input.batchId, reason));
          } else if (input.childId) {
            cancelled.push(...store.cancelActiveAssignmentsForChild(input.childId, reason, wsId));
          } else {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "cancel_assignment requires assignmentId, batchId, or childId.",
            });
          }
          if (input.interrupt !== false) {
            for (const item of cancelled) {
              const childThreadId = ThreadId.make(item.childId);
              const record = yield* threadManagement
                .getThreadRecords(childThreadId, [])
                .pipe(Effect.option);
              if (Option.isNone(record) || record.value.thread.deletedAt !== null) continue;
              yield* threadManagement
                .interruptThread({
                  projectId: record.value.thread.projectId,
                  commandId: CommandId.make(`foreman-graph-cancel:${item.id}:${Date.now()}`),
                  threadId: childThreadId,
                  reason,
                })
                .pipe(Effect.ignore);
            }
          }
          return {
            ...baseResult(store.getSnapshot(wsId)),
            cancelledAssignmentIds: cancelled.map((c) => c.id),
          };
        }

        if (input.action === "dispatch") {
          if (!ownerId) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "dispatch requires an owning thread (or explicit ownerId).",
            });
          }
          const snap = store.getSnapshot(wsId);
          const resolvedTargets: Array<{
            readonly childId: string;
            readonly task: string;
            readonly title?: string | undefined;
          }> = [];
          if (input.targets && input.targets.length > 0) {
            for (const t of input.targets) {
              resolvedTargets.push({ childId: t.childId, task: t.task, title: t.title });
            }
          } else {
            const sharedTask = input.task;
            if (!sharedTask) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "dispatch requires `targets` or `task`.",
              });
            }
            let ids: ReadonlyArray<string> = [];
            if (input.childIds && input.childIds.length > 0) {
              ids = input.childIds;
            } else if (input.childId) {
              ids = [input.childId];
            } else if (input.junctionId) {
              const routed = snap.edges
                .filter((e) => e.owner === ownerId && e.via === input.junctionId)
                .map((e) => e.child);
              const junction = snap.junctions.find((j) => j.id === input.junctionId);
              ids =
                routed.length > 0
                  ? routed
                  : (junction?.targets ?? []).filter((t) =>
                      snap.edges.some((e) => e.owner === ownerId && e.child === t),
                    );
            } else {
              ids = store.getChildren(ownerId, snap.workspaceId).map((e) => e.child);
            }
            const uniqueIds = Array.from(new Set(ids));
            for (const cid of uniqueIds) {
              resolvedTargets.push({ childId: cid, task: sharedTask, title: input.title });
            }
          }

          if (resolvedTargets.length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "No wired target children found for dispatch. Connect children in the Node Graph first or specify wired targets.",
            });
          }

          const allowedSubtree = new Set(store.getSubtree(ownerId, snap.workspaceId));
          const unwired = resolvedTargets
            .map((t) => t.childId)
            .filter((cid) => !allowedSubtree.has(cid));
          if (unwired.length > 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Refused dispatch to unwired thread(s): ${unwired.join(", ")}. Connect them under ${ownerId} in the Node Graph first.`,
            });
          }

          const ownerThreadId = ThreadId.make(ownerId);
          const ownerRecord = yield* threadManagement
            .getThreadRecords(ownerThreadId, [])
            .pipe(Effect.option);
          const ownerTitle =
            Option.isSome(ownerRecord) && ownerRecord.value.thread.title?.trim()
              ? ownerRecord.value.thread.title.trim()
              : ownerId.slice(0, 8);

          const barrier = input.barrier ?? resolvedTargets.length > 1;
          const batch = store.createBatch({
            workspaceId: snap.workspaceId,
            ownerId,
            barrier,
          });
          const sendMode = input.mode ?? "auto";
          const dispatched: Array<{
            readonly assignmentId: string;
            readonly childId: string;
            readonly title: string;
            readonly runId: string | null;
            readonly delivery: "started" | "queued" | "steered" | "restarted" | null;
            readonly status: "active" | "blocked_frozen" | "failed";
            readonly error?: string;
          }> = [];

          for (const target of resolvedTargets) {
            const childThreadId = ThreadId.make(target.childId);
            const frozen = store.getFrozen(target.childId);
            const childRecordOpt = yield* threadManagement
              .getThreadRecords(childThreadId, ["runtimeRequests"])
              .pipe(Effect.option);
            const childTitle =
              target.title ??
              (Option.isSome(childRecordOpt) && childRecordOpt.value.thread.title?.trim()
                ? childRecordOpt.value.thread.title.trim()
                : target.childId.slice(0, 8));

            if (frozen !== null) {
              const reason = `Frozen${frozen.reason ? ` (${frozen.reason})` : ""}`;
              const blocked = store.createAssignment({
                batchId: batch.id,
                workspaceId: snap.workspaceId,
                ownerId,
                childId: target.childId,
                prompt: target.task,
                title: childTitle,
                status: "blocked_frozen",
                error: reason,
              });
              dispatched.push({
                assignmentId: blocked.id,
                childId: target.childId,
                title: childTitle,
                runId: null,
                delivery: null,
                status: "blocked_frozen",
                error: reason,
              });
              continue;
            }

            if (
              Option.isNone(childRecordOpt) ||
              childRecordOpt.value.thread.deletedAt !== null ||
              childRecordOpt.value.thread.archivedAt !== null
            ) {
              const failed = store.createAssignment({
                batchId: batch.id,
                workspaceId: snap.workspaceId,
                ownerId,
                childId: target.childId,
                prompt: target.task,
                title: childTitle,
                status: "failed",
                error: "Target thread is unavailable or archived.",
              });
              dispatched.push({
                assignmentId: failed.id,
                childId: target.childId,
                title: childTitle,
                runId: null,
                delivery: null,
                status: "failed",
                error: "Target thread is unavailable or archived.",
              });
              continue;
            }

            const blockingQuestion = childRecordOpt.value.runtimeRequests.find(
              (req) =>
                req.status === "pending" &&
                req.kind === "user_input" &&
                req.responseCapability.type === "live",
            );
            if (blockingQuestion) {
              const errMsg = `Child is waiting on a live question (requestId ${blockingQuestion.id}). Answer it via t3_pending_request before dispatching.`;
              const failed = store.createAssignment({
                batchId: batch.id,
                workspaceId: snap.workspaceId,
                ownerId,
                childId: target.childId,
                prompt: target.task,
                title: childTitle,
                status: "failed",
                error: errMsg,
              });
              dispatched.push({
                assignmentId: failed.id,
                childId: target.childId,
                title: childTitle,
                runId: null,
                delivery: null,
                status: "failed",
                error: errMsg,
              });
              continue;
            }

            const assignment = store.createAssignment({
              batchId: batch.id,
              workspaceId: snap.workspaceId,
              ownerId,
              childId: target.childId,
              prompt: target.task,
              title: childTitle,
              status: "active",
            });

            const promptText = `[Manager assignment ${assignment.id} from ${ownerTitle}]\n${target.task}`;
            const sendOutcome = yield* threadManagement
              .sendToThread({
                projectId: childRecordOpt.value.thread.projectId,
                commandId: CommandId.make(`foreman-graph-dispatch:${assignment.id}`),
                messageId: MessageId.make(`foreman-graph-dispatch:${assignment.id}`),
                threadId: childThreadId,
                senderThreadId: ownerThreadId,
                text: promptText,
                attachments: [],
                mode: sendMode,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(
                Effect.map((res) => ({ ok: true as const, res })),
                Effect.catch((cause) =>
                  Effect.succeed({
                    ok: false as const,
                    error: cause instanceof Error ? cause.message : String(cause),
                  }),
                ),
              );

            if (sendOutcome.ok) {
              store.updateAssignmentRun(assignment.id, String(sendOutcome.res.run.id));
              dispatched.push({
                assignmentId: assignment.id,
                childId: target.childId,
                title: childTitle,
                runId: String(sendOutcome.res.run.id),
                delivery: sendOutcome.res.delivery,
                status: "active",
              });
            } else {
              store.recordAssignmentTerminal(assignment.id, "failed", null, sendOutcome.error);
              dispatched.push({
                assignmentId: assignment.id,
                childId: target.childId,
                title: childTitle,
                runId: null,
                delivery: null,
                status: "failed",
                error: sendOutcome.error,
              });
            }
          }

          const activeDispatched = dispatched.filter((d) => d.status === "active").length;
          if (activeDispatched === 0) {
            store.markAssignmentsDelivered(
              dispatched.map((d) => d.assignmentId),
              batch.id,
              true,
            );
          }

          return {
            ...baseResult(store.getSnapshot(snap.workspaceId)),
            batchId: batch.id,
            barrier,
            dispatched,
            note:
              activeDispatched === 0
                ? "No assignments started (see dispatched errors/frozen statuses)."
                : barrier && activeDispatched > 1
                  ? `Dispatched ${activeDispatched} assignments in wait-for-all batch ${batch.id}. One combined report will arrive automatically when all finish (failures and blockers escalate immediately). Do not poll.`
                  : `Dispatched ${activeDispatched} assignment${activeDispatched === 1 ? "" : "s"} (batch ${batch.id}). Results will report back automatically when done. Do not poll.`,
          };
        }

        return baseResult(store.getSnapshot(wsId));
      }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
