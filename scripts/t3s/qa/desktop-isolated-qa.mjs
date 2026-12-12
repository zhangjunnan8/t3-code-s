import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone QA runner dispatches OS-specific process cleanup and network inspection.
const { platform: hostPlatform, arch: hostArch } = process;

function parseArgs(argv) {
  let appExe = null;
  let cliEntry = null;
  let expectedVersion = null;
  let workDir = null;
  let reportPath = null;
  let screenshotsDir = null;
  let checkTelemetryCli = false;
  let keepWorkDir = false;
  const extraAppArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--app-exe") {
      appExe = NodePath.resolve(argv[++i]);
    } else if (arg === "--cli-entry") {
      cliEntry = NodePath.resolve(argv[++i]);
    } else if (arg === "--expected-version") {
      expectedVersion = argv[++i];
    } else if (arg === "--work-dir") {
      workDir = NodePath.resolve(argv[++i]);
    } else if (arg === "--report") {
      reportPath = NodePath.resolve(argv[++i]);
    } else if (arg === "--screenshots-dir") {
      screenshotsDir = NodePath.resolve(argv[++i]);
    } else if (arg === "--check-telemetry-cli") {
      checkTelemetryCli = true;
    } else if (arg === "--keep-work-dir") {
      keepWorkDir = true;
    } else if (arg === "--extra-app-arg") {
      extraAppArgs.push(argv[++i]);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  NodeAssert.ok(
    appExe && expectedVersion && workDir,
    "Usage: node scripts/t3s/qa/desktop-isolated-qa.mjs --app-exe <exe> --expected-version <ver> --work-dir <dir> [--cli-entry <bin.mjs>] [--check-telemetry-cli] [--screenshots-dir <dir>] [--report <json>]",
  );
  return {
    appExe,
    cliEntry,
    expectedVersion,
    workDir,
    reportPath,
    screenshotsDir,
    checkTelemetryCli,
    keepWorkDir,
    extraAppArgs,
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getFreePort() {
  const srv = NodeNet.createServer();
  srv.listen(0, "127.0.0.1");
  await NodeEvents.once(srv, "listening");
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function buildIsolatedProfileEnv(profileDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (
      upper === "DO_NOT_TRACK" ||
      upper === "ELECTRON_RUN_AS_NODE" ||
      upper.startsWith("T3CODE_")
    ) {
      continue;
    }
    if (value !== undefined) env[key] = value;
  }
  const mappings = {
    T3CODE_HOME: "t3",
    CODEX_HOME: "codex",
    CLAUDE_CONFIG_DIR: "claude",
    USERPROFILE: "home",
    HOME: "home",
    APPDATA: "roaming",
    LOCALAPPDATA: "local",
    XDG_CONFIG_HOME: "xdg-config",
    XDG_DATA_HOME: "xdg-data",
  };
  for (const [key, sub] of Object.entries(mappings)) {
    const dir = NodePath.join(profileDir, sub);
    NodeFS.mkdirSync(dir, { recursive: true });
    env[key] = dir;
  }
  // Seed Chinese locale preference in isolated userdata settings
  const userdataDir = NodePath.join(env.T3CODE_HOME, "userdata");
  NodeFS.mkdirSync(userdataDir, { recursive: true });
  const settingsFile = NodePath.join(userdataDir, "settings.json");
  if (!NodeFS.existsSync(settingsFile)) {
    NodeFS.writeFileSync(
      settingsFile,
      `${JSON.stringify({ locale: "zh-Hans" }, null, 2)}\n`,
      "utf8",
    );
  }
  return env;
}

async function connectCdp(cdpPort) {
  for (let i = 0; i < 90; i += 1) {
    const tabs = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
      .then((r) => r.json())
      .catch(() => []);
    const target = tabs.find(
      (t) => typeof t.url === "string" && (t.url.startsWith("t3codes://app") || t.type === "page"),
    );
    if (target?.webSocketDebuggerUrl) {
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      await NodeEvents.once(ws, "open");
      let seq = 0;
      const call = (method, params = {}) => {
        const id = ++seq;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            ws.removeEventListener("message", onMsg);
            reject(new Error(`CDP ${method} timed out`));
          }, 15000);
          function onMsg(ev) {
            const msg = JSON.parse(String(ev.data));
            if (msg.id !== id) return;
            clearTimeout(timer);
            ws.removeEventListener("message", onMsg);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          }
          ws.addEventListener("message", onMsg);
          ws.send(JSON.stringify({ id, method, params }));
        });
      };
      const evalJs = async (expression) => {
        const res = await call("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (res.exceptionDetails) {
          throw new Error(JSON.stringify(res.exceptionDetails));
        }
        return res.result?.value;
      };
      return { ws, url: target.url, call, evalJs };
    }
    await delay(1000);
  }
  throw new Error("Timed out waiting for renderer CDP target");
}

