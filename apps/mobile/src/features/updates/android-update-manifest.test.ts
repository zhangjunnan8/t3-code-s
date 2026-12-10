import { describe, expect, it } from "vite-plus/test";
import {
  ANDROID_APPLICATION_ID,
  httpsUpdateUrl,
  parseAndroidUpdate,
} from "./android-update-manifest";

const installed = { versionCode: 3, sdk: 36, abis: ["arm64-v8a", "armeabi-v7a"] };
const apk = {
  abi: "arm64-v8a",
  url: "https://github.com/zhangjunnan8/t3-code-s/releases/download/android-v2.4.0-s.3/T3-Code-S.apk",
  size: 1234,
  sha256: "ab".repeat(32),
};
const manifest = {
  schemaVersion: 1,
  applicationId: ANDROID_APPLICATION_ID,
  versionCode: 4,
  versionName: "2.4.0-s.3",
  minSdk: 24,
  files: [apk],
  notes: "New features",
};

describe("Android APK update feed", () => {
  it("selects a supported APK and uses numeric build versions", () => {
    expect(parseAndroidUpdate(manifest, installed)).toMatchObject({
      versionCode: 4,
      versionName: "2.4.0-s.3",
      sha256: apk.sha256,
    });
    expect(
      parseAndroidUpdate({ ...manifest, versionCode: 11, versionName: "2.4.0-s.10" }, installed)
        ?.versionCode,
    ).toBe(11);
    expect(parseAndroidUpdate(manifest, { ...installed, versionCode: 4 })).toBeNull();
    expect(parseAndroidUpdate(manifest, { ...installed, versionCode: 5 })).toBeNull();
    expect(
      parseAndroidUpdate({ ...manifest, files: [{ ...apk, abi: "universal" }] }, installed),
    ).not.toBeNull();
  });
  it.each([
    { ...manifest, applicationId: "com.t3tools.t3code" },
    { ...manifest, versionName: "2.4.0" },
    { ...manifest, versionCode: 4.5 },
    { ...manifest, minSdk: 37 },
    { ...manifest, files: [] },
    { ...manifest, files: [{ ...apk, abi: "x86_64" }] },
    { ...manifest, files: [{ ...apk, url: "http://example.com/a.apk" }] },
    { ...manifest, files: [{ ...apk, sha256: "bad" }] },
    { ...manifest, files: [{ ...apk, size: 0 }] },
    { ...manifest, files: [{ ...apk, size: 1024 ** 3 }] },
  ])("rejects incompatible or unverifiable updates: %j", (input) => {
    expect(() => parseAndroidUpdate(input, installed)).toThrow();
  });
  it.each([
    "http://example.com/feed",
    "https://user:secret@example.com/feed",
    "file:///feed",
    "https://example.com/feed#token",
    "not a URL",
  ])("rejects unsafe source %s", (url) => {
    expect(() => httpsUpdateUrl(url)).toThrow();
  });
});
