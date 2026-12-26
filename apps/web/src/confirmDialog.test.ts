import { mSource } from "gt-react";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  resolveConfirmDialogButtons,
  resolveConfirmDialogCopy,
} from "./components/ConfirmDialogHost";
import {
  confirmDialogsFor,
  requestConfirmDialog,
  resetConfirmDialogForTests,
} from "./confirmDialog";

const main = confirmDialogsFor(globalThis.window);

function requireConfirmation(confirmation: Promise<boolean> | undefined): Promise<boolean> {
  if (!confirmation) {
    throw new Error("Expected a registered confirmation host.");
  }
  return confirmation;
}

describe("confirm dialog coordinator", () => {
  beforeEach(() => {
    resetConfirmDialogForTests();
  });

  it("serializes concurrent confirmations", async () => {
    const unregister = main.subscribe(() => {});
    const first = requireConfirmation(
      requestConfirmDialog("Delete the project?", { initialFocus: "confirm" }),
    );
    const second = requireConfirmation(requestConfirmDialog("Delete the worktree too?"));

    const firstQuestion = main.read();
    main.respond(firstQuestion, false);
    await expect(first).resolves.toBe(false);
    expect(main.read()).toEqual({
      status: "closing",
      message: "Delete the project?",
      variant: "default",
      initialFocus: "confirm",
    });

    main.completeClose(main.read());
    main.respond(firstQuestion, true);
    expect(main.read()).toEqual({
      status: "confirming",
      message: "Delete the worktree too?",
      variant: "default",
    });

    main.respond(main.read(), true);
    await expect(second).resolves.toBe(true);
    main.completeClose(main.read());
    expect(main.read()).toEqual({ status: "idle" });
    unregister();
  });

  it("cancels every unanswered request in a closed window and leaves main alone", async () => {
    const view = {} as Window;
    const popout = confirmDialogsFor(view);
    const closeMain = main.subscribe(() => {});
    const closePopout = popout.subscribe(() => {});
    const keep = requireConfirmation(requestConfirmDialog("Continue?"));
    const first = requireConfirmation(requestConfirmDialog("Close terminal?", undefined, view));
    const second = requireConfirmation(requestConfirmDialog("Delete worktree?", undefined, view));
    closePopout();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(main.read()).toMatchObject({ status: "confirming", message: "Continue?" });
    main.respond(main.read(), true);
    await expect(keep).resolves.toBe(true);
    closeMain();
  });

  it("propagates custom confirmLabel, cancelLabel, and default cancel initial focus", async () => {
    const unregister = main.subscribe(() => {});
    const pending = requireConfirmation(
      requestConfirmDialog(
        "Preview remote file?\nSource host: Mac Studio\nFile: dump.bin\nSize: 25.0 MB",
        {
          initialFocus: "cancel",
          cancelLabel: "Cancel",
          confirmLabel: "Continue preview",
        },
      ),
    );

    const shown = main.read();
    expect(shown).toEqual({
      status: "confirming",
      message: "Preview remote file?\nSource host: Mac Studio\nFile: dump.bin\nSize: 25.0 MB",
      variant: "default",
      initialFocus: "cancel",
      cancelLabel: "Cancel",
      confirmLabel: "Continue preview",
    });
    expect(resolveConfirmDialogButtons(shown)).toEqual({
      focusConfirm: false,
      cancelLabel: "Cancel",
      confirmLabel: "Continue preview",
    });
    expect(resolveConfirmDialogCopy(shown.status === "idle" ? "" : shown.message, mSource)).toEqual(
      {
        title: "Preview remote file?",
        description: "Source host: Mac Studio\nFile: dump.bin\nSize: 25.0 MB",
      },
    );

    main.respond(shown, false);
    await expect(pending).resolves.toBe(false);
    main.completeClose(main.read());
    unregister();
  });
});

describe("resolveConfirmDialogButtons", () => {
  it("defaults focus to cancel unless initialFocus is confirm on a non-destructive dialog", () => {
    expect(
      resolveConfirmDialogButtons({
        status: "confirming",
        variant: "default",
        initialFocus: undefined,
      }),
    ).toEqual({ focusConfirm: false, confirmLabel: undefined, cancelLabel: undefined });

    expect(
      resolveConfirmDialogButtons({
        status: "confirming",
        variant: "default",
        initialFocus: "cancel",
        cancelLabel: "Cancel",
        confirmLabel: "Continue download",
      }),
    ).toEqual({ focusConfirm: false, confirmLabel: "Continue download", cancelLabel: "Cancel" });

    expect(
      resolveConfirmDialogButtons({
        status: "confirming",
        variant: "default",
        initialFocus: "confirm",
        confirmLabel: "Proceed",
      }),
    ).toEqual({ focusConfirm: true, confirmLabel: "Proceed", cancelLabel: undefined });

    expect(
      resolveConfirmDialogButtons({
        status: "confirming",
        variant: "destructive",
        initialFocus: "confirm",
        confirmLabel: "Delete",
      }),
    ).toEqual({ focusConfirm: false, confirmLabel: "Delete", cancelLabel: undefined });
  });
});

describe("resolveConfirmDialogCopy", () => {
  it("does not split mid-URL on query-string question marks", () => {
    expect(resolveConfirmDialogCopy("Open https://example.com?foo=bar", mSource)).toEqual({
      title: "Confirm action",
      description: "Open https://example.com?foo=bar",
    });

    expect(
      resolveConfirmDialogCopy(
        "Open https://example.com?foo=bar? This opens in your browser.",
        mSource,
      ),
    ).toEqual({
      title: "Open https://example.com?foo=bar?",
      description: "This opens in your browser.",
    });

    expect(resolveConfirmDialogCopy("削除しますか？この操作は取り消せません。", mSource)).toEqual({
      title: "削除しますか？",
      description: "この操作は取り消せません。",
    });
  });
});