async function capturePng(cdp, outFile) {
  const shot = await cdp.call("Page.captureScreenshot", { format: "png" });
  await NodeFSP.mkdir(NodePath.dirname(outFile), { recursive: true });
  await NodeFSP.writeFile(outFile, Buffer.from(shot.data, "base64"));
}

async function closeChildProcess(child, exitedPromise, cdpPort) {
  try {
    const ver = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.json());
    if (ver?.webSocketDebuggerUrl) {
      const bws = new WebSocket(ver.webSocketDebuggerUrl);
      await NodeEvents.once(bws, "open");
      bws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      await delay(300);
      bws.close();
    }
  } catch {
    // Ignore if already closed
  }
  if (child.exitCode === null) {
    await Promise.race([exitedPromise, delay(5000)]);
  }
  if (child.exitCode === null && child.pid) {
    if (hostPlatform === "win32") {
      try {
        NodeChildProcess.execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // Ignore if exited concurrently
      }
    } else {
      child.kill("SIGTERM");
    }
    await Promise.race([exitedPromise, delay(3000)]);
  }
}

function readActiveRemoteEndpoints(pid) {
  try {
    if (hostPlatform === "win32") {
      const out = NodeChildProcess.execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Get-NetTCPConnection -OwningProcess ${pid} -ErrorAction SilentlyContinue | Where-Object { $_.RemoteAddress -notin @('0.0.0.0','::','127.0.0.1','::1') } | ForEach-Object { "$($_.RemoteAddress):$($_.RemotePort)" }`,
        ],
        { encoding: "utf8", windowsHide: true },
      ).trim();
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    }
  } catch {
    // Ignore if cmdlet unavailable
  }
  return [];
}

const opts = parseArgs(process.argv.slice(2));
NodeAssert.ok(NodeFS.existsSync(opts.appExe), `Executable not found: ${opts.appExe}`);

if (NodeFS.existsSync(opts.workDir)) {
  await NodeFSP.rm(opts.workDir, { recursive: true, force: true });
}
await NodeFSP.mkdir(opts.workDir, { recursive: true });

const profileDir = NodePath.join(opts.workDir, "profile");
const env = buildIsolatedProfileEnv(profileDir);
const electronUserData = NodePath.join(env.APPDATA, "t3-code-s-qa");

async function runDesktopPass(label, inspectFn) {
  const appPort = await getFreePort();
  const cdpPort = await getFreePort();
  const logFile = NodePath.join(opts.workDir, `${label}.log`);
  const logFd = NodeFS.openSync(logFile, "a");
  const child = NodeChildProcess.spawn(
    opts.appExe,
    [
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${cdpPort}`,
      "--lang=zh-CN",
      `--user-data-dir=${electronUserData}`,
      ...opts.extraAppArgs,
    ],
    {
      env: { ...env, T3CODE_PORT: String(appPort) },
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    },
  );
  NodeFS.closeSync(logFd);
  const exited = NodeEvents.once(child, "exit");
  let cdp = null;
  try {
    cdp = await connectCdp(cdpPort);
    for (let i = 0; i < 60; i += 1) {
      const ready = await cdp.evalJs(
        "(async () => { const s = await window.desktopBridge?.getUpdateState(); return s?.currentVersion ? s : null; })()",
      );
      if (ready) break;
      await delay(500);
    }
    return await inspectFn(cdp, appPort, child.pid);
  } finally {
    if (cdp) {
      await cdp.evalJs("window.close()").catch(() => {});
      cdp.ws.close();
    }
    await closeChildProcess(child, exited, cdpPort);
  }
}

