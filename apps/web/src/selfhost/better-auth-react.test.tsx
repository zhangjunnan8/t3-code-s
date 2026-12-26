import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider as ElectronClerkProvider } from "@clerk/electron/react";
import { ClerkProvider, useAuth, useClerk, useUser } from "@clerk/react";
import { clerkJSScriptUrl, clerkUIScriptUrl } from "@clerk/react/internal";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import BrowserManagedAuthShell from "../components/clerk/BrowserManagedAuthShell";
import { retryClerkLoad, setClerkLoadRetryHandler } from "../components/clerk/clerkLoadFailure";
import ElectronManagedAuthShell from "../components/clerk/ElectronManagedAuthShell";

afterEach(() => {
  setClerkLoadRetryHandler(null);
});

describe("self-hosted Clerk compatibility shims", () => {
  it("aliases @clerk/react, @clerk/electron/react, @clerk/react/internal, and @clerk/electron/passkeys cleanly", () => {
    expect(ElectronClerkProvider).toBe(ClerkProvider);
    expect(passkeys.isSupported()).toBe(false);
    expect(clerkJSScriptUrl({ publishableKey: "pk_test_selfhost" })).toBe("");
    expect(clerkUIScriptUrl({ publishableKey: "pk_test_selfhost" })).toBe("");
  });

  it("renders BrowserManagedAuthShell and ElectronManagedAuthShell without preloading external Clerk scripts", () => {
    let observedAuth: ReturnType<typeof useAuth> | undefined;
    let observedUser: ReturnType<typeof useUser> | undefined;
    let observedStatus: string | undefined;

    function Probe() {
      observedAuth = useAuth();
      observedUser = useUser();
      observedStatus = useClerk().status;
      return <span>ok</span>;
    }

    const browserHtml = renderToStaticMarkup(
      <BrowserManagedAuthShell publishableKey="pk_test_selfhost">
        <Probe />
      </BrowserManagedAuthShell>,
    );
    const electronHtml = renderToStaticMarkup(
      <ElectronManagedAuthShell publishableKey="pk_test_selfhost">
        <Probe />
      </ElectronManagedAuthShell>,
    );

    expect(browserHtml).toContain("ok");
    expect(electronHtml).toContain("ok");
    expect(browserHtml).not.toContain('rel="preload"');
    expect(electronHtml).not.toContain('rel="preload"');
    expect(observedAuth?.isLoaded).toBe(false);
    expect(observedAuth?.isSignedIn).toBe(false);
    expect(observedUser?.user).toBeNull();
    expect(observedStatus).toBe("loading");
  });

  it("supports in-place retry handler before falling back to page reload", () => {
    const inPlaceRetry = vi.fn();
    setClerkLoadRetryHandler(inPlaceRetry);
    retryClerkLoad();
    expect(inPlaceRetry).toHaveBeenCalledTimes(1);
  });
});
