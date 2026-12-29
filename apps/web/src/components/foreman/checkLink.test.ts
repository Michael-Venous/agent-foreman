import { describe, expect, it } from "vite-plus/test";
import { placeOfCheck } from "./checkLink";
import type { Goal } from "./goalsStore";

const item = (id: string, more: object = {}) => ({
  ...{ id, taskId: "t", kind: "question", text: "Which?", files: [], forManager: false },
  ...{ fixId: null, status: "open", answer: null, createdAt: 1, ...more },
});
const goal = (status: string, items: readonly object[]) =>
  ({
    ...{ id: "g", title: "Shop", status, items, doneWhen: [], proofs: [], summary: null },
    tasks: [{ id: "t", kind: "work", title: "Prices", status: "working", wait: null, files: [] }],
  }) as unknown as Goal;

describe("the card a notification points at", () => {
  it("is found while it waits", () => {
    expect(placeOfCheck([goal("active", [item("i1")])], "i1")).toEqual({ card: "i1" });
  });
  it("is found on the result that took it in", () => {
    const result = item("i2", {
      text: "Made differently from what you agreed: Price: 12. Is that what you want?",
      createdAt: 2,
    });
    const board = [goal("active", [item("i1", { kind: "look" }), result])];
    expect(placeOfCheck(board, "i1")).toEqual({ card: "i2" });
  });
  it("says when it is settled, gone or resting", () => {
    const settled = { notice: "Already settled" };
    expect(placeOfCheck([goal("active", [item("i1", { status: "closed" })])], "i1")).toEqual(
      settled,
    );
    expect(placeOfCheck([], "i1")).toEqual(settled);
    expect(placeOfCheck([goal("paused", [item("i1")])], "i1")).toEqual({
      notice: "Its goal is paused, so this can wait",
    });
  });
});
