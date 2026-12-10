import { describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { T3CodeSPurgeThreadResult } from "@t3tools/contracts";
import * as Dialog from "../../components/ui/Dialog";
import { createPermanentThreadDeletion } from "./permanent-thread-deletion";

vi.mock("../../components/ui/Dialog", () => ({ confirm: vi.fn(), alert: vi.fn() }));
vi.mock("gt-react-native", () => ({ msg: (text: string) => text }));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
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
  vi.mocked(Dialog.confirm).mockClear();
  vi.mocked(Dialog.alert).mockClear();
  const deps = {
    canDelete: vi.fn(() => true),
    run: vi.fn(async () => success),
    onDeleted: vi.fn(),
  };
  const confirm = createPermanentThreadDeletion(deps);
  confirm(thread);
  const prompt = vi.mocked(Dialog.confirm).mock.calls.at(-1)![0];
  return { deps, confirm, prompt };
}
describe("permanent deletion confirmation", () => {
  it("waits for confirmation and checks permission again before deleting", async () => {
    const { deps, prompt } = setup();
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
    expect(Dialog.alert).toHaveBeenLastCalledWith(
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
