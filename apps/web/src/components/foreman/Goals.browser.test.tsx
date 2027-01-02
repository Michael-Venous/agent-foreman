import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { Goal, GoalBoard, GoalItem, GoalTask } from "./goalsStore";

const mocks = vi.hoisted(() => ({
  goalAction: vi.fn<(body: Readonly<Record<string, unknown>>) => Promise<void>>(async () => {}),
  setGoalsOpen: vi.fn(),
  openTasksPopout: vi.fn<() => Window | null>(() => ({}) as Window),
  uploadCheckImage: vi.fn(async (_env: unknown, file: File) => ({
    type: "image" as const,
    id: "pending-img-1",
    name: file.name,
    mimeType: file.type || "image/png",
    sizeBytes: file.size,
  })),
  forwardAttachmentsToThread: vi.fn(async () => {}),
  board: {
    goals: [] as readonly Goal[],
    managerId: null as string | null,
    cleanup: { approved: false, running: false, last: null },
  } as GoalBoard,
}));

vi.mock("./nodesPopoutBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./nodesPopoutBridge")>();
  return {
    ...actual,
    openTasksPopout: () => mocks.openTasksPopout(),
  };
});

vi.mock("./checkAttachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./checkAttachments")>();
  return {
    ...actual,
    uploadCheckImage: (env: unknown, file: File) => mocks.uploadCheckImage(env, file),
    forwardAttachmentsToThread: (...args: unknown[]) =>
      mocks.forwardAttachmentsToThread(...(args as [])),
  };
});

vi.mock("~/state/entities", () => ({
  useVisibleThreadShells: () => [
    { id: "lead-1", title: "Engine", archivedAt: null, environmentId: "env-1" },
  ],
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
  setGoalsOpen: (open: boolean) => mocks.setGoalsOpen(open),
  setTasksTab: vi.fn(),
  startCleanup: vi.fn(),
  toggleFolder: vi.fn(),
}));

import "~/index.css";
import { render } from "../../../test/render";
import { GoalsDrawer, TaskPause } from "./Goals";
import { GoalPanel } from "./GoalMap";
import { wordCount } from "./checkSummary";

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

