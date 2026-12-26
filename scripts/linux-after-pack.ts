// oxlint-disable effecttsgo/node-builtin-import -- electron-builder afterPack hook: a plain async function with no Effect runtime
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { isT3CodeSVersion, T3_CODE_S_LINUX_UPDATE_URL } from "@t3tools/shared/t3CodeSUpdates";
import { scanGlibcNeeds } from "./linux-glibc.ts";

const prepareServerCompileCache: (context: AfterPackContext) => Promise<void> =
  NodeModule.createRequire(import.meta.url)("./prepare-server-compile-cache.cjs");

interface AfterPackContext {
  readonly appOutDir: string;
  readonly electronPlatformName: string;
  readonly packager?: { readonly appInfo?: { readonly version?: string } };
  readonly targets: ReadonlyArray<{
    readonly name: string;
    readonly options?: { depends?: string | string[] } | null;
  }>;
}

// Electron's Linux zips can ship world-writable files (44.10.0 has 0777 binaries), and
// electron-builder copies zip modes verbatim into the .deb and AppImage.
export default async function afterPack(context: AfterPackContext): Promise<void> {
  await prepareServerCompileCache(context);
  await writeT3CodeSUpdateConfig(
    context.appOutDir,
    context.packager?.appInfo?.version,
    context.targets.some((target) => target.name === "deb"),
  );
  await makePreparedCacheReadable(
    NodePath.join(context.appOutDir, "resources", "server-compile-cache"),
  );
  await removeSharedWriteAccess(context.appOutDir);
  const { minimum } = await scanGlibcNeeds(context.appOutDir);
  for (const target of context.targets) {
    if (target.name !== "deb") continue;
    if (!target.options || !Array.isArray(target.options.depends)) {
      throw new Error("Linux deb target must configure its dependencies before afterPack");
    }
    // FPM snapshots config when targets are created; update the target's resolved options.
    // Targets are shared across arches, so replace any entry an earlier arch added.
    target.options.depends = [
      ...target.options.depends.filter((dependency) => !dependency.startsWith("libc6 ")),
      `libc6 (>= ${minimum})`,
    ];
  }
}

// The deb updates from S's fixed feed; electron-updater needs app-update.yml for its download cache
// and package-type to choose its dpkg installer. electron-builder writes both only for a publish
// config, which S builds leave unset. AppImage shares these resources; the desktop app keeps its
// updater off whenever APPIMAGE is set.
export async function writeT3CodeSUpdateConfig(
  appOutDir: string,
  version: string | undefined,
  hasDebTarget: boolean,
): Promise<void> {
  if (!hasDebTarget || version === undefined || !isT3CodeSVersion(version)) return;
  const resources = NodePath.join(appOutDir, "resources");
  const files = {
    "app-update.yml": `provider: generic\nurl: ${T3_CODE_S_LINUX_UPDATE_URL}\nchannel: latest\nupdaterCacheDirName: t3-code-s-updater\n`,
    "package-type": "deb",
  };
  for (const [name, contents] of Object.entries(files)) {
    const file = NodePath.join(resources, name);
    await NodeFSP.writeFile(file, contents);
    await NodeFSP.chmod(file, 0o644);
  }
}

// Node creates cache blobs with mode 0600. A root-owned deb installation must let
// ordinary users read the prepared cache too; it contains only bundled code.
export async function makePreparedCacheReadable(path: string): Promise<void> {
  const stats = await NodeFSP.lstat(path).catch((error: unknown) => {
    // Cross-architecture builds can omit the prepared cache.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stats || stats.isSymbolicLink()) return;
  await NodeFSP.chmod(path, stats.isDirectory() ? 0o755 : 0o644);
  if (!stats.isDirectory()) return;
  for (const entry of await NodeFSP.readdir(path)) {
    await makePreparedCacheReadable(NodePath.join(path, entry));
  }
}

// Walks by hand: recursive readdir follows directory symlinks out of the app folder.
export async function removeSharedWriteAccess(path: string): Promise<void> {
  const stats = await NodeFSP.lstat(path);
  if (stats.isSymbolicLink()) return;
  if (stats.mode & 0o022) await NodeFSP.chmod(path, stats.mode & 0o7755);
  if (!stats.isDirectory()) return;
  for (const entry of await NodeFSP.readdir(path)) {
    await removeSharedWriteAccess(NodePath.join(path, entry));
  }
}
