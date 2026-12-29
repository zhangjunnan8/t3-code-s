import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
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
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("renders T3 Code S session refresh and dual delete entries as text-only sidebar items", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      confirmsDelete: true,
      supports: {
        ...baseState.supports,
        t3CodeSSessions: true,
      },
    });
    expect(items.map((item) => item.id)).toEqual([
      "pin",
      "snooze",
      "settle",
      "mark-unread",
      "rename",
      "regenerate-title",
      "sync-codex",
      "copy-thread",
      "copy",
      "archive",
      "delete",
      "purge-native",
    ]);
    expect(items.find((item) => item.id === "sync-codex")?.label).toBe("Refresh Codex history");
    expect(items.find((item) => item.id === "delete")?.label).toBe("Delete from T3");
    expect(items.find((item) => item.id === "delete")?.destructive).toBe(true);
    expect(items.find((item) => item.id === "purge-native")?.label).toBe("Delete from T3 and CLI…");
    expect(items.find((item) => item.id === "purge-native")?.destructive).toBe(true);
    const hasIcon = (list: ReadonlyArray<ContextMenuItem>): boolean =>
      list.some((item) => item.icon !== undefined || hasIcon(item.children ?? []));
    expect(hasIcon(items)).toBe(false);
  });

  it("disables sync-codex, purge-native and archive while running, keeping T3-only delete enabled", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      isRunning: true,
      confirmsDelete: true,
      supports: {
        ...baseState.supports,
        t3CodeSSessions: true,
      },
    });
    expect(items.find((item) => item.id === "sync-codex")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "purge-native")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "delete")?.disabled).toBeUndefined();
  });

  it("disables sync-codex, delete and purge-native for read-only triage clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      confirmsDelete: true,
      supports: {
        ...baseState.supports,
        t3CodeSSessions: true,
      },
    });
    expect(items.find((item) => item.id === "sync-codex")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "delete")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "purge-native")?.disabled).toBe(true);
  });

  it("falls back to single Delete / Delete… when t3CodeSSessions is unsupported", () => {
    const withConfirm = buildSidebarThreadMenuItems({
      ...baseState,
      confirmsDelete: true,
      supports: {
        ...baseState.supports,
        t3CodeSSessions: false,
      },
    });
    const withoutConfirm = buildSidebarThreadMenuItems({
      ...baseState,
      confirmsDelete: false,
      supports: {
        ...baseState.supports,
        t3CodeSSessions: false,
      },
    });
    expect(withConfirm.find((item) => item.id === "sync-codex")).toBeUndefined();
    expect(withConfirm.find((item) => item.id === "purge-native")).toBeUndefined();
    expect(withConfirm.find((item) => item.id === "delete")?.label).toBe("Delete…");
    expect(withoutConfirm.find((item) => item.id === "delete")?.label).toBe("Delete");
  });
});
