// Build all application code from this checkout. Reuse the matching release's Electron shell and native dependencies.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import product from "../t3-code-s.config.json" with { type: "json" };
import rootPackage from "../package.json" with { type: "json" };

// oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone packaging entry point checks its actual host before loading the build tools.
NodeAssert.equal(process.platform, "win32");
NodeAssert.equal(
  process.versions.node,
  rootPackage.engines.node,
  "Use the Node version pinned by this checkout",
);
const [runtimePath, outPath, option] = process.argv.slice(2);
NodeAssert.ok(
  runtimePath && outPath && (!option || option === "--skip-build"),
  "Usage: node scripts/build-t3-code-s-windows.mjs <matching win-unpacked> <new output folder> [--skip-build]",
);
const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const template = await NodeFSP.realpath(runtimePath);
await NodeFSP.mkdir(NodePath.dirname(NodePath.resolve(outPath)), { recursive: true });
const output = NodePath.join(
  await NodeFSP.realpath(NodePath.dirname(NodePath.resolve(outPath))),
  NodePath.basename(NodePath.resolve(outPath)),
);
function inside(parent, dir) {
  const rel = NodePath.relative(parent, dir);
  return !rel || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}
NodeAssert.ok(!inside(template, output) && !inside(output, template));
const desktopRequire = NodeModule.createRequire(NodePath.join(root, "apps/desktop/package.json"));
const builderRequire = NodeModule.createRequire(desktopRequire.resolve("electron-builder"));
const asar = NodeModule.createRequire(builderRequire.resolve("app-builder-lib"))("@electron/asar");
const windowsRequire = NodeModule.createRequire(
  builderRequire.resolve("electron-builder-squirrel-windows"),
);
const rcedit = windowsRequire.resolve("electron-winstaller/vendor/rcedit.exe");
const windowsIcon = NodePath.join(root, "assets/prod/t3-black-windows.ico");
const pngIcon = NodePath.join(root, "assets/prod/black-universal-1024.png");
// The package.json version lags the actual upstream snapshot; record its nearest release.
const releaseVersion = product.windowsVersion;
NodeAssert.match(releaseVersion, /^\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?-s\.\d+$/);
const windowsVersion = releaseVersion.replace(/(?:-nightly\.\d{8}\.\d+)?-s\./, ".");
const gitOutput = (...args) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
const sourceCommit = gitOutput("status", "--porcelain")
  ? undefined
  : gitOutput("rev-parse", "--short", "HEAD");
const sourceAsar = (name) => NodePath.join(template, "resources", name + ".asar");
const metadata = JSON.parse(asar.extractFile(sourceAsar("app"), "package.json"));
const upstreamVersion = releaseVersion.replace(/-s\.\d+$/, "");
NodeAssert.equal(metadata.version, upstreamVersion, "Expected the matching upstream release");
NodeAssert.equal(metadata.buildVersion, upstreamVersion, "Unexpected runtime build version");
const shells = (await NodeFSP.readdir(template)).filter(
  (name) => name.endsWith(".exe") && !/unins|uninstall/i.test(name),
);
NodeAssert.equal(shells.length, 1, "Expected one portable Electron executable");
const vp = NodePath.join(root, "node_modules/vite-plus/bin/vp");
const env = {
  ...process.env,
  APP_VERSION: releaseVersion,
  PATH: NodePath.dirname(process.execPath) + ";" + process.env.PATH,
  DO_NOT_TRACK: "1",
  T3CODE_WEB_SOURCEMAP: "0",
};
const build = (app, args) =>
  NodeChildProcess.execFileSync(process.execPath, args, {
    cwd: NodePath.join(root, "apps", app),
    env,
    stdio: "inherit",
    windowsHide: true,
  });
