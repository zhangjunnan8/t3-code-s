import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone build gate CLI inspects host archive tools directly.
const hostPlatform = process.platform;
const allowlistPath = NodePath.join(repoRoot, "scripts/t3s/outbound-allowlist.json");
const allowlistConfig = JSON.parse(await NodeFSP.readFile(allowlistPath, "utf8"));
const productConfig = JSON.parse(
  await NodeFSP.readFile(NodePath.join(repoRoot, "t3-code-s.config.json"), "utf8"),
);

const configDomains = [
  productConfig.issuer,
  productConfig.relay,
  productConfig.authOrigin,
  productConfig.hostedAppUrl,
]
  .filter(
    (value) =>
      typeof value === "string" && (value.startsWith("https://") || value.startsWith("wss://")),
  )
  .map((value) => new URL(value).hostname.toLowerCase());

const allowlistedSet = new Set([
  ...configDomains,
  ...(allowlistConfig.selfhost ?? []),
  ...(allowlistConfig.releasesAndForges ?? []),
  ...(allowlistConfig.cliAndModelVendors ?? []),
  ...(allowlistConfig.ecosystemSpecsAndDocs ?? []),
]);
const placeholderSet = new Set(allowlistConfig.placeholders ?? []);

const TEXT_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".cts",
  ".html",
  ".js",
  ".json",
  ".mjs",
  ".mts",
  ".svg",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
]);

const BYTECODE_EXTENSIONS = new Set([".bundle", ".hbc"]);

const SKIP_DIRS = new Set([".git", "locales", "swiftshader"]);

export function parseArgs(argv) {
  let reportPath = null;
  let targetsOnly = false;
  const targets = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report") {
      NodeAssert.ok(argv[i + 1], "--report requires a file path");
      reportPath = NodePath.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--targets-only") {
      targetsOnly = true;
    } else if (arg === "--target") {
      NodeAssert.ok(argv[i + 1], "--target requires a path");
      targets.push(NodePath.resolve(argv[i + 1]));
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      targets.push(NodePath.resolve(arg));
    }
  }
  return { reportPath, targetsOnly, targets };
}

async function resolve7zaBinary() {
  try {
    const desktopReq = NodeModule.createRequire(
      NodePath.join(repoRoot, "apps/desktop/package.json"),
    );
    const builderReq = NodeModule.createRequire(desktopReq.resolve("electron-builder"));
    const sevenZipToolset = builderReq("app-builder-lib/out/toolsets/7zip");
    const path7za = await sevenZipToolset.getPath7za();
    if (path7za && NodeFS.existsSync(path7za)) {
      return path7za;
    }
  } catch {
    // Fall back to system tools if app-builder-lib 7zip toolset is unavailable.
  }
  return null;
}

const HERMES_MAGIC = Buffer.from([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]);

function extractPrintableAsciiStrings(buf, minLen = 6) {
  const runs = [];
  let start = -1;
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i];
    if (byte >= 0x20 && byte <= 0x7e) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      if (i - start >= minLen) {
        runs.push(buf.subarray(start, i).toString("latin1"));
      }
      start = -1;
    }
  }
  if (start !== -1 && buf.length - start >= minLen) {
    runs.push(buf.subarray(start).toString("latin1"));
  }
  return runs.join("\n");
}

function decodeBundleBuffer(buf) {
  const isHermes =
    (buf.length >= HERMES_MAGIC.length &&
      buf.subarray(0, HERMES_MAGIC.length).equals(HERMES_MAGIC)) ||
    buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
  return isHermes ? extractPrintableAsciiStrings(buf) : buf.toString("utf8");
}

