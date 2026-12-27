import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
const vpBin = NodePath.join(repoRoot, "node_modules/vite-plus/bin/vp");
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone gate runner records the actual host platform and architecture.
const { platform: hostPlatform, arch: hostArch } = process;

function parseArgs(argv) {
  let logDir = NodePath.join(repoRoot, ".vite-plus/t3s-gates-logs");
  let skipPrivacy = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--log-dir") {
      NodeAssert.ok(argv[i + 1], "--log-dir requires a directory path");
      logDir = NodePath.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--skip-privacy") {
      skipPrivacy = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { logDir, skipPrivacy };
}

function buildSanitizedEnv() {
  const cleanEnv = {};
  const removedKeys = [];
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (upper === "DO_NOT_TRACK" || upper.startsWith("T3CODE_")) {
      removedKeys.push(key);
      continue;
    }
    if (value !== undefined) {
      cleanEnv[key] = value;
    }
  }
  if (!cleanEnv.NODE_OPTIONS || !cleanEnv.NODE_OPTIONS.includes("--max-old-space-size")) {
    cleanEnv.NODE_OPTIONS = [cleanEnv.NODE_OPTIONS, "--max-old-space-size=12288"]
      .filter(Boolean)
      .join(" ");
  }
  const pathKey = Object.keys(cleanEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  cleanEnv[pathKey] = [NodePath.join(repoRoot, "node_modules", ".bin"), cleanEnv[pathKey]]
    .filter(Boolean)
    .join(NodePath.delimiter);
  cleanEnv.CI = "1";
  return { cleanEnv, removedKeys: removedKeys.sort() };
}

function resolvePnpmInvocation(pnpmArgs) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && /\.(?:c?js|mjs)$/i.test(npmExecPath) && NodeFS.existsSync(npmExecPath)) {
    return {
      executable: process.execPath,
      args: [npmExecPath, ...pnpmArgs],
      shell: false,
    };
  }
  return {
    executable: hostPlatform === "win32" ? "pnpm.cmd" : "pnpm",
    args: pnpmArgs,
    shell: hostPlatform === "win32",
  };
}

function readGitInfo() {
  try {
    const commit = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    return { commit, dirty: status.length > 0 };
  } catch {
    return { commit: null, dirty: null };
  }
}

