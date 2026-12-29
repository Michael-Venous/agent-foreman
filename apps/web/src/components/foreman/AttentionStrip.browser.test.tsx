import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import type { NodeGraphSnapshot } from "./nodeGraphApi";

const mocks = vi.hoisted(() => ({
  goals: [] as ReadonlyArray<unknown>,
  devices: [] as ReadonlyArray<unknown>,
  readAt: 0,
  readGraph: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => {},
}));
const closePage = vi.hoisted(() => vi.fn());
vi.mock("../sidebar/mainAppLocation", () => ({ useCloseAppModal: () => closePage }));
vi.mock("~/state/entities", () => ({
  useProjects: () => [],
  useVisibleThreadShells: () => [],
  useThreadShells: () => [],
}));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-1",
  usePrimaryEnvironment: () => null,
  useEnvironmentProviders: () => [],
}));
vi.mock("~/state/threads", () => ({ threadEnvironment: {} }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <span>{text}</span>,
}));
vi.mock("./nodeGraphApi", async (original) => ({
  ...(await original<typeof import("./nodeGraphApi")>()),
  nodeGraphApi: { get: mocks.readGraph },
  requestJson: vi.fn(async () => ({ goals: mocks.goals })),
  pollJson: (path: string, _ms: number, onValue: (value: unknown) => void) => {
    onValue(
      path.endsWith("/resources")
        ? { devices: mocks.devices, remote: null, at: mocks.readAt }
        : { metrics: {} },
    );
    return () => {};
  },
}));

import { wantCheck } from "./checkLink";
import { refreshGoals } from "./goalsStore";
import { requestJson } from "./nodeGraphApi";
import { NodeGraphPage } from "./NodeGraphPage";

const question = (id: string, taskId: string, text: string) => ({
  ...{ id, taskId, kind: "question", text, files: [], forManager: false, fixId: null },
  ...{ status: "open", answer: null, createdAt: Number(id.slice(1)) },
});
const goal = (id: string, title: string, threadId: string, items: readonly unknown[]) => ({
  ...{ id, title, result: "Live", doneWhen: [], boundaries: "", approach: "", check: true },
  ...{ after: [], place: null, managerId: null, rank: 1, status: "active", summary: null },
  ...{ finishedAt: null, proofs: [], items },
  tasks: [
    {
      ...{ id: `t-${id}`, kind: "work", title: `Work on ${title}`, brief: "", threadId },
      ...{ temporary: false, after: [], ownerGate: false, status: "working", wait: null },
      ...{ summary: null, files: [], startedAt: 1 },
    },
  ],
});
const shop = goal("g1", "Launch the shop", "a", [question("i1", "t-g1", "Which price fits?")]);
const reel = goal("g2", "Winter reel", "b", [question("i2", "t-g2", "Which song fits?")]);
const look = goal("g3", "Poster", "c", [
  { ...question("i3", "t-g3", "First draft"), kind: "look" },
]);
const idle = { id: "3090", given: "“Winter reel”", holder: null, waiting: [] };

const graph: NodeGraphSnapshot = {
  ...{ activeWorkspaceId: "", workspaceId: "", workspaces: [], edges: [], junctions: [] },
  ...{ annotations: [], frozen: {}, legacyMeta: {}, hapiDbAvailable: false },
  nodes: ["a", "b", "c"].map((nodeId, i) => ({ nodeId, x: i * 320, y: 200, addedAt: 1 })),
};

let map = 0;
beforeEach(() => {
  map += 1;
  const workspaceId = `attention-${map}`;
  mocks.readGraph.mockResolvedValue({ ...graph, activeWorkspaceId: workspaceId, workspaceId });
  localStorage.setItem(
    `foreman-node-view-v1:${workspaceId}`,
    JSON.stringify({ x: 80, y: 80, scale: 1 }),
  );
  mocks.goals = [shop, reel, look];
  mocks.devices = [idle];
  mocks.readAt = Date.now();
});
afterEach(() => {
  localStorage.clear();
  closePage.mockClear();
});

