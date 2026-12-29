import { describe, expect, it } from "vite-plus/test";

import {
  checkSummary,
  digest,
  firstWords,
  nextStep,
  outcomeOf,
  recommendedAnswer,
  scoreText,
  sentences,
  shortWait,
  wordCount,
} from "./checkSummary";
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
      open: "Still open: Sound",
      question: "Accept anyway?",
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

const AUDIT =
  "The add-on test audit is finished. The new Terraris build takes 12.2 s per Alpine build on Mac versus 6.6 s in shipping. That fix moved to Terraris release checks. Nothing is approved for release.";
const leftover = (patch: Partial<GoalItem> = {}) =>
  ({
    id: "l",
    kind: "leftover",
    status: "open",
    text: "t-3e6bac1b: Fix the Mac slowdown",
    fixId: null,
    ...patch,
  }) as GoalItem;

describe("a finished goal", () => {
  const card = (patch: Partial<Goal>, kind: "review" | "result" = "result", goals?: Goal[]) => {
    const g = goal({ status: kind === "result" ? "done" : "review", ...patch });
    return checkSummary(
      need(kind, g.summary ?? "Finished and checked", { goal: g }),
      goals && [g, ...goals],
    );
  };

  it("shows the whole audit handoff, what Accept does and no second question", () => {
    const line = { id: "r", text: "Fix the issues", met: false, metBy: null };
    for (const patch of [{}, { items: [leftover({ fixId: "x" })] }, { doneWhen: [line] }]) {
      const shown = card({ summary: AUDIT, ...patch });
      expect(shown.label).toBe("Done");
      expect(shown.said).toBe(AUDIT);
      expect(shown.question).toBeNull();
      expect(shown.accepting).toBe("Accept clears this card. It doesn’t approve a release.");
    }
    expect(card({ summary: AUDIT }).open).toBeNull();
    expect(card({ summary: AUDIT }, "review").accepting).toMatch(/closes this goal/);
  });

  it("keeps the problem of a long report, not only how it starts", () => {
    const { said } = card({
      summary:
        "The Alpine mismatch did not appear on the Mac M4: alpha.13 matched in 40 of 40 same-worker builds and 20 of 20 separate cold processes, byte-identical in all 18 fields. But alpha.13 takes 12.2 s per 2048 Alpine build against 6.6 s for shipping 1.2.1, and nearly all the extra time is in the detail stage. That speed regression needs a decision.",
    });
    expect(said).toContain(
      "But alpha.13 takes 12.2 s per 2048 Alpine build against 6.6 s for shipping 1.2.1",
    );
    expect(wordCount(said!)).toBeLessThanOrEqual(36);
    expect(digest("One two three four five six seven eight.", 4)).toBe("One two three four…");
  });

  it("never passes the request off as the outcome", () => {
    expect(outcomeOf(goal())).toBeNull();
    expect(outcomeOf(goal({ summary: goal().result }))).toBeNull();
    expect(nextStep(goal({ status: "review", managerReview: true }))).toBe("Preparing the handoff");
    expect(
      outcomeOf(
        goal({
          summary: " ",
          tasks: [task({ status: "done", summary: "Rendered." }), task({ summary: "Halfway" })],
        }),
      ),
    ).toBe("Rendered.");
    expect(card({}).said).toBe("No result was reported.");
    expect(nextStep(goal({ status: "done" }))).toBe("No result was reported.");
    expect(nextStep(goal({ status: "review", summary: AUDIT }))).toContain("12.2 s");
  });

  it("names what is still open and the task that has it", () => {
    const other = goal({ id: "o", tasks: [task({ id: "t-3", title: "Terraris release checks" })] });
    const items = [leftover({ fixId: "t-3" })];
    expect(card({ summary: "Finished.", items }, "review", [other])).toMatchObject({
      open: "Still open: Fix the Mac slowdown (moved to “Terraris release checks”)",
      question: null,
    });
    expect(card({ summary: "Finished.", items }).open).toMatch(/moved to a later task/);
    expect(card({ summary: "Finished.", items: [leftover()] }).open).toMatch(/no task has it yet/);
  });
});

it("shows a score only where the target gives it a scale", () => {
  const judge = { measure: "Matching builds", target: "40 of 40 builds" };
  expect(scoreText(task({ standing: "40, target reached", judge }))).toBe("40, target reached");
  const loose = { measure: "Side by side realism", target: "As real as NR" };
  expect(scoreText(task({ standing: "best 0.0341 after 2 rounds", judge: loose }))).toBeNull();
  expect(scoreText(task({ standing: "4, below the minimum" }))).toBe("Below the minimum");
  expect(scoreText(task({ standing: "4" }))).toBeNull();
});

