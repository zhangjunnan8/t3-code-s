// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { AntigravityStorageMode } from "@t3tools/contracts/settings";

export interface AntigravityStorageLayout {
  readonly mode: AntigravityStorageMode;
  /** Passed to `agy acp --gemini-dir`. */
  readonly geminiHome: string;
  /** Passed to `agy acp --app-data-dir` beneath `geminiHome`. */
  readonly appDataDirName: string;
  /** Canonical layout path `path.join(geminiHome, appDataDirName)`. */
  readonly appDataDirectory: string;
  /** T3's private per-instance state directory (`<stateDir>/providers/antigravity/<hash>`). */
  readonly t3InstanceStateDirectory: string;
  /** True only in `isolated` mode where T3 owns `settings.json`, rule links, and forced file tokens. */
  readonly managesProfileConfig: boolean;
}

export interface AntigravityStoreBase {
  readonly root: string;
  readonly prefix: ReadonlyArray<string>;
}

function expandLeadingTilde(rawPath: string, userHome: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return userHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(userHome, trimmed.slice(2));
  }
  return trimmed;
}

export function resolveAntigravityStorageLayout(input: {
  readonly t3ProfileDirectory: string;
  readonly userHome: string;
  readonly storageMode?: AntigravityStorageMode | undefined;
  readonly customDataDir?: string | undefined;
}): AntigravityStorageLayout {
  const t3InstanceStateDirectory = NodePath.resolve(input.t3ProfileDirectory);
  const resolvedUserHome = NodePath.resolve(input.userHome);
  const mode = input.storageMode ?? "isolated";

  if (mode === "shared") {
    const geminiHome = NodePath.join(resolvedUserHome, ".gemini");
    const appDataDirName = "antigravity-cli";
    return {
      mode: "shared",
      geminiHome,
      appDataDirName,
      appDataDirectory: NodePath.join(geminiHome, appDataDirName),
      t3InstanceStateDirectory,
      managesProfileConfig: false,
    };
  }

  if (mode === "custom") {
    const expanded = expandLeadingTilde(input.customDataDir ?? "", resolvedUserHome);
    if (expanded.length === 0) {
      const geminiHome = NodePath.join(resolvedUserHome, ".gemini");
      const appDataDirName = "antigravity-cli";
      return {
        mode: "custom",
        geminiHome,
        appDataDirName,
        appDataDirectory: NodePath.join(geminiHome, appDataDirName),
        t3InstanceStateDirectory,
        managesProfileConfig: false,
      };
    }
    const resolvedCustom = NodePath.resolve(expanded);
    const base = NodePath.basename(resolvedCustom);
    if (base === ".gemini") {
      const appDataDirName = "antigravity-cli";
      return {
        mode: "custom",
        geminiHome: resolvedCustom,
        appDataDirName,
        appDataDirectory: NodePath.join(resolvedCustom, appDataDirName),
        t3InstanceStateDirectory,
        managesProfileConfig: false,
      };
    }
    const parentDir = NodePath.dirname(resolvedCustom);
    const appDataDirName =
      base.length > 0 && parentDir !== resolvedCustom ? base : "antigravity-cli";
    const geminiHome = base.length > 0 && parentDir !== resolvedCustom ? parentDir : resolvedCustom;
    return {
      mode: "custom",
      geminiHome,
      appDataDirName,
      appDataDirectory: NodePath.join(geminiHome, appDataDirName),
      t3InstanceStateDirectory,
      managesProfileConfig: false,
    };
  }

  const appDataDirName = "antigravity-acp";
  return {
    mode: "isolated",
    geminiHome: t3InstanceStateDirectory,
    appDataDirName,
    appDataDirectory: NodePath.join(t3InstanceStateDirectory, appDataDirName),
    t3InstanceStateDirectory,
    managesProfileConfig: true,
  };
}

/**
 * Proves a native runtime entry is at its literal path below the canonical profile: every
 * component exists with the expected type and none is a link. A link could point at another
 * child's transcript or another session's database under the same profile.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  let current = profileRoot;
  let info: NodeFS.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = NodePath.join(current, segment);
    info = await NodeFSP.lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    ) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  return (await NodeFSP.realpath(current).catch(() => undefined)) === current
    ? { path: current, info }
    : undefined;
}

const antigravityProfileRoot = (profileDirectory: string) =>
  NodeFSP.realpath(profileDirectory).catch(() => undefined);

/**
 * Resolves the store root and segment prefix. Isolated profiles verify `antigravity-acp` itself is
 * not a link; shared/custom directories resolve the root via `realpath` (so external-SSD `~/.gemini`
 * symlinks work) while `antigravityManagedPath` still rejects any inner symlink.
 */
export async function resolveAntigravityStoreBase(input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
}): Promise<AntigravityStoreBase | undefined> {
  const defaultIsolated = NodePath.join(
    NodePath.resolve(input.profileDirectory),
    "antigravity-acp",
  );
  if (
    input.appDataDirectory === undefined ||
    NodePath.resolve(input.appDataDirectory) === defaultIsolated
  ) {
    const root = await antigravityProfileRoot(input.profileDirectory);
    return root === undefined ? undefined : { root, prefix: ["antigravity-acp"] };
  }
  const root = await NodeFSP.realpath(input.appDataDirectory).catch(() => undefined);
  return root === undefined ? undefined : { root, prefix: [] };
}