/** What the owner can read on a card, without its folded details. */
const visibleWords = (card: Element) => wordCount((card as HTMLElement).innerText);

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

    await expect.element(screen.getByText("Done", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("A system that keeps improving how we work"))
      .toBeVisible();
    await expect
      .element(screen.getByText(/window-test startup ways touch the marker/))
      .toBeVisible();
    await expect.element(screen.getByText("Accept this result?")).toBeVisible();
    await expect.element(screen.getByText(/Accept closes this goal/)).toBeVisible();

    // Measured tasks and criteria are only in the details. The request is not shown as a result.
    const details = screen.getByText("Details · 2 criteria");
    await expect.element(details).toBeVisible();
    for (const hidden of [
      "Measured task 1",
      "Measure for task 1",
      "Reviewer runs automatically",
      /Work gets better without the owner chasing it/,
      /9 of 9 tasks done/,
    ])
      await expect.element(screen.getByText(hidden)).not.toBeInTheDocument();

    // Accept and Not yet stay compact and immediately visible without scrolling.
    const acceptButton = screen.getByRole("button", { name: "Accept" });
    const notYetButton = screen.getByRole("button", { name: "Not yet" });
    await expect.element(acceptButton).toBeVisible();
    await expect.element(notYetButton).toBeVisible();
    const card = acceptButton.element().closest("li")!;
    expect(card.getBoundingClientRect().height).toBeLessThan(260);
    expect(visibleWords(card)).toBeLessThanOrEqual(60);

    // Expanding details reveals all 6 labeled Judged blocks, and DoneWhen.
    await details.click();
    await expect.element(screen.getByText("9 of 9 tasks done · 2/2 met")).toBeVisible();
    // How sessions are scored is for sessions, so it takes one more click.
    await expect.element(screen.getByText("Measure for task 6")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Technical details" }).click();
    await expect.element(screen.getByText("Measure for task 6")).toBeVisible();
    await expect.element(screen.getByText("Measured task 6")).toBeVisible();
    await expect.element(screen.getByText("Reviewer runs automatically")).toBeVisible();

    // Accept dispatches finish for a review goal.
    await acceptButton.click();
    expect(mocks.goalAction).toHaveBeenCalledWith({ action: "finish", goalId: "g-10f31ebb" });
  });

  it("shows a single mobile result with earlier previews, other files and one answer", async () => {
    mocks.goalAction.mockClear();
    mocks.board = {
      goals: [
        makeGoal("g-car", {
          title: "Photorealistic Koenigsegg CCGT",
          status: "active",
          tasks: [
            makeTask("t-1", "Make the Koenigsegg CCGT photorealistic", { status: "working" }),
          ],
          items: [
            makeItem("first", { text: "First two views", files: ["/tmp/rear.jpg"] }),
            makeItem("second", { text: "Seven views", files: ["/tmp/front.jpg"] }),
            makeItem("current", {
              kind: "question",
              createdAt: 20,
              parts: ["r-abcd", "White studio reference match"],
              text: "Made differently from what you agreed: r-abcd: Four of five whole-car views and four of five detail pairs passed. Side panels and paint fell short.; White studio reference match: The nose and roof are brighter. Is that what you want?",
              files: ["/tmp/car.blend", "/tmp/overview.jpg", "/tmp/detail.jpg"],
              caption: "Our car on the left, the real one on the right.",
            }),
          ],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    };
    await page.viewport(390, 844);
    await using screen = await render(<GoalsDrawer overGraph={false} />);
    await expect.element(screen.getByRole("button", { name: "To check 1" })).toBeVisible();
    await expect.element(screen.getByText("Decide", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Done", { exact: true })).not.toBeInTheDocument();
    // What happened is on the card itself, without ids or the board's own words.
    await expect.element(screen.getByText(/Four of five whole-car views/)).toBeVisible();
    await expect.element(screen.getByText(/The nose and roof are brighter/)).toBeVisible();
    await expect.element(screen.getByText(/r-abcd|agreed parts/)).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Accept these changes, or keep your original plan?"))
      .toBeVisible();
    await expect.element(screen.getByText("Photorealistic Koenigsegg CCGT")).toBeVisible();
    // One picture on the card. The rest loads with the details.
    await expect.element(screen.getByText(/overview.jpg/)).toBeVisible();
    await expect.element(screen.getByText(/Our car on the left/)).toBeVisible();
    await expect.element(screen.getByText(/detail.jpg/)).not.toBeInTheDocument();
    const card = screen
      .getByText(/Four of five whole-car views/)
      .element()
      .closest("li")!;
    expect(visibleWords(card)).toBeLessThanOrEqual(100);
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    await expect.element(screen.getByText("Keep the original plan as agreed.")).toBeVisible();
    await expect.element(screen.getByText("The work goes on as described here.")).toBeVisible();
    await screen.getByRole("button", { name: "Details", exact: true }).click();
    await expect.element(screen.getByText(/Side panels and paint fell short/)).toBeVisible();
    await expect.element(screen.getByText("First two views")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Earlier previews (2)" }).click();
    await expect.element(screen.getByText("First two views")).toBeVisible();
    await expect.element(screen.getByText(/front.jpg/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "More files (2)" })).toBeVisible();
    await screen.getByRole("button", { name: "More files (2)" }).click();
    await expect.element(screen.getByText(/car.blend/)).toBeVisible();
    expect(mocks.goalAction).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Accept both changes" }).click();
    expect(mocks.goalAction).toHaveBeenCalledExactlyOnceWith({
      action: "answer",
      itemId: "current",
      allParts: true,
      text: "Yes to all of it, do this instead.",
    });
    await page.viewport(1280, 800);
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

    // A finished step says Done. An early look and a question are decisions.
    await expect.element(screen.getByText("Done", { exact: true })).toBeVisible();
    expect(screen.getByText("Decide", { exact: true }).elements()).toHaveLength(2);
    await expect.element(screen.getByText("Verify quit.blend guard")).toBeVisible();
    await expect.element(screen.getByText("Render opening shot")).toBeVisible();
    await expect.element(screen.getByText("Does this look right?")).toBeVisible();
    await expect.element(screen.getByText(/The next task waits for you until/)).toBeVisible();

    // Builds and the reference are in the details.
    await expect.element(screen.getByText(/Build: /)).not.toBeInTheDocument();
    await expect.element(screen.getByText("Reference")).not.toBeInTheDocument();
    for (const button of screen.getByRole("button", { name: /^Details/ }).elements())
      (button as HTMLElement).click();
    await expect.element(screen.getByText(/Build: /)).not.toBeInTheDocument();
    for (const button of screen.getByRole("button", { name: "Technical details" }).elements())
      (button as HTMLElement).click();
    await expect.element(screen.getByText("Build: 10a4c9d6 on render PC")).toBeVisible();
    await expect.element(screen.getByText("Reference")).toBeVisible();
    await expect.element(screen.getByText("Touches of quit.blend")).toBeVisible();

    await expect.element(screen.getByRole("button", { name: "Keep default" })).toBeVisible();
    const acceptBtn = screen.getByLabelText("Accept", { exact: true });
    await expect.element(acceptBtn).toBeVisible();
    expect(acceptBtn.element().className).toContain("bg-primary");
    await acceptBtn.click();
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

    // One answer covers both.
    await expect.element(screen.getByText("One answer covers both changes.")).toBeVisible();

    const input = screen.getByRole("textbox", { name: "What should happen instead?" });
    await userEvent.type(input, "Careful with AI filter, otherwise good with everything");
    await screen.getByRole("button", { name: "Answer", exact: true }).click();

    expect(mocks.goalAction).toHaveBeenCalledWith({
      action: "answer",
      itemId: "i-multi",
      text: "Careful with AI filter, otherwise good with everything",
      allParts: true,
    });
    await expect.element(screen.getByRole("status")).toHaveTextContent("Answer sent.");

    // If a multi-step card narrows to 1 remaining part, progress is clearly displayed.
    mocks.board = buildBoard(["Mesa shot"]);
    await screen.rerender(<GoalsDrawer overGraph={false} />);
    await expect.element(screen.getByRole("status")).toHaveTextContent("1 of 2 answered, 1 left.");
  });

  it("collapses individual To check cards with primary action intact and collapses the entire To check section", async () => {
    mocks.goalAction.mockClear();
    mocks.board = {
      goals: [
        makeGoal("g-one", {
          title: "Improve memory watchdog",
          summary: "Catches low RAM and high swap pressure cleanly.",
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

  it("renders verbose deviation walls as scannable bullets in Details with historical scores, Pause button, pop-out, and resize handle", async () => {
    mocks.goalAction.mockReset();
    mocks.goalAction.mockResolvedValue(undefined);
    mocks.setGoalsOpen.mockClear();
    mocks.openTasksPopout.mockClear();
    const longWall =
      "Made differently from what you agreed: Raw render matches or beats NR: Tone is about 14% closer, but average pixel difference did not improve.; Four-way comparison: The fourth picture is the earlier look with NR on the old speed ramp.; Track edges checked: Checked eight frames plus a 48-frame clip.; Clearly less noise: Plain sky is 10% cleaner at the same size.; Smoke motion blur: Stays on as a deliberate choice.. Is that what you want?";
    mocks.board = {
      goals: [
        makeGoal("g-drift", {
          title: "Drift film, second pass in 4K",
          status: "active",
          tasks: [
            makeTask("t-drift", "Drift film, second pass in 4K", {
              status: "working",
              standing: "best 0.0341 after 2 rounds",
              judge: {
                measure: "Blind side by side realism",
                now: "Old hazier render",
                target: "As real as NR",
                minimum: "Clearly closer to NR",
              },
            }),
          ],
          items: [
            makeItem("i-drift", {
              taskId: "t-drift",
              kind: "question",
              text: longWall,
              parts: ["Raw render", "Four-way comparison"],
              files: [],
            }),
          ],
        }),
        makeGoal("g-paused", {
          title: "Paused project",
          status: "paused",
          tasks: [makeTask("t-p", "Paused task", { status: "working" })],
          items: [
            makeItem("i-paused", {
              taskId: "t-p",
              kind: "look",
              text: "Old paused check",
              files: [],
            }),
          ],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    };

    await page.viewport(1280, 800);
    await using _screen = await render(<GoalsDrawer overGraph />);

    // Resize separator exists with sensible bounds.
    const separator = page.getByRole("separator", { name: "Resize tasks panel" });
    await expect.element(separator).toHaveAttribute("aria-valuemin", "340");
    await expect.element(separator).toHaveAttribute("aria-valuemax", "900");

    await expect.element(separator).toHaveAttribute("tabindex", "0");
    separator.element().focus();
    await userEvent.keyboard("{Home}{ArrowLeft}");
    await expect.element(separator).toHaveAttribute("aria-valuenow", "360");
    await userEvent.keyboard("{End}{ArrowRight}");
    await expect.element(separator).toHaveAttribute("aria-valuenow", "880");
    await userEvent.keyboard("{Enter}");

    // Pop-out button opens Tasks window and closes inline drawer.
    await page.getByRole("button", { name: "Pop out Tasks" }).click();
    expect(mocks.openTasksPopout).toHaveBeenCalledTimes(1);
    expect(mocks.setGoalsOpen).toHaveBeenCalledWith(false);

    // A verbose deviation wall becomes a short list. All of it is in the details.
    await expect.element(page.getByText(/Tone is about 14% closer/)).toBeVisible();
    await expect.element(page.getByText("2 more changes in Details")).toBeVisible();
    await expect.element(page.getByText("Smoke motion blur")).not.toBeInTheDocument();
    // The historical best isn't on the card either.
    await expect.element(page.getByText("best 0.0341 after 2 rounds")).not.toBeInTheDocument();
    await page
      .getByRole("button", { name: /^Details/ })
      .first()
      .click();
    await expect.element(page.getByText("Smoke motion blur")).toBeVisible();
    await expect.element(page.getByText("Blind side by side realism")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Technical details" }).click();
    await expect.element(page.getByText("Blind side by side realism")).toBeVisible();
    // Without a numeric target the score has no scale, so it stays out of the details too.
    await expect.element(page.getByText(/0\.0341/)).not.toBeInTheDocument();

    // One-click Pause button pauses the goal directly.
    await page.getByRole("button", { name: "Pause goal" }).click();
    expect(mocks.goalAction).toHaveBeenCalledWith({ action: "pause", goalId: "g-drift" });

    // Paused goal's open check stays out of active To check and sits quietly in collapsed Paused details.
    await expect.element(page.getByText("Paused · 1 waiting")).toBeVisible();
    await expect.element(page.getByText("Old paused check")).not.toBeVisible();
  });

  it("sends one answer on repeated shortcuts and keeps the draft on failure", async () => {
    const pending = Promise.withResolvers<void>();
    mocks.goalAction.mockReset().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    mocks.board = {
      goals: [
        makeGoal("g", {
          status: "active",
          tasks: [makeTask("t-1", "Preview", { status: "working" })],
          items: [makeItem("q", { kind: "question", files: [], text: "Which cut?" })],
        }),
      ],
      managerId: "mgr",
      cleanup: { approved: false, running: false, last: null },
    };
    await using screen = await render(<GoalsDrawer overGraph />);
    const input = screen.getByRole("textbox", { name: "Your answer" });
    await userEvent.type(input, "Second cut");
    await userEvent.keyboard("{Control>}{Enter}{Enter}{/Control}");
    expect(mocks.goalAction).toHaveBeenCalledTimes(1);
    pending.reject(new Error("Delivery failed"));
    await expect.element(screen.getByText("Delivery failed")).toBeVisible();
    await expect.element(input).toHaveValue("Second cut");
    await screen.getByRole("button", { name: "Answer" }).click();
    expect(mocks.goalAction).toHaveBeenCalledTimes(2);
  });

  it("attaches, previews, removes, and submits image files in To check feedback with pre-restart fallback", async () => {
    mocks.goalAction.mockReset();
    mocks.goalAction.mockResolvedValue(undefined);
    mocks.uploadCheckImage.mockClear();
    mocks.forwardAttachmentsToThread.mockClear();
    mocks.board = {
      goals: [
        makeGoal("g-img", {
          title: "CCGT renders",
          status: "active",
          tasks: [
            makeTask("t-img", "Body shaders", { status: "working", threadId: "thread-ccgt" }),
          ],
          items: [
            makeItem("i-img", {
              taskId: "t-img",
              kind: "question",
              text: "Which paint finish?",
              files: [],
            }),
          ],
        }),
      ],
      managerId: "mgr-1",
      cleanup: { approved: false, running: false, last: null },
    };

    await using screen = await render(<GoalsDrawer overGraph={false} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const img1 = new File([new Uint8Array([137, 80, 78, 71])], "ref-a.png", { type: "image/png" });
    const img2 = new File([new Uint8Array([137, 80, 78, 71])], "ref-b.png", { type: "image/png" });
    await userEvent.upload(fileInput, [img1, img2]);

    await expect.element(screen.getByRole("img", { name: "ref-a.png" })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "ref-b.png" })).toBeVisible();

    // Remove second thumbnail before sending.
    await screen.getByRole("button", { name: "Remove ref-b.png" }).click();
    await expect.element(screen.getByRole("img", { name: "ref-b.png" })).not.toBeInTheDocument();

    // Simulate older live server rejecting `attachments` -> client retries without `attachments` and forwards via thread.
    mocks.goalAction.mockRejectedValueOnce(
      new Error('Unexpected property "attachments" in schema'),
    );
    const input = screen.getByRole("textbox", { name: "Your answer" });
    await userEvent.type(input, "Match this gloss");
    await screen.getByRole("button", { name: "Answer" }).click();

    expect(mocks.uploadCheckImage).toHaveBeenCalledTimes(1);
    expect(mocks.goalAction).toHaveBeenCalledWith({
      action: "answer",
      itemId: "i-img",
      text: "Match this gloss",
      attachments: [
        {
          type: "image",
          id: "pending-img-1",
          name: "ref-a.png",
          mimeType: "image/png",
          sizeBytes: 4,
        },
      ],
    });
    expect(mocks.goalAction).toHaveBeenCalledWith({
      action: "answer",
      itemId: "i-img",
      text: "Match this gloss",
    });
    expect(mocks.forwardAttachmentsToThread).toHaveBeenCalledWith("env-1", "thread-ccgt", [
      {
        type: "image",
        id: "pending-img-1",
        name: "ref-a.png",
        mimeType: "image/png",
        sizeBytes: 4,
      },
    ]);
  });
});

it("shows the same flat queue in the drawer, persists it and keeps scheduled tasks separate", async () => {
  const key = "t3:tasks-layout";
  const saved = localStorage.getItem(key);
  localStorage.removeItem(key);
  const before = mocks.board;
  try {
    mocks.board = {
      ...before,
      queueOrder: ["t-next", "t-later"],
      goals: [
        makeGoal("g-one", {
          title: "Rendering",
          status: "active",
          tasks: [
            makeTask("t-later", "Late job", { status: "waiting", wait: "Waiting for the Mac" }),
            makeTask("t-run", "First render", {
              status: "working",
              has: ["4060"],
              devices: ["4060"],
              brief: "Inspect the light",
            }),
            makeTask("t-next", "Next job", { status: "waiting" }),
            makeTask("t-done", "Finished job"),
          ],
        }),
      ],
    };
    {
      await using screen = await render(<GoalsDrawer overGraph={false} />);
      await page.getByRole("button", { name: "Queue", exact: true }).click();
      const rows = Array.from(document.querySelectorAll("[data-task-queue] ol > li summary"));
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringContaining("First render"),
        expect.stringContaining("Next job"),
        expect.stringContaining("Late job"),
      ]);
      await expect.element(page.getByText("Assigned 4060 Ti")).toBeVisible();
      await page.getByText("First render", { exact: true }).click();
      await expect.element(page.getByText("Inspect the light")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Pause “First render”" }))
        .toBeVisible();
      await expect.element(page.getByRole("tab", { name: "Scheduled tasks" })).toBeVisible();
    }
    await using screen = await render(<GoalsDrawer overGraph={false} />);
    await expect
      .element(page.getByRole("button", { name: "Queue", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("Waiting for the Mac")).toBeVisible();
    await page.getByText("Completed tasks · 1").click();
    await expect.element(page.getByText("Finished job", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Folders", exact: true }).click();
    expect(document.querySelector("[data-task-queue]")).toBeNull();
  } finally {
    mocks.board = before;
    if (saved === null) localStorage.removeItem(key);
    else localStorage.setItem(key, saved);
  }
});

it("shows each goal card once with active goals first, queued goals in order and paused goals last", async () => {
  const key = "t3:tasks-layout";
  const oldKey = "t3:tasks-queue-view";
  const saved = localStorage.getItem(key);
  const old = localStorage.getItem(oldKey);
  localStorage.removeItem(key);
  localStorage.setItem(oldKey, "true");
  const before = mocks.board;
  try {
    mocks.board = {
      ...before,
      queueOrder: ["q3", "q4", "q2", "q1"],
      goals: [
        makeGoal("later", {
          title: "Ridge",
          approach: "Durable Blender dev lead: lead-1 (Engine)",
          status: "active",
          tasks: [makeTask("q1", "Render ridge", { status: "waiting", temporary: true })],
        }),
        makeGoal("paused", {
          title: "Film",
          status: "paused",
          tasks: [makeTask("held", "Render smoke", { status: "working" })],
        }),
        makeGoal("live", {
          title: "Terrain",
          status: "active",
          tasks: [
            makeTask("a", "Generate", {
              status: "working",
              has: ["3090", "4060"],
              devices: ["3090", "4060"],
              allDevices: true,
            }),
            makeTask("b", "Compare", { status: "preparing", temporary: true }),
            makeTask("q2", "Check", { status: "waiting", threadId: "thread-b", temporary: true }),
            makeTask("c", "Hidden", { status: "cancelled" }),
          ],
        }),
        makeGoal("next", {
          title: "Water",
          status: "active",
          tasks: [
            makeTask("q4", "Export", { status: "waiting", devices: ["mac"] }),
            makeTask("q3", "Simulate", { status: "waiting", devices: ["3080"] }),
          ],
        }),
        makeGoal("task-paused", {
          title: "Stars",
          status: "active",
          tasks: [
            makeTask("off", "Sky", {
              status: "working",
              pause: {
                kind: "pause",
                words: "Paused on the board",
                by: "owner",
                at: 1,
                thread: null,
              },
            }),
          ],
        }),
        makeGoal("blocked", {
          title: "Train",
          status: "active",
          tasks: [makeTask("stalled", "Build train", { status: "stuck" })],
        }),
        makeGoal("closed", { title: "Closed", status: "done" }),
      ],
    };
    {
      await using screen = await render(<GoalsDrawer overGraph={false} />);
      await expect
        .element(page.getByRole("button", { name: "Queue", exact: true }))
        .toHaveAttribute("aria-pressed", "true");
      await page.getByRole("button", { name: "Goals", exact: true }).click();
      const rows = Array.from(document.querySelectorAll('[aria-label="Main goals"] article'));
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringMatching(/^Terrain/),
        expect.stringMatching(/^Water/),
        expect.stringMatching(/^Ridge/),
        expect.stringMatching(/^Train/),
        expect.stringMatching(/^Film/),
        expect.stringMatching(/^Stars/),
      ]);
      const groups = document.querySelectorAll('[aria-label="Main goals"] > section');
      expect(
        Array.from(groups, (g) => [
          g.getAttribute("aria-label"),
          g.querySelectorAll("article").length,
        ]),
      ).toEqual([
        ["Working", 1],
        ["Next", 2],
        ["Needs attention", 1],
        ["Paused", 2],
      ]);
      expect(rows[0]?.textContent).toContain("Project session");
      expect(rows[0]?.textContent).toContain("1 other session");
      expect(rows[1]?.textContent).not.toContain("Project session");
      expect(rows[1]?.textContent).toContain("2 sessions");
      expect(rows[2]?.querySelector('[title="Open Engine"]')?.textContent).toBe("Project session");
      expect(rows[2]?.textContent).toContain("1 other session");
      const other = rows[0]!.querySelector("details")!;
      expect(other.open).toBe(false);
      other.querySelector("summary")!.click();
      expect(other.open).toBe(true);
      expect(other.querySelectorAll("button")).toHaveLength(1);
      expect(rows[0]?.textContent).toContain("Assigned 3090 Ti + 4060 Ti");
      expect(rows[1]?.textContent).toContain("Needs 3080 Ti");
      expect(rows[1]?.textContent).toContain("Simulate");
      expect(rows[1]?.textContent).not.toContain("Apple M4");
      expect(rows[0]?.textContent).toContain("Working");
      expect(rows[0]?.textContent).toContain("Generate");
      expect(rows[0]?.textContent).not.toContain("0 of 3 done");
      expect(rows[0]?.textContent).not.toContain("Compare");
      expect(rows[3]?.textContent).toContain("Manager is on it");
      expect(document.querySelector("[data-task-queue]")).toBeNull();
      await expect.element(page.getByText("Done · 1")).toBeVisible();
    }
    await using screen = await render(<GoalsDrawer overGraph={false} />);
    await expect
      .element(page.getByRole("button", { name: "Goals", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(
        page.getByRole("region", { name: "Main goals" }).getByText("Terrain", { exact: true }),
      )
      .toBeVisible();
  } finally {
    mocks.board = before;
    for (const [name, value] of [
      [key, saved],
      [oldKey, old],
    ] as const) {
      if (value == null) localStorage.removeItem(name);
      else localStorage.setItem(name, value);
    }
  }
});

it("groups a release goal's tasks by phase and opens what is moving", async () => {
  const goal = makeGoal("g-phases", {
    title: "Ship Fumaris 2.4",
    tasks: [
      makeTask("a", "Fix the grid crash", { status: "done" }),
      makeTask("b", "Linux package check", { status: "working" }),
      makeTask("c", "Store listing", { status: "waiting" }),
    ],
  });
  await using screen = await render(
    <GoalPanel
      panel={{ goalId: goal.id }}
      goal={goal}
      goals={[goal]}
      label="Working"
      tone="working"
      at={{ x: 50, y: 60 }}
      canvas={{ width: 950, height: 680 }}
      onClose={vi.fn()}
    />,
  );
  await screen.getByText("Tasks and sessions", { exact: true }).click();
  const phases = [...document.querySelectorAll("section[aria-label] > button")];
  expect(phases.map((b) => [b.textContent, b.getAttribute("aria-expanded")])).toEqual([
    ["Development and fixes1 of 1 done", "false"],
    ["Platform verification0 of 1 done", "true"],
    ["Release and store prep0 of 1 done", "false"],
  ]);
  await expect.element(screen.getByText("Linux package check")).toBeVisible();
  expect(screen.getByText("Store listing").element().checkVisibility()).toBe(false);
  await screen.getByRole("button", { name: /Release and store prep/ }).click();
  await expect.element(screen.getByText("Store listing")).toBeVisible();
});

it("folds a graph goal independently and preserves its per-section choices", async () => {
  const goal = makeGoal("g-panel", {
    title: "Clouds",
    status: "paused",
    result: "A film",
    boundaries: "Keep sources",
    tasks: [makeTask("a", "Bake")],
    doneWhen: [{ id: "r-one", text: "A matched shot", met: false, metBy: null }],
    items: [
      makeItem("l", { kind: "leftover", text: "Later" }),
      makeItem("e", { kind: "extra", text: "A small speedup" }),
    ],
  });
  const close = vi.fn();
  mocks.goalAction.mockClear();
  await using screen = await render(
    <GoalPanel
      panel={{ goalId: goal.id }}
      goal={goal}
      goals={[goal]}
      label="Paused"
      tone="paused"
      at={{ x: 50, y: 60 }}
      canvas={{ width: 950, height: 680 }}
      onClose={close}
    />,
  );
  const panel = screen.getByRole("dialog", { name: "Goal: Clouds" });
  for (const label of ["Done when", "Boundaries", "Tasks and sessions", "Notes"]) {
    const row = panel.getByText(label, { exact: true });
    await expect.element(row).toBeVisible();
    expect(row.element().closest("details")?.open).toBe(false);
  }
  // Leftovers and extras stay out of view, but nothing is lost.
  expect(panel.getByText("A small speedup").element().checkVisibility()).toBe(false);
  await panel.getByText("Notes", { exact: true }).click();
  await expect.element(panel.getByText(/^Later/)).toBeVisible();
  await expect.element(panel.getByText("A small speedup")).toBeVisible();
  await expect.element(panel.getByText("1 of 1 done")).toBeVisible();
  await panel.getByText("Boundaries", { exact: true }).click();
  await expect.element(panel.getByText("Keep sources")).toBeVisible();
  const toggle = panel.getByRole("button", { name: "Collapse goal" });
  await toggle.click();
  await expect.element(panel.getByText("Keep sources")).not.toBeVisible();
  await expect.element(panel.getByText("Paused", { exact: true })).toBeVisible();
  await expect.element(panel.getByText("1 of 1 done")).not.toBeVisible();
  await expect
    .element(panel.getByRole("button", { name: "Expand goal" }))
    .toHaveAttribute("aria-expanded", "false");
  await userEvent.keyboard("{Enter}");
  await expect.element(panel.getByText("Keep sources")).toBeVisible();
  expect(mocks.goalAction).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  await panel.getByRole("button", { name: "Close goal" }).click();
  expect(close).toHaveBeenCalledOnce();
});

it("uses the goal resume action for an inherited pause and keeps task pauses separate", async () => {
  const task = makeTask("test", "Cloud bake", { status: "working", wait: "Paused" });
  const goal = makeGoal("cloud", { title: "Clouds", status: "paused", tasks: [task] });
  mocks.goalAction.mockClear();
  await using screen = await render(<TaskPause goal={goal} task={task} onCard />);
  const button = screen.getByRole("button", { name: "Resume goal “Clouds”" });
  await expect.element(button).toBeVisible();
  await button.click();
  expect(mocks.goalAction).toHaveBeenCalledExactlyOnceWith({ action: "resume", goalId: goal.id });
});

it("continues only the paused task when its goal is active", async () => {
  const task = makeTask("test", "Cloud bake", {
    status: "working",
    pause: { kind: "pause", at: 1, words: "Paused on the board", by: "owner", thread: null },
  });
  const goal = makeGoal("cloud", { status: "active", tasks: [task] });
  mocks.goalAction.mockClear();
  await using screen = await render(<TaskPause goal={goal} task={task} onCard />);
  await screen.getByRole("button", { name: "Continue “Cloud bake”" }).click();
  expect(mocks.goalAction).toHaveBeenCalledExactlyOnceWith({ action: "resume", taskId: task.id });
});

it("keeps a dense technical question to about 60 words and answers only with the session's own recommendation", async () => {
  const text =
    "The cleaner Heart trial restores fine folds but the isolated operation takes 25.72 ms versus 1.08 ms on the 3080 Ti and needs about 1.86 GiB for motion maps. That is not a whole-bake estimate. I recommend rejecting this design. Should I keep the no-slowdown requirement, or allow a separate opt-in slow-drift prototype with higher cost for matched motion review?";
  mocks.goalAction.mockReset().mockResolvedValue(undefined);
  mocks.board = {
    ...mocks.board,
    goals: [
      makeGoal("g", {
        title: "Fumaris",
        status: "active",
        tasks: [
          makeTask("t-1", "Trace and fix the moving volume grid in Fumaris", { status: "working" }),
          makeTask("t-2", "Speed batch", { status: "working" }),
        ],
        items: [
          makeItem("dense", { kind: "question", text, files: ["/tmp/a.png", "/tmp/b.mp4"] }),
          makeItem("plain", {
            taskId: "t-2",
            kind: "question",
            text: "Which preset should ship?",
            files: [],
            createdAt: 11,
          }),
        ],
      }),
    ],
  };
  await page.viewport(420, 900);
  await using screen = await render(<GoalsDrawer overGraph={false} />);
  const cards = [...document.querySelectorAll("[data-checks] ul > li")];
  expect(cards).toHaveLength(2);
  for (const card of cards) expect(visibleWords(card)).toBeLessThanOrEqual(95);
  // The whole explanation fits, so nothing of it hides in the details.
  await expect.element(screen.getByText(/That is not a whole-bake estimate/)).toBeVisible();
  // Nobody said what the picture shows, so it waits in the details.
  await expect.element(screen.getByText(/a.png/)).not.toBeInTheDocument();
  await expect.element(screen.getByText(/b.mp4/)).not.toBeInTheDocument();
  // Only the question that came with a recommendation offers one, and nothing is sent by itself.
  const use = screen.getByRole("button", { name: "Use recommendation" });
  expect(use.elements()).toHaveLength(1);
  expect(mocks.goalAction).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Details · 2 files" }).click();
  await screen.getByRole("button", { name: "Files from this work (2)" }).click();
  await expect.element(screen.getByText(/a.png/)).toBeVisible();
  await use.click();
  expect(mocks.goalAction).toHaveBeenCalledExactlyOnceWith({
    action: "answer",
    itemId: "dense",
    text: "Go with your recommendation: “I recommend rejecting this design.”",
  });
  await page.viewport(1280, 800);
});

it("explains the audit handoff in about 60 words and says what Accept does", async () => {
  const summary =
    "The add-on test audit is finished. The new Terraris build takes 12.2 s per Alpine build on Mac versus 6.6 s in shipping. That fix moved to Terraris release checks. Nothing is approved for release.";
  mocks.goalAction.mockReset().mockResolvedValue(undefined);
  mocks.board = {
    ...mocks.board,
    goals: [
      makeGoal("audit", {
        title: "Add-on test audit • results and handoff",
        result: "Profile and improve all three test suites and fix real bugs.",
        summary,
        status: "done",
        seen: false,
        tasks: [makeTask("t", "Mac control", { standing: "40" })],
        items: [
          makeItem("l", {
            kind: "leftover",
            text: "t-3e6bac1b: Resolve the Mac slowdown",
            fixId: "t-3e6bac1b",
            files: [],
          }),
        ],
      }),
      makeGoal("release", {
        title: "Terraris",
        status: "active",
        tasks: [makeTask("t-3e6bac1b", "Terraris release checks", { status: "waiting" })],
      }),
    ],
  };
  await page.viewport(420, 900);
  await using screen = await render(<GoalsDrawer overGraph={false} />);
  const card = document.querySelector("[data-checks] ul > li")!;
  await expect.element(screen.getByText(summary).first()).toBeVisible();
  expect(visibleWords(card)).toBeLessThanOrEqual(62);
  expect(card.textContent).toContain(summary);
  expect(card.textContent).not.toMatch(/Profile and improve|\?/);
  await expect.element(screen.getByText(/It doesn’t approve a release/)).toBeVisible();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  expect(card.textContent).toContain(
    "Resolve the Mac slowdown (moved to “Terraris release checks”)",
  );
  expect(card.textContent).not.toMatch(/Reached|Profile and improve/);
  await screen.getByRole("button", { name: "Accept" }).click();
  expect(mocks.goalAction).toHaveBeenCalledExactlyOnceWith({ action: "seen", goalId: "audit" });
  await page.viewport(1280, 800);
});

it("shows long names, holds and queue lines without clipping them", async () => {
  const hold =
    "On hold: Alpha.13 failed cold Alpine on NVIDIA. Do not book full qualification until a verified replacement package exists.";
  const saved = localStorage.getItem("t3:tasks-layout");
  mocks.board = {
    ...mocks.board,
    goals: [
      makeGoal("g", {
        title: "Fumaris, Terraris and Aquaris • test speed and product quality on every device",
        status: "active",
        tasks: [
          makeTask("t", "Terraris • Arc 140V • Windows package and Vulkan qualification", {
            status: "waiting",
            wait: hold,
            held: hold,
          }),
        ],
      }),
    ],
  };
  await page.viewport(390, 844);
  try {
    await using screen = await render(<GoalsDrawer overGraph={false} />);
    for (const layout of ["Goals", "Queue"]) {
      await screen.getByRole("button", { name: layout, exact: true }).click();
      await expect.element(screen.getByText(/Alpha\.13 failed cold Alpine/).first()).toBeVisible();
      const root = document.querySelector(
        layout === "Goals" ? '[aria-label="Main goals"]' : "[data-task-queue]",
      )!;
      if (layout === "Goals") {
        const paused = root.querySelector('[aria-label="Paused"]');
        expect(paused?.querySelector("article button")?.textContent).toContain("On hold");
      }
      for (const el of root.querySelectorAll<HTMLElement>("span")) {
        if (!el.checkVisibility()) continue;
        expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth || el.scrollWidth);
        expect(getComputedStyle(el).textOverflow).not.toBe("ellipsis");
      }
    }
    // The rest of the hold is one click away.
    await screen.getByText(/Windows package and Vulkan/).click();
    await expect.element(screen.getByText(/Do not book full qualification/)).toBeVisible();
  } finally {
    if (saved === null) localStorage.removeItem("t3:tasks-layout");
    else localStorage.setItem("t3:tasks-layout", saved);
    await page.viewport(1280, 800);
  }
});

it("shows what each platform proved without counting the requirement as met", async () => {
  const line = (id: string, text: string) => ({
    ...{ id, text, met: false, metBy: null },
    platforms: ["RX 7600", "M4"],
  });
  const goal = makeGoal("g-platforms", {
    title: "Release checks",
    status: "active",
    doneWhen: [line("r-1", "Same package"), line("r-2", "No regression")],
    coverage: {
      "r-1": [
        { name: "RX 7600", state: "met" },
        { name: "M4", state: "open" },
      ],
      "r-2": [
        { name: "RX 7600", state: "met" },
        { name: "M4", state: "met" },
      ],
    },
    proofs: [
      {
        ...{ id: "p-1", criterionId: "r-1", taskId: null, text: "40 of 40", proof: null },
        ...{ met: true, platform: "RX 7600", wording: "Same package", at: 1 },
      },
    ],
  });
  await using screen = await render(
    <GoalPanel
      panel={{ goalId: goal.id }}
      goal={goal}
      goals={[goal]}
      label="Active"
      tone="working"
      at={{ x: 50, y: 60 }}
      canvas={{ width: 950, height: 680 }}
      onClose={vi.fn()}
    />,
  );
  const panel = screen.getByRole("dialog", { name: "Goal: Release checks" });
  await expect.element(panel.getByText("0 of 2 met · 2 on some platforms")).toBeVisible();
  await panel.getByText("Done when", { exact: true }).click();
  await expect.element(panel.getByText("RX 7600: met · M4: open", { exact: true })).toBeVisible();
  await expect.element(panel.getByText(/not compared across platforms yet/)).toBeVisible();
  await expect.element(panel.getByText("RX 7600", { exact: true })).toBeVisible();
});

it("shows the manager's question on a phone as what happened, the question, both outcomes and the advice", async () => {
  mocks.goalAction.mockReset().mockResolvedValue(undefined);
  mocks.board = {
    ...mocks.board,
    goals: [
      makeGoal("g-cars", {
        title: "Cars",
        status: "active",
        tasks: [
          makeTask("t-6e81c6a9", "Try the cloud graphics card", {
            status: "working",
            judge: { measure: "Seconds per frame", target: "30 seconds" },
          }),
        ],
        items: [
          makeItem("i-19fa69af", {
            taskId: "t-6e81c6a9",
            kind: "question",
            text: "The cloud card renders the film correctly, but two extras failed there: the noise filter stops at once, and quick previews take about a minute per frame. Should we stop trying those two on the cloud card? Yes keeps both on your own PC. No means another day of looking for the cause. I recommend yes, because your own PC already does both.",
            parts: ["DLSS NR probe on the L4", "EEVEE probe on the L4"],
            files: ["/tmp/README.md", "/tmp/sheet.jpg"],
          }),
        ],
      }),
    ],
  };
  await page.viewport(390, 844);
  await using screen = await render(<GoalsDrawer overGraph={false} />);
  const card = document.querySelector("[data-checks] ul > li") as HTMLElement;
  const text = card.innerText;
  // In reading order, whole, and with nothing of the board's own wording.
  const order = [
    "Cars",
    "Try the cloud graphics card",
    "two extras failed there",
    "Should we stop trying those two on the cloud card?",
    "Yes keeps both on your own PC.",
    "Recommended: yes, because your own PC already does both.",
    "Accept recommendation",
    "Keep default",
    "Details",
  ].map((part) => text.indexOf(part));
  expect(order).not.toContain(-1);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
  expect(text).not.toMatch(
    /agreed parts|Made differently|Judged|probe|sheet\.jpg|[ti]-[0-9a-f]{6}/,
  );
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  await screen.getByRole("button", { name: "Details · 1 picture" }).click();
  await expect.element(screen.getByText("Seconds per frame")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Technical details" }).click();
  await expect.element(screen.getByText("Seconds per frame")).toBeVisible();
  await page.viewport(1280, 800);
});

describe("Yes to all recommended", () => {
  const card = (id: string, text: string, patch: Partial<GoalItem> = {}) =>
    makeGoal(`g-${id}`, {
      title: `Goal ${id}`,
      status: "active",
      tasks: [makeTask(`t-${id}`, `Task ${id}`, { status: "working" })],
      items: [
        makeItem(id, {
          taskId: `t-${id}`,
          kind: "question",
          files: [],
          text,
          parts: ["P"],
          ...patch,
        }),
      ],
    });
  const show = async (...goals: readonly Goal[]) => {
    mocks.goalAction.mockReset().mockResolvedValue(undefined);
    mocks.board = { ...mocks.board, goals };
    await page.viewport(390, 844);
    return render(<GoalsDrawer overGraph />);
  };
  const all = /^Yes to all \d+ recommended$/;
  const approve = (itemId: string) => ({
    ...{ action: "answer", itemId, allParts: true },
    text: "Yes to all of it, do this instead.",
  });

  it("answers each recommended card once and leaves the others", async () => {
    await using screen = await show(
      card(
        "a",
        "Two shots lose 1–3% detail. Allow these limits, or require a wider fix? Recommend yes.",
      ),
      card(
        "b",
        "May it keep less liquid? No means more work. I recommend yes, because matching would copy an error.",
      ),
      card("c", "It is slower. I recommend the short cut.", { parts: null }),
      card("d", "Which preset should ship?", { parts: null }),
      card("e", "Drop the haze? I recommend no."),
      card("f", "Release it? I recommend yes if the last test passes."),
      card("g", "Keep the length as agreed? I recommend yes."),
      card("i", "I recommend publishing the reel today.", { parts: null }),
      card("h", "Made differently from what you agreed: P: shorter. Is that what you want?"),
    );
    const button = screen.getByRole("button", { name: all });
    await expect.element(button).toHaveTextContent("Yes to all 3 recommended");
    await expect.element(screen.getByText("Task a · Task b · Task c")).toBeVisible();
    await expect.element(screen.getByText("6 other cards need their own answer.")).toBeVisible();
    expect(mocks.goalAction).not.toHaveBeenCalled();
    await button.click();
    await expect.element(screen.getByText("3 answers sent.")).toBeVisible();
    expect(mocks.goalAction.mock.calls.map(([body]) => body)).toEqual([
      approve("a"),
      approve("b"),
      {
        ...{ action: "answer", itemId: "c" },
        text: "Go with your recommendation: “I recommend the short cut.”",
      },
    ]);
    await page.viewport(1280, 800);
  });

  it("isn't there for one recommendation or for a paused goal", async () => {
    await using screen = await show(card("a", "Allow it? Recommend yes."), {
      ...card("b", "Allow it? Recommend yes."),
      status: "paused",
    });
    await expect.element(screen.getByText("Task a")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: all })).not.toBeInTheDocument();
    await page.viewport(1280, 800);
  });

  it("sends the rest when one fails, and says which", async () => {
    await using screen = await show(
      card("a", "Allow it? Recommend yes."),
      card("b", "Allow it? Recommend yes."),
    );
    mocks.goalAction.mockRejectedValueOnce(new Error("Session not found"));
    await screen.getByRole("button", { name: all }).click();
    await expect.element(screen.getByText("1 answer sent.")).toBeVisible();
    await expect.element(screen.getByText("Not sent. Task a: Session not found")).toBeVisible();
    expect(mocks.goalAction).toHaveBeenCalledTimes(2);
    await page.viewport(1280, 800);
  });
});

it("shows all open tasks under their session on the graph, with completed work separate", async () => {
  const goal = makeGoal("g-map", {
    status: "active",
    tasks: [
      makeTask("a", "Build", { threadId: "s", status: "working", temporary: true }),
      makeTask("b", "Verify", { threadId: "s", status: "waiting" }),
      makeTask("c", "Package", { threadId: null, status: "waiting" }),
      makeTask("d", "Plan", { threadId: "s" }),
      makeTask("x", "Cancelled work", { threadId: "s", status: "cancelled" }),
    ],
  });
  const highlight = vi.fn();
  await using screen = await render(
    <GoalPanel
      goal={goal}
      panel={{ goalId: goal.id }}
      goals={[goal]}
      label="Working"
      tone="working"
      at={{ x: 100, y: 100 }}
      canvas={{ width: 960, height: 700 }}
      sessionMap={{ name: () => "Release team", highlight }}
      onClose={vi.fn()}
    />,
  );
  const group = screen.container.querySelector("[data-task-session='s']")!;
  expect(group.querySelectorAll("li")).toHaveLength(2);
  expect(group.textContent).toContain("Build");
  expect(group.textContent).toContain("Verify");
  expect(group.textContent).not.toContain("Cancelled work");
  expect(group.textContent).toContain("Release team");
  await expect.element(screen.getByText("No session assigned yet")).toBeVisible();
  expect(screen.getByText("Plan", { exact: true }).element().checkVisibility()).toBe(false);
  group.querySelector("button")!.focus();
  expect(highlight).toHaveBeenCalledWith("s");
  await screen.getByText("Completed tasks by session").click();
  await expect.element(screen.getByText("Plan", { exact: true })).toBeVisible();
});

it("offers an Open session button on check cards and targets the right session", async () => {
  mocks.board = {
    goals: [
      makeGoal("g-check-open", {
        title: "Nebula film",
        status: "active",
        managerId: "mgr-1",
        tasks: [
          makeTask("t-work", "Render nebula preview", {
            status: "working",
            threadId: "lead-1",
          }),
        ],
        items: [
          makeItem("i-task-q", {
            taskId: "t-work",
            kind: "question",
            text: "Keep the softer exposure?",
            files: [],
          }),
          makeItem("i-goal-q", {
            taskId: null,
            kind: "question",
            text: "Pause the next batch until tomorrow?",
            files: [],
          }),
        ],
      }),
    ],
    managerId: "mgr-1",
    cleanup: { approved: false, running: false, last: null },
  };

  await using screen = await render(<GoalsDrawer overGraph={false} />);

  const openButtons = screen.getByRole("button", { name: "Open session" }).elements();
  expect(openButtons).toHaveLength(2);
  // Task check points to the task's session ("Engine" for lead-1); goal-level question points to manager ("Session" for mgr-1).
  expect(openButtons[0]?.getAttribute("title")).toBe("Open Engine");
  expect(openButtons[1]?.getAttribute("title")).toBe("Open Session");

  // Collapsing a check card keeps a compact Open session icon button in the header.
  await screen.getByText("Render nebula preview").click();
  const collapsedButtons = screen.getByRole("button", { name: "Open session" }).elements();
  expect(collapsedButtons).toHaveLength(2);
  expect(collapsedButtons[0]?.getAttribute("title")).toBe("Open Engine");
  await userEvent.click(collapsedButtons[0]!);
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/env-1/lead-1"));

  // Clicking the goal-level question's Open session button opens the manager session.
  await userEvent.click(collapsedButtons[1]!);
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/env-1/mgr-1"));
});
