import { beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";

const push = vi.hoisted(() => ({ readPush: vi.fn(), turnPushOn: vi.fn(), turnPushOff: vi.fn() }));
vi.mock("../foreman/pushDevice", () => push);
vi.mock("./settingsSearch", () => ({
  useSearchableSetting: () => () => ({
    id: "goal-push-notifications",
    title: "Notify me when a goal needs my decision",
  }),
}));

import { PushNotificationSettings } from "./PushNotificationSettings";

const toggle = () => page.getByRole("switch");
beforeEach(() => {
  for (const mock of Object.values(push)) mock.mockReset().mockResolvedValue(undefined);
});

it("turns on from a tap and off again", async () => {
  push.readPush.mockResolvedValue("off");
  await using _ = await render(<PushNotificationSettings />);
  await expect.element(toggle()).toBeEnabled();
  expect(push.turnPushOn).not.toHaveBeenCalled();
  await userEvent.click(toggle());
  await expect.element(toggle()).toBeChecked();
  await userEvent.click(toggle());
  await expect.element(toggle()).not.toBeChecked();
  expect(push.turnPushOff).toHaveBeenCalledOnce();
});

it("stays off and says why when it is refused", async () => {
  push.readPush.mockResolvedValue("off");
  push.turnPushOn.mockRejectedValue(new Error("Allow notifications first."));
  await using _ = await render(<PushNotificationSettings />);
  await expect.element(toggle()).toBeEnabled();
  await userEvent.click(toggle());
  await expect.element(page.getByRole("alert")).toHaveTextContent("Allow notifications first.");
  await expect.element(toggle()).not.toBeChecked();
});

for (const [state, words] of [
  ["unsupported", "Home Screen"],
  ["server", "next update"],
] as const)
  it(`can't be used while ${state}`, async () => {
    push.readPush.mockResolvedValue(state);
    await using screen = await render(<PushNotificationSettings />);
    await vi.waitFor(() => expect(screen.container.textContent).toContain(words));
    await expect.element(toggle()).toBeDisabled();
  });
