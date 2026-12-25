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
    "if it takes longer than 2 hours, stop",
    "hold on, use the red palette instead",
    "stop now and render it at 4k instead",
    "hold until the render is done",
    "pause until the 4090 is free",
    "sure, keep it paused",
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

it("hears no go in a condition, a refusal or an ok to something else", () => {
  for (const text of [
    "ok show me the plan first",
    "ok use the old palette",
    "sure, keep it paused",
    "you can not publish the videos",
    "you have no permission to publish it",
    "once I've checked the videos, publish them",
    "continue once I approve",
    "ok thanks",
  ])
    expect([text, kinds(text).includes("go")]).toEqual([text, false]);
  for (const text of ["yes", "ok", "yes please", "ok go ahead", "yes, that's fine", "yes rent it"])
    expect([text, kinds(text)[0]]).toEqual([text, "go"]);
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

it("knows a pause from work to do, from notes and from one step that waits", () => {
  const kinds = (text: string) => [...new Set(hear(text).map((h) => h.kind))];
  expect(kinds("stop for now and release priority. (the manager restarts you)")).toEqual(["pause"]);
  expect(kinds("pause, these are all bugs that need fixing before the update")).toEqual([
    "decision",
  ]);
  expect(
    kinds("Use the new tool.\nCall it once.\nKeep the id.\nStop.\nNever call it twice.\nSave it."),
  ).toEqual(["decision"]);
  for (const text of [
    "Everything ready to go, just waiting for my authorization to post.",
    "post it on my confirmation",
    "show me the new stills first",
    "pause the upload on that one",
  ])
    expect([text, kinds(text).includes("before"), kinds(text).includes("pause")]).toEqual([
      text,
      true,
      false,
    ]);
  expect(kinds("wait for my approval")).toEqual(["pause"]);
});
