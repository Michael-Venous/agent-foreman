import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("shows single-click Add/Remove Node Graph items for a single workspace", () => {
    const addItems = buildThreadActionMenuItems({
      ...baseState,
      nodeGraph: {
        isOnActiveGraph: false,
        activeWorkspaceId: "main",
        workspaces: [{ id: "main", name: "Main" }],
      },
    });
    expect(addItems[0]).toMatchObject({
      id: "add-to-node-graph",
      label: "Add to Node Graph",
      icon: "network",
    });

    const removeItems = buildThreadActionMenuItems({
      ...baseState,
      nodeGraph: {
        isOnActiveGraph: true,
        activeWorkspaceId: "main",
        workspaces: [{ id: "main", name: "Main" }],
      },
    });
    expect(removeItems[0]).toMatchObject({
      id: "remove-from-node-graph",
      label: "Remove from Node Graph",
      icon: "network",
    });
  });

  it("shows workspace submenu when multiple Node Graph workspaces exist", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      nodeGraph: {
        isOnActiveGraph: false,
        activeWorkspaceId: "ws-b",
        workspaces: [
          { id: "ws-a", name: "Archive" },
          { id: "ws-b", name: "Main" },
        ],
      },
    });
    expect(items[0]).toMatchObject({
      id: "add-to-node-graph",
      label: "Add to Node Graph",
      children: [
        { id: "add-to-node-graph:ws-b", label: "Main", detail: "Active" },
        { id: "add-to-node-graph:ws-a", label: "Archive" },
      ],
    });
  });

  it("shows Open in new window when enabled and keeps it enabled without operate permission", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      canOpenInNewWindow: true,
    });
    expect(items.find((item) => item.id === "open-in-new-window")).toMatchObject({
      id: "open-in-new-window",
      label: "Open in new window",
      icon: "square-arrow-out-up-right",
    });
    expect(items.find((item) => item.id === "open-in-new-window")?.disabled).toBeUndefined();
  });
});