function readAsarTextEntries(asarPath, virtualPrefix) {
  const buf = NodeFS.readFileSync(asarPath);
  NodeAssert.ok(buf.length >= 16, `Invalid ASAR header in ${asarPath}`);
  const headerSize = buf.readUInt32LE(4);
  const jsonLen = buf.readUInt32LE(12);
  const headerJson = buf
    .subarray(16, 16 + jsonLen)
    .toString("utf8")
    .replace(/\0+$/, "");
  const header = JSON.parse(headerJson);
  const baseOffset = 8 + headerSize;
  const entries = [];
  let embeddedMeta = null;

  function visit(node, relParts) {
    if (!node || typeof node !== "object") return;
    if (node.files && typeof node.files === "object") {
      for (const [name, child] of Object.entries(node.files)) {
        if (relParts.length === 0 && SKIP_DIRS.has(name)) continue;
        visit(child, [...relParts, name]);
      }
      return;
    }
    if (node.unpacked || node.offset === undefined || node.size === undefined) {
      return;
    }
    const relPath = relParts.join("/");
    const ext = NodePath.extname(relPath).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) return;
    const offset = baseOffset + Number(node.offset);
    const size = Number(node.size);
    if (size <= 0 || offset + size > buf.length) return;
    const text = buf.subarray(offset, offset + size).toString("utf8");
    if (relPath === "package.json") {
      try {
        const pkg = JSON.parse(text);
        if (pkg && (pkg.t3codeCommitHash || pkg.version)) {
          embeddedMeta = {
            archive: virtualPrefix,
            name: pkg.name ?? null,
            version: pkg.version ?? null,
            buildVersion: pkg.buildVersion ?? null,
            t3codeCommitHash: pkg.t3codeCommitHash ?? null,
          };
        }
      } catch {
        // Ignore malformed non-root package.json
      }
    }
    entries.push({
      source: `${virtualPrefix}!/${relPath}`,
      relPath,
      text,
      skipDomainInventory: false,
    });
  }

  visit(header, []);
  return { entries, embeddedMeta };
}

async function collectFromDirectory(dirPath, labelPrefix, options = {}) {
  const { scanUnpackedNodeModulesForForbidden = false } = options;
  const entries = [];
  const embeddedCommits = [];

  async function walk(currentDir) {
    const items = await NodeFSP.readdir(currentDir, { withFileTypes: true });
    for (const item of items) {
      const fullPath = NodePath.join(currentDir, item.name);
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) continue;
        await walk(fullPath);
        continue;
      }
      if (!item.isFile()) continue;
      const rel = NodePath.relative(dirPath, fullPath).replaceAll("\\", "/");
      const virtualLabel = `${labelPrefix}/${rel}`;
      if (item.name.toLowerCase().endsWith(".asar")) {
        const parsed = readAsarTextEntries(fullPath, virtualLabel);
        entries.push(...parsed.entries);
        if (parsed.embeddedMeta) embeddedCommits.push(parsed.embeddedMeta);
        const unpackedDir = `${fullPath}.unpacked`;
        if (NodeFS.existsSync(unpackedDir) && NodeFS.statSync(unpackedDir).isDirectory()) {
          const unpacked = await collectFromDirectory(unpackedDir, `${virtualLabel}.unpacked`, {
            scanUnpackedNodeModulesForForbidden: true,
          });
          entries.push(...unpacked.entries);
        }
        continue;
      }
      const ext = NodePath.extname(item.name).toLowerCase();
      const isBytecode = BYTECODE_EXTENSIONS.has(ext);
      if (!TEXT_EXTENSIONS.has(ext) && !isBytecode) continue;
      const inNodeModules = rel.includes("node_modules/");
      if (inNodeModules && !scanUnpackedNodeModulesForForbidden) continue;
      const stat = await NodeFSP.stat(fullPath);
      const maxSize = isBytecode ? 64 * 1024 * 1024 : 25 * 1024 * 1024;
      if (stat.size > maxSize) continue;
      const text = isBytecode
        ? decodeBundleBuffer(await NodeFSP.readFile(fullPath))
        : await NodeFSP.readFile(fullPath, "utf8");
      entries.push({
        source: virtualLabel,
        relPath: rel,
        text,
        skipDomainInventory: inNodeModules,
      });
    }
  }

  await walk(dirPath);
  return { entries, embeddedCommits };
}