function readPnpmVersion(cleanEnv) {
  const inv = resolvePnpmInvocation(["--version"]);
  try {
    return NodeChildProcess.execFileSync(inv.executable, inv.args, {
      cwd: repoRoot,
      env: cleanEnv,
      encoding: "utf8",
      shell: inv.shell,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function runStep({ id, label, cwd, executable, args, shell = false, env, logFile }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const outStream = NodeFS.createWriteStream(logFile, { flags: "w" });
    const displayCmd = `${NodePath.basename(executable)} ${args.join(" ")}`;
    process.stdout.write(`[t3s:gates] RUN  ${id} (${label})\n`);
    outStream.write(`# ${id}: ${label}\n# cwd: ${cwd}\n# cmd: ${executable} ${args.join(" ")}\n\n`);

    const child = NodeChildProcess.spawn(executable, args, {
      cwd,
      env,
      shell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk) => {
      outStream.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      outStream.write(chunk);
    });

    child.on("error", (err) => {
      outStream.write(`\n[spawn error] ${err.stack ?? err.message}\n`);
      outStream.end(() => {
        const durationMs = Date.now() - startedAt;
        process.stderr.write(`[t3s:gates] FAIL ${id} (${durationMs} ms): ${err.message}\n`);
        resolve({
          id,
          label,
          cwd: NodePath.relative(repoRoot, cwd).replaceAll("\\", "/") || ".",
          command: displayCmd,
          exitCode: 1,
          durationMs,
          logFile: NodePath.basename(logFile),
        });
      });
    });

    child.on("close", (code) => {
      const exitCode = code ?? 1;
      const durationMs = Date.now() - startedAt;
      outStream.write(`\n# exitCode: ${exitCode} (${durationMs} ms)\n`);
      outStream.end(() => {
        const statusWord = exitCode === 0 ? "PASS" : "FAIL";
        const writer = exitCode === 0 ? process.stdout : process.stderr;
        writer.write(
          `[t3s:gates] ${statusWord} ${id} (${(durationMs / 1000).toFixed(1)}s) -> ${NodePath.basename(logFile)}\n`,
        );
        resolve({
          id,
          label,
          cwd: NodePath.relative(repoRoot, cwd).replaceAll("\\", "/") || ".",
          command: displayCmd,
          exitCode,
          durationMs,
          logFile: NodePath.basename(logFile),
        });
      });
    });
  });
}

const TARGETED_WORKSPACE_TESTS = [
  {
    id: "07a-test-shared",
    label: "S targeted tests: packages/shared",
    workspace: "packages/shared",
    vpArgs: [
      "test",
      "run",
      "src/t3McpToolPresentation.test.ts",
      "src/t3CodeSUpdates.test.ts",
      "src/remote.test.ts",
      "src/providerAuthReturnUrl.test.ts",
      "src/managedPolicyFile.test.ts",
      "src/promptLinks.test.ts",
    ],
  },
  {
    id: "07b-test-client-runtime",
    label: "S targeted tests: packages/client-runtime",
    workspace: "packages/client-runtime",
    vpArgs: [
      "test",
      "run",
      "src/connection/diagnosis.test.ts",
      "src/state/usageAccess.test.ts",
      "src/authorization/remote.test.ts",
      "src/relay/managedRelay.test.ts",
      "src/newProvider.test.ts",
    ],
  },
  {
    id: "07c-test-desktop",
    label: "S targeted tests: apps/desktop",
    workspace: "apps/desktop",
    vpArgs: [
      "test",
      "run",
      "src/updates/remoteUpdateFlow.test.ts",
      "src/app/DesktopUserData.test.ts",
      "src/electron/MacDmgUpdater.test.ts",
      "src/electron/ElectronUpdater.test.ts",
      "src/app/DesktopCliShim.test.ts",
      "src/app/DesktopPreReadyPlatform.test.ts",
      "src/app/DesktopLinuxUrlHandler.test.ts",
      "src/window/DesktopWindow.test.ts",
      "src/app/DesktopClerk.test.ts",
      "src/app/DesktopStartupRecovery.test.ts",
      "src/window/DesktopApplicationMenu.test.ts",
      "src/updates/DesktopUpdates.test.ts",
      "src/app/DesktopConnectionCatalogStore.test.ts",
    ],
  },
  {
    id: "07d-test-server",
    label: "S targeted tests: apps/server",
    workspace: "apps/server",
    vpArgs: [
      "test",
      "run",
      "src/persistence/Sqlite.test.ts",
      "src/persistence/T3sUpgrade.test.ts",
      "src/telemetry/T3sNoopAnalytics.test.ts",
      "src/telemetry/AnalyticsService.test.ts",
      "src/auth/McpOAuth.test.ts",
      "src/t3-code-s/ProjectMembership.test.ts",
      "src/cloud/RelayClientLedger.test.ts",
      "src/t3-code-s/codexHistoryMapping.test.ts",
      "src/t3-code-s/ThreadPurge.test.ts",
      "src/t3-code-s/NativeDeletionAdapters.test.ts",
      "src/t3-code-s/AntigravityIsolatedContinuity.test.ts",
    ],
  },
  {
    id: "07e-test-web",
    label: "S targeted tests: apps/web",
    workspace: "apps/web",
    vpArgs: [
      "test",
      "run",
      "src/components/desktopUpdate.logic.test.ts",
      "src/components/threadActionMenu.logic.test.ts",
      "src/hooks/useThreadActionMenu.test.ts",
      "src/selfhost/account-client.test.ts",
      "src/confirmDialog.test.ts",
      "src/components/files/remoteFileTransferGuard.test.ts",
      "src/components/t3-code-s/SessionTools.test.tsx",
    ],
  },
  {
    id: "07f-test-mobile-unit",
    label: "S targeted tests: apps/mobile (unit)",
    workspace: "apps/mobile",
    vpArgs: [
      "test",
      "run",
      "--project",
      "unit",
      "src/features/updates/android-update-manifest.test.ts",
      "src/features/updates/app-updates.test.ts",
      "src/features/home/permanent-thread-deletion.test.ts",
      "src/lib/appLinking.test.ts",
      "src/features/connection/pairing.test.ts",
      "src/features/layout/workspace/workspace-selection-store.test.ts",
      "src/widgets/subscriptionUsageSnapshot.test.ts",
    ],
  },
  {
    id: "07g-test-mobile-react",
    label: "S targeted tests: apps/mobile (react)",
    workspace: "apps/mobile",
    vpArgs: [
      "test",
      "run",
      "--project",
      "react",
      "src/features/settings/ReadAloudSection.test.tsx",
    ],
  },
  {
    id: "07h-test-root-scripts",
    label: "S targeted tests: root packaging scripts",
    workspace: ".",
    vpArgs: [
      "test",
      "run",
      "scripts/linux-after-pack.test.ts",
      "scripts/build-desktop-artifact.test.ts",
      "scripts/t3s/privacy-check.test.mjs",
    ],
  },
];

const { logDir, skipPrivacy } = parseArgs(process.argv.slice(2));
await NodeFSP.mkdir(logDir, { recursive: true });
const { cleanEnv, removedKeys } = buildSanitizedEnv();
const gitInfo = readGitInfo();
const pnpmVersion = readPnpmVersion(cleanEnv);

function pnpmStep(id, label, scriptName, extraArgs = []) {
  const inv = resolvePnpmInvocation(["run", scriptName, ...extraArgs]);
  return {
    id,
    label,
    cwd: repoRoot,
    executable: inv.executable,
    args: inv.args,
    shell: inv.shell,
  };
}

const plannedSteps = [
  pnpmStep("01-brand-check", "Full source brand check", "t3s:brand:check"),
  pnpmStep("02-i18n-check", "Translation catalog check", "i18n:check"),
  pnpmStep("03-fmt-check", "Code formatting check", "fmt:check"),
  pnpmStep("04-check", "Workspace lint and typecheck", "check"),
  pnpmStep("05-knip-check", "Unused code & dependency check", "knip:check"),
  ...TARGETED_WORKSPACE_TESTS.map((t) => ({
    id: t.id,
    label: t.label,
    cwd: NodePath.join(repoRoot, t.workspace),
    executable: process.execPath,
    args: [vpBin, ...t.vpArgs],
    shell: false,
  })),
];

if (!skipPrivacy) {
  plannedSteps.push({
    id: "08-privacy-check",
    label: "Bundle privacy & outbound domain check",
    cwd: repoRoot,
    executable: process.execPath,
    args: [
      NodePath.join(repoRoot, "scripts/t3s/privacy-check.mjs"),
      "--report",
      NodePath.join(logDir, "privacy-report.json"),
    ],
    shell: false,
  });
}

const startedAt = Date.now();
const results = [];
let failed = false;

const testHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3s-gates-"));
try {
  for (const step of plannedSteps) {
    const env = step.id.startsWith("07")
      ? {
          ...cleanEnv,
          T3CODE_HOME: NodePath.join(testHome, step.id, "t3"),
          CODEX_HOME: NodePath.join(testHome, step.id, "codex"),
          CLAUDE_CONFIG_DIR: NodePath.join(testHome, step.id, "claude"),
          GEMINI_CLI_HOME: NodePath.join(testHome, step.id, "gemini"),
        }
      : cleanEnv;
    const res = await runStep({
      ...step,
      env,
      logFile: NodePath.join(logDir, `${step.id}.log`),
    });
    results.push(res);
    if (res.exitCode !== 0) {
      failed = true;
      break;
    }
  }
} finally {
  await NodeFSP.rm(testHome, { recursive: true, force: true });
}

const summary = {
  generatedAt: new Date().toISOString(),
  ok: !failed,
  commit: gitInfo.commit,
  dirty: gitInfo.dirty,
  nodeVersion: process.versions.node,
  pnpmVersion,
  platform: hostPlatform,
  arch: hostArch,
  skipPrivacy,
  sanitizedEnvRemovedKeys: removedKeys,
  totalDurationMs: Date.now() - startedAt,
  logDir,
  steps: results,
};

const summaryPath = NodePath.join(logDir, "gates-summary.json");
await NodeFSP.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
process.stdout.write(
  `[t3s:gates] ok=${summary.ok} steps=${results.length}/${plannedSteps.length} duration=${(summary.totalDurationMs / 1000).toFixed(1)}s summary=${summaryPath}\n`,
);

if (failed) {
  process.exitCode = 1;
}
