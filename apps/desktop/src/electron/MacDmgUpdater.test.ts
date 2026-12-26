// oxlint-disable effecttsgo/node-builtin-import -- Verifies the real Node file/checksum boundary in isolated temporary directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { MacDmgUpdater } from "./MacDmgUpdater.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((p) => NodeFSP.rm(p, { recursive: true, force: true })),
  );
});
const version = "0.1.14-nightly.20261130.5465-s.4";
const filename = `T3-Code-S-${version}-arm64.dmg`;
const bytes = Buffer.from("test disk image bytes");

async function fixture(
  options: { manifest?: object; body?: Uint8Array; currentVersion?: string } = {},
) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-dmg-"));
  directories.push(directory);
  const manifest = {
    schemaVersion: 1,
    version,
    releaseNotes: "Manual installation",
    files: {
      arm64: {
        url: `https://example.com/${filename}`,
        size: bytes.length,
        sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      },
    },
    ...options.manifest,
  };
  const revealed: string[] = [];
  const events: { name: string; info: unknown }[] = [];
  const updater = new MacDmgUpdater({
    currentVersion: options.currentVersion ?? "0.1.14-nightly.20261130.5465-s.3",
    arch: "arm64",
    downloadsDirectory: directory,
    feedUrl: "https://example.com/macos-latest.json",
    fetch: async (url) =>
      new Response(
        String(url).endsWith(".json")
          ? JSON.stringify(manifest)
          : new Uint8Array(options.body ?? bytes),
      ),
    reveal: (file) => {
      revealed.push(file);
    },
  });
  for (const name of [
    "update-available",
    "update-not-available",
    "update-downloaded",
    "download-progress",
  ]) {
    updater.on(name, (info) => events.push({ name, info }));
  }
  return { updater, directory, revealed, events };
}

describe("Mac DMG download updates", () => {
  it("verifies a download, preserves a colliding user file, and reveals without installation", async () => {
    const f = await fixture();
    await NodeFSP.writeFile(NodePath.join(f.directory, filename), "user file");
    await f.updater.checkForUpdates();
    await f.updater.downloadUpdate();
    expect(f.revealed).toEqual([]);
    await f.updater.revealDownloadedUpdate();
    expect(f.revealed).toHaveLength(1);
    expect(f.revealed[0]).toBe(NodePath.join(f.directory, filename.replace(".dmg", " (1).dmg")));
    expect(await NodeFSP.readFile(f.revealed[0]!)).toEqual(bytes);
    expect(await NodeFSP.readFile(NodePath.join(f.directory, filename), "utf8")).toBe("user file");
    expect((await NodeFSP.readdir(f.directory)).some((p) => p.startsWith(".t3"))).toBe(false);
    expect(f.events.filter((e) => e.name === "update-downloaded")).toHaveLength(1);
    await NodeFSP.writeFile(f.revealed[0]!, "changed file");
    await expect(f.updater.revealDownloadedUpdate()).rejects.toThrow("has changed");
    expect(f.revealed).toHaveLength(1);
  });

  it.each([Buffer.from("bad"), Buffer.alloc(bytes.length, 42), Buffer.alloc(bytes.length + 1)])(
    "rejects incomplete, corrupt or oversized downloads and cleans partial files",
    async (body) => {
      const f = await fixture({ body });
      await f.updater.checkForUpdates();
      await expect(f.updater.downloadUpdate()).rejects.toThrow();
      expect(await NodeFSP.readdir(f.directory)).toEqual([]);
      expect(f.events.some((e) => e.name === "update-downloaded")).toBe(false);
    },
  );

  it.each([version, "0.1.14-nightly.20261130.5465-s.10"])(
    "does not offer equal or older releases to %s",
    async (currentVersion) => {
      const f = await fixture({ currentVersion });
      await f.updater.checkForUpdates();
      expect(f.events.some((e) => e.name === "update-not-available")).toBe(true);
      await expect(f.updater.downloadUpdate()).rejects.toThrow("newer Mac release");
    },
  );

  it.each([{ version: "0.1.15" }, { files: {} }, { schemaVersion: 2 }])(
    "rejects incompatible manifests",
    async (manifest) => {
      const f = await fixture({ manifest });
      await expect(f.updater.checkForUpdates()).rejects.toThrow("Invalid Mac update manifest");
    },
  );

  it("rejects insecure feeds and never exposes a partial download", async () => {
    const f = await fixture();
    expect(() => f.updater.setFeedURL("http://example.com")).toThrow("HTTPS");
    expect(() => f.updater.setFeedURL("https://user:pass@example.com")).toThrow("credentials");
    await expect(f.updater.revealDownloadedUpdate()).rejects.toThrow("first");
  });
});
