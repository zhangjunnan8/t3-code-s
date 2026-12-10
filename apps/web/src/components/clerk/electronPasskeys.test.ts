import { afterEach, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllGlobals();
});

// Better Auth replaces Clerk in S builds. The SDK's native-passkey bridge is deliberately absent.
it("does not enable Clerk native passkeys for self-hosted login", async () => {
  const nativeBridge = vi.fn(() => {
    throw new Error("Self-hosted login must not access the Clerk native bridge");
  });
  vi.stubGlobal(
    "window",
    Object.defineProperty({}, "__clerk_internal_electron_passkeys", {
      get: nativeBridge,
    }),
  );
  const { passkeys } = await import("@clerk/electron/passkeys");
  expect(passkeys).toBeUndefined();
  expect(nativeBridge).not.toHaveBeenCalled();
});
