import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ConfirmDialogHost } from "~/components/ConfirmDialogHost";
import { requestConfirmDialog, resetConfirmDialogForTests } from "~/confirmDialog";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";

import { render } from "../../../test/render";
import "~/index.css";
import { RemoteFilePreviewCancelled } from "./RemoteFilePreviewCancelled";
import {
  BYTES_PER_MEGABYTE,
  guardRemoteFileTransfer,
  resetRemoteFileTransferGuardForTests,
  runGuardedRemoteFileAction,
  type RemoteHeadFetch,
} from "./remoteFileTransferGuard";

const LOCAL_ENV = EnvironmentId.make("env-local");
const REMOTE_ENV = EnvironmentId.make("env-remote");

function setupGuardBrowserTest(thresholdMb = 10) {
  resetRemoteFileTransferGuardForTests();
  resetConfirmDialogForTests();
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    remoteFileConfirmThresholdMb: thresholdMb,
  });
  appAtomRegistry.set(hostEnvironmentIdAtom, LOCAL_ENV);
  return {
    [Symbol.dispose]() {
      resetRemoteFileTransferGuardForTests();
      resetConfirmDialogForTests();
      __resetClientSettingsPersistenceForTests();
      appAtomRegistry.set(hostEnvironmentIdAtom, null);
    },
  };
}

function makeHeadResponse(headers: Record<string, string>, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
  };
}

describe("remote file transfer guard & ConfirmDialogHost browser behavior", () => {
  it("focuses Cancel by default in ConfirmDialogHost, cancels on Enter with zero body fetch, and lets manual Continue preview proceed", async () => {
    using _env = setupGuardBrowserTest(10);
    const bodyFetch = vi.fn();
    const fetchImpl = vi.fn<RemoteHeadFetch>(async () =>
      makeHeadResponse({ "content-length": String(15 * BYTES_PER_MEGABYTE) }),
    );

    function Harness() {
      const [status, setStatus] = useState<
        | { readonly kind: "idle" }
        | {
            readonly kind: "cancelled";
            readonly hostName: string;
            readonly fileName: string;
            readonly sizeBytes?: number | undefined;
          }
        | { readonly kind: "loaded" }
      >({ kind: "idle" });

      const startPreview = () => {
        void guardRemoteFileTransfer({
          intent: "preview",
          environmentId: REMOTE_ENV,
          targetKey: "/repo/archive.tar",
          fileName: "archive.tar",
          hostName: "Mac Studio",
          resolveUrl: async () => "https://remote.test/archive.tar",
          fetchImpl,
        }).then((decision) => {
          if (!decision.allowed) {
            setStatus({
              kind: "cancelled",
              hostName: decision.hostName,
              fileName: decision.fileName,
              sizeBytes: decision.sizeBytes,
            });
            return;
          }
          bodyFetch();
          setStatus({ kind: "loaded" });
        });
      };

      return (
        <>
          <ConfirmDialogHost />
          <button type="button" onClick={startPreview}>
            Open remote file
          </button>
          {status.kind === "cancelled" ? (
            <RemoteFilePreviewCancelled
              hostName={status.hostName}
              fileName={status.fileName}
              sizeBytes={status.sizeBytes}
              onContinue={() => {
                bodyFetch();
                setStatus({ kind: "loaded" });
              }}
            />
          ) : null}
          {status.kind === "loaded" ? <div data-testid="loaded-body">Loaded content</div> : null}
        </>
      );
    }

    await using screen = await render(<Harness />);
    await screen.getByRole("button", { name: "Open remote file" }).click();

    await expect.element(page.getByText("Preview remote file?")).toBeVisible();
    await expect.element(page.getByText(/Source host: Mac Studio/)).toBeVisible();
    await expect.element(page.getByText(/File: archive\.tar/)).toBeVisible();
    await expect.element(page.getByText(/Size: 15\.0 MB/)).toBeVisible();

    const cancelButton = page.getByRole("button", { name: "Cancel" });
    const continueButton = page.getByRole("button", { name: "Continue preview" });
    await expect.element(cancelButton).toBeVisible();
    await expect.element(continueButton).toBeVisible();
    await expect.element(cancelButton).toHaveFocus();
    expect(bodyFetch).not.toHaveBeenCalled();

    // Pressing Enter while Cancel has default focus cancels without fetching body.
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Remote file preview cancelled")).toBeVisible();
    expect(bodyFetch).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Manual "Continue preview" button in the cancelled notice proceeds without another dialog.
    await screen.getByRole("button", { name: "Continue preview" }).click();
    await expect.element(screen.getByTestId("loaded-body")).toBeVisible();
    expect(bodyFetch).toHaveBeenCalledTimes(1);
  });

  it("renders Continue download and executes rapid clicks only once after confirmation", async () => {
    using _env = setupGuardBrowserTest(10);
    const fetchImpl = vi.fn<RemoteHeadFetch>(async () =>
      makeHeadResponse({ "content-length": String(25 * BYTES_PER_MEGABYTE) }),
    );
    const downloadAction = vi.fn(async () => "saved");

    await using _screen = await render(<ConfirmDialogHost />);

    const first = runGuardedRemoteFileAction({
      intent: "download",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/weights.bin",
      fileName: "weights.bin",
      hostName: "PC-6600H",
      resolveUrl: async () => "https://remote.test/weights.bin",
      fetchImpl,
      action: downloadAction,
    });
    const second = runGuardedRemoteFileAction({
      intent: "download",
      environmentId: REMOTE_ENV,
      targetKey: "/repo/weights.bin",
      fileName: "weights.bin",
      hostName: "PC-6600H",
      resolveUrl: async () => "https://remote.test/weights.bin",
      fetchImpl,
      action: downloadAction,
    });

    const cancelButton = page.getByRole("button", { name: "Cancel" });
    const continueDownload = page.getByRole("button", { name: "Continue download" });
    await expect.element(cancelButton).toHaveFocus();
    await expect.element(continueDownload).toBeVisible();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(downloadAction).not.toHaveBeenCalled();

    await continueDownload.click();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(downloadAction).toHaveBeenCalledTimes(1);
  });

  it("falls back to default Cancel and Confirm labels when custom labels are omitted", async () => {
    using _env = setupGuardBrowserTest(10);
    await using _screen = await render(<ConfirmDialogHost />);

    const pending = requestConfirmDialog("Delete temporary item?", { initialFocus: "confirm" });
    const confirmButton = page.getByRole("button", { name: "Confirm" });
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    await expect.element(confirmButton).toHaveFocus();

    await confirmButton.click();
    await expect(pending).resolves.toBe(true);
  });
});