if (!option) {
  build("server", [vp, "pack", "--concurrency", "1"]);
  build("web", [vp, "build"]);
  build("desktop", ["scripts/build-preview-annotation-css.mjs"]);
  build("desktop", [vp, "pack", "--concurrency", "1"]);
}
for (const required of [
  "desktop/dist-electron/boot.cjs",
  "server/dist/bin.mjs",
  "web/dist/index.html",
]) {
  await NodeFSP.realpath(NodePath.join(root, "apps", required));
}
const stage = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-code-s-package-")),
);
const resources = NodePath.join(stage, "output", "resources");
await NodeFSP.mkdir(resources, { recursive: true });
try {
  for (const name of ["app", "server"]) {
    const tree = NodePath.join(stage, name);
    asar.extractAll(sourceAsar(name), tree);
    const rel = name === "app" ? "apps/desktop/dist-electron" : "apps/server/dist";
    const stale = await NodeFSP.realpath(NodePath.join(tree, rel));
    NodeAssert.ok(inside(stage, stale) && stale !== stage && inside(tree, stale) && stale !== tree);
    await NodeFSP.rm(stale, { recursive: true });
    await NodeFSP.cp(NodePath.join(root, rel), stale, {
      recursive: true,
      filter: (p) => !p.endsWith(".map"),
    });
    if (name === "server") {
      await NodeFSP.cp(NodePath.join(root, "apps/web/dist"), NodePath.join(stale, "client"), {
        recursive: true,
      });
    } else {
      const icons = NodePath.join(tree, "apps/desktop/resources");
      await NodeFSP.mkdir(icons, { recursive: true });
      await NodeFSP.copyFile(windowsIcon, NodePath.join(icons, "icon.ico"));
      await NodeFSP.copyFile(pngIcon, NodePath.join(icons, "icon.png"));
      Object.assign(metadata, {
        name: product.packageName,
        productName: product.name,
        author: "T3 Code S",
        version: releaseVersion,
        buildVersion: releaseVersion,
        description: product.name,
        t3codeCommitHash: sourceCommit,
      });
      await NodeFSP.writeFile(
        NodePath.join(tree, "package.json"),
        JSON.stringify(metadata, null, 2),
      );
    }
    await asar.createPackageWithOptions(tree, NodePath.join(resources, name + ".asar"), {
      unpack: "**/*.{dll,node,exe}",
      globOptions: { dot: true },
    });
  }
  for (const item of await NodeFSP.readdir(template, { withFileTypes: true })) {
    if (item.name === "resources" || item.name === shells[0] || item.name.endsWith(".exe"))
      continue;
    await NodeFSP.cp(
      NodePath.join(template, item.name),
      NodePath.join(stage, "output", item.name),
      { recursive: true },
    );
  }
  for (const name of [
    "resource-monitor",
    "node_modules",
    "elevate.exe",
    "wsl-runtime.tar.gz",
    "wsl-runtime.tar.gz.sha256",
  ]) {
    const dir = NodePath.join(template, "resources", name);
    if (await NodeFSP.realpath(dir).catch(() => null))
      await NodeFSP.cp(dir, NodePath.join(resources, name), { recursive: true });
  }
  const executable = product.name + ".exe";
  const shellPath = NodePath.join(stage, "output", executable);
  await NodeFSP.copyFile(NodePath.join(template, shells[0]), shellPath);
  NodeChildProcess.execFileSync(
    rcedit,
    [
      shellPath,
      "--set-icon",
      windowsIcon,
      "--set-version-string",
      "ProductName",
      product.name,
      "--set-version-string",
      "FileDescription",
      product.name,
      "--set-version-string",
      "InternalName",
      executable,
      "--set-version-string",
      "OriginalFilename",
      executable,
      "--set-file-version",
      windowsVersion,
      "--set-product-version",
      windowsVersion,
    ],
    { windowsHide: true },
  );
  NodeAssert.deepEqual(
    asar.extractFile(
      NodePath.join(resources, "app.asar"),
      NodePath.normalize("apps/desktop/dist-electron/boot.cjs"),
    ),
    await NodeFSP.readFile(NodePath.join(root, "apps/desktop/dist-electron/boot.cjs")),
  );
  for (const [built, embedded] of [
    ["apps/server/dist/bin.mjs", "apps/server/dist/bin.mjs"],
    ["apps/web/dist/index.html", "apps/server/dist/client/index.html"],
  ]) {
    NodeAssert.deepEqual(
      asar.extractFile(NodePath.join(resources, "server.asar"), NodePath.normalize(embedded)),
      await NodeFSP.readFile(NodePath.join(root, built)),
    );
  }
  // Staging may be on another volume. Reserve a new directory to avoid overwriting any installation.
  await NodeFSP.mkdir(output);
  for (const name of await NodeFSP.readdir(NodePath.join(stage, "output"))) {
    await NodeFSP.cp(NodePath.join(stage, "output", name), NodePath.join(output, name), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
  console.log(NodePath.join(output, product.name + ".exe"));
} finally {
  NodeAssert.ok(
    inside(await NodeFSP.realpath(NodeOS.tmpdir()), stage) &&
      NodePath.basename(stage).startsWith("t3-code-s-package-"),
  );
  await NodeFSP.rm(stage, { recursive: true });
}
