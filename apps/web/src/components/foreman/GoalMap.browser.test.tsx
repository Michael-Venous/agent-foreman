import { fitFrames, framePoints, type NodeAnnotation } from "@t3tools/shared/nodeFrames";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./goalsStore", () => ({
  goalAction: vi.fn(async () => {}),
  toggleFolder: vi.fn(),
}));

import "~/index.css";
import { render } from "../../../test/render";
import { GoalDots, GoalLines } from "./GoalMap";
import { SessionCardText } from "./SessionCardText";
import { goalTree } from "./goalFolders";
import { GOAL_COLOR, layoutGoals } from "./goalMap";
import type { Goal, GoalTask } from "./goalsStore";

const makeTask = (id: string, threadId: string, patch: Partial<GoalTask> = {}): GoalTask => ({
  id,
  kind: "work",
  title: id,
  brief: "",
  threadId,
  temporary: false,
  after: [],
  ownerGate: false,
  status: "working",
  wait: null,
  summary: null,
  files: [],
  startedAt: 1,
  ...patch,
});

const makeGoal = (id: string, title: string, task: GoalTask, patch: Partial<Goal> = {}): Goal => ({
  id,
  title,
  result: "Done",
  doneWhen: [],
  boundaries: "",
  approach: "",
  check: true,
  after: [],
  place: null,
  managerId: "mgr",
  rank: 1,
  status: "active",
  summary: null,
  finishedAt: null,
  tasks: [task],
  items: [],
  proofs: [],
  ...patch,
});

describe("GoalDots paused vs waiting styling", () => {
  it("renders distinct colors, shapes, lines, and pause glyphs for paused vs waiting junctions", async () => {
    const positions = {
      mgr: { x: 240, y: -140 },
      p1: { x: 20, y: 120 },
      w1: { x: 260, y: 120 },
      c1: { x: 500, y: 120 },
    };
    const rawFrames: NodeAnnotation[] = [
      {
        id: "paused-frame",
        kind: "frame",
        text: "Paused frame",
        color: "blue",
        x: 0,
        y: 0,
        width: 200,
        height: 100,
        members: ["p1"],
      },
      {
        id: "waiting-frame",
        kind: "frame",
        text: "Waiting frame",
        color: "blue",
        x: 0,
        y: 0,
        width: 200,
        height: 100,
        members: ["w1"],
      },
      {
        id: "collapsed-paused",
        kind: "frame",
        text: "Collapsed paused",
        color: "blue",
        x: 0,
        y: 0,
        width: 200,
        height: 100,
        members: ["c1"],
      },
    ];
    const annotations = fitFrames(rawFrames, framePoints(positions, rawFrames, []));
    const goals = [
      makeGoal("g-paused", "Drift film", makeTask("t1", "p1", { wait: "Paused" }), {
        status: "paused",
      }),
      makeGoal(
        "g-waiting",
        "Render pass",
        makeTask("t2", "w1", { status: "waiting", wait: "Waiting for 3090" }),
      ),
      makeGoal("g-collapsed", "Incursion film", makeTask("t3", "c1", { wait: "Paused" }), {
        status: "paused",
      }),
    ];
    const tree = goalTree(goals, annotations, (id) => id);
    const map = layoutGoals({
      tree,
      closed: new Set(["collapsed-paused"]),
      managerId: "mgr",
      positions,
      annotations,
      junctions: [],
      nodeOf: (id) => id,
    });

    await using screen = await render(
      <div className="relative h-[300px] w-[760px] bg-[#0a0d12]">
        <svg width={1} height={1} className="pointer-events-none absolute top-0 left-0">
          <GoalLines lines={map.lines} />
        </svg>
        <GoalDots map={map} tree={tree} goals={goals} names active={[]} onToggle={() => {}} />
      </div>,
    );

    const pausedFolder = screen.container.querySelector('[data-goal-folder="paused-frame"]')!;
    const waitingFolder = screen.container.querySelector('[data-goal-folder="waiting-frame"]')!;
    const collapsedPausedFolder = screen.container.querySelector(
      '[data-goal-folder="collapsed-paused"]',
    )!;
    const pausedDot = screen.container.querySelector('[data-goal-dot="g-paused"]')!;
    const waitingDot = screen.container.querySelector('[data-goal-dot="g-waiting"]')!;

    expect(pausedFolder.getAttribute("data-goal-tone")).toBe("paused");
    expect(waitingFolder.getAttribute("data-goal-tone")).toBe("waiting");
    expect(collapsedPausedFolder.getAttribute("data-goal-tone")).toBe("paused");
    expect(collapsedPausedFolder.getAttribute("aria-expanded")).toBe("false");

    // Distinct colors via --goal custom property.
    expect((pausedFolder as HTMLElement).style.getPropertyValue("--goal")).toBe(GOAL_COLOR.paused);
    expect((waitingFolder as HTMLElement).style.getPropertyValue("--goal")).toBe(
      GOAL_COLOR.waiting,
    );
    expect(GOAL_COLOR.paused).not.toBe(GOAL_COLOR.waiting);

    // Pause glyph present on paused junctions (both expanded and collapsed) and paused goal dots, absent on waiting.
    expect(pausedFolder.querySelector("[data-paused-glyph]")).not.toBeNull();
    expect(collapsedPausedFolder.querySelector("[data-paused-glyph]")).not.toBeNull();
    expect(pausedDot.querySelector("[data-paused-glyph]")).not.toBeNull();
    expect(waitingFolder.querySelector("[data-paused-glyph]")).toBeNull();
    expect(waitingDot.querySelector("[data-paused-glyph]")).toBeNull();

    // Connecting lines use distinct strokes and dash patterns for paused vs waiting.
    const paths = [...screen.container.querySelectorAll("path")];
    const pausedLine = paths.find((p) => p.getAttribute("stroke") === GOAL_COLOR.paused);
    const waitingLine = paths.find((p) => p.getAttribute("stroke") === GOAL_COLOR.waiting);
    expect(pausedLine?.getAttribute("stroke-dasharray")).toBe("6 4");
    expect(waitingLine?.getAttribute("stroke-dasharray")).toBe("3 6");
    expect(Number(pausedLine?.getAttribute("opacity"))).toBeLessThan(
      Number(waitingLine?.getAttribute("opacity")),
    );
  });
});

it("fits real session names on a map card in full", async () => {
  await using screen = await render(
    <>
      {[
        "Clouds",
        "RainFlow • review, rebuild and optimize the simulation and Blender workflow",
        "Clouds • prepare the Fumaris scene, photographic references and shot plan",
        "Breakwater • large-scale Aquaris storm wave",
        "Terraris • NVIDIA node qualification and Alpine repeatability",
        "Unreal Windows • isolate D3D12 crashes and fix default-order validation",
      ].map((title) => (
        // The card is 192 by 72 with its padding, border and 16 px footer.
        <div key={title} className="flex h-9 w-[170px] flex-col">
          <SessionCardText title={title} />
        </div>
      ))}
    </>,
  );
  for (const name of screen.container.querySelectorAll("[data-session-name]")) {
    expect(name.scrollHeight).toBeLessThanOrEqual(name.clientHeight + 1);
    expect(name.clientHeight).toBeLessThanOrEqual(37);
  }
});
