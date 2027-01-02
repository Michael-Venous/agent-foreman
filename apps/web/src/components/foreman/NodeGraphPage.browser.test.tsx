import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import "~/index.css";
import { render } from "../../../test/render";
import type { NodeGraphSnapshot } from "./nodeGraphApi";

const mocks = vi.hoisted(() => ({
  shells: [] as ReadonlyArray<unknown>,
  listeners: new Set<() => void>(),
  readGraph: vi.fn(),
  addNode: vi.fn(),
  goals: [] as ReadonlyArray<unknown>,
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => {},
}));
vi.mock("../sidebar/mainAppLocation", () => ({ useCloseAppModal: () => () => {} }));
vi.mock("~/state/entities", () => ({
  useProjects: () => [],
  useVisibleThreadShells: () => [],
  useThreadShells: () =>
    useSyncExternalStore(
      (listener) => {
        mocks.listeners.add(listener);
        return () => mocks.listeners.delete(listener);
      },
      () => mocks.shells,
    ),
}));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-1",
  usePrimaryEnvironment: () => null,
  useEnvironmentProviders: () => [],
}));
vi.mock("~/state/threads", () => ({ threadEnvironment: {} }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("./nodeGraphApi", async (original) => ({
  ...(await original<typeof import("./nodeGraphApi")>()),
  nodeGraphApi: { get: mocks.readGraph, addNode: mocks.addNode },
  requestJson: vi.fn(async () => ({ goals: mocks.goals })),
}));

import { NodeGraphPage } from "./NodeGraphPage";

const graph: NodeGraphSnapshot = {
  activeWorkspaceId: "",
  workspaceId: "",
  workspaces: [],
  nodes: [],
  edges: [],
  junctions: [],
  annotations: [],
  frozen: {},
  legacyMeta: {},
  hapiDbAvailable: false,
};

let frames: Array<FrameRequestCallback> = [];
const nextFrame = () => {
  const due = frames;
  frames = [];
  for (const run of due) run(performance.now());
};
/** A session changes, which renders the map again. */
const sessionUpdate = () =>
  flushSync(() => {
    mocks.shells = [];
    for (const listener of mocks.listeners) listener();
  });

// The page remembers each map's view, so every test opens its own.
let map = 0;
const viewKey = () => `foreman-node-view-v1:map-${map}`;

beforeEach(() => {
  map += 1;
  const workspaceId = `map-${map}`;
  mocks.readGraph.mockResolvedValue({ ...graph, activeWorkspaceId: workspaceId, workspaceId });
  localStorage.setItem(viewKey(), JSON.stringify({ x: 80, y: 80, scale: 1 }));
});
afterEach(() => {
  vi.restoreAllMocks();
  mocks.goals = [];
  mocks.shells = [];
  localStorage.removeItem(viewKey());
  frames = [];
});

async function openMap() {
  const screen = await render(
    <div style={{ width: 400, height: 600, display: "flex", flexDirection: "column" }}>
      <NodeGraphPage />
    </div>,
  );
  const world = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>(".origin-top-left");
    const workspace = document.querySelector<HTMLSelectElement>("[aria-label='Workspace']");
    if (!found || !workspace || !found.style.transform.startsWith("translate3d(80px"))
      throw new Error("no map");
    return found;
  });
  const canvas = world.parentElement!;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((run) => frames.push(run));
  const touch = (type: string, pointerId: number, clientX: number, clientY: number) =>
    canvas.dispatchEvent(
      new PointerEvent(type, {
        pointerId,
        clientX,
        clientY,
        pointerType: "touch",
        bubbles: true,
        cancelable: true,
        button: type === "pointermove" ? -1 : 0,
      }),
    );
  const view = () => {
    const matrix = new DOMMatrix(world.style.transform);
    return { x: Math.round(matrix.e), y: Math.round(matrix.f), scale: matrix.a };
  };
  return { screen, canvas, touch, view };
}

