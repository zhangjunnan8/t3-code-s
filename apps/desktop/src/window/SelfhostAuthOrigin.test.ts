import { assert, describe, it } from "@effect/vitest";
import { stripDesktopOriginHeaders } from "./RemoteRequestHeaders.ts";

const policy = {
  desktopOrigin: "homecluster-connect-lab://app",
  mainWebContentsId: 42,
  isDevelopment: false,
  selfhostAuthOrigin: "https://auth.example.invalid",
};
const details = {
  webContentsId: 42,
  frame: { parent: null },
  requestHeaders: { Origin: policy.desktopOrigin, "Sec-Fetch-Site": "cross-site" },
};
describe("isolated desktop authentication origin", () => {
  it("preserves Origin and fetch metadata for the exact HTTPS auth origin", () => {
    assert.isUndefined(
      stripDesktopOriginHeaders(policy, {
        ...details,
        url: "https://auth.example.invalid/api/auth/get-session",
      }),
    );
  });
  it.each([
    "http://auth.example.invalid/api/auth/get-session",
    "https://auth.example.invalid:8443/api/auth/get-session",
    "https://auth.example.invalid.evil.test/api/auth/get-session",
    "https://host.example.invalid/api/auth/bootstrap",
  ])("retains the original policy outside auth origin: %s", (url) => {
    assert.deepEqual(stripDesktopOriginHeaders(policy, { ...details, url }), {});
  });
  it("does not rewrite foreign origins, subframes or other windows", () => {
    const url = "https://host.example.invalid/api/auth/bootstrap";
    assert.isUndefined(
      stripDesktopOriginHeaders(policy, { ...details, url, requestHeaders: { Origin: "null" } }),
    );
    assert.isUndefined(
      stripDesktopOriginHeaders(policy, { ...details, url, frame: { parent: {} } }),
    );
    assert.isUndefined(stripDesktopOriginHeaders(policy, { ...details, url, webContentsId: 99 }));
  });
});
