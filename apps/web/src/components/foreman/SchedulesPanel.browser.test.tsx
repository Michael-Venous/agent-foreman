import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("env-main");

const state = vi.hoisted(() => ({
  connected: true,
  canOperate: true,
  tasksResult: null as AsyncResult.AsyncResult<{
    readonly tasks: readonly ScheduledTask[];
    readonly timeZone: string;
  }> | null,
  toggle: vi.fn(),
  runNow: vi.fn(),
  remove: vi.fn(),
  setGoalsOpen: vi.fn(),
  setTasksTab: vi.fn(),
  open: true,
  tab: "schedules" as "goals" | "schedules",
  board: null as unknown,
  navigated: [] as Array<{ to: string; search?: Record<string, unknown> }>,
}));

const tasksAtom = Atom.make<
  AsyncResult.AsyncResult<
    { readonly tasks: readonly ScheduledTask[]; readonly timeZone: string },
    Error
  >
>(AsyncResult.initial());
const permissionAtom = Atom.make(true);

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original()),
  useNavigate: () => (opts: { to: string; search?: Record<string, unknown> }) => {
    state.navigated.push(opts);
  },
}));

vi.mock("~/state/entities", () => ({
  useVisibleThreadShells: () => [
    {
      id: ThreadId.make("thread-1"),
      environmentId,
      title: "Disk cleanup session",
      archivedAt: null,
    },
  ],
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () =>
    ({
      environmentId,
      label: "Main PC",
      connection: { phase: state.connected ? "connected" : "disconnected" },
      serverConfig: state.connected ? { environment: { platform: "linux" } } : null,
    }) as never,
}));

vi.mock("~/state/session", async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => state.canOperate,
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scheduledTasksLive: (() => tasksAtom) as never,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        permissionAtom: () => permissionAtom,
      },
      setScheduledTaskEnabled: { _tag: "toggle" } as never,
      runScheduledTaskNow: { _tag: "run" } as never,
      deleteScheduledTask: { _tag: "delete" } as never,
    },
  };
});

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (cmd: { _tag?: string }) => async (payload: unknown) => {
    if (cmd._tag === "toggle") return state.toggle(payload);
    if (cmd._tag === "run") return state.runNow(payload);
    if (cmd._tag === "delete") return state.remove(payload);
    return { _tag: "Success", value: undefined };
  },
}));

vi.mock("./goalsStore", () => ({
  useGoals: () => ({
    open: state.open,
    tab: state.tab,
    board: state.board,
    tree: null,
    error: null,
    closedFolders: new Set<string>(),
    picked: null,
  }),
  goalAction: vi.fn(async () => {}),
  pickGoal: vi.fn(),
  setGoalsOpen: (open: boolean) => state.setGoalsOpen(open),
  setTasksTab: (tab: "goals" | "schedules") => {
    state.tab = tab;
    state.setTasksTab(tab);
  },
  startCleanup: vi.fn(async () => {}),
  toggleFolder: vi.fn(),
}));

import "~/index.css";
import { render } from "../../../test/render";
import { GoalsButton, GoalsDrawer } from "./Goals";
import type { GoalBoard } from "./goalsStore";
import { SchedulesPanel } from "./SchedulesPanel";

const makeTask = (id: string, patch: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: ScheduledTaskId.make(id),
  title: id,
  prompt: `Run prompt for ${id}`,
  enabled: true,
  schedule: { type: "interval", everyMs: 3 * 60 * 60_000 },
  projectId: ProjectId.make("p1"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-12-25T00:00:00.000Z",
  updatedAt: "2026-12-25T00:00:00.000Z",
  nextRunAt: "2026-12-26T08:00:00.000Z",
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  ...patch,
});

const baseBoard: GoalBoard = {
  goals: [],
  managerId: "mgr-1",
  cleanup: {
    approved: false,
    running: false,
    last: null,
    offGraph: {
      enabled: true,
      minInactiveDays: 7,
      last: { at: "2026-12-26T00:00:00.000Z", minInactiveDays: 7, deleted: 4 },
    },
  },
  scheduleChecks: {
    "disk-sweep": { at: "2026-12-26T05:55:00.000Z", note: "nothing to do" },
  },
};

function setup(
  tasks: readonly ScheduledTask[],
  options: { connected?: boolean; canOperate?: boolean; error?: string } = {},
) {
  state.connected = options.connected ?? true;
  state.canOperate = options.canOperate ?? true;
  state.open = true;
  state.tab = "schedules";
  state.board = baseBoard;
  state.navigated = [];
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.runNow.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.remove.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.setGoalsOpen.mockReset();
  state.setTasksTab.mockReset();

  const registry = AtomRegistry.make();
  registry.set(permissionAtom, state.canOperate);
  registry.set(
    tasksAtom,
    options.error
      ? AsyncResult.fail(new Error(options.error))
      : AsyncResult.success({ tasks, timeZone: "America/New_York" }),
  );
  return registry;
}