it("keeps a touch pan in place when a session update arrives before its frame", async () => {
  const { screen, touch, view } = await openMap();
  await using _ = screen;
  const start = view();
  touch("pointerdown", 1, 200, 300);
  for (const moved of [20, 40, 60]) {
    touch("pointermove", 1, 200 + moved, 300);
    sessionUpdate();
    nextFrame();
    expect(view()).toEqual({ ...start, x: start.x + moved });
  }
  sessionUpdate();
  flushSync(() => touch("pointerup", 1, 260, 300));
  sessionUpdate();
  expect(view()).toEqual({ ...start, x: start.x + 60 });
});

it("keeps a pinch in place when a session update arrives before its frame", async () => {
  const { screen, touch, view } = await openMap();
  await using _ = screen;
  touch("pointerdown", 1, 150, 300);
  touch("pointerdown", 2, 250, 300);
  touch("pointermove", 2, 350, 300);
  sessionUpdate();
  nextFrame();
  const pinched = view();
  expect(pinched.scale).toBe(2);
  sessionUpdate();
  flushSync(() => touch("pointerup", 2, 350, 300));
  expect(view()).toEqual(pinched);
});

it("keeps every wheel step when session updates arrive between them", async () => {
  const { screen, canvas, view } = await openMap();
  await using _ = screen;
  for (const step of [1, 2, 3]) {
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        clientX: 200,
        clientY: 300,
        bubbles: true,
        cancelable: true,
      }),
    );
    sessionUpdate();
    nextFrame();
    expect(view().scale).toBeCloseTo(Math.exp(0.15 * step), 3);
  }
  const zoomed = view();
  // The zoom commits once the wheel rests.
  await vi.waitFor(() => expect(document.body.textContent).toContain("157%"));
  expect(view()).toEqual(zoomed);
});

it("names a goal's session by its task and goal while its live record is missing", async () => {
  const id = "goal-session:goal:t-1:0:spawn:0";
  const session = { temporary: true, after: [], ownerGate: false, wait: null, summary: null };
  mocks.goals = [
    {
      ...{ id: "g", title: "Launch the shop", result: "Live", doneWhen: [], boundaries: "" },
      ...{ approach: "", check: true, after: [], place: null, managerId: null, rank: 1 },
      ...{ status: "active", summary: null, finishedAt: null, items: [], proofs: [] },
      tasks: [
        {
          ...{ ...session, id: "t-1", kind: "work", title: "Build the checkout", brief: "" },
          ...{ threadId: id, status: "working", files: [], startedAt: 1 },
        },
      ],
    },
  ];
  const workspaceId = `map-${map}`;
  mocks.readGraph.mockResolvedValue({
    ...graph,
    ...{ activeWorkspaceId: workspaceId, workspaceId },
    nodes: [{ nodeId: id, x: 0, y: 0, addedAt: 1 }],
  });
  const { screen } = await openMap();
  await using _ = screen;
  vi.mocked(window.requestAnimationFrame).mockRestore();
  const card = await vi.waitFor(() => {
    const name = document.querySelector("[data-session-name]");
    if (name?.textContent !== "Build the checkout") throw new Error(`shows ${name?.textContent}`);
    return name.parentElement!.parentElement!;
  });
  expect(card.textContent).toContain("Launch the shop");
  expect(card.textContent).toContain("Working");
  expect(card.textContent).not.toContain("Saved");
  expect(document.querySelector("[data-goal-workers]")).toBeNull();
  const link = card.querySelector<HTMLButtonElement>("[data-session-goal='g']")!;
  expect(link.title).toContain("Build the checkout");
  link.focus();
  await vi.waitFor(() => expect(card.dataset.tracedGoal).toBe("g"));
  expect(document.querySelector("[data-goal-panel]")).toBeNull();
  link.click();
  await vi.waitFor(() =>
    expect(document.querySelector("[data-task-session]")?.textContent).toContain(
      "Build the checkout",
    ),
  );
  document.querySelector<HTMLButtonElement>('[aria-label="Close goal"]')!.click();
  await vi.waitFor(() => expect(document.querySelector("[data-goal-panel]")).toBeNull());
  expect(card.isConnected).toBe(true);
});

