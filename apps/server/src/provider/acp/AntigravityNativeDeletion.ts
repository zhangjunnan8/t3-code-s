// oxlint-disable effecttsgo/node-builtin-import -- The native CLI needs an exact per-call home and a Windows directory junction.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { detectAntigravityExternalActivity } from "./AntigravitySessionFiles.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const missing = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
const stat = (path: string) =>
  NodeFSP.lstat(path).catch((cause) => {
    if (missing(cause)) return undefined;
    throw cause;
  });

/**
 * `agy conversations` only opens `~/.gemini/antigravity-cli`. Point that one directory at the
 * bound instance's store in a disposable home so isolated and custom stores work identically and
 * shared stores still get strict dry-run single-match verification before deletion.
 */
export async function prepareAntigravityDeletion(input: {
  executable: string;
  platform: NodeJS.Platform;
  profile: string;
  appDataDirectory?: string | undefined;
  allowSymlinkStoreRoot?: boolean | undefined;
  environment: NodeJS.ProcessEnv;
  id: string;
  cwd: string;
}) {
  const { id } = input;
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))
    throw new Error("Antigravity 会话 ID 无效。");

  const configuredStore =
    input.appDataDirectory !== undefined
      ? NodePath.resolve(input.appDataDirectory)
      : NodePath.resolve(input.profile, "antigravity-acp");

  const resolveStore = async (): Promise<string | undefined> => {
    const info = await stat(configuredStore);
    if (!info) return undefined;
    if (info.isSymbolicLink()) {
      if (!input.allowSymlinkStoreRoot) {
        throw new Error("Antigravity 会话目录不是普通目录。");
      }
      const resolved = await NodeFSP.realpath(configuredStore);
      const targetInfo = await stat(resolved);
      if (!targetInfo?.isDirectory()) {
        throw new Error("Antigravity 会话目录不是普通目录。");
      }
      return resolved;
    }
    if (!info.isDirectory()) {
      throw new Error("Antigravity 会话目录不是普通目录。");
    }
    return configuredStore;
  };

  const assertInnerDirectory = async (directory: string) => {
    const info = await stat(directory);
    if (info && (!info.isDirectory() || info.isSymbolicLink()))
      throw new Error("Antigravity 会话目录不是普通目录。");
  };

  const files = [
    "conversations/" + id + ".pb",
    "conversations/" + id + ".db",
    "conversations/" + id + ".db-wal",
    "conversations/" + id + ".db-shm",
  ];
  const extraFiles = ["implicit/" + id + ".pb", "annotations/" + id + ".pbtxt"];

  const checkPaths = async () => {
    const store = await resolveStore();
    if (!store) return undefined;
    for (const sub of ["conversations", "brain", "implicit", "annotations"]) {
      await assertInnerDirectory(NodePath.join(store, sub));
    }
    for (const file of [...files, ...extraFiles]) {
      const info = await stat(NodePath.join(store, file));
      if (info && (!info.isFile() || info.isSymbolicLink()))
        throw new Error("Antigravity 会话文件类型异常。");
    }
    await assertInnerDirectory(NodePath.join(store, "brain", id));
    return store;
  };

  await checkPaths();
  const activeCheck = await detectAntigravityExternalActivity({
    profileDirectory: input.profile,
    appDataDirectory: configuredStore,
    sessionId: id,
    executablePath: input.executable,
    environment: input.environment,
    cwd: input.cwd,
  });
  if (activeCheck.active) {
    throw new Error("该会话正在官方 AGY CLI 中运行，请等待当前轮次完成后再彻底删除。");
  }

  const invoke = async (remove: boolean) => {
    const store = await checkPaths();
    if (!store) return;
    if (remove) {
      const liveActivity = await detectAntigravityExternalActivity({
        profileDirectory: input.profile,
        appDataDirectory: store,
        sessionId: id,
        executablePath: input.executable,
        environment: input.environment,
        cwd: input.cwd,
      });
      if (liveActivity.active) {
        throw new Error("该会话正在官方 AGY CLI 中运行，已停止删除以保护活跃会话。");
      }
    }
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-agy-delete-"));
    const gemini = NodePath.join(home, ".gemini");
    const link = NodePath.join(gemini, "antigravity-cli");
    const cleanup = async () => {
      // Unlink only the junction. Never recursively remove a home containing the real store link.
      if (await stat(link)) await NodeFSP.unlink(link);
      const temp = await NodeFSP.realpath(NodeOS.tmpdir());
      const relative = NodePath.relative(temp, await NodeFSP.realpath(home));
      if (!relative.startsWith("t3-agy-delete-") || NodePath.basename(relative) !== relative)
        throw new Error("临时目录已改变。");
      await NodeFSP.rm(home, { recursive: true, force: true });
    };
    try {
      await NodeFSP.mkdir(gemini);
      await NodeFSP.symlink(store, link, input.platform === "win32" ? "junction" : "dir");
      const strippedEnv: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(input.environment)) {
        const upper = key.toUpperCase();
        if (
          upper !== "HOME" &&
          upper !== "USERPROFILE" &&
          upper !== "GEMINI_HOME" &&
          upper !== "GEMINI_CLI_HOME"
        ) {
          strippedEnv[key] = value;
        }
      }
      const run = async (flag: string) => {
        try {
          return (
            await execFile(input.executable, ["conversations", "clean", flag, id], {
              env: {
                ...strippedEnv,
                HOME: home,
                USERPROFILE: home,
                GEMINI_HOME: gemini,
                GEMINI_CLI_HOME: home,
                AGY_CLI_DISABLE_AUTO_UPDATE: "true",
              },
              cwd: input.cwd,
              windowsHide: true,
              timeout: 20000,
            })
          ).stdout;
        } catch (cause) {
          const detail = (cause as { stderr?: string }).stderr?.trim();
          if (detail === 'Error: conversation "' + id + '" not found') return null;
          throw new Error("Antigravity 清理命令未成功。", { cause });
        }
      };
      const preview = await run("--dry-run");
      if (
        preview === null &&
        (await Promise.all(files.map((file) => stat(NodePath.join(store, file))))).some(Boolean)
      ) {
        throw new Error("Antigravity 未能识别这个实例内的原生会话。");
      }
      if (
        preview !== null &&
        (!/^Matched 1 conversation\(s\) to delete/m.test(preview) ||
          !preview.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === id))
      ) {
        throw new Error("Antigravity 的预检还涉及其他会话，已停止删除。");
      }
      if (!remove) return;
      if (preview !== null) {
        await run("--yes");
        if ((await run("--dry-run")) !== null) throw new Error("Antigravity 仍然列出这个会话。");
      }
      await checkPaths();
      for (const file of files)
        if (await stat(NodePath.join(store, file)))
          throw new Error("Antigravity 仍保留会话数据库文件。");
      // The CLI leaves per-conversation artifacts. Paths consist of fixed components and a full UUID.
      const brain = NodePath.join(store, "brain", id);
      const realStore = await NodeFSP.realpath(store);
      if (await stat(brain)) {
        if (
          NodePath.relative(realStore, await NodeFSP.realpath(brain)) !== NodePath.join("brain", id)
        )
          throw new Error("会话附件目录已改变。");
        await NodeFSP.rm(brain, { recursive: true });
      }
      for (const rel of extraFiles) {
        const extra = NodePath.join(store, rel);
        if (await stat(extra)) await NodeFSP.unlink(extra);
      }
      if (
        (await stat(brain)) ||
        (await Promise.all(extraFiles.map((rel) => stat(NodePath.join(store, rel))))).some(Boolean)
      ) {
        throw new Error("Antigravity 仍保留这个会话的附件。");
      }
    } finally {
      await cleanup();
    }
  };
  await invoke(false);
  return () => invoke(true);
}