async function open(width: number, height: number) {
  await page.viewport(width, height);
  const screen = await render(
    <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column" }}>
      <NodeGraphPage />
    </div>,
  );
  await refreshGoals();
  await vi.waitFor(() => expect(world().style.transform).toContain("translate3d(80px"));
  return screen;
}
const world = () => document.querySelector<HTMLElement>(".origin-top-left")!;
const strip = () => document.querySelector<HTMLButtonElement>("[data-attention-strip]");
const panel = () => document.querySelector<HTMLElement>("[data-attention-panel]");
const board = async (goals: readonly unknown[]) => {
  mocks.goals = goals;
  await refreshGoals();
};
const shown = (el: Element | null) => !!el && getComputedStyle(el).display !== "none";
const box = (el: Element) => el.getBoundingClientRect();

for (const [width, height] of [
  [1440, 900],
  [768, 1024],
  [390, 844],
] as const) {
  const phone = width < 640;

  it(`says what waits and opens it in place at ${width} px`, async () => {
    await using _ = await open(width, height);
    await vi.waitFor(() => expect(strip()?.innerText).toContain("2 need you"));
    if (phone) expect(strip()!.innerText.trim()).toBe("2 need you");
    else expect(strip()!.innerText).toBe("2 need you\n· 1 preview · 3090 Ti idle");
    const before = world().style.transform;
    strip()!.focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(document.activeElement).toBe(panel()));
    expect(world().style.transform).toBe(before);
    expect(panel()!.innerText).toContain("Which price fits?");
    expect(panel()!.innerText).toContain("Which song fits?");
    expect(panel()!.innerText).toContain("Assigned · no job");
    const at = box(panel()!);
    expect(at.left).toBeGreaterThanOrEqual(0);
    expect(at.right).toBeLessThanOrEqual(width);
    expect(at.bottom).toBeLessThanOrEqual(height);
    if (phone) expect(height - at.bottom).toBeLessThan(20);
    else expect(at.top).toBeGreaterThanOrEqual(box(strip()!).bottom);

    // Escape closes the list only, and gives the strip its focus back.
    await userEvent.keyboard("{Escape}");
    expect(shown(panel())).toBe(false);
    expect(document.activeElement).toBe(strip());
    expect(closePage).not.toHaveBeenCalled();
  });

  it(`stacks under other banners at ${width} px`, async () => {
    await using _ = await open(width, height);
    await vi.waitFor(() => expect(strip()).not.toBeNull());
    mocks.readGraph.mockRejectedValue(new Error("The map could not be read"));
    const refresh = document.querySelector<HTMLButtonElement>("[data-graph-ui] [title*='efresh']");
    refresh!.click();
    const banner = await vi.waitFor(() => {
      const found = [...document.querySelectorAll("span")].find(
        (s) => s.textContent === "The map could not be read",
      );
      if (!found) throw new Error("no banner");
      return found.parentElement!;
    });
    expect(box(strip()!).top).toBeGreaterThanOrEqual(box(banner).bottom);
  });

  it(`keeps an answer being typed at ${width} px, and hands it back when its card goes`, async () => {
    await using _ = await open(width, height);
    await vi.waitFor(() => expect(strip()).not.toBeNull());
    strip()!.click();
    const field = await vi.waitFor(() => {
      const found = panel()?.querySelectorAll("textarea")[1];
      if (!found) throw new Error("no field");
      return found;
    });
    await userEvent.type(field, "The calm piano one");
    // The board is read again: a card before it goes, and an older one comes.
    const older = goal("g0", "Site", "a", [question("i0", "t-g0", "Which colour?")]);
    await board([older, reel, look]);
    await vi.waitFor(() => expect(panel()!.innerText).toContain("Which colour?"));
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("The calm piano one");
    expect(document.activeElement).toBe(field);
    // A new card goes below the one being answered.
    expect(panel()!.querySelectorAll("textarea")[0]).toBe(field);
    // Closing only hides it.
    await userEvent.keyboard("{Escape}");
    strip()!.click();
    await vi.waitFor(() => expect(shown(panel())).toBe(true));
    expect(field.value).toBe("The calm piano one");
    field.focus();

    // Answered in another window, with nothing else left to check.
    mocks.devices = [];
    await board([]);
    await vi.waitFor(() => expect(panel()?.innerText).toContain("was settled elsewhere"));
    expect(panel()!.innerText).toContain("The calm piano one");
    await vi.waitFor(() => expect(document.activeElement).toBe(panel()));
  });
}

