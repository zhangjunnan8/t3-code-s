import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import product from "../t3-code-s.config.json" with { type: "json" };
import {
  isT3CodeSVersion,
  T3_CODE_S_RELEASES_URL,
  T3_CODE_S_WINDOWS_UPDATE_URL,
} from "../packages/shared/src/t3CodeSUpdates.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone packaging entry point checks its actual host before loading the build tools.
NodeAssert.equal(process.platform, "win32");
const [preparedDir, outputDir] = process.argv.slice(2);
NodeAssert.ok(
  preparedDir && outputDir,
  "Usage: node scripts/package-t3-code-s-windows.mjs <win-unpacked> <new installer directory>",
);
const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const prepared = await NodeFSP.realpath(preparedDir);
const output = NodePath.resolve(outputDir);
await NodeFSP.mkdir(NodePath.dirname(output), { recursive: true });
const parent = await NodeFSP.realpath(NodePath.dirname(output));
const relative = NodePath.relative(prepared, NodePath.join(parent, NodePath.basename(output)));
NodeAssert.ok(
  relative.startsWith(".." + NodePath.sep) || NodePath.isAbsolute(relative),
  "Use an installer directory outside win-unpacked",
);
const require = NodeModule.createRequire(NodePath.join(root, "apps/desktop/package.json"));
const { build, Arch, Platform } = require("electron-builder");
const builder = NodeModule.createRequire(require.resolve("electron-builder"));
const asar = NodeModule.createRequire(builder.resolve("app-builder-lib"))("@electron/asar");
const metadata = JSON.parse(
  asar.extractFile(NodePath.join(prepared, "resources/app.asar"), "package.json"),
);
NodeAssert.equal(metadata.name, product.packageName);
NodeAssert.equal(metadata.productName, product.name);
NodeAssert.ok(isT3CodeSVersion(metadata.version));
const publish = {
  provider: "generic",
  url: T3_CODE_S_WINDOWS_UPDATE_URL,
  channel: "latest",
  useMultipleRangeRequest: false,
};
// prepackaged skips electron-builder's app staging, including app-update.yml generation.
await NodeFSP.writeFile(
  NodePath.join(prepared, "resources/app-update.yml"),
  `provider: generic\nurl: ${publish.url}\nchannel: latest\nupdaterCacheDirName: t3-code-s-updater\n`,
);
const exe = NodePath.join(prepared, product.name + ".exe");
const electronVersion = NodeChildProcess.execFileSync(exe, ["-p", "process.versions.electron"], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  windowsHide: true,
  encoding: "utf8",
}).trim();
NodeAssert.match(electronVersion, /^\d+\.\d+\.\d+$/);
const tempRoot = await NodeFSP.realpath(NodeOS.tmpdir());
const project = await NodeFSP.mkdtemp(NodePath.join(tempRoot, "t3-code-s-installer-"));
try {
  await NodeFSP.writeFile(
    NodePath.join(project, "package.json"),
    JSON.stringify({
      name: metadata.name,
      version: metadata.version,
      description: product.name,
      author: metadata.author,
      main: "index.js",
    }),
  );
  await NodeFSP.mkdir(output);
  await build({
    projectDir: project,
    prepackaged: prepared,
    targets: Platform.WINDOWS.createTarget(["nsis"], Arch.x64),
    publish: "never",
    config: {
      appId: product.appId,
      productName: product.name,
      electronVersion,
      directories: { output },
      artifactName: "T3-Code-S-" + metadata.version + "-Setup-${arch}.${ext}",
      win: {
        icon: NodePath.join(root, "assets/prod/t3-black-windows.ico"),
        executableName: product.name,
        signAndEditExecutable: false,
      },
      nsis: {
        oneClick: true,
        perMachine: false,
        allowElevation: false,
        deleteAppDataOnUninstall: false,
        runAfterFinish: false,
        createDesktopShortcut: false,
        createStartMenuShortcut: true,
        menuCategory: product.name,
        shortcutName: product.name,
        uninstallDisplayName: product.name + " " + metadata.version,
        include: NodePath.join(root, "scripts/t3-code-s-protocol.nsh"),
      },
      publish,
    },
  });
  const filename = `T3-Code-S-${metadata.version}-Setup-x64.exe`;
  const bytes = await NodeFSP.readFile(NodePath.join(output, filename));
  const sha512 = NodeCrypto.createHash("sha512").update(bytes).digest("base64");
  const url = `${T3_CODE_S_RELEASES_URL}/download/v${metadata.version}/${filename}`;
  // Absolute asset URLs keep a moving feed and an immutable release from racing each other.
  await NodeFSP.writeFile(
    NodePath.join(output, "latest.yml"),
    [
      `version: ${metadata.version}`,
      "files:",
      `  - url: ${url}`,
      `    sha512: ${sha512}`,
      `    size: ${bytes.length}`,
      `path: ${url}`,
      `sha512: ${sha512}`,
      `releaseDate: '${new Date().toISOString()}'`,
      "",
    ].join("\n"),
  );
  await NodeFSP.writeFile(
    NodePath.join(output, filename + ".sha256"),
    `${NodeCrypto.createHash("sha256").update(bytes).digest("hex")}  ${filename}\n`,
  );
} finally {
  NodeAssert.equal(NodePath.dirname(await NodeFSP.realpath(project)), tempRoot);
  NodeAssert.ok(NodePath.basename(project).startsWith("t3-code-s-installer-"));
  await NodeFSP.rm(project, { recursive: true });
}
