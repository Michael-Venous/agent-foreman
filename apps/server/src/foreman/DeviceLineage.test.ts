import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import { deviceSession } from "./DeviceLineage.ts";

const row = (
  parentThreadId: string | null,
  relationshipToParent: string | null,
  sideChat = false,
) => ({
  ...{ parentThreadId, relationshipToParent, sideChat },
});
const threads: Record<string, ReturnType<typeof row>> = {
  lead: row(null, null),
  helper: row("lead", "subagent"),
  nested: row("helper", "subagent"),
  chat: row("lead", "fork", true),
  fork: row("lead", "fork"),
  helperOfFork: row("fork", "subagent"),
  orphan: row("gone", "subagent"),
  a: row("b", "subagent"),
  b: row("a", "subagent"),
};

it.each([
  ["lead", "lead"],
  ["helper", "lead"],
  ["nested", "lead"],
  ["chat", "lead"],
  ["fork", "fork"],
  ["helperOfFork", "fork"],
  ["orphan", "gone"],
  ["unknown", "unknown"],
  ["a", "a"],
])("finds whose devices %s uses: %s", (id, owner) => {
  expect(
    Effect.runSync(deviceSession(id, (thread) => Effect.succeed(threads[thread] ?? null))),
  ).toBe(owner);
});