it("is gone when nothing waits, and on a phone when nothing holds work up", async () => {
  mocks.goals = [];
  mocks.devices = [{ ...idle, given: null }];
  {
    await using _ = await open(1440, 900);
    expect(strip()).toBeNull();
    await board([{ ...shop, status: "paused" }]);
    expect(strip()).toBeNull();
    // A preview shows, without the colour of a blocker.
    await board([look]);
    await vi.waitFor(() => expect(strip()?.innerText).toBe("1 preview"));
    expect(strip()!.querySelector("[class*='text-amber']")).toBeNull();
  }
  await using _ = await open(390, 844);
  expect(shown(strip())).toBe(false);
});

it("centers a goal only when asked, and says when the device reading is old", async () => {
  mocks.readAt = Date.now() - 5 * 60_000;
  await using _ = await open(1440, 900);
  await vi.waitFor(() => expect(strip()?.innerText).toContain("3090 Ti idle (5 min ago)"));
  strip()!.click();
  const show = await vi.waitFor(() => {
    const found = panel()?.querySelector<HTMLButtonElement>("[aria-label*='Winter reel']");
    if (!found) throw new Error("no button");
    return found;
  });
  const before = world().style.transform;
  show.click();
  await vi.waitFor(() => expect(world().style.transform).not.toBe(before));
  expect(shown(panel())).toBe(false);
  const dot = box(document.querySelector("[data-goal-dot='g2'], [data-goal-id='g2']")!);
  expect(Math.abs(dot.left + dot.width / 2 - 720)).toBeLessThan(60);
});

it("opens the card a notification points at", async () => {
  await using _ = await open(390, 844);
  wantCheck("i2");
  await vi.waitFor(() => expect(shown(panel())).toBe(true));
  await vi.waitFor(() => expect((document.activeElement as HTMLElement).dataset.check).toBe("i2"));
  expect((document.activeElement as HTMLElement).innerText).toContain("Which song fits?");
});

it("says when that card is already settled", async () => {
  await using _ = await open(390, 844);
  wantCheck("i9");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Already settled"));
  expect(panel()).toBeNull();
});

it("answers a choice in fixed fields with what that button means", async () => {
  const choice = {
    ...question("i1", "t-g1", "Prices: 12 or 15?"),
    parts: ["Price"],
    holdScope: "task",
    decision: {
      ...{ question: "Sell it for 15 instead of 12?", recommend: "no", reason: "12 sells more" },
      ...{ yesMeans: "The price becomes 15", noMeans: "The price stays 12" },
    },
  };
  mocks.goals = [goal("g1", "Launch the shop", "a", [choice])];
  await using _ = await open(390, 844);
  strip()!.click();
  await vi.waitFor(() => expect(panel()?.innerText).toContain("Sell it for 15 instead of 12?"));
  expect(panel()!.innerText).toContain("The price becomes 15");
  expect(panel()!.scrollWidth).toBeLessThanOrEqual(panel()!.clientWidth);
  await page.screenshot({ path: "../../../.shots/decision.png" });
  await userEvent.click(page.getByRole("button", { name: /^Yes/ }));
  await vi.waitFor(() => {
    const sent = vi.mocked(requestJson).mock.calls.flatMap(([, init]) => init?.body ?? []);
    expect(sent.map((body) => JSON.parse(String(body)))).toContainEqual({
      ...{ action: "answer", itemId: "i1", text: "Yes: The price becomes 15" },
      ...{ allParts: true, shownParts: ["Price"] },
    });
  });
});
