import { describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { T3CodeSPurgeThreadResult } from "@t3tools/contracts/t3-code-s";
import { mSource } from "gt-react-native";
import type { ConfirmDialogRequest } from "../../components/ui/Dialog.types";
import { createPermanentThreadDeletion } from "./permanent-thread-deletion";

const thread = {
  environmentId: "remote",
  id: "thread",
  title: "Test conversation",
} as EnvironmentThreadShell;
const success = {
  threadId: thread.id,
  status: "purged",
  t3Deleted: true,
  native: [],
} as T3CodeSPurgeThreadResult;

function setup() {
  const deps = {
    dialog: { confirm: vi.fn<(request: ConfirmDialogRequest) => void>(), alert: vi.fn() },
    canDelete: vi.fn(() => true),
    run: vi.fn(async () => success),
    onDeleted: vi.fn(),
  };
  const confirm = createPermanentThreadDeletion(deps);
  confirm(thread, mSource);
  const prompt = deps.dialog.confirm.mock.calls.at(-1)![0];
  return { deps, confirm, prompt };
}
describe("permanent deletion confirmation", () => {
  it("waits for confirmation and checks permission again before deleting", async () => {
    const { deps, prompt } = setup();
    expect(prompt.message).toContain(
      "Regular delete only removes this thread from T3 Code S and keeps CLI sessions. Permanent delete removes this thread, its side chats, and their original sessions in each connected CLI. Project files and independent forks are kept.",
    );
    expect(prompt.message).not.toContain("shared official Antigravity CLI sessions");
    prompt.onCancel?.();
    expect(deps.run).not.toHaveBeenCalled();
    deps.canDelete.mockReturnValue(false);
    await prompt.onConfirm();
    expect(deps.run).not.toHaveBeenCalled();
    deps.canDelete.mockReturnValue(true);
    await prompt.onConfirm();
    expect(deps.run).toHaveBeenCalledWith(thread, thread.title);
    expect(deps.onDeleted).toHaveBeenCalledOnce();
  });
  it("keeps the thread and draft after partial CLI failure or a rejected request", async () => {
    const { deps, prompt } = setup();
    deps.run.mockResolvedValue({ ...success, status: "native_failed", t3Deleted: false });
    await prompt.onConfirm();
    expect(deps.onDeleted).not.toHaveBeenCalled();
    deps.run.mockRejectedValue(new Error("Title changed on the host"));
    await prompt.onConfirm();
    expect(deps.onDeleted).not.toHaveBeenCalled();
    expect(deps.dialog.alert).toHaveBeenLastCalledWith(
      "Could not delete thread",
      "Title changed on the host",
    );
  });
  it("does not send twice while a remote request is pending", async () => {
    const { deps, prompt } = setup();
    let finish!: (result: T3CodeSPurgeThreadResult) => void;
    deps.run.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = prompt.onConfirm();
    await prompt.onConfirm();
    expect(deps.run).toHaveBeenCalledOnce();
    finish(success);
    await first;
    expect(deps.onDeleted).toHaveBeenCalledOnce();
  });
});
