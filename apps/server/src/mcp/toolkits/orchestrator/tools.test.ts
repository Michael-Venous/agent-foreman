import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("takes the preview and the removal of archived nodes, and a qualification's report", () => {
  const graph = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.foreman_node_graph.parametersSchema,
  );
  expect(Exit.isSuccess(graph({ action: "archived" }))).toBe(true);
  expect(Exit.isSuccess(graph({ action: "remove_archived", childIds: ["a"] }))).toBe(true);
  expect(Exit.isFailure(graph({ action: "clear_archived" }))).toBe(true);
  const report = Schema.decodeUnknownExit(OrchestratorToolkit.tools.goal_report.parametersSchema);
  const done = { state: "done", text: "Three tests fail" };
  expect(Exit.isSuccess(report({ ...done, releaseBlocked: true }))).toBe(true);
  expect(Exit.isFailure(report({ ...done, releaseBlocked: "yes" }))).toBe(true);
});
