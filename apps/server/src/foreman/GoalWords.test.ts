import { expect, it } from "vite-plus/test";

import { hear } from "./GoalWords.ts";

const kinds = (text: string, tasks: readonly string[] = []) =>
  hear(text, (name) => tasks.some((t) => name.toLowerCase().includes(t))).map((h) => h.kind);

it("hears a pause only where the whole work should rest", () => {
  for (const text of [
    "pause",
    "Pause here for now.",
    "ok stop, i want to look at it first",
    "wait for my approval",
    "Don't continue until I've seen the stills",
    "hold off until i say so",
  ])
    expect([text, kinds(text)]).toEqual([text, ["pause"]]);
  expect(kinds("pause the harbour film as i check the shots", ["harbour film"])).toEqual(["pause"]);
  for (const text of [
    "why did it pause?",
    "did you stop the render?",
    "pause the music when the boat turns",
    "the render paused twice last night",
    "stop using the old palette",
    "Pause the harbour film as I check the shots",
    "stop it. render the short one instead",
    "how long would a pause cost",
    "wait before the bake ends, is the box still on?",
  ])
    expect([text, kinds(text).includes("pause")]).toEqual([text, false]);
});

it("hears a step that waits, a go and a decision", () => {
  // The cars session on 25 December, 04:11.
  expect(
    kinds(
      "you may carry on. pause before renting the new box with the plan. also, how are you getting the motion vectors for the cycles NR pass?",
    ),
  ).toEqual(["go", "before"]);
  expect(kinds("don't upload anything until I approve")).toEqual(["before"]);
  expect(kinds("continue")).toEqual(["go"]);
  expect(kinds("decided no vectors needed")).toEqual(["decision"]);
  expect(kinds("use the short intro")).toEqual(["decision"]);
});

it("hears nothing in a question or in a request for something to read", () => {
  for (const text of [
    // The cars session on 25 December, 04:21.
    "concisely list the animations you'll be making. their topic/story in a line or two. which box you are picking and why. estimated amount of frames and time to render",
    "how much memory does it use?",
    "status?",
    "give me the link",
    "> pause everything\n\nwhat did you mean by this?",
    "```\nstop\n```",
  ])
    expect([text, kinds(text)]).toEqual([text, []]);
});
