import { DEFAULT_READ_ALOUD_SETTINGS, EnvironmentId, MessageId, RunId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ReplyNarrationButton, useReplyNarration } from "./ReplyNarration";
import type { TimelineLatestRun } from "./MessagesTimeline.logic";
import type { TimelineEntry } from "../../session-logic";
import { readAloudController } from "../../speech/readAloud";

const prefs = vi.hoisted(() => ({ provider: "system" }));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: (() => ({
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: prefs.provider,
  })) as never,
  updateClientSettings: vi.fn(async () => {}),
}));
import { updateClientSettings } from "../../hooks/useSettings";
const env = EnvironmentId.make("local");
const runId = RunId.make("run");
const id = MessageId.make("final");
function view(
  status: TimelineLatestRun["status"],
  thread = "test",
  streaming = false,
  syncing = false,
) {
  return <TestChat status={status} thread={thread} streaming={streaming} syncing={syncing} />;
}
function TestChat({
  status,
  thread,
  streaming,
  syncing,
}: {
  status: TimelineLatestRun["status"];
  thread: string;
  streaming: boolean;
  syncing: boolean;
}) {
  const message = {
    text: "Final reply",
    role: "assistant" as const,
    createdAt: "",
    updatedAt: "",
    id,
    runId,
    streaming,
  };
  const items: TimelineEntry[] = [
    {
      kind: "message",
      id: "first",
      createdAt: "",
      message: { ...message, id: MessageId.make("first"), text: "Progress" },
    },
    { kind: "message", id: "final", createdAt: "", message },
  ];
  useReplyNarration(thread, { runId, status, startedAt: null, completedAt: null }, items, syncing);
  return <ReplyNarrationButton threadKey={thread} environmentId={env} />;
}
function isolateNarration() {
  return {
    [Symbol.dispose]() {
      vi.restoreAllMocks();
      prefs.provider = "system";
      localStorage.removeItem("t3:narration:test");
    },
  };
}
it("narrates only the final response once and never replays history", async () => {
  using _cleanup = isolateNarration();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const start = vi.spyOn(readAloudController, "start").mockResolvedValue(undefined);
  await using screen = await render(view("completed"));
  await screen.getByRole("button", { name: "Narrate new replies in this chat" }).click();
  expect(start).not.toHaveBeenCalled();
  await screen.rerender(view("running"));
  await screen.rerender(view("completed", "test", true));
  expect(start).not.toHaveBeenCalled();
  await screen.rerender(view("completed"));
  await screen.rerender(view("completed"));
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(
    "test:final",
    "Final reply",
    expect.objectContaining({ provider: "system" }),
  );
  await screen.rerender(view("running", "other"));
  await screen.rerender(view("completed", "other"));
  expect(start).toHaveBeenCalledTimes(1);
});
it("skips hidden, interrupted and stale turns and stops when toggled off", async () => {
  using _cleanup = isolateNarration();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const start = vi.spyOn(readAloudController, "start").mockResolvedValue(undefined);
  const stop = vi.spyOn(readAloudController, "stop");
  await using screen = await render(view("running"));
  await screen.getByRole("button", { name: "Narrate new replies in this chat" }).click();
  await screen.rerender(view("completed"));
  vi.mocked(document.hasFocus).mockReturnValue(true);
  await screen.rerender(view("completed"));
  await screen.rerender(view("running"));
  await screen.rerender(view("interrupted"));
  await screen.rerender(view("running", "test", false, true));
  await screen.rerender(view("completed"));
  expect(start).not.toHaveBeenCalled();
  vi.spyOn(readAloudController, "getSnapshot").mockReturnValue({
    id: "test:final",
    status: "playing",
  });
  await screen.getByRole("button", { name: "Stop narrating replies in this chat" }).click();
  expect(stop).toHaveBeenCalledOnce();
});
it("selects a local voice on first use when speech is off", async () => {
  using _cleanup = isolateNarration();
  prefs.provider = "off";
  await using screen = await render(view("completed"));
  await screen
    .getByRole("button", { name: "Narrate new replies in this chat with a local voice" })
    .click();
  expect(updateClientSettings).toHaveBeenCalledWith({
    readAloud: expect.objectContaining({ provider: "local", environmentId: env }),
  });
});
