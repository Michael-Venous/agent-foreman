import { describe, expect, it } from "vite-plus/test";
import { goalPhases } from "./goalPhases";
import type { Goal, GoalTask, GoalItem } from "./goalsStore";

const task = (id: string, patch: Partial<GoalTask> = {}): GoalTask => ({
  ...{ id, kind: "work", title: id, brief: "", threadId: `s-${id}`, temporary: true, after: [] },
  ...{ ownerGate: false, status: "working", wait: null, summary: null, files: [], startedAt: 1 },
  ...patch,
});
const goal = (tasks: readonly GoalTask[], patch: Partial<Goal> = {}): Goal => ({
  ...{ id: "g", title: "Fumaris • release checks", result: "", doneWhen: [], boundaries: "" },
  ...{ approach: "", check: true, after: [], place: null, managerId: null, rank: 1 },
  ...{ status: "active", summary: null, finishedAt: null, tasks, items: [], proofs: [] },
  ...patch,
});
describe("goalPhases", () => {
  const names = (g: Goal) => goalPhases(g)?.map((p) => [p.name, p.tasks.map((t) => t.id)]);
  const titled = (id: string, title: string, patch: Partial<GoalTask> = {}) =>
    task(id, { title, ...patch });

  it("sorts a release goal by the words of its tasks", () => {
    expect(
      names(
        goal([
          titled("store", "Fumaris • finish both listings and upload kits"),
          titled("mac", "Fumaris • Mac M4 native build and full release suite (27bbbfd7)"),
          titled("ae", "Fumaris • native After Effects host and SDK verification"),
          titled("fix", "Fumaris • isolate the RTX 3090 Ti crash"),
          titled("core", "Fumaris • denser smoke"),
          titled("gone", "Windows", { status: "cancelled" }),
        ]),
      ),
    ).toEqual([
      ["Development and fixes", ["fix", "core"]],
      ["Platform verification", ["mac"]],
      ["Host integrations", ["ae"]],
      ["Release and store prep", ["store"]],
    ]);
  });

  it("lets a phase the manager gave win, in any goal", () => {
    const film = (tasks: readonly GoalTask[]) => goal(tasks, { title: "Clouds film" });
    expect(
      names(
        film([
          titled("a", "Render on Windows"),
          titled("b", "Cut", { phase: "Edit" }),
          titled("c", "Upload", { phase: "release AND store prep" }),
        ]),
      ),
    ).toEqual([
      ["Release and store prep", ["c"]],
      ["Edit", ["b"]],
      ["Other tasks", ["a"]],
    ]);
    // Other goals aren't guessed at, and one group needs no heading.
    expect(names(film([titled("a", "Render on Windows"), titled("b", "Fix")]))).toBeUndefined();
    expect(names(goal([titled("a", "Fix one"), titled("b", "Fix two")]))).toBeUndefined();
  });

  it("counts what is done and shows the strongest state", () => {
    const [phase] = goalPhases(
      goal([
        titled("a", "Fix one", { status: "done" }),
        titled("b", "Fix two", { status: "stuck" }),
        titled("c", "Linux package"),
      ]),
    )!;
    expect(phase).toMatchObject({ done: 1, tone: "problem" });
  });
});
