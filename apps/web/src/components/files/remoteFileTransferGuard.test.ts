import { PrimaryConnectionTarget, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { AssetWorkspaceAssetNotFoundError } from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ConfirmDialogOptions } from "@t3tools/contracts/ipc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { mSource } from "gt-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "~/components/ui/toast";
import { confirmDialogsFor, resetConfirmDialogForTests } from "~/confirmDialog";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";

import {
  BYTES_PER_MEGABYTE,
  buildRemoteFileConfirmPrompt,
  guardRemoteFileTransfer,
  isRemoteFileEnvironment,
  parseRemoteFileSizeFromResponse,
  probeRemoteFileSize,
  resetRemoteFileTransferGuardForTests,
  runGuardedRemoteFileAction,
  shouldConfirmRemoteFileTransfer,
  type RemoteHeadFetch,
} from "./remoteFileTransferGuard";
import { copyFileToClipboard } from "./useFileCopy";

const LOCAL_ENV = EnvironmentId.make("env-local");
const REMOTE_ENV = EnvironmentId.make("env-remote");

function makeHeadResponse(
  headers: Record<string, string> = {},
  status = 200,
): Pick<Response, "ok" | "status" | "headers"> {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
  };
}

describe("remoteFileTransferGuard", () => {
  beforeEach(() => {
    resetRemoteFileTransferGuardForTests();
    resetConfirmDialogForTests();
    __resetClientSettingsPersistenceForTests();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      remoteFileConfirmThresholdMb: 10,
    });
    appAtomRegistry.set(hostEnvironmentIdAtom, LOCAL_ENV);
  });

  afterEach(() => {
    resetRemoteFileTransferGuardForTests();
    resetConfirmDialogForTests();
    __resetClientSettingsPersistenceForTests();
    appAtomRegistry.set(hostEnvironmentIdAtom, null);
    vi.restoreAllMocks();
  });

  it("identifies local vs remote environments accurately", () => {
    expect(isRemoteFileEnvironment(null)).toBe(false);
    expect(isRemoteFileEnvironment(undefined)).toBe(false);
    expect(isRemoteFileEnvironment(LOCAL_ENV)).toBe(false);
    expect(isRemoteFileEnvironment(REMOTE_ENV)).toBe(true);

    const primaryLocal = new PrimaryConnectionTarget({
      environmentId: REMOTE_ENV,
      label: "Local Desktop",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    expect(
      isRemoteFileEnvironment(REMOTE_ENV, {
        hostEnvironmentId: null,
        target: primaryLocal,
        isDesktopRenderer: true,
      }),
    ).toBe(false);
    expect(
      isRemoteFileEnvironment(REMOTE_ENV, {
        hostEnvironmentId: null,
        target: primaryLocal,
        isDesktopRenderer: false,
      }),
    ).toBe(false);

    const relayRemote = new RelayConnectionTarget({
      environmentId: REMOTE_ENV,
      label: "Mac Studio",
    });
    expect(
      isRemoteFileEnvironment(REMOTE_ENV, {
        hostEnvironmentId: LOCAL_ENV,
        target: relayRemote,
        isDesktopRenderer: true,
      }),
    ).toBe(true);
  });

  it("parses Content-Length (including 0) and Content-Range totals while rejecting compressed sizes", () => {
    expect(parseRemoteFileSizeFromResponse(makeHeadResponse({ "content-length": "0" }))).toBe(0);
    expect(
      parseRemoteFileSizeFromResponse(makeHeadResponse({ "content-length": "10485760" })),
    ).toBe(10 * BYTES_PER_MEGABYTE);
    expect(
      parseRemoteFileSizeFromResponse(
        makeHeadResponse({ "content-range": "bytes 0-0/52428800" }, 206),
      ),
    ).toBe(50 * BYTES_PER_MEGABYTE);
    expect(
      parseRemoteFileSizeFromResponse(makeHeadResponse({ "content-range": "bytes */0" }, 206)),
    ).toBe(0);
    expect(
      parseRemoteFileSizeFromResponse(
        makeHeadResponse({ "content-length": "1200", "content-encoding": "gzip" }),
      ),
    ).toBeUndefined();
    expect(parseRemoteFileSizeFromResponse(makeHeadResponse({}))).toBeUndefined();
    expect(
      parseRemoteFileSizeFromResponse(makeHeadResponse({ "content-length": "1200" }, 500)),
    ).toBeUndefined();
  });

  it("evaluates below, equal, above, unknown, and 0 MB thresholds accurately", () => {
    const tenMb = 10 * BYTES_PER_MEGABYTE;
    expect(shouldConfirmRemoteFileTransfer(0, 10)).toBe(false);
    expect(shouldConfirmRemoteFileTransfer(tenMb - 1, 10)).toBe(false);
    expect(shouldConfirmRemoteFileTransfer(tenMb, 10)).toBe(true);
    expect(shouldConfirmRemoteFileTransfer(tenMb + 1, 10)).toBe(true);
    expect(shouldConfirmRemoteFileTransfer(undefined, 10)).toBe(true);

    // 0 MB threshold forces confirmation for every remote file, including 0-byte files.
    expect(shouldConfirmRemoteFileTransfer(0, 0)).toBe(true);
    expect(shouldConfirmRemoteFileTransfer(1, 0)).toBe(true);
    expect(shouldConfirmRemoteFileTransfer(undefined, 0)).toBe(true);
  });

  it("leaves local environments and local Blobs untouched with zero HEAD and zero prompts", async () => {
    const resolveUrl = vi.fn(async () => "https://remote.test/file.bin");
    const fetchImpl = vi.fn<RemoteHeadFetch>(async () =>
      makeHeadResponse({ "content-length": String(50 * BYTES_PER_MEGABYTE) }),
    );
    const confirm = vi.fn(async () => false);
    const action = vi.fn(async () => "done");

    const localEnvResult = await runGuardedRemoteFileAction({
      intent: "download",
      environmentId: LOCAL_ENV,
      targetKey: "/repo/large.bin",
      fileName: "large.bin",
      resolveUrl,
      fetchImpl,
      confirm,
      action,
    });
    expect(localEnvResult.status).toBe("completed");

    const localBlobResult = await runGuardedRemoteFileAction({
      intent: "preview",
      environmentId: REMOTE_ENV,
      targetKey: "draft-blob",
      fileName: "large.bin",
      localFile: new Blob(["x"]),
      resolveUrl,
      fetchImpl,
      confirm,
      action,
    });
    expect(localBlobResult.status).toBe("completed");

    expect(resolveUrl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("skips confirmation when remote file is below threshold and reuses known size without HEAD", async () => {
    const resolveUrl = vi.fn(async () => "https://remote.test/small.txt");
    const fetchImpl = vi.fn<RemoteHeadFetch>(async () =>
      makeHeadResponse({ "content-length": String(10 * BYTES_PER_MEGABYTE - 1) }),
    );
    const confirm = vi.fn(async () => false);

    const probedDecision = await guardRemoteFileTransfer({
      intent: "preview",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/small.txt",
      fileName: "small.txt",
      resolveUrl,
      fetchImpl,
      confirm,
    });
    expect(probedDecision).toMatchObject({
      allowed: true,
      confirmedByUser: false,
      allowLargeFile: true,
      sizeBytes: 10 * BYTES_PER_MEGABYTE - 1,
      resolvedUrl: "https://remote.test/small.txt",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith("https://remote.test/small.txt", { method: "HEAD" });
    expect(confirm).not.toHaveBeenCalled();

    // Known size below threshold avoids HEAD completely.
    const knownDecision = await guardRemoteFileTransfer({
      intent: "preview",
      environmentId: REMOTE_ENV,
      targetKey: "attachment:att-1",
      fileName: "notes.md",
      knownSizeBytes: 2048,
      resolveUrl,
      fetchImpl,
      confirm,
    });
    expect(knownDecision).toMatchObject({
      allowed: true,
      confirmedByUser: false,
      allowLargeFile: true,
      sizeBytes: 2048,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("prompts on threshold equal/above, unknown size, and 0 MB threshold with 0-byte file", async () => {
    const cases = [
      {
        label: "equal threshold",
        thresholdMb: 10,
        headers: { "content-length": String(10 * BYTES_PER_MEGABYTE) },
        expectedSizeText: "Size: 10.0 MB",
        intent: "preview" as const,
        expectedConfirmLabel: "Continue preview",
      },
      {
        label: "above threshold",
        thresholdMb: 10,
        headers: { "content-length": String(25 * BYTES_PER_MEGABYTE) },
        expectedSizeText: "Size: 25.0 MB",
        intent: "download" as const,
        expectedConfirmLabel: "Continue download",
      },
      {
        label: "unknown size",
        thresholdMb: 10,
        headers: {},
        expectedSizeText: "Size: Unknown",
        intent: "preview" as const,
        expectedConfirmLabel: "Continue preview",
      },
      {
        label: "0 MB threshold with 0-byte file",
        thresholdMb: 0,
        headers: { "content-length": "0" },
        expectedSizeText: "Size: 0 bytes",
        intent: "download" as const,
        expectedConfirmLabel: "Continue download",
      },
    ];

    for (const testCase of cases) {
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        remoteFileConfirmThresholdMb: testCase.thresholdMb,
      });
      const confirm = vi.fn<(message: string, options: ConfirmDialogOptions) => Promise<boolean>>(
        async () => true,
      );
      const decision = await guardRemoteFileTransfer({
        intent: testCase.intent,
        environmentId: REMOTE_ENV,
        targetKey: `/repo/${testCase.label}`,
        fileName: "archive.tar",
        hostName: "Mac Studio",
        messages: mSource,
        resolveUrl: async () => "https://remote.test/archive.tar",
        fetchImpl: async () => makeHeadResponse(testCase.headers),
        confirm,
      });

      expect(decision.allowed, testCase.label).toBe(true);
      if (decision.allowed) {
        expect(decision.confirmedByUser, testCase.label).toBe(true);
        expect(decision.allowLargeFile, testCase.label).toBe(true);
      }
      expect(confirm, testCase.label).toHaveBeenCalledTimes(1);
      const [message, options] = confirm.mock.calls[0]!;
      expect(message, testCase.label).toContain("Source host: Mac Studio");
      expect(message, testCase.label).toContain("File: archive.tar");
      expect(message, testCase.label).toContain(testCase.expectedSizeText);
      expect(options, testCase.label).toEqual({
        variant: "default",
        initialFocus: "cancel",
        cancelLabel: "Cancel",
        confirmLabel: testCase.expectedConfirmLabel,
      });
    }
  });

  it("allows 404 HEAD and AssetWorkspaceAssetNotFoundError to fall back for directory/missing previews without prompting", async () => {
    const confirm = vi.fn(async () => false);

    const head404 = await guardRemoteFileTransfer({
      intent: "preview",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/src",
      fileName: "src",
      allowNotFoundFallback: true,
      resolveUrl: async () => "https://remote.test/src",
      fetchImpl: async () => makeHeadResponse({}, 404),
      confirm,
    });
    expect(head404).toMatchObject({
      allowed: true,
      confirmedByUser: false,
      allowLargeFile: false,
      notFoundFallback: true,
    });

    const assetNotFound = await guardRemoteFileTransfer({
      intent: "preview",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/docs",
      fileName: "docs",
      allowNotFoundFallback: true,
      resolveUrl: async () => {
        throw new AssetWorkspaceAssetNotFoundError({
          resource: {
            _tag: "draft-workspace-file",
            cwd: "/repo",
            path: "/repo/docs",
            disposition: "attachment",
          },
        });
      },
      confirm,
    });
    expect(assetNotFound).toMatchObject({
      allowed: true,
      confirmedByUser: false,
      allowLargeFile: false,
      notFoundFallback: true,
    });
    expect(confirm).not.toHaveBeenCalled();

    // Non-404 HEAD error does NOT bypass confirmation; it treats size as unknown and prompts.
    const head500 = await probeRemoteFileSize({
      resolveUrl: async () => "https://remote.test/big.bin",
      allowNotFoundFallback: true,
      fetchImpl: async () => makeHeadResponse({}, 500),
    });
    expect(head500).toEqual({ status: "unknown", resolvedUrl: "https://remote.test/big.bin" });
  });

  it("deduplicates rapid clicks so HEAD, confirm dialog, and confirmed action each run once", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const resolveUrl = vi.fn(async () => "https://remote.test/video.mp4");
    const fetchImpl = vi.fn<RemoteHeadFetch>(async () =>
      makeHeadResponse({ "content-length": String(20 * BYTES_PER_MEGABYTE) }),
    );
    const confirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const bodyFetch = vi.fn(async () => "downloaded");

    const first = runGuardedRemoteFileAction({
      intent: "download",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/video.mp4",
      fileName: "video.mp4",
      hostName: "PC-6600H",
      resolveUrl,
      fetchImpl,
      confirm,
      action: bodyFetch,
    });
    const second = runGuardedRemoteFileAction({
      intent: "download",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/video.mp4",
      fileName: "video.mp4",
      hostName: "PC-6600H",
      resolveUrl,
      fetchImpl,
      confirm,
      action: bodyFetch,
    });

    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(resolveUrl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(bodyFetch).not.toHaveBeenCalled();

    resolveConfirm(true);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(bodyFetch).toHaveBeenCalledTimes(1);
  });

  it("performs zero body requests before and after cancellation and integrates with confirmDialog queue", async () => {
    const mainQueue = confirmDialogsFor(globalThis.window);
    const unsubscribe = mainQueue.subscribe(() => {});
    const fetchImpl = vi.fn<RemoteHeadFetch>(async () =>
      makeHeadResponse({ "content-length": String(30 * BYTES_PER_MEGABYTE) }),
    );
    const bodyFetch = vi.fn(async () => "should-not-run");

    const pending = runGuardedRemoteFileAction({
      intent: "download",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/dataset.parquet",
      fileName: "dataset.parquet",
      hostName: "Ubuntu Lab",
      messages: mSource,
      resolveUrl: async () => "https://remote.test/dataset.parquet",
      fetchImpl,
      action: bodyFetch,
    });

    await vi.waitFor(() => expect(mainQueue.read().status).toBe("confirming"));
    expect(bodyFetch).not.toHaveBeenCalled();
    expect(mainQueue.read()).toMatchObject({
      status: "confirming",
      variant: "default",
      initialFocus: "cancel",
      cancelLabel: "Cancel",
      confirmLabel: "Continue download",
    });

    mainQueue.respond(mainQueue.read(), false);
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(bodyFetch).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith("https://remote.test/dataset.parquet", {
      method: "HEAD",
    });

    mainQueue.completeClose(mainQueue.read());
    unsubscribe();
  });

  it("builds preview and download prompt copy with fallback host and Unknown size", () => {
    const previewPrompt = buildRemoteFileConfirmPrompt({
      intent: "preview",
      hostName: REMOTE_ENV,
      fileName: "weights.bin",
      sizeBytes: undefined,
      messages: mSource,
    });
    expect(previewPrompt.message).toBe(
      [
        "Preview remote file?",
        `Source host: ${REMOTE_ENV}`,
        "File: weights.bin",
        "Size: Unknown",
      ].join("\n"),
    );
    expect(previewPrompt.options).toEqual({
      variant: "default",
      initialFocus: "cancel",
      cancelLabel: "Cancel",
      confirmLabel: "Continue preview",
    });
  });

  it("guards remote copyFileToClipboard before showing loading toasts or invoking desktopBridge.copyFile", async () => {
    const mainQueue = confirmDialogsFor(globalThis.window);
    const unsubscribe = mainQueue.subscribe(() => {});
    const copyFile = vi.fn(async () => "copied" as const);
    vi.stubGlobal("window", { desktopBridge: { copyFile } });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        makeHeadResponse({ "content-length": String(15 * BYTES_PER_MEGABYTE) }) as Response,
      );
    const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("toast-1");
    const toastClose = vi.spyOn(toastManager, "close").mockImplementation(() => {});

    try {
      const source = vi.fn(async () => ({
        path: "/repo/large.zip",
        url: "https://remote.test/large.zip",
        name: "large.zip",
      }));

      // Rapid double-click on remote copyFile: only 1 HEAD + 1 confirm dialog; cancel -> 0 toasts & 0 copyFile.
      const firstCancel = copyFileToClipboard(mSource, REMOTE_ENV, source, {
        fileName: "large.zip",
        targetKey: "/repo/large.zip",
      });
      const secondCancel = copyFileToClipboard(mSource, REMOTE_ENV, source, {
        fileName: "large.zip",
        targetKey: "/repo/large.zip",
      });

      await vi.waitFor(() => expect(mainQueue.read().status).toBe("confirming"));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith("https://remote.test/large.zip", { method: "HEAD" });
      expect(toastAdd).not.toHaveBeenCalled();
      expect(copyFile).not.toHaveBeenCalled();

      mainQueue.respond(mainQueue.read(), false);
      await Promise.all([firstCancel, secondCancel]);
      mainQueue.completeClose(mainQueue.read());

      expect(toastAdd).not.toHaveBeenCalled();
      expect(copyFile).not.toHaveBeenCalled();

      // Confirming a subsequent rapid double-click executes copyFile only once.
      const firstConfirm = copyFileToClipboard(mSource, REMOTE_ENV, source, {
        fileName: "large.zip",
        targetKey: "/repo/large.zip",
      });
      const secondConfirm = copyFileToClipboard(mSource, REMOTE_ENV, source, {
        fileName: "large.zip",
        targetKey: "/repo/large.zip",
      });

      await vi.waitFor(() => expect(mainQueue.read().status).toBe("confirming"));
      mainQueue.respond(mainQueue.read(), true);
      await Promise.all([firstConfirm, secondConfirm]);
      mainQueue.completeClose(mainQueue.read());

      expect(copyFile).toHaveBeenCalledTimes(1);
      expect(copyFile).toHaveBeenCalledWith({
        environmentId: REMOTE_ENV,
        path: "/repo/large.zip",
        url: "https://remote.test/large.zip",
        name: "large.zip",
      });
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({ type: "loading", title: "Downloading file…" }),
      );
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "success",
          title: "File copied",
          description: "large.zip",
        }),
      );
      expect(toastClose).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      unsubscribe();
    }
  });
});
