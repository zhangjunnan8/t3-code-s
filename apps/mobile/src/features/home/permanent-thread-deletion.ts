import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { T3CodeSPurgeThreadResult } from "@t3tools/contracts/t3-code-s";
import { type M, msg } from "gt-react-native";
import type { ConfirmDialogRequest } from "../../components/ui/Dialog.types";

export function createPermanentThreadDeletion(deps: {
  readonly dialog: {
    confirm: (request: ConfirmDialogRequest) => void;
    alert: (title: string, message?: string) => void;
  };
  readonly canDelete: (thread: EnvironmentThreadShell, m: M) => boolean;
  readonly run: (
    thread: EnvironmentThreadShell,
    confirmedTitle: string,
  ) => Promise<T3CodeSPurgeThreadResult>;
  readonly onDeleted: (thread: EnvironmentThreadShell) => void;
}) {
  const pending = new Set<string>();
  return (thread: EnvironmentThreadShell, m: M) => {
    if (!deps.canDelete(thread, m)) return;
    const confirmedTitle = thread.title;
    deps.dialog.confirm({
      title: m(msg("Permanently delete this thread?")),
      message:
        m(
          msg(
            "Regular delete only removes this thread from T3 Code S and keeps CLI sessions. Permanent delete removes this thread, its side chats, and their original sessions in each connected CLI (including shared official Antigravity CLI sessions). Project files and independent forks are kept.",
          ),
        ) +
        "\n\n" +
        confirmedTitle,
      destructive: true,
      confirmText: m(msg("Permanently delete")),
      onConfirm: async () => {
        const key = `${thread.environmentId}:${thread.id}`;
        if (pending.has(key) || !deps.canDelete(thread, m)) return;
        pending.add(key);
        try {
          const result = await deps.run(thread, confirmedTitle);
          if (!result.t3Deleted) {
            const detail = result.native
              .filter((entry) => entry.detail)
              .map((entry) => `${entry.providerInstanceId}: ${entry.detail}`)
              .join("\n");
            deps.dialog.alert(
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
          deps.dialog.alert(
            m(msg("Thread permanently deleted")),
            result.status === "cleanup_pending"
              ? m(msg("Thread removed. T3 history cleanup is pending."))
              : undefined,
          );
        } catch (error) {
          deps.dialog.alert(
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