try {
  const firstLaunch = await runDesktopPass("first-launch", async (cdp) => {
    await cdp.evalJs(
      `(() => { try { localStorage.setItem("t3code:locale", "zh-Hans"); } catch {} })()`,
    );
    const updateState = await cdp.evalJs("window.desktopBridge.getUpdateState()");
    NodeAssert.equal(updateState.currentVersion, opts.expectedVersion);

    // Navigate to /welcome to verify usage-data privacy copy
    await cdp.evalJs(`(() => { window.location.hash = "#/welcome"; })()`);
    let welcomeBody = "";
    for (let i = 0; i < 30; i += 1) {
      welcomeBody = (await cdp.evalJs("document.body ? document.body.innerText : ''")) ?? "";
      if (
        welcomeBody.includes("T3 Code S 不收集或上传使用数据。") ||
        welcomeBody.includes("T3 Code S does not collect or upload usage data.")
      ) {
        break;
      }
      await delay(500);
    }
    const hasExpectedWelcomeCopy =
      welcomeBody.includes("T3 Code S 不收集或上传使用数据。") ||
      welcomeBody.includes("T3 Code S does not collect or upload usage data.");
    NodeAssert.ok(
      hasExpectedWelcomeCopy,
      `Welcome page did not contain expected privacy copy. Excerpt: ${welcomeBody.slice(0, 300)}`,
    );
    NodeAssert.ok(
      !welcomeBody.includes("collects pseudonymous") && !welcomeBody.includes("收集假名"),
      "Old usage-data collection copy still present on Welcome page",
    );
    if (opts.screenshotsDir) {
      await capturePng(cdp, NodePath.join(opts.screenshotsDir, "welcome-privacy-zh.png"));
    }

    // Navigate to /settings/about to verify version and privacy copy
    await cdp.evalJs(`(() => { window.location.hash = "#/settings/about"; })()`);
    let aboutBody = "";
    for (let i = 0; i < 30; i += 1) {
      aboutBody = (await cdp.evalJs("document.body ? document.body.innerText : ''")) ?? "";
      if (aboutBody.includes(opts.expectedVersion)) break;
      await delay(500);
    }
    NodeAssert.ok(
      aboutBody.includes(opts.expectedVersion),
      `About page did not show ${opts.expectedVersion}`,
    );
    if (opts.screenshotsDir) {
      await capturePng(cdp, NodePath.join(opts.screenshotsDir, "about-version-zh.png"));
    }

    const userdataDir = NodePath.join(env.T3CODE_HOME, "userdata");
    const anonymousIdExists = NodeFS.existsSync(NodePath.join(userdataDir, "anonymous-id"));
    NodeAssert.equal(anonymousIdExists, false, "anonymous-id must NOT be created in userdata");
    const envIdPath = NodePath.join(userdataDir, "environment-id");
    const environmentId = NodeFS.existsSync(envIdPath)
      ? NodeFS.readFileSync(envIdPath, "utf8").trim()
      : null;

    return {
      rendererUrl: cdp.url,
      currentVersion: updateState.currentVersion,
      channel: updateState.channel,
      welcomeMatchedChinese: welcomeBody.includes("T3 Code S 不收集或上传使用数据。"),
      aboutShowsVersion: aboutBody.includes(opts.expectedVersion),
      anonymousIdExists,
      environmentId,
    };
  });

  const secondLaunch = await runDesktopPass("reopen-launch", async (cdp) => {
    const updateState = await cdp.evalJs("window.desktopBridge.getUpdateState()");
    NodeAssert.equal(updateState.currentVersion, opts.expectedVersion);
    const userdataDir = NodePath.join(env.T3CODE_HOME, "userdata");
    const anonymousIdExists = NodeFS.existsSync(NodePath.join(userdataDir, "anonymous-id"));
    NodeAssert.equal(anonymousIdExists, false, "anonymous-id must NOT be created on reopen");
    const envIdPath = NodePath.join(userdataDir, "environment-id");
    const environmentId = NodeFS.existsSync(envIdPath)
      ? NodeFS.readFileSync(envIdPath, "utf8").trim()
      : null;
    if (firstLaunch.environmentId) {
      NodeAssert.equal(
        environmentId,
        firstLaunch.environmentId,
        "environment-id changed on reopen",
      );
    }
    return {
      currentVersion: updateState.currentVersion,
      environmentIdPreserved: environmentId === firstLaunch.environmentId,
      anonymousIdExists,
    };
  });

  let cliTelemetryCheck = null;
  if (opts.checkTelemetryCli) {
    const resolvedCli =
      opts.cliEntry ??
      NodePath.join(
        NodePath.dirname(opts.appExe),
        "resources/server.asar/apps/server/dist/bin.mjs",
      );
    NodeAssert.ok(NodeFS.existsSync(resolvedCli), `CLI entry not found: ${resolvedCli}`);
    const cliHome = NodePath.join(opts.workDir, "cli-telemetry-home");
    await NodeFSP.mkdir(cliHome, { recursive: true });
    const cliPort = await getFreePort();
    const proxyPort = await getFreePort();
    const interceptedRequests = [];
    const proxyServer = NodeNet.createServer((socket) => {
      socket.once("data", (chunk) => {
        interceptedRequests.push(chunk.toString("utf8").split("\r\n")[0] ?? "<binary>");
        socket.end("HTTP/1.1 502 Blocked By QA\r\nContent-Length: 0\r\n\r\n");
      });
    });
    proxyServer.listen(proxyPort, "127.0.0.1");
    await NodeEvents.once(proxyServer, "listening");

    const cliChild = NodeChildProcess.spawn(
      opts.appExe,
      [
        resolvedCli,
        "--mode",
        "desktop",
        "--host",
        "127.0.0.1",
        "--port",
        String(cliPort),
        "--no-browser",
      ],
      {
        env: {
          ...env,
          ELECTRON_RUN_AS_NODE: "1",
          T3CODE_HOME: cliHome,
          T3CODE_TELEMETRY_ENABLED: "true",
          HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
          HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
          NO_PROXY: "127.0.0.1,localhost",
        },
        stdio: "ignore",
        windowsHide: true,
      },
    );
    const cliExited = NodeEvents.once(cliChild, "exit");
    try {
      let healthy = false;
      for (let i = 0; i < 60; i += 1) {
        const ok = await fetch(`http://127.0.0.1:${cliPort}/health`)
          .then((r) => r.ok)
          .catch(() => false);
        if (ok) {
          healthy = true;
          break;
        }
        await delay(500);
      }
      NodeAssert.ok(healthy, "CLI server did not become healthy");
      await delay(2500);
      const remoteEndpoints = cliChild.pid ? readActiveRemoteEndpoints(cliChild.pid) : [];
      const ingestRequests = interceptedRequests.filter((line) =>
        line.toLowerCase().includes("ingest.t3.codes"),
      );
      const cliAnonExists = NodeFS.existsSync(NodePath.join(cliHome, "userdata/anonymous-id"));
      NodeAssert.equal(
        cliAnonExists,
        false,
        "CLI server created anonymous-id despite noop telemetry",
      );
      NodeAssert.equal(
        ingestRequests.length,
        0,
        `CLI server attempted to reach ingest.t3.codes: ${ingestRequests.join("; ")}`,
      );
      cliTelemetryCheck = {
        telemetryEnabledEnv: "true",
        serverHealthy: healthy,
        anonymousIdExists: cliAnonExists,
        proxyInterceptedRequests: interceptedRequests,
        ingestRequestsCount: ingestRequests.length,
        activeRemoteTcpEndpoints: remoteEndpoints,
      };
    } finally {
      cliChild.kill();
      await Promise.race([cliExited, delay(5000)]);
      await new Promise((resolve) => proxyServer.close(resolve));
    }
  }

  const report = {
    verifiedAt: new Date().toISOString(),
    platform: hostPlatform,
    arch: hostArch,
    expectedVersion: opts.expectedVersion,
    firstLaunch,
    secondLaunch,
    cliTelemetryCheck,
  };
  if (opts.reportPath) {
    await NodeFSP.mkdir(NodePath.dirname(opts.reportPath), { recursive: true });
    await NodeFSP.writeFile(opts.reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  if (!opts.keepWorkDir) {
    await NodeFSP.rm(opts.workDir, { recursive: true, force: true });
  }
}
