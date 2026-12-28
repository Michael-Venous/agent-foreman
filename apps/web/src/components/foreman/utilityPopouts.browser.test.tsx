import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { TasksPage } from "./Goals";
import { setGoalsOpen, toggleFolder } from "./goalsStore";
import {
  getT3WindowId,
  readWindowPinned,
  setWindowPinned,
  SYSTEMS_POPOUT_NAME,
  TASKS_POPOUT_NAME,
  useNodesPopoutController,
} from "./nodesPopoutBridge";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  readGraph: vi.fn(),
  readBoard: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock("./nodeGraphApi", async (original) => ({
  ...(await original<typeof import("./nodeGraphApi")>()),
  nodeGraphApi: { get: mocks.readGraph },
  requestJson: mocks.readBoard,
}));
vi.mock("~/state/entities", () => ({ useVisibleThreadShells: () => [] }));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-1",
  usePrimaryEnvironment: () => null,
}));

const originalName = window.name;
const originalUrl = window.location.href;
const saved = new Map(
  [sessionStorage, localStorage].map((storage) => [
    storage,
    new Map(
      [
        "foreman:window-pinned",
        "foreman:window-owner-id",
        "t3:goals-open",
        "t3:tasks-queue-view",
        "t3:tasks-layout",
        "t3:goal-folders",
        "t3:node-graph-folders",
      ].map((key) => [key, storage.getItem(key)]),
    ),
  ]),
);
afterEach(() => {
  window.name = originalName;
  window.history.replaceState(window.history.state, "", originalUrl);
  for (const [storage, values] of saved)
    for (const [key, value] of values)
      if (value == null) storage.removeItem(key);
      else storage.setItem(key, value);
  vi.clearAllMocks();
});

function Controller() {
  useNodesPopoutController(null);
  return null;
}

function switchThread() {
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      data: {
        type: "foreman:open-thread",
        environmentId: "env",
        threadId: "next",
        targetOwnerId: getT3WindowId(),
        nonce: "change",
      },
    }),
  );
}

it("keeps Systems pinned even when it inherits the unpinned opener's window ID and storage", async () => {
  setWindowPinned(false);
  window.name = SYSTEMS_POPOUT_NAME;
  await using screen = await render(<Controller />);
  switchThread();
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(readWindowPinned()).toBe(true);
});

it("keeps a reloaded Systems pop-out pinned without pinning a regular Systems page", () => {
  window.name = "";
  setWindowPinned(false);
  window.history.replaceState(window.history.state, "", "/systems?popout=1");
  expect(readWindowPinned()).toBe(true);
  window.history.replaceState(window.history.state, "", "/systems");
  expect(readWindowPinned()).toBe(false);
});

it("still lets the main chat follow Nodes", async () => {
  window.name = "";
  setWindowPinned(false);
  await using screen = await render(<Controller />);
  switchThread();
  expect(mocks.navigate).toHaveBeenCalledWith(
    expect.objectContaining({ params: { environmentId: "env", threadId: "next" } }),
  );
});

it("loads open goals and their folders on the Tasks page after the opener closes the drawer", async () => {
  localStorage.removeItem("t3:tasks-queue-view");
  localStorage.removeItem("t3:tasks-layout");
  setGoalsOpen(false);
  window.name = TASKS_POPOUT_NAME;
  setWindowPinned(false);
  expect(readWindowPinned()).toBe(true);
  const goal = {
    id: "g-one",
    title: "Alpine",
    result: "Make terrain",
    rank: 1,
    status: "active",
    items: [],
    after: [],
    proofs: [],
    doneWhen: [{ id: "r-one", text: "Pass the ridge check", met: false }],
    boundaries: "Keep the original terrain",
    tasks: [
      {
        id: "t-one",
        threadId: "studio",
        status: "working",
        kind: "work",
        title: "Edit terrain heights",
      },
    ],
  };
  mocks.readBoard.mockResolvedValue({
    goals: [goal, { ...goal, id: "g-done", status: "done", tasks: [] }],
    managerId: null,
    cleanup: { approved: false, running: false, last: null },
  });
  mocks.readGraph.mockResolvedValue({
    nodes: [{ nodeId: "studio" }],
    legacyMeta: {},
    annotations: [
      {
        kind: "frame",
        id: "dev",
        members: ["studio"],
        text: "Addon Dev",
        width: 260,
        height: 130,
        x: 0,
        y: 0,
      },
    ],
  });
  await using screen = await render(<TasksPage />, { router: "/tasks?owner=main" });
  await expect.element(page.getByText("Done · 1")).toBeVisible();
  expect(mocks.readGraph).toHaveBeenCalled();
  await expect.element(page.getByRole("button", { name: /Addon Dev, 1 goal/ })).toBeVisible();
  mocks.readGraph.mockResolvedValue({
    nodes: [{ nodeId: "studio" }],
    legacyMeta: {},
    annotations: [
      {
        kind: "frame",
        id: "dev",
        members: ["studio"],
        text: "Blender",
        width: 260,
        height: 130,
        x: 0,
        y: 0,
      },
    ],
  });
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(page.getByRole("button", { name: /Blender, 1 goal/ })).toBeVisible();
  const folder = page.getByRole("button", { name: /Blender, 1 goal/ });
  toggleFolder("dev", "graph");
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  await folder.click();
  toggleFolder("dev", "graph");
  await expect.element(folder).toHaveAttribute("aria-expanded", "false");
  expect(JSON.parse(localStorage.getItem("t3:node-graph-folders")!).closed).toEqual([]);
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await expect
    .element(
      page
        .getByRole("region", { name: "Active" })
        .getByText("Edit terrain heights", { exact: true }),
    )
    .toBeVisible();
  expect(localStorage.getItem("t3:tasks-layout")).toBe(JSON.stringify("queue"));
  await page.getByRole("button", { name: "Goals", exact: true }).click();
  const main = page.getByRole("region", { name: "Main goals" });
  await expect.element(main.getByText("Alpine", { exact: true })).toBeVisible();
  // Progress is in the opened goal. The card has its name, status and next step.
  await expect.element(main.getByText("0 of 1 done")).not.toBeInTheDocument();
  await expect
    .element(main.getByRole("button", { name: "Pause “Edit terrain heights”" }))
    .not.toBeInTheDocument();
  await main.getByText("Alpine", { exact: true }).click();
  const task = main.getByText("Edit terrain heights", { exact: true });
  const requirement = main.getByText("Pass the ridge check");
  await expect.element(task).not.toBeVisible();
  await expect.element(requirement).not.toBeVisible();
  await expect.element(main.getByText("Keep the original terrain")).not.toBeVisible();
  await main.getByText("Done when", { exact: true }).click();
  await expect.element(requirement).toBeVisible();
  await expect.element(task).not.toBeVisible();
  await main.getByText("Tasks and sessions", { exact: true }).click();
  await expect.element(task).toBeVisible();
  await main.getByText("Done when", { exact: true }).click();
  await expect.element(requirement).not.toBeVisible();
  await expect.element(task).toBeVisible();
  await main.getByText("Alpine", { exact: true }).click();
  await page.getByRole("button", { name: "Folders", exact: true }).click();
  await expect.element(page.getByRole("button", { name: /Blender, 1 goal/ })).toBeVisible();
  await expect.element(folder).toHaveAttribute("aria-expanded", "false");
  expect(localStorage.getItem("t3:goals-open")).toBe("0");
});