it("remembers the wire preference across other grid changes", async () => {
  const key = "foreman-node-grid-v1";
  localStorage.setItem(key, JSON.stringify({ size: 20, enabled: true, visible: true }));
  try {
    const { screen } = await openMap();
    await using _ = screen;
    vi.mocked(window.requestAnimationFrame).mockRestore();
    document.querySelector<HTMLButtonElement>('[aria-label="Grid settings"]')!.click();
    const option = (name: string) =>
      Array.from(document.querySelectorAll("label"))
        .find((label) => label.textContent === name)
        ?.querySelector("input");
    await vi.waitFor(() => expect(option("Show all goal wires")?.checked).toBe(false));
    flushSync(() => option("Show all goal wires")!.click());
    flushSync(() => option("Show grid")!.click());
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      visible: false,
      allWires: true,
    });
  } finally {
    localStorage.removeItem(key);
  }
});

it("lists helpers on their lead's card and turns it amber when one needs the owner", async () => {
  const workspaceId = `map-${map}`;
  const shell = (id: string, title: string, more: object = {}) => ({
    ...{ id, title, environmentId: "env-1", archivedAt: null, providerInstanceId: "claude" },
    ...{ latestRun: null, runtime: null, lineage: {}, createdAt: "2027-01-01T00:00:00Z" },
    ...{ updatedAt: "2027-01-01T00:00:00Z", ...more },
  });
  const sub = { parentThreadId: "lead", relationshipToParent: "subagent" };
  const busy = { runtime: { status: "running" } };
  const shells = (asks: boolean) => [
    shell("lead", "Cars", { runningSubagentCount: 1 }),
    shell("quiet", "Check the paint"),
    shell("asks", "Render the cut", { hasPendingUserInput: asks }),
    shell("sub", "Read the log", { lineage: sub, ...busy }),
    shell("old-sub", "Finished earlier", { lineage: sub }),
  ];
  mocks.shells = shells(false);
  const base = { ...graph, activeWorkspaceId: workspaceId, workspaceId };
  const nodes = [{ nodeId: "lead", x: 0, y: 0, addedAt: 1 }];
  mocks.readGraph.mockResolvedValue({ ...base, nodes, helpers: { quiet: "lead", asks: "lead" } });
  mocks.addNode.mockResolvedValue({
    ...{ ...base, helpers: { asks: "lead" } },
    nodes: [...nodes, { nodeId: "quiet", x: 220, y: 0, addedAt: 2 }],
  });
  const { screen } = await openMap();
  await using _ = screen;
  vi.mocked(window.requestAnimationFrame).mockRestore();
  const count = await vi.waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>("[data-card-helpers]");
    if (!found) throw new Error("no helpers");
    return found;
  });
  const card = () => document.querySelector("[data-node-id='lead']")!;
  expect(document.querySelectorAll("[data-node-id]")).toHaveLength(1);
  expect(count.textContent).toBe("3");
  expect(count.dataset.cardHelpers).toBe("working");
  expect(card().textContent).toContain("Working");
  expect(card().textContent).not.toContain("sub");

  flushSync(() => {
    mocks.shells = shells(true);
    for (const listener of mocks.listeners) listener();
  });
  expect(count.dataset.cardHelpers).toBe("needs");
  expect(card().textContent).toContain("Helper asks");

  count.click();
  const rows = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>("[data-helper]")];
    if (!found.length) throw new Error("no list");
    return found;
  });
  // The list is in front of the map, which covers the page.
  await vi.waitFor(() => {
    const { left, top } = rows[0]!.getBoundingClientRect();
    expect(rows[0]!.contains(document.elementFromPoint(left + 12, top + 12))).toBe(true);
  });
  expect(rows.map((row) => row.dataset.helper)).toEqual(["asks", "sub", "quiet"]);
  expect(document.querySelector("[aria-label='Show Read the log as a card']")).toBeNull();
  document.querySelector<HTMLElement>("[aria-label='Show Check the paint as a card']")!.click();
  await vi.waitFor(() => expect(document.querySelectorAll("[data-node-id]")).toHaveLength(2));
  expect(mocks.addNode).toHaveBeenCalledWith("quiet", expect.anything());
});
