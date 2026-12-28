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
  setGoalsOpen: (open: boolean) => mocks.setGoalsOpen(open),
  setTasksTab: vi.fn(),
  startCleanup: vi.fn(),
  toggleFolder: vi.fn(),
}));

import "~/index.css";
import { render } from "../../../test/render";
import { GoalsDrawer, TaskPause } from "./Goals";
import { GoalPanel } from "./GoalMap";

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
    await expect.element(screen.getByText("Ready for review")).toBeVisible();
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
    await expect.element(screen.getByText("Partial result")).toBeVisible();
    await expect.element(screen.getByText(/overview.jpg/)).toBeVisible();
    await expect.element(screen.getByText("First two views")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Earlier previews (2)" }).click();
    await expect.element(screen.getByText("First two views")).toBeVisible();
    await expect.element(screen.getByText(/front.jpg/)).toBeVisible();
    await screen.getByRole("button", { name: "More files (2)" }).click();
    await expect.element(screen.getByText(/car.blend/)).toBeVisible();
    expect(mocks.goalAction).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Accept as shown" }).click();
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

    // Step ready leads with task title and shows goal context.
    await expect.element(screen.getByText("Step ready")).toBeVisible();
    await expect.element(screen.getByText("Verify quit.blend guard").first()).toBeVisible();
    await expect.element(screen.getByText("Build: 10a4c9d6 on render PC")).toBeVisible();

    // Early look preserves side-by-side reference and holdUntil notice.
    await expect.element(screen.getByText("Preview")).toBeVisible();
    await expect.element(screen.getByText("Render opening shot")).toBeVisible();
    await expect.element(screen.getByText("This one")).toBeVisible();
    await expect.element(screen.getByText("Reference")).toBeVisible();
    await expect.element(screen.getByText(/The next task waits for you until/)).toBeVisible();

    // Decision preserves parts notice and quick buttons.
    await expect.element(screen.getByText("Decision needed")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Keep current plan" })).toBeVisible();
    await screen.getByRole("button", { name: "Approve change" }).click();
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
    await expect.element(screen.getByText("2 parts")).toBeVisible();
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

  it("renders verbose deviation walls as scannable bullets with Show more, historical scores in Details, Pause button, pop-out, and resize handle", async () => {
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

    // Verbose deviation wall is parsed into concise bullets with only 3 shown initially.
    await expect.element(page.getByText("Raw render matches or beats NR")).toBeVisible();
    await expect.element(page.getByText("Smoke motion blur")).not.toBeInTheDocument();
    await page.getByRole("button", { name: /Show more \(\+2 more\)/ }).click();
    await expect.element(page.getByText("Smoke motion blur")).toBeVisible();

    // Historical best belongs inside Details, away from the current result.
    await expect.element(page.getByText("best 0.0341 after 2 rounds").first()).not.toBeVisible();
    await expect.element(page.getByText("Blind side by side realism")).not.toBeVisible();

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
          status: "active",
          tasks: [makeTask("q1", "Render ridge", { status: "waiting" })],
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
            makeTask("b", "Compare", { status: "preparing" }),
            makeTask("q2", "Check", { status: "waiting" }),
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
        ["Waiting", 2],
        ["Needs attention", 1],
        ["Paused", 2],
      ]);
      expect(rows[0]?.textContent).toContain("Assigned 3090 Ti + 4060 Ti");
      expect(rows[1]?.textContent).toContain("Needs 3080 Ti");
      expect(rows[1]?.textContent).toContain("Simulate");
      expect(rows[1]?.textContent).not.toContain("Apple M4");
      expect(rows[0]?.textContent).toContain("Working");
      expect(rows[0]?.textContent).toContain("Generate");
      expect(rows[0]?.textContent).toContain("0 of 3 done");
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

it("folds a graph goal independently and preserves its per-section choices", async () => {
  const goal = makeGoal("g-panel", {
    title: "Clouds",
    status: "paused",
    result: "A film",
    boundaries: "Keep sources",
    tasks: [makeTask("a", "Bake")],
    doneWhen: [{ id: "r-one", text: "A matched shot", met: false, metBy: null }],
    items: [makeItem("l", { kind: "leftover", text: "Later" })],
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
  for (const label of ["Done when", "Boundaries", "Tasks and sessions", "Loose ends"]) {
    const row = panel.getByText(label, { exact: true });
    await expect.element(row).toBeVisible();
    expect(row.element().closest("details")?.open).toBe(false);
  }
  await panel.getByText("Boundaries", { exact: true }).click();
  await expect.element(panel.getByText("Keep sources")).toBeVisible();
  const toggle = panel.getByRole("button", { name: "Collapse goal" });
  await toggle.click();
  await expect.element(panel.getByText("A film")).not.toBeVisible();
  await expect.element(panel.getByText("Paused", { exact: true })).toBeVisible();
  await expect.element(panel.getByText("1 of 1 done")).toBeVisible();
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
