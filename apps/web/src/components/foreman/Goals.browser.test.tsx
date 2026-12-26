import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import type { Goal, GoalBoard, GoalItem, GoalTask } from "./goalsStore";

const mocks = vi.hoisted(() => ({
  goalAction: vi.fn<(body: Readonly<Record<string, unknown>>) => Promise<void>>(async () => {}),
  board: {
    goals: [] as readonly Goal[],
    managerId: null as string | null,
    cleanup: { approved: false, running: false, last: null },
  } as GoalBoard,
}));

vi.mock("~/state/entities", () => ({
  useVisibleThreadShells: () => [],
}));

vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-1",
  usePrimaryEnvironment: () => null,
}));

vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <div data-testid="chat-markdown">{text}</div>,
}));

vi.mock("./goalsStore", () => ({
  useGoals: () => ({
    open: true,
    tab: "goals",
    board: mocks.board,
    tree: null,
    error: null,
    closedFolders: new Set<string>(),
    picked: null,
  }),
  goalAction: (body: Readonly<Record<string, unknown>>) => mocks.goalAction(body),
  pickGoal: vi.fn(),
  setGoalsOpen: vi.fn(),
  setTasksTab: vi.fn(),
  startCleanup: vi.fn(),
  toggleFolder: vi.fn(),
}));

import "~/index.css";
import { render } from "../../../test/render";
import { GoalsDrawer } from "./Goals";

const makeTask = (id: string, title: string, patch: Partial<GoalTask> = {}): GoalTask => ({
  id,
  kind: "work",
  title,
  brief: "",
  threadId: `thread-${id}`,
  temporary: false,
  after: [],
  ownerGate: false,
  status: "done",
  wait: null,
  summary: null,
  files: [],
  startedAt: 1,
  ...patch,
});

const makeGoal = (id: string, patch: Partial<Goal> = {}): Goal => ({
  id,
  title: "A system that keeps improving how we work",
  result:
    "Work gets better without the owner chasing it: one independent reviewer before costly work and at stalls, and a short weekly look.",
  doneWhen: [],
  boundaries: "",
  approach: "",
  check: true,
  after: [],
  place: null,
  managerId: "mgr-1",
  rank: 1,
  status: "review",
  summary:
    "0 of 6 window-test startup ways touch the marker quit.blend after fixing gui_session.sh.",
  finishedAt: 100,
  tasks: [],
  items: [],
  proofs: [],
  ...patch,
});

const makeItem = (id: string, patch: Partial<GoalItem> = {}): GoalItem => ({
  id,
  taskId: "t-1",
  kind: "look",
  text: "Check the framing on shot 3",
  files: ["/tmp/shot3.png", "/tmp/ref.png"],
  forManager: false,
  fixId: null,
  status: "open",
  answer: null,
  createdAt: 10,
  ...patch,
});