async function collectFromArchive(archivePath, labelPrefix) {
  const lower = archivePath.toLowerCase();
  if (BYTECODE_EXTENSIONS.has(NodePath.extname(lower))) {
    const buf = await NodeFSP.readFile(archivePath);
    return {
      entries: [
        {
          source: labelPrefix,
          relPath: NodePath.basename(archivePath),
          text: decodeBundleBuffer(buf),
          skipDomainInventory: false,
        },
      ],
      embeddedCommits: [],
    };
  }

  if (lower.endsWith(".asar")) {
    const parsed = readAsarTextEntries(archivePath, labelPrefix);
    const entries = [...parsed.entries];
    const unpackedDir = `${archivePath}.unpacked`;
    if (NodeFS.existsSync(unpackedDir) && NodeFS.statSync(unpackedDir).isDirectory()) {
      const unpacked = await collectFromDirectory(unpackedDir, `${labelPrefix}.unpacked`, {
        scanUnpackedNodeModulesForForbidden: true,
      });
      entries.push(...unpacked.entries);
    }
    return {
      entries,
      embeddedCommits: parsed.embeddedMeta ? [parsed.embeddedMeta] : [],
    };
  }

  const tempRoot = await NodeFSP.realpath(NodeOS.tmpdir());
  const workDir = await NodeFSP.mkdtemp(NodePath.join(tempRoot, "t3s-privacy-check-"));
  const sevenZa = await resolve7zaBinary();
  try {
    if (lower.endsWith(".exe")) {
      NodeAssert.ok(sevenZa, `7za is required to inspect NSIS installer ${archivePath}`);
      const outerDir = NodePath.join(workDir, "outer");
      NodeChildProcess.execFileSync(
        sevenZa,
        [
          "x",
          "-y",
          `-o${outerDir}`,
          archivePath,
          "resources/*.asar",
          "resources/*.asar.unpacked/*",
          "resources/app-update.yml",
          "$PLUGINSDIR/app-*.7z",
        ],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      if (NodeFS.existsSync(NodePath.join(outerDir, "resources", "app.asar"))) {
        return await collectFromDirectory(outerDir, labelPrefix);
      }
      const pluginsDir = NodePath.join(outerDir, "$PLUGINSDIR");
      const nestedName = NodeFS.existsSync(pluginsDir)
        ? (await NodeFSP.readdir(pluginsDir)).find(
            (name) => name.startsWith("app-") && name.endsWith(".7z"),
          )
        : null;
      NodeAssert.ok(
        nestedName,
        `Missing resources/app.asar or $PLUGINSDIR/app-*.7z inside ${archivePath}`,
      );
      const innerDir = NodePath.join(workDir, "inner");
      NodeChildProcess.execFileSync(
        sevenZa,
        [
          "x",
          "-y",
          `-o${innerDir}`,
          NodePath.join(pluginsDir, nestedName),
          "resources/*.asar",
          "resources/*.asar.unpacked/*",
          "resources/app-update.yml",
        ],
        { stdio: "ignore", windowsHide: true },
      );
      return await collectFromDirectory(innerDir, labelPrefix);
    }

    if (lower.endsWith(".deb")) {
      const extractDir = NodePath.join(workDir, "deb");
      await NodeFSP.mkdir(extractDir, { recursive: true });
      if (hostPlatform === "linux") {
        NodeChildProcess.execFileSync("dpkg-deb", ["-x", archivePath, extractDir], {
          stdio: "ignore",
        });
      } else {
        const arDir = NodePath.join(workDir, "ar");
        await NodeFSP.mkdir(arDir, { recursive: true });
        NodeChildProcess.execFileSync("tar", ["-xf", archivePath, "-C", arDir], {
          stdio: "ignore",
          windowsHide: true,
        });
        const dataTar = (await NodeFSP.readdir(arDir)).find((name) => name.startsWith("data.tar"));
        NodeAssert.ok(dataTar, `Missing data.tar* inside ${archivePath}`);
        NodeChildProcess.execFileSync(
          "tar",
          [
            "-xf",
            NodePath.join(arDir, dataTar),
            "-C",
            extractDir,
            "*.asar",
            "*.asar.unpacked*",
            "*app-update.yml",
          ],
          { stdio: "ignore", windowsHide: true },
        );
      }
      return await collectFromDirectory(extractDir, labelPrefix);
    }

    if (lower.endsWith(".zip")) {
      const zipDir = NodePath.join(workDir, "zip");
      await NodeFSP.mkdir(zipDir, { recursive: true });
      if (sevenZa) {
        NodeChildProcess.execFileSync(
          sevenZa,
          ["x", "-y", `-o${zipDir}`, archivePath, "*.asar", "*.asar.unpacked/*", "*app-update.yml"],
          { stdio: "ignore", windowsHide: true },
        );
      } else {
        try {
          NodeChildProcess.execFileSync(
            "unzip",
            ["-q", archivePath, "*.asar", "*.asar.unpacked/*", "*app-update.yml", "-d", zipDir],
            { stdio: "ignore" },
          );
        } catch {
          NodeChildProcess.execFileSync(
            "unzip",
            ["-q", archivePath, "*.asar", "*app-update.yml", "-d", zipDir],
            { stdio: "ignore" },
          );
        }
      }
      return await collectFromDirectory(zipDir, labelPrefix);
    }

    if (lower.endsWith(".apk")) {
      const apkDir = NodePath.join(workDir, "apk");
      await NodeFSP.mkdir(apkDir, { recursive: true });
      if (sevenZa) {
        NodeChildProcess.execFileSync(
          sevenZa,
          ["x", "-y", `-o${apkDir}`, archivePath, "assets/*", "res/raw/*"],
          { stdio: "ignore", windowsHide: true },
        );
      } else if (hostPlatform === "win32") {
        NodeChildProcess.execFileSync("tar", ["-xf", archivePath, "-C", apkDir, "assets", "res"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        NodeChildProcess.execFileSync("unzip", ["-q", archivePath, "assets/*", "-d", apkDir], {
          stdio: "ignore",
        });
      }
      return await collectFromDirectory(apkDir, labelPrefix);
    }

    if (lower.endsWith(".appimage") && hostPlatform === "linux") {
      NodeChildProcess.execFileSync(archivePath, ["--appimage-extract", "resources/app.asar"], {
        cwd: workDir,
        stdio: "ignore",
      });
      try {
        NodeChildProcess.execFileSync(
          archivePath,
          ["--appimage-extract", "resources/app.asar.unpacked"],
          { cwd: workDir, stdio: "ignore" },
        );
      } catch {
        // Optional when the AppImage has no unpacked resources.
      }
      return await collectFromDirectory(NodePath.join(workDir, "squashfs-root"), labelPrefix);
    }

    throw new Error(
      `Unsupported archive format for privacy-check: ${archivePath} (pass an .asar, unpacked app folder, .exe, .deb, .zip, .apk, .bundle/.hbc, or Linux .AppImage)`,
    );
  } finally {
    await NodeFSP.rm(workDir, { recursive: true, force: true });
  }
}

export const FORBIDDEN_RULES = [
  {
    id: "official-posthog-host",
    description: "Official PostHog telemetry endpoint ingest.t3.codes must not appear in bundles",
    regex: /ingest\.t3\.codes/i,
  },
  {
    id: "official-t3-backend-or-telemetry-host",
    description:
      "Official T3 backend/auth/telemetry subdomain (*.t3.codes) must not appear in bundles",
    regex: /\b(?:relay|clerk|metrics|telemetry)\.t3\.codes\b/i,
  },
  {
    id: "official-t3-privacy-policy-url",
    description: "Official T3 privacy policy link must not appear in bundles",
    regex: /https?:\/\/(?:www\.)?t3\.codes\/privacy-policy\b/i,
  },
  {
    id: "posthog-ingest-host",
    description: "PostHog cloud ingest endpoint (*.i.posthog.com) must not appear in bundles",
    regex: /\b(?:eu|us|app)\.i\.posthog\.com\b/i,
  },
  {
    id: "posthog-project-key",
    description: "PostHog project key (phc_*) must not appear in bundles",
    regex: /["'`]phc_[A-Za-z0-9_]+|\bphc_[A-Za-z0-9_]{8,}/,
  },
  {
    id: "axiom-api-token",
    description: "Axiom ingest token (xaat-*) must not appear in bundles",
    regex: /["'`]xaat-[A-Za-z0-9_-]+|\bxaat-[A-Za-z0-9_-]{6,}/,
  },
  {
    id: "expo-observe-host",
    description: "Expo Observe telemetry endpoint (*observe.expo.*) must not appear in bundles",
    regex: /\b[a-z0-9-]*observe\.expo\.(?:dev|io)\b/i,
  },
  {
    id: "non-empty-relay-otlp-build-token",
    description: "__T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__ must not be populated",
    regex: /__T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__\s*[:=]\s*["'`](?!["'`])[^"'`\s]+["'`]/,
  },
  {
    id: "non-empty-vite-relay-otlp-token",
    description: "VITE_RELAY_OTLP_TRACES_TOKEN must not be populated",
    regex: /VITE_RELAY_OTLP_TRACES_TOKEN\s*[:=]\s*["'`](?!["'`])[^"'`\s]+["'`]/,
  },
];

const OUTBOUND_HOST_RE = /(?:https|wss):\/\/([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)/g;
const VALID_HOSTNAME_RE =
  /^(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))*\.[a-z]{2,24}$/i;

export async function runPrivacyCheck(argv, options = {}) {
  const { env = process.env, quiet = false } = options;
  const { reportPath, targetsOnly, targets } = parseArgs(argv);

  const scanRoots = [];
  if (!targetsOnly) {
    for (const rel of ["apps/server/dist", "apps/web/dist", "apps/desktop/dist-electron"]) {
      const abs = NodePath.join(repoRoot, rel);
      NodeAssert.ok(
        NodeFS.existsSync(abs),
        `Missing build output directory ${rel}; build desktop/web/server dists before running t3s:privacy-check.`,
      );
      scanRoots.push({ path: abs, label: rel, isDir: true });
    }
  }

  for (const target of targets) {
    NodeAssert.ok(NodeFS.existsSync(target), `Target path does not exist: ${target}`);
    const stat = await NodeFSP.stat(target);
    const relToRepo = NodePath.relative(repoRoot, target).replaceAll("\\", "/");
    const label = relToRepo.startsWith("..") ? NodePath.basename(target) : relToRepo;
    scanRoots.push({ path: target, label, isDir: stat.isDirectory() });
  }

  NodeAssert.ok(
    scanRoots.length > 0,
    "No targets to scan (provide target paths or omit --targets-only)",
  );

  const allEntries = [];
  const embeddedCommits = [];
  for (const rootItem of scanRoots) {
    const collected = rootItem.isDir
      ? await collectFromDirectory(rootItem.path, rootItem.label)
      : await collectFromArchive(rootItem.path, rootItem.label);
    NodeAssert.ok(
      collected.entries.length > 0,
      `Target ${rootItem.path} contained 0 scannable bundle entries`,
    );
    allEntries.push(...collected.entries);
    embeddedCommits.push(...collected.embeddedCommits);
  }

  const violations = [];
  const domainLocations = new Map();
  let sawAxiomHost = false;
  let sawAnyOtlpToken = false;

  for (const envKey of ["VITE_RELAY_OTLP_TRACES_TOKEN", "AXIOM_TOKEN", "T3CODE_AXIOM_TOKEN"]) {
    if (typeof env[envKey] === "string" && env[envKey].trim().length > 0) {
      sawAnyOtlpToken = true;
      violations.push({
        rule: "env-otlp-token-present",
        source: `process.env.${envKey}`,
        match: "<non-empty>",
      });
    }
  }

  for (const entry of allEntries) {
    for (const rule of FORBIDDEN_RULES) {
      const match = rule.regex.exec(entry.text);
      if (match) {
        if (
          rule.id === "axiom-api-token" ||
          rule.id === "non-empty-relay-otlp-build-token" ||
          rule.id === "non-empty-vite-relay-otlp-token"
        ) {
          sawAnyOtlpToken = true;
        }
        violations.push({
          rule: rule.id,
          description: rule.description,
          source: entry.source,
          match: match[0].slice(0, 64),
        });
      }
    }

    if (/api\.axiom\.co/i.test(entry.text)) {
      sawAxiomHost = true;
    }

    if (
      entry.skipDomainInventory ||
      entry.relPath.endsWith("third-party-licenses.json") ||
      entry.relPath.endsWith(".map")
    ) {
      continue;
    }

    OUTBOUND_HOST_RE.lastIndex = 0;
    let hostMatch;
    while ((hostMatch = OUTBOUND_HOST_RE.exec(entry.text)) !== null) {
      const host = hostMatch[1].toLowerCase();
      if (!VALID_HOSTNAME_RE.test(host)) continue;
      let locations = domainLocations.get(host);
      if (!locations) {
        locations = new Set();
        domainLocations.set(host, locations);
      }
      if (locations.size < 5) {
        locations.add(entry.source);
      }
    }
  }

  if (sawAxiomHost && sawAnyOtlpToken) {
    violations.push({
      rule: "axiom-host-with-non-empty-token",
      description: "api.axiom.co appeared alongside a non-empty OTLP/Axiom token",
      source: "combined-bundle-check",
      match: "api.axiom.co + non-empty token",
    });
  }

  const allowlistedDomains = [];
  const placeholderDomains = [];
  const unlistedDomains = [];

  for (const [domain, locations] of [...domainLocations.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const item = { domain, sampleSources: [...locations] };
    if (
      placeholderSet.has(domain) ||
      domain.endsWith(".invalid") ||
      domain.endsWith(".example.com")
    ) {
      placeholderDomains.push(item);
    } else if (allowlistedSet.has(domain)) {
      allowlistedDomains.push(item);
    } else {
      unlistedDomains.push(item);
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    ok: violations.length === 0,
    scannedTargets: scanRoots.map((item) => item.label),
    scannedEntryCount: allEntries.length,
    embeddedCommits,
    excludedFromDomainInventory: ["**/third-party-licenses.json", "**/*.map"],
    violations,
    summary: {
      violationCount: violations.length,
      totalRuntimeDomains: domainLocations.size,
      allowlistedDomainCount: allowlistedDomains.length,
      placeholderDomainCount: placeholderDomains.length,
      unlistedDomainCount: unlistedDomains.length,
    },
    unlistedDomains,
    allowlistedDomains,
    placeholderDomains,
  };

  if (reportPath) {
    await NodeFSP.mkdir(NodePath.dirname(reportPath), { recursive: true });
    await NodeFSP.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (!quiet) {
    process.stdout.write(
      `[t3s:privacy-check] ok=${report.ok} entries=${report.scannedEntryCount} violations=${violations.length} allowlisted=${allowlistedDomains.length} unlisted=${unlistedDomains.length}\n`,
    );
    if (unlistedDomains.length > 0) {
      process.stdout.write(
        `[t3s:privacy-check] Unlisted domains for port-log review (${unlistedDomains.length}): ${unlistedDomains.map((d) => d.domain).join(", ")}\n`,
      );
    }
    for (const v of violations) {
      process.stderr.write(
        `[t3s:privacy-check] VIOLATION [${v.rule}] in ${v.source}: ${v.match}\n`,
      );
    }
  }

  return report;
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  const report = await runPrivacyCheck(process.argv.slice(2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}
