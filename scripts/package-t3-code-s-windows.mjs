import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import product from "../t3-code-s.config.json" with { type: "json" };
import {
  isT3CodeSVersion,
  T3_CODE_S_RELEASES_URL,
  T3_CODE_S_WINDOWS_UPDATE_URL,
} from "../packages/shared/src/t3CodeSUpdates.ts";

assert.equal(process.platform, "win32");
const [preparedDir, outputDir] = process.argv.slice(2);
assert.ok(
  preparedDir && outputDir,
  "Usage: node scripts/package-t3-code-s-windows.mjs <win-unpacked> <new installer directory>",
);
const root = fileURLToPath(new URL("../", import.meta.url));
const prepared = await realpath(preparedDir);
const output = path.resolve(outputDir);
await mkdir(path.dirname(output), { recursive: true });
const parent = await realpath(path.dirname(output));
const relative = path.relative(prepared, path.join(parent, path.basename(output)));
assert.ok(
  relative.startsWith(".." + path.sep) || path.isAbsolute(relative),
  "Use an installer directory outside win-unpacked",
);
const require = createRequire(path.join(root, "apps/desktop/package.json"));
const { build, Arch, Platform } = require("electron-builder");
const builder = createRequire(require.resolve("electron-builder"));
const asar = createRequire(builder.resolve("app-builder-lib"))("@electron/asar");
const metadata = JSON.parse(
  asar.extractFile(path.join(prepared, "resources/app.asar"), "package.json"),
);
assert.equal(metadata.name, product.packageName);
assert.equal(metadata.productName, product.name);
assert.ok(isT3CodeSVersion(metadata.version));
const publish = {
  provider: "generic",
  url: T3_CODE_S_WINDOWS_UPDATE_URL,
  channel: "latest",
  useMultipleRangeRequest: false,
};
// prepackaged skips electron-builder's app staging, including app-update.yml generation.
await writeFile(
  path.join(prepared, "resources/app-update.yml"),
  `provider: generic\nurl: ${publish.url}\nchannel: latest\nupdaterCacheDirName: t3-code-s-updater\n`,
);
const exe = path.join(prepared, product.name + ".exe");
const electronVersion = execFileSync(exe, ["-p", "process.versions.electron"], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  windowsHide: true,
  encoding: "utf8",
}).trim();
assert.match(electronVersion, /^\d+\.\d+\.\d+$/);
const tempRoot = await realpath(tmpdir());
const project = await mkdtemp(path.join(tempRoot, "t3-code-s-installer-"));
try {
  await writeFile(
    path.join(project, "package.json"),
    JSON.stringify({
      name: metadata.name,
      version: metadata.version,
      description: product.name,
      author: metadata.author,
      main: "index.js",
    }),
  );
  await mkdir(output);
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
        icon: path.join(root, "assets/prod/t3-black-windows.ico"),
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
        include: path.join(root, "scripts/t3-code-s-protocol.nsh"),
      },
      publish,
    },
  });
  const filename = `T3-Code-S-${metadata.version}-Setup-x64.exe`;
  const bytes = await readFile(path.join(output, filename));
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const url = `${T3_CODE_S_RELEASES_URL}/download/v${metadata.version}/${filename}`;
  // Absolute asset URLs keep a moving feed and an immutable release from racing each other.
  await writeFile(
    path.join(output, "latest.yml"),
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
  await writeFile(
    path.join(output, filename + ".sha256"),
    `${createHash("sha256").update(bytes).digest("hex")}  ${filename}\n`,
  );
} finally {
  assert.equal(path.dirname(await realpath(project)), tempRoot);
  assert.ok(path.basename(project).startsWith("t3-code-s-installer-"));
  await rm(project, { recursive: true });
}
