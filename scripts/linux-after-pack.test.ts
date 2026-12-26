// oxlint-disable effecttsgo/node-builtin-import -- Applies real file modes in a temporary app folder.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  makePreparedCacheReadable,
  removeSharedWriteAccess,
  writeT3CodeSUpdateConfig,
} from "./linux-after-pack.ts";

describe("writeT3CodeSUpdateConfig", () => {
  it("points S deb builds at the fixed Linux feed and leaves other builds alone", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-update-config-"));
    try {
      const file = NodePath.join(root, "resources", "app-update.yml");
      const packageType = NodePath.join(root, "resources", "package-type");
      await NodeFSP.mkdir(NodePath.dirname(file));
      await writeT3CodeSUpdateConfig(root, "0.1.14-nightly.20261205.5772", true);
      await writeT3CodeSUpdateConfig(root, "0.1.14-nightly.20261130.5465-s.4", false);
      await expect(NodeFSP.access(file)).rejects.toThrow();
      await expect(NodeFSP.access(packageType)).rejects.toThrow();
      await writeT3CodeSUpdateConfig(root, "0.1.14-nightly.20261130.5465-s.4", true);
      expect(await NodeFSP.readFile(file, "utf8")).toBe(
        "provider: generic\n" +
          "url: https://github.com/zhangjunnan8/t3-code-s/releases/download/update-feed\n" +
          "channel: latest\n" +
          "updaterCacheDirName: t3-code-s-updater\n",
      );
      expect(await NodeFSP.readFile(packageType, "utf8")).toBe("deb");
      if (HostProcess.Platform.defaultValue() !== "win32") {
        expect((await NodeFSP.stat(file)).mode & 0o777).toBe(0o644);
        expect((await NodeFSP.stat(packageType)).mode & 0o777).toBe(0o644);
      }
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("removeSharedWriteAccess", () => {
  it("makes packaged cache blobs readable after a root-owned deb install", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cache-modes-"));
    try {
      const cache = NodePath.join(root, "server-compile-cache");
      await NodeFSP.mkdir(cache, { mode: 0o700 });
      const blob = NodePath.join(cache, "12345678");
      const outside = NodePath.join(root, "outside");
      await NodeFSP.writeFile(blob, "bundled bytecode", { mode: 0o600 });
      await NodeFSP.writeFile(outside, "private", { mode: 0o600 });
      await NodeFSP.symlink(outside, NodePath.join(cache, "link"));
      await makePreparedCacheReadable(cache);
      expect((await NodeFSP.stat(cache)).mode & 0o777).toBe(0o755);
      expect((await NodeFSP.stat(blob)).mode & 0o777).toBe(0o644);
      expect((await NodeFSP.stat(outside)).mode & 0o777).toBe(0o600);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
  it("removes group and other write access from the packed app only", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-after-pack-"));
    try {
      const appOutDir = NodePath.join(root, "app");
      const modes = {
        "app/t3code": [0o777, 0o755],
        "app/resources.pak": [0o666, 0o644],
        "app/chrome-sandbox": [0o4777, 0o4755],
        "app/resources/app.asar": [0o644, 0o644],
        "outside/file": [0o666, 0o666],
      } as const;
      await NodeFSP.mkdir(NodePath.join(appOutDir, "resources"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(root, "outside"));
      for (const [file, [before]] of Object.entries(modes)) {
        await NodeFSP.writeFile(NodePath.join(root, file), "");
        await NodeFSP.chmod(NodePath.join(root, file), before);
      }
      await NodeFSP.chmod(NodePath.join(appOutDir, "resources"), 0o777);
      await NodeFSP.symlink("../outside", NodePath.join(appOutDir, "linked-dir"));

      await removeSharedWriteAccess(appOutDir);

      for (const [file, [, after]] of Object.entries(modes)) {
        const { mode } = await NodeFSP.stat(NodePath.join(root, file));
        expect([file, mode & 0o7777]).toEqual([file, after]);
      }
      const { mode: resourcesMode } = await NodeFSP.stat(NodePath.join(appOutDir, "resources"));
      expect(resourcesMode & 0o7777).toBe(0o755);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
