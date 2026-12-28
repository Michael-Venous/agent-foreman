import { describe, expect, it } from "vite-plus/test";

import { checkSummary, firstWords, nextStep, sentences, shortWait } from "./checkSummary";
import type { OwnerNeed } from "./goalStatus";
import type { Goal, GoalItem, GoalTask } from "./goalsStore";

const task = (patch: Partial<GoalTask> = {}): GoalTask => ({
  id: "t",
  kind: "work",
  title: "Render",
  brief: "",
  threadId: null,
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
const goal = (patch: Partial<Goal> = {}): Goal => ({
  id: "g",
  title: "Film",
  result: "A finished film. It has sound.",
  doneWhen: [],
  boundaries: "",
  approach: "",
  check: true,
  after: [],
  place: null,
  managerId: null,
  rank: 1,
  status: "active",
  summary: null,
  finishedAt: null,
  tasks: [task()],
  items: [],
  proofs: [],
  ...patch,
});
const need = (
  kind: OwnerNeed["kind"],
  text: string,
  patch: Partial<OwnerNeed> = {},
): OwnerNeed => ({
  key: "k",
  kind,
  goal: goal(),
  text,
  task: null,
  item: null,
  files: [],
  reference: null,
  build: null,
  ...patch,
});

describe("checkSummary", () => {
  it("splits sentences without breaking versions, decimals or abbreviations", () => {
    expect(sentences("Uses 1.2.1 vs. Blender 5.1. It took 25.72 ms.\n- Next point")).toEqual([
      "Uses 1.2.1 vs. Blender 5.1.",
      "It took 25.72 ms.",
      "Next point",
    ]);
  });

  it("quotes a recommendation only when the session made one", () => {
    const of = (text: string) => checkSummary(need("question", text)).recommendation;
    expect(of("Two cuts work. I recommend B. Which one?")).toBe("I recommend B.");
    expect(
      checkSummary(need("question", "Two cuts work. I recommend B. Which one?")).recommended,
    ).toBe("B.");
    expect(of("I don’t recommend B. Which one?")).toBeNull();
    expect(of("I can't recommend one yet. Which one?")).toBeNull();
    expect(of("I'm checking before recommending changes. Which one?")).toBeNull();
    expect(of("Which one?")).toBeNull();
  });

  it("says when there are more questions than the card shows", () => {
    const summary = checkSummary(need("question", "Which lens? Which light? Which cut?"));
    expect(summary).toMatchObject({ said: null, question: "Which cut?", moreQuestions: 2 });
  });

  it("never calls work with open requirements or a missed target done", () => {
    const line = { id: "r", text: "Sound", met: false, metBy: null };
    expect(
      checkSummary(need("review", "Done", { goal: goal({ status: "review", doneWhen: [line] }) })),
    ).toMatchObject({
      label: "Decide",
      question: "1 of 1 requirements still open. Accept anyway?",
    });
    expect(
      checkSummary(need("gate", "Ready", { task: task({ standing: "4, below the minimum" }) })),
    ).toMatchObject({ label: "Decide", question: "It missed its target. Accept anyway?" });
    expect(checkSummary(need("gate", "Ready", { task: task() })).label).toBe("Done");
    expect(checkSummary(need("session", "Stopped in its chat", { task: task() })).label).toBe(
      "Blocked",
    );
  });
});

describe("nextStep", () => {
  it("shows the question, a short hold, or the task, without repeating the status", () => {
    const item = { id: "i", taskId: "t", kind: "question", text: "It works. Ship it?" } as GoalItem;
    expect(
      nextStep(goal({ items: [{ ...item, status: "open", files: [], createdAt: 1 } as GoalItem] })),
    ).toBe("Ship it?");
    expect(nextStep(goal({ tasks: [task({ wait: "Working" })] }))).toBe("Render");
    expect(nextStep(goal({ status: "paused", tasks: [task({ wait: "Paused" })] }))).toBe("Render");
    expect(nextStep(goal({ tasks: [task({ wait: "On hold: No GPU. Ask first." })] }))).toBe(
      "Render: On hold: No GPU.",
    );
  });

  it("marks what it leaves out", () => {
    expect(firstWords("one two three four", 3)).toBe("one two three…");
  });
});

it("fits every real wait on a map card", () => {
  for (const [wait, short] of [
    ["Waiting for the 4060, after RainFlow • simulation", "Needs 4060"],
    ["Next on the 7600, after a job still running there", "Next on 7600"],
    ["Waiting for “Fumaris speed batch”", "After a task"],
    ["Waiting for 9.2 GiB free on the laptop (8.20 GiB free)", "Needs memory"],
    ["On hold: Await the exact successor revision.", "On hold"],
    ["Waiting for your answer in its chat", "Answer in chat"],
    ["Something new that nobody thought of", "Waiting"],
  ] as const) {
    expect(shortWait(wait)).toBe(short);
    expect(short.length).toBeLessThanOrEqual(15);
  }
});