it("offers one click only for a single recommendation that is fully on the card", () => {
  const of = (text: string) => checkSummary(need("question", text)).recommendation;
  const long = `I recommend B with ${"many extra terms ".repeat(15)}and a price.`;
  expect(of("I recommend B. Which one?")).toBe("I recommend B.");
  expect(of(`Two cuts work. ${long} Which one?`)).toBeNull();
  expect(of(`${long} Which one?`)).toBeNull();
  expect(of("Two cuts work. I recommend B. It costs $40. Which one?")).toBeNull();
  expect(of("Two cuts work. I recommend B. I recommend a new lens. Which one?")).toBeNull();
  expect(of("Two cuts work. I recommend B. Which cut? Which lens?")).toBeNull();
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

describe("a question about changed work", () => {
  const item = (parts: string[] | null) => ({ id: "i", kind: "question", parts }) as GoalItem;
  const of = (text: string, parts: string[] | null = null, g = goal()) =>
    checkSummary(need("question", text, { goal: g, item: item(parts) }));

  it("keeps the whole explanation, and what each answer does after the question", () => {
    expect(
      of(
        "The filter fails. Previews are slow. Drop both? Yes keeps them on your PC. No costs a day. Recommendation: yes, your PC does both.",
        ["a", "b"],
      ),
    ).toMatchObject({
      said: "The filter fails. Previews are slow.",
      question: "Drop both?",
      choices: "Yes keeps them on your PC. No costs a day.",
      recommended: "yes, your PC does both.",
    });
    expect(of("The manager recommends B. Which one?").recommended).toBe("B.");
    expect(of("The film plays by day.", ["a"]).question).toBe(
      "Accept this change, or keep your original plan?",
    );
  });

  it("marks what a long explanation leaves out", () => {
    const { said } = of(`${"One more long sentence about this work. ".repeat(20)}Keep it?`);
    expect(said).toMatch(/ …$/);
    expect(wordCount(said!)).toBeLessThanOrEqual(70);
  });

  it("lists what changed in the goal's own words instead of counting parts", () => {
    const g = goal({
      doneWhen: [{ id: "r-fca179", text: "Cold start works.", met: false, metBy: null }],
      tasks: [task({ id: "t-6e81c6a9", title: "Speed batch" })],
    });
    const text =
      "Made differently from what you agreed: r-fca179 on Arc: Unmet: not run (r-fca179).; Previews: Unmet as a route: see t-6e81c6a9.. Is that what you want?";
    expect(of(text, ["r-fca179 on Arc", "Previews"], g)).toMatchObject({
      said: null,
      points: [
        { name: "Cold start works on Arc", text: "Not met: not run." },
        { name: "Previews", text: "Not met as a route: see “Speed batch”." },
      ],
      question: "Accept these changes, or keep your original plan?",
    });
  });
});

describe("a choice in fixed fields", () => {
  const decision = {
    question: "Use the wider lens for shot 3?",
    recommend: "no" as const,
    yesMeans: "Shot 3 is rendered again tonight.",
    noMeans: "Shot 3 stays as it is.",
    reason: "The current framing matches the storyboard.",
  };
  const item = (patch: Partial<GoalItem> = {}): GoalItem => ({
    ...{ id: "i", taskId: "t", kind: "question", text: "Prose. I recommend yes: do it." },
    ...{ files: [], forManager: false, fixId: null, status: "open", answer: null, createdAt: 1 },
    ...{ holdScope: "goal", decision },
    ...patch,
  });

  it("is shown from its fields, not from the text", () => {
    const summary = checkSummary(need("question", item().text, { item: item() }));
    expect(summary).toMatchObject({
      label: "Decide",
      question: decision.question,
      recommended: "No. The current framing matches the storyboard.",
      said: null,
      choices: null,
    });
  });

  it("answers with the recommended side and the parts that were on the card", () => {
    expect(
      recommendedAnswer(need("question", "x", { item: item({ parts: ["r-1", "r-2"] }) })),
    ).toEqual({
      action: "answer",
      itemId: "i",
      text: "No: Shot 3 stays as it is.",
      allParts: true,
      shownParts: ["r-1", "r-2"],
    });
  });

  it("leaves publishing and spending out of the one-tap answers", () => {
    const paid = { ...decision, yesMeans: "We buy the $40 model." };
    expect(recommendedAnswer(need("question", "x", { item: item({ decision: paid }) }))).toBeNull();
  });

  it("falls back to the text and sends no parts to an older server", () => {
    const { decision: _d, holdScope: _h, ...old } = item({ text: "Keep it? I recommend B." });
    expect(recommendedAnswer(need("question", old.text, { item: old }))).toEqual({
      action: "answer",
      itemId: "i",
      text: "Go with your recommendation: “I recommend B.”",
    });
  });
});
