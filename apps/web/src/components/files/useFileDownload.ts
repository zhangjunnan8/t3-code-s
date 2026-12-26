import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { msg, part, plural, useGT, useMessages } from "gt-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";

import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";
import {
  guardRemoteFileTransfer,
  isRemoteFileEnvironment,
  runGuardedRemoteFileAction,
} from "./remoteFileTransferGuard";
import { useFileUrl } from "./useFileUrl";

export function useFileDownload(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const gt = useGT();
  const locale = useFormattingLocale();
  const fileUrl = useFileUrl(environmentId);
  if (fileUrl === null) return null;
  return (cwd: string, filePath: string | Promise<string> | readonly string[]) => {
    const files = [filePath].flat();
    if (files.length === 0) return Promise.resolve();

    const isRemote = environmentId !== null && isRemoteFileEnvironment(environmentId);
    if (isRemote && environmentId !== null) {
      if (files.length === 1) {
        const single = files[0]!;
        const startSingle = (path: string) => {
          const name = path.split(/[\\/]/).at(-1) || path;
          const targetKey = resolveWorkspaceFilePath(path, cwd);
          let progressToast: string | undefined;
          return runGuardedRemoteFileAction({
            intent: "download",
            environmentId,
            targetKey,
            fileName: name,
            messages: m,
            locale,
            resolveUrl: () => fileUrl(cwd, path),
            action: async (decision) => {
              progressToast = toastManager.add({
                type: "loading",
                title: m(msg("Downloading file…")),
              });
              const url = decision.resolvedUrl ?? (await fileUrl(cwd, path));
              await downloadMedia(url, name);
              toastManager.close(progressToast);
            },
          })
            .then(() => undefined)
            .catch((cause: unknown) => {
              toastManager.add({
                id: progressToast,
                type: "error",
                title: gt`Could not download file`,
                description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
              });
            });
        };
        return typeof single === "string"
          ? startSingle(single)
          : Promise.resolve(single)
              .then(startSingle)
              .catch((cause: unknown) => {
                toastManager.add({
                  type: "error",
                  title: gt`Could not download file`,
                  description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
                });
              });
      }

      return (async () => {
        const paths = await Promise.all(files);
        const batchTargetKey = `batch:${paths
          .map((path) => resolveWorkspaceFilePath(path, cwd))
          .join("\0")}`;
        await runGuardedRemoteFileAction({
          intent: "download",
          environmentId,
          targetKey: batchTargetKey,
          fileName: paths[0]?.split(/[\\/]/).at(-1) || "",
          // Multi-file batches confirm per file inside `action` so each file's size and name are checked.
          knownSizeBytes: 0,
          thresholdMb: 1,
          messages: m,
          locale,
          action: async () => {
            const approved: Array<{ readonly name: string; readonly url: string }> = [];
            const failed: string[] = [];
            let firstError: unknown;
            for (const path of paths) {
              const name = path.split(/[\\/]/).at(-1) || path;
              const targetKey = resolveWorkspaceFilePath(path, cwd);
              try {
                const decision = await guardRemoteFileTransfer({
                  intent: "download",
                  environmentId,
                  targetKey,
                  fileName: name,
                  messages: m,
                  locale,
                  resolveUrl: () => fileUrl(cwd, path),
                  propagateResolveUrlError: true,
                });
                if (!decision.allowed) continue;
                const url = decision.resolvedUrl ?? (await fileUrl(cwd, path));
                approved.push({ name, url });
              } catch (cause) {
                if (failed.length === 0) firstError = cause;
                failed.push(name);
              }
            }
            if (approved.length === 0 && failed.length === 0) return;

            let progressToast: string | undefined;
            if (approved.length > 0) {
              const approvedCount = approved.length;
              progressToast = toastManager.add({
                type: "loading",
                title:
                  approvedCount > 1
                    ? gt`${plural({ count: approvedCount }, { one: part`Downloading ${{ count: approvedCount }} file…`, other: part`Downloading ${{ count: approvedCount }} files…` })}`
                    : m(msg("Downloading file…")),
              });
              for (const [index, item] of approved.entries()) {
                // Browsers drop downloads that start back to back.
                if (index > 0) await new Promise((resolve) => setTimeout(resolve, 100));
                try {
                  await downloadMedia(item.url, item.name);
                } catch (cause) {
                  if (failed.length === 0) firstError = cause;
                  failed.push(item.name);
                }
              }
            }
            if (failed.length > 0) {
              toastManager.add({
                id: progressToast,
                type: "error",
                title:
                  paths.length > 1
                    ? gt`Could not download ${{ name: failed.slice(0, 3).join(", ") + (failed.length > 3 ? "…" : "") }}`
                    : gt`Could not download file`,
                description: thrownErrorMessage(firstError, m) ?? gt`Please try again.`,
              });
              return;
            }
            if (progressToast !== undefined) toastManager.close(progressToast);
          },
        });
      })().catch((cause: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not download file`,
          description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
        });
      });
    }

    const count = files.length;
    const failed: string[] = [];
    let progressToast: string | undefined;
    const showProgress = () => {
      progressToast = toastManager.add({
        type: "loading",
        title:
          count > 1
            ? gt`${plural({ count }, { one: part`Downloading ${{ count }} file…`, other: part`Downloading ${{ count }} files…` })}`
            : m(msg("Downloading file…")),
      });
    };
    // A file on this computer is usually done before a toast could be read.
    const timer = setTimeout(showProgress, 300);
    return (async () => {
      let error: unknown;
      for (const [index, file] of files.entries()) {
        // Browsers drop downloads that start back to back.
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 100));
        const path = await file;
        const name = path.split(/[\\/]/).at(-1) || path;
        try {
          await downloadMedia(await fileUrl(cwd, path), name);
        } catch (cause) {
          if (failed.length === 0) error = cause;
          failed.push(name);
        }
      }
      if (failed.length > 0) throw error;
      if (progressToast !== undefined) toastManager.close(progressToast);
    })()
      .finally(() => clearTimeout(timer))
      .catch((cause: unknown) =>
        toastManager.add({
          id: progressToast,
          type: "error",
          title:
            count > 1
              ? gt`Could not download ${{ name: failed.slice(0, 3).join(", ") + (failed.length > 3 ? "…" : "") }}`
              : gt`Could not download file`,
          description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
        }),
      );
  };
}
