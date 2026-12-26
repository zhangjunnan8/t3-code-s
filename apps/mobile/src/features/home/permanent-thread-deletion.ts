import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { T3CodeSPurgeThreadResult } from "@t3tools/contracts";
import { msg } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";

export function createPermanentThreadDeletion(deps: {
  readonly canDelete: (thread: EnvironmentThreadShell) => boolean;
  readonly run: (
    thread: EnvironmentThreadShell,
    confirmedTitle: string,
  ) => Promise<T3CodeSPurgeThreadResult>;
  readonly onDeleted: (thread: EnvironmentThreadShell) => void;
}) {
  const pending = new Set<string>();
  return (thread: EnvironmentThreadShell) => {
    if (!deps.canDelete(thread)) return;
    const confirmedTitle = thread.title;
    Dialog.confirm({
      title: m(msg("Permanently delete this thread?")),
      message:
        m(
          msg(
            "Permanently deletes this thread, its side chats, and their original sessions in each connected CLI. Project files and independent forks are kept.",
          ),
        ) +
        "\n\n" +
        confirmedTitle,
      destructive: true,
      confirmText: m(msg("Permanently delete")),
      onConfirm: async () => {
        const key = `${thread.environmentId}:${thread.id}`;
        if (pending.has(key) || !deps.canDelete(thread)) return;
        pending.add(key);
        try {
          const result = await deps.run(thread, confirmedTitle);
          if (!result.t3Deleted) {
            const detail = result.native
              .filter((entry) => entry.detail)
              .map((entry) => `${entry.providerInstanceId}: ${entry.detail}`)
              .join("\n");
            Dialog.alert(
              m(msg("Could not delete thread")),
              m(
                msg`T3 kept the thread. Removed ${{
                  removed: result.native.filter((entry) => entry.deleted).length,
                }} of ${{ total: result.native.length }} bound CLI sessions.`,
              ) + (detail ? "\n" + detail : ""),
            );
            return;
          }
          deps.onDeleted(thread);
          Dialog.alert(
            m(msg("Thread permanently deleted")),
            result.status === "cleanup_pending"
              ? m(msg("Thread removed. T3 history cleanup is pending."))
              : undefined,
          );
        } catch (error) {
          Dialog.alert(
            m(msg("Could not delete thread")),
            error instanceof Error ? error.message : String(error),
          );
        } finally {
          pending.delete(key);
        }
      },
    });
  };
}
