import { describe, expect, it } from "vite-plus/test";

import {
  bestOf,
  lowerIsBetter,
  nextStep,
  numberIn,
  renewed,
  standing,
  verdictOf,
  withoutVerdict,
} from "./GoalRounds.ts";
import { noProgress, type GoalJudge, type GoalTask } from "./GoalStore.ts";

const task = (values: readonly number[], judge: GoalJudge = { measure: "score" }, worked = 0) =>
  ({
    kind: "work",
    judge,
    progress: {
      ...noProgress,
      worked: worked * 3_600_000,
      rounds: values.map((value, at) => ({ at, value, text: "", files: [] })),
    },
  }) as unknown as GoalTask;
/** The round after which past work would first have been read. */
const firstRead = (values: readonly number[], judge?: GoalJudge) =>
  values.findIndex((_, i) => nextStep(task(values.slice(0, i + 1), judge)) === "read") + 1;

describe("past work", () => {
  it("is read when its scores stop rising", () => {
    // Incursion film, King crash film (shots passed) and Aquaris hero shot, 17 to 23 December.
    expect(firstRead([4.5, 6, 6.5, 6.5, 6.5, 6.5, 6.5, 6.8, 7.2])).toBe(5);
    expect(firstRead([2, 3, 4, 7, 6, 6])).toBe(6);
    expect(firstRead([5.3, 5.4, 5.9, 5.2, 5.6])).toBe(5);
  });

  it("is left alone while it improves", () => {
    // Aquaris solver over frames 10-15, and Terraris preset times, where lower is better.
    expect(firstRead([104.9, 140.4, 159.3, 169.9, 185.5, 183.2])).toBe(0);
    expect(firstRead([9.1, 6, 2.4, 1.8, 0.75], { measure: "s", now: "9.1 s", target: "2 s" })).toBe(0);
  });
});

describe("judging", () => {
  it("reads which way is better from now and target", () => {
    expect(numberIn("under 28 a day")).toBe(28);
    expect(numberIn("0,75 s")).toBe(0.75);
    expect(numberIn("like the film")).toBeNull();
    expect(lowerIsBetter({ measure: "step-ins", now: "56", target: "under 15" })).toBe(true);
    expect(lowerIsBetter({ measure: "score", now: "6.5", target: "9/10" })).toBe(false);
    expect(lowerIsBetter({ measure: "seconds", target: "2", lower: true })).toBe(true);
    expect(bestOf(task([5, 3, 4], { measure: "s", lower: true }))).toMatchObject({
      value: 3,
      number: 2,
      since: 1,
    });
  });

  it("reads which way is better from the words, and whole numbers above a thousand", () => {
    const lower = (judge: object) => lowerIsBetter({ measure: "m", ...judge });
    expect(lower({ target: "under 15", minimum: "under 28" })).toBe(true);
    expect(lower({ target: "15 a day", minimum: "28 a day" })).toBe(true);
    expect(lower({ target: "no less than 30 fps" })).toBe(false);
    expect(lower({ target: "no more than 2 px off" })).toBe(true);
    expect(lower({ target: "9", minimum: "8" })).toBe(false);
    expect(lower({ target: "under 15", lower: false })).toBe(false);
    expect(["1,500 ms", "0,125", "2.5 s", "12,000.5", "none"].map((l) => numberIn(l))).toEqual([
      1500, 0.125, 2.5, 12000.5, null,
    ]);
  });

  it("compares the final number with target and minimum", () => {
    const judge = { measure: "step-ins", now: "56", target: "under 15", minimum: "under 28" };
    const final = (value: number) => {
      const t = task([], judge);
      return standing({ ...t, progress: { ...t.progress, final: value } });
    };
    expect(final(14)).toBe("14, target reached");
    expect(final(20)).toBe("20, minimum reached, target missed");
    expect(final(40)).toBe("40, below the minimum");
  });

  it("asks at half time, reads what there is, and starts over in another round", () => {
    const judge = { measure: "score", hours: 6 };
    expect(nextStep(task([], judge, 2.9))).toBeNull();
    expect(nextStep(task([], judge, 3))).toBe("ask");
    expect(nextStep(task([5], judge, 3))).toBe("read");
    expect(nextStep(task([5], judge, 6))).toBe("over");
    // Nobody set a limit, so it counts as four hours and never runs out.
    expect(nextStep(task([], { measure: "score" }, 2))).toBe("ask");
    const again = task([5, 5, 5], judge, 7);
    expect(nextStep({ ...again, progress: renewed(again.progress) })).toBeNull();
  });

  it("takes the last verdict and leaves it out of the message", () => {
    const answer = "Not VERDICT: STOP yet.\nScores are flat.\n**VERDICT: CHANGE**";
    expect(verdictOf(answer)).toBe("change");
    expect(withoutVerdict("Scores are flat.\n**VERDICT: CHANGE**")).toBe("Scores are flat.");
    expect(verdictOf("no idea")).toBeNull();
  });
});