describe("SchedulesPanel & Tasks drawer", () => {
  it("supports toggle, Run now, 2-step inline delete, edit link, and skipped start checks", async () => {
    await page.viewport(1280, 800);
    const sweep = makeTask("disk-sweep", {
      title: "Disk cleanup sweep",
      threadId: ThreadId.make("thread-1"),
      lastRunStatus: "succeeded",
      lastRunAt: "2026-12-26T02:00:00.000Z",
    });
    const failed = makeTask("weekly-look", {
      title: "Weekly look",
      lastRunStatus: "failed",
      lastRunError: "exit 1",
    });
    const webhook = makeTask("gh-hook", {
      title: "GitHub hook",
      schedule: { type: "webhook", signature: null },
      nextRunAt: null,
    });
    const registry = setup([sweep, failed, webhook]);
    const openedSessions: string[] = [];

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SchedulesPanel board={baseBoard} onOpenSession={(id) => openedSessions.push(id)} />
      </RegistryContext.Provider>,
    );

    // Grouping, skipped check line, and Session cleanup under BUILT IN.
    await expect.element(screen.getByText("NEEDS ATTENTION · 1")).toBeVisible();
    await expect.element(screen.getByText("REPEATING · 2")).toBeVisible();
    await expect.element(screen.getByText("BUILT IN")).toBeVisible();
    await expect.element(screen.getByText("Session cleanup")).toBeVisible();
    await expect.element(screen.getByText(/4 sessions deleted/)).toBeVisible();
    await expect.element(screen.getByText(/Checked .+ · nothing to do/)).toBeVisible();

    // Toggle switch calls setScheduledTaskEnabled.
    await screen.getByRole("switch", { name: "Pause Disk cleanup sweep" }).click();
    expect(state.toggle).toHaveBeenCalledWith({
      environmentId,
      input: { id: sweep.id, enabled: false },
    });

    // Expanding Disk cleanup sweep reveals prompt, target session link, Run now, Edit, and 2-step Delete.
    await screen.getByRole("button", { name: /Disk cleanup sweep/ }).click();
    await expect.element(screen.getByText("Run prompt for disk-sweep")).toBeVisible();

    await screen.getByRole("button", { name: "Disk cleanup session" }).click();
    expect(openedSessions).toEqual(["thread-1"]);

    await screen.getByRole("button", { name: "Run now" }).click();
    expect(state.runNow).toHaveBeenCalledWith({
      environmentId,
      input: { id: sweep.id },
    });

    await screen.getByRole("button", { name: "Edit" }).click();
    expect(state.navigated).toEqual([
      { to: "/settings/scheduled-tasks", search: { environmentId, taskId: sweep.id } },
    ]);

    // 2-step inline delete: first click asks for confirmation without deleting yet.
    await screen.getByRole("button", { name: "Delete" }).click();
    expect(state.remove).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Confirm delete" }).click();
    expect(state.remove).toHaveBeenCalledWith({
      environmentId,
      input: { id: sweep.id },
    });

    // Webhook row hides Run now when expanded.
    await screen.getByRole("button", { name: /GitHub hook/ }).click();
    await expect.element(screen.getByText("Run prompt for gh-hook")).toBeVisible();
    expect(
      Array.from(screen.container.querySelectorAll("button")).filter(
        (button) => button.textContent === "Run now",
      ).length,
    ).toBe(1);
  });

  it("disables controls when read-only and renders empty and offline states cleanly", async () => {
    const task = makeTask("nightly", { title: "Nightly check" });
    const readOnlyRegistry = setup([task], { canOperate: false });

    await using screen = await render(
      <RegistryContext.Provider value={readOnlyRegistry}>
        <SchedulesPanel board={baseBoard} onOpenSession={() => {}} />
      </RegistryContext.Provider>,
    );
    await expect
      .element(screen.getByRole("switch", { name: "Pause Nightly check" }))
      .toBeDisabled();
    await screen.getByRole("button", { name: /Nightly check/ }).click();
    await expect.element(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Delete" })).toBeDisabled();

    // Empty state
    const emptyRegistry = setup([]);
    await screen.rerender(
      <RegistryContext.Provider value={emptyRegistry}>
        <SchedulesPanel board={baseBoard} onOpenSession={() => {}} />
      </RegistryContext.Provider>,
    );
    await expect
      .element(screen.getByText("Nothing scheduled. Ask the manager, or add one."))
      .toBeVisible();

    // Offline state shows 1 line and no stale rows.
    const offlineRegistry = setup([task], { connected: false });
    await screen.rerender(
      <RegistryContext.Provider value={offlineRegistry}>
        <SchedulesPanel board={baseBoard} onOpenSession={() => {}} />
      </RegistryContext.Provider>,
    );
    await expect
      .element(screen.getByText("Environment offline. Reconnect to view scheduled tasks."))
      .toBeVisible();
    await expect.element(screen.getByText("Nightly check")).not.toBeInTheDocument();
  });

  it("stays clickable over /graph and closes drawer on Edit at phone width, with red failure dot on Tasks", async () => {
    await page.viewport(390, 844);
    const failed = makeTask("weekly-look", {
      title: "Weekly look",
      lastRunStatus: "failed",
      lastRunError: "exit 1",
    });
    const registry = setup([failed]);

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <GoalsButton />
        <GoalsDrawer overGraph />
      </RegistryContext.Provider>,
    );

    // Top button is labeled Tasks with a red failure dot; drawer uses z-[210] over /graph.
    await expect.element(screen.getByRole("button", { name: /Tasks/ })).toBeVisible();
    expect(document.querySelectorAll("[data-schedule-failed-dot]").length).toBeGreaterThanOrEqual(
      2,
    );

    // Expand and click Edit at phone width -> closes drawer and navigates to editor.
    await page.getByRole("button", { name: /Weekly look/ }).click();
    await page.getByRole("button", { name: "Edit" }).click();
    expect(state.setGoalsOpen).toHaveBeenCalledWith(false);
    expect(state.navigated).toEqual([
      { to: "/settings/scheduled-tasks", search: { environmentId, taskId: failed.id } },
    ]);
  });
});