describe("GoalsDrawer To check cards", () => {
  it("renders a compact goal-level review card with details collapsed and actions visible", async () => {
    mocks.goalAction.mockClear();
    const measuredTasks = Array.from({ length: 6 }, (_, i) =>
      makeTask(`t-${i + 1}`, `Measured task ${i + 1}`, {
        standing: `${i}, target reached`,
        judge: {
          measure: `Measure for task ${i + 1}`,
          now: `Baseline ${i + 1}`,
          target: `Target ${i + 1}`,
          minimum: `Minimum ${i + 1}`,
        },
      }),
    );
    const extraTasks = Array.from({ length: 3 }, (_, i) =>
      makeTask(`u-${i + 1}`, `Unmeasured task ${i + 1}`),
    );
    mocks.board = {
      goals: [
        makeGoal("g-10f31ebb", {
          tasks: [...measuredTasks, ...extraTasks],
          doneWhen: [
            { id: "r-1", text: "Reviewer runs automatically", met: true, metBy: null },
            { id: "r-2", text: "Ledger tracks rechecks", met: true, metBy: null },
          ],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    };

    await using screen = await render(<GoalsDrawer overGraph={false} />);

    // Clear heading, kind pill, task & criteria counts, and goal.result (not the last sub-task note).
    await expect.element(screen.getByText("Goal ready")).toBeVisible();
    await expect.element(screen.getByText("9 tasks done")).toBeVisible();
    await expect.element(screen.getByText("· 2/2 met")).toBeVisible();
    await expect
      .element(screen.getByText("A system that keeps improving how we work"))
      .toBeVisible();
    await expect
      .element(screen.getByText(/Work gets better without the owner chasing it/))
      .toBeVisible();

    // Compact outcomes show the first 3 measured tasks and collapse the rest.
    await expect.element(screen.getByText("Measured task 1").first()).toBeVisible();
    await expect.element(screen.getByText("Measured task 1").nth(1)).not.toBeVisible();
    await expect.element(screen.getByText("0, target reached").first()).toBeVisible();
    await expect.element(screen.getByText("+3 more in details")).toBeVisible();

    // Full criteria, verbose metric rows, and raw sub-task note stay hidden until expanded.
    const details = screen.getByText("Details · 6 checks · 2 criteria");
    await expect.element(details).toBeVisible();
    await expect.element(screen.getByText("Measure for task 1")).not.toBeVisible();
    await expect.element(screen.getByText("Reviewer runs automatically")).not.toBeVisible();
    await expect
      .element(screen.getByText(/window-test startup ways touch the marker/))
      .not.toBeVisible();

    // Accept and Not yet stay compact and immediately visible without scrolling.
    const acceptButton = screen.getByRole("button", { name: "Accept" });
    const notYetButton = screen.getByRole("button", { name: "Not yet" });
    await expect.element(acceptButton).toBeVisible();
    await expect.element(notYetButton).toBeVisible();
    const card = acceptButton.element().closest("li")!;
    expect(card.getBoundingClientRect().height).toBeLessThan(360);

    // Expanding details reveals the latest note, all 6 labeled Judged blocks, and DoneWhen.
    await details.click();
    await expect.element(screen.getByText("Latest note")).toBeVisible();
    await expect
      .element(screen.getByText(/window-test startup ways touch the marker/))
      .toBeVisible();
    await expect.element(screen.getByText("Measure for task 6")).toBeVisible();
    await expect.element(screen.getByText("Measured task 6")).toBeVisible();
    await expect.element(screen.getByText("Reviewer runs automatically")).toBeVisible();

    // Accept dispatches finish for a review goal.
    await acceptButton.click();
    expect(mocks.goalAction).toHaveBeenCalledWith({ action: "finish", goalId: "g-10f31ebb" });
  });

  it("shows task-level gates, early looks, and decisions with existing actions intact", async () => {
    mocks.goalAction.mockClear();
    const gateTask = makeTask("t-gate", "Verify quit.blend guard", {
      status: "gate",
      summary: "0 of 6 startup paths touch quit.blend",
      build: "10a4c9d6 on render PC",
      standing: "0, target reached",
      judge: { measure: "Touches of quit.blend", target: "0" },
    });
    const lookTask = makeTask("t-look", "Render opening shot", { status: "working" });
    mocks.board = {
      goals: [
        makeGoal("g-step", {
          title: "Preview stability",
          status: "active",
          tasks: [gateTask, lookTask],
          items: [
            makeItem("i-look", {
              taskId: "t-look",
              kind: "look",
              text: "Compare lighting with reference",
              reference: "/tmp/ref.png",
              build: "abc123",
              holdUntil: Date.UTC(2026, 11, 26, 5, 0),
            }),
            makeItem("i-decision", {
              taskId: null,
              kind: "question",
              text: "Switch to orthographic lens?",
              parts: ["camera lens"],
              files: [],
            }),
          ],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    };

    await using screen = await render(<GoalsDrawer overGraph={false} />);

    // Step check leads with task title and shows goal context.
    await expect.element(screen.getByText("Step check")).toBeVisible();
    await expect.element(screen.getByText("Verify quit.blend guard").first()).toBeVisible();
    await expect.element(screen.getByText("Build: 10a4c9d6 on render PC")).toBeVisible();

    // Early look preserves side-by-side reference and holdUntil notice.
    await expect.element(screen.getByText("Early look")).toBeVisible();
    await expect.element(screen.getByText("Render opening shot")).toBeVisible();
    await expect.element(screen.getByText("This one")).toBeVisible();
    await expect.element(screen.getByText("Reference")).toBeVisible();
    await expect.element(screen.getByText(/The next task waits for you until/)).toBeVisible();

    // Decision preserves parts notice and quick buttons.
    await expect.element(screen.getByText("Your decision")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Keep all as agreed" })).toBeVisible();
    await screen.getByRole("button", { name: "Do this instead" }).click();
    expect(mocks.goalAction).toHaveBeenCalledWith({
      action: "answer",
      itemId: "i-decision",
      text: "Yes to all of it, do this instead.",
      allParts: true,
    });
  });

  it("submits multi-part deviation replies with allParts, labels remaining count, and confirms progress", async () => {
    mocks.goalAction.mockClear();
    const multiPartItem = makeItem("i-multi", {
      taskId: null,
      kind: "question",
      text: "Two agreed parts differ from the plan.",
      parts: ["AI target from every v1 shot", "Mesa shot"],
      files: [],
    });
    const buildBoard = (parts: readonly string[]): GoalBoard => ({
      goals: [
        makeGoal("g-multi", {
          title: "Terraris showcase reel",
          status: "active",
          tasks: [makeTask("t-1", "Assemble reel", { status: "working" })],
          items: [{ ...multiPartItem, parts }],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    });
    mocks.board = buildBoard(["AI target from every v1 shot", "Mesa shot"]);

    await using screen = await render(<GoalsDrawer overGraph={false} />);

    // Labels the remaining part count and makes clear the single reply covers all parts.
    await expect.element(screen.getByText("2 parts left")).toBeVisible();
    await expect.element(screen.getByText(/Your reply applies to all 2 parts/)).toBeVisible();

    const input = screen.getByRole("textbox", { name: "What should happen instead?" });
    await userEvent.type(input, "Careful with AI filter, otherwise good with everything");
    await screen.getByRole("button", { name: "Answer all 2" }).click();

    expect(mocks.goalAction).toHaveBeenCalledWith({
      action: "answer",
      itemId: "i-multi",
      text: "Careful with AI filter, otherwise good with everything",
      allParts: true,
    });
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Answer sent for all 2 parts.");

    // If a multi-step card narrows to 1 remaining part, progress is clearly displayed.
    mocks.board = buildBoard(["Mesa shot"]);
    await screen.rerender(<GoalsDrawer overGraph={false} />);
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("1 of 2 answered · 1 part remaining.");
  });

  it("collapses individual To check cards with primary action intact and collapses the entire To check section", async () => {
    mocks.goalAction.mockClear();
    mocks.board = {
      goals: [
        makeGoal("g-one", {
          title: "Improve memory watchdog",
          result: "Catches low RAM and high swap pressure cleanly.",
        }),
        makeGoal("g-two", {
          title: "Cars batch lighting",
          status: "active",
          tasks: [makeTask("t-2", "Check camera framing", { status: "working" })],
          items: [
            makeItem("i-q", {
              taskId: "t-2",
              kind: "question",
              text: "Use 35mm or 50mm lens?",
              files: [],
            }),
          ],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    };

    await using screen = await render(<GoalsDrawer overGraph={false} />);

    // Both cards start expanded.
    await expect
      .element(screen.getByText("Catches low RAM and high swap pressure cleanly."))
      .toBeVisible();
    await expect.element(screen.getByText("Use 35mm or 50mm lens?")).toBeVisible();

    // Collapse the first card: details hide, summary + quick Accept stay visible and working.
    const firstCardToggle = screen.getByRole("button", { name: /Improve memory watchdog/ });
    await expect.element(firstCardToggle).toHaveAttribute("aria-expanded", "true");
    await firstCardToggle.click();
    await expect.element(firstCardToggle).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(screen.getByText("Catches low RAM and high swap pressure cleanly."))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Not yet" })).not.toBeInTheDocument();
    const quickAccept = screen.getByRole("button", { name: "Accept" });
    await expect.element(quickAccept).toBeVisible();
    await quickAccept.click();
    expect(mocks.goalAction).toHaveBeenCalledWith({ action: "finish", goalId: "g-one" });

    // Expanding the card again restores full details and Not yet.
    await firstCardToggle.click();
    await expect.element(firstCardToggle).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(screen.getByText("Catches low RAM and high swap pressure cleanly."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Not yet" })).toBeVisible();

    // Collapse the entire To check section: count badge stays visible while cards hide.
    const sectionToggle = screen.getByRole("button", { name: /To check\s*2/ });
    await expect.element(sectionToggle).toHaveAttribute("aria-expanded", "true");
    await sectionToggle.click();
    await expect.element(sectionToggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Improve memory watchdog")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Check camera framing")).not.toBeInTheDocument();

    // Re-expand the section restores the cards.
    await sectionToggle.click();
    await expect.element(sectionToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("Improve memory watchdog")).toBeVisible();
    await expect.element(screen.getByText("Check camera framing")).toBeVisible();
  });

  it("offers one-click Dismiss on looks and non-blocking questions, and degrades gracefully before server restart", async () => {
    mocks.goalAction.mockReset();
    mocks.goalAction.mockResolvedValue(undefined);
    mocks.board = {
      goals: [
        makeGoal("g-dismiss", {
          title: "CCGT renders",
          status: "active",
          tasks: [makeTask("t-1", "Render body", { status: "working" })],
          items: [
            makeItem("i-look-old", {
              taskId: "t-1",
              kind: "look",
              text: "Earlier body pass",
              files: [],
            }),
            makeItem("i-q-plain", {
              taskId: "t-1",
              kind: "question",
              text: "Any color preference?",
              files: [],
            }),
            makeItem("i-q-hold", {
              taskId: "t-1",
              kind: "question",
              text: "Change agreed wing?",
              parts: ["Rear wing"],
              files: [],
            }),
          ],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    };

    await using screen = await render(<GoalsDrawer overGraph={false} />);

    // Exactly 2 Dismiss buttons: look + plain question (NOT the agreed-part hold).
    const dismissButtons = screen.getByRole("button", { name: "Dismiss" });
    await expect.element(dismissButtons.nth(0)).toBeVisible();
    await expect.element(dismissButtons.nth(1)).toBeVisible();
    await expect.element(dismissButtons.nth(2)).not.toBeInTheDocument();

    // Clicking Dismiss sends the dismiss action without answering or accepting (questions sort ahead of looks).
    await dismissButtons.nth(0).click();
    expect(mocks.goalAction).toHaveBeenCalledWith({ action: "dismiss", itemId: "i-q-plain" });

    // Before a server restart, a schema rejection on "dismiss" shows a clear fallback notice.
    mocks.goalAction.mockRejectedValueOnce(
      new Error('Expected "answer" | "seen" at ["action"], got "dismiss"'),
    );
    await dismissButtons.nth(1).click();
    expect(mocks.goalAction).toHaveBeenCalledWith({ action: "dismiss", itemId: "i-look-old" });
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Dismiss will be active after the waiting server restart.");
  });
});
