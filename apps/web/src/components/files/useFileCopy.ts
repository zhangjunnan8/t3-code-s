import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopCopyFileInput } from "@t3tools/contracts/ipc";
import { fileBasename, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { type M, msg, useMessages } from "gt-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";

import { toastManager } from "../ui/toast";
import { isRemoteFileEnvironment, runGuardedRemoteFileAction } from "./remoteFileTransferGuard";
import { useFileUrl } from "./useFileUrl";

/** Only the desktop app can put a file itself on the OS clipboard; a browser tab cannot. */
export function canCopyFiles(): boolean {
  return typeof window !== "undefined" && typeof window.desktopBridge?.copyFile === "function";
}

// Resolving a slow remote file must not overwrite a copy the user made after it.
let latestCopy = 0;

export interface CopyFileToClipboardOptions {
  readonly fileName?: string | undefined;
  readonly targetKey?: string | undefined;
  readonly knownSizeBytes?: number | undefined;
  readonly locale?: string | undefined;
}

async function performCopyFileToClipboard(
  m: M,
  environmentId: EnvironmentId | null,
  isRemote: boolean,
  getFile: () => Promise<Omit<DesktopCopyFileInput, "environmentId">>,
): Promise<void> {
  const copy = ++latestCopy;
  let toast: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (environmentId === null || isRemote) {
    toast = toastManager.add({
      type: "loading",
      title: m(msg("Downloading file…")),
      description: m(msg("You can paste it when the download finishes.")),
    });
  } else {
    timer = setTimeout(() => {
      if (copy !== latestCopy) return;
      toast = toastManager.add({ type: "loading", title: m(msg("Copying file…")) });
    }, 300);
  }
  try {
    const file = await getFile();
    const result =
      copy === latestCopy
        ? await window.desktopBridge?.copyFile?.({ ...file, environmentId })
        : "superseded";
    clearTimeout(timer);
    if (result === "superseded") {
      if (toast !== undefined) toastManager.close(toast);
      return;
    }
    if (result !== "copied") {
      throw new Error(
        result === "web-page"
          ? m(msg("This link returned a web page instead of media. Open the original URL."))
          : result === "write-failed"
            ? m(msg("The file could not be saved on this computer. Check its free disk space."))
            : result === "fetch-failed"
              ? m(msg("The file could not be fetched. Check the connection and try again."))
              : m(msg("Please try again.")),
      );
    }
    toastManager.add({
      id: toast,
      type: "success",
      title: m(msg("File copied")),
      description: file.name,
    });
  } catch (cause) {
    clearTimeout(timer);
    if (copy !== latestCopy) {
      if (toast !== undefined) toastManager.close(toast);
      return;
    }
    toastManager.add({
      id: toast,
      type: "error",
      title: m(msg("Could not copy file")),
      description: errorDisplayMessage(cause, m) ?? m(msg("Please try again.")),
    });
  }
}

/** Copies the file and reports it in a toast, at once for a file that has to download first. */
export async function copyFileToClipboard(
  m: M,
  environmentId: EnvironmentId | null,
  source: () => Promise<Omit<DesktopCopyFileInput, "environmentId">>,
  options?: CopyFileToClipboardOptions,
): Promise<void> {
  const isRemote = environmentId !== null && isRemoteFileEnvironment(environmentId);
  if (!isRemote || environmentId === null) {
    await performCopyFileToClipboard(m, environmentId, false, source);
    return;
  }

  let resolvedFile: Omit<DesktopCopyFileInput, "environmentId"> | null = null;
  try {
    await runGuardedRemoteFileAction({
      intent: "download",
      environmentId,
      targetKey: options?.targetKey ?? options?.fileName ?? "copy-file",
      fileName: options?.fileName ?? "",
      getFileName: () => resolvedFile?.name || options?.fileName || "",
      knownSizeBytes: options?.knownSizeBytes,
      messages: m,
      locale: options?.locale,
      resolveUrl: async () => {
        resolvedFile = await source();
        return resolvedFile.url;
      },
      action: async () => {
        await performCopyFileToClipboard(m, environmentId, true, async () => {
          return resolvedFile ?? (await source());
        });
      },
    });
  } catch (cause) {
    toastManager.add({
      type: "error",
      title: m(msg("Could not copy file")),
      description: errorDisplayMessage(cause, m) ?? m(msg("Please try again.")),
    });
  }
}

/** Null where copying cannot work, so callers hide the action. */
export function useFileCopy(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const fileUrl = useFileUrl(environmentId);
  if (fileUrl === null || !canCopyFiles()) return null;
  return (cwd: string, filePath: string | Promise<string>) => {
    const startCopy = (requested: string) => {
      const path = resolveWorkspaceFilePath(requested, cwd);
      const name = fileBasename(path);
      return copyFileToClipboard(
        m,
        environmentId,
        async () => {
          const url = await fileUrl(cwd, requested);
          return { path, url, name };
        },
        { fileName: name, targetKey: path, locale },
      );
    };
    if (typeof filePath === "string") {
      void startCopy(filePath);
      return;
    }
    void Promise.resolve(filePath)
      .then(startCopy)
      .catch((cause: unknown) => {
        toastManager.add({
          type: "error",
          title: m(msg("Could not copy file")),
          description: errorDisplayMessage(cause, m) ?? m(msg("Please try again.")),
        });
      });
  };
}
