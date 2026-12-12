import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone source-manifest CLI checks POSIX symlinks on non-Windows hosts.
const hostPlatform = process.platform;

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  NodeAssert.ok(
    mode === "generate" || mode === "verify",
    "Usage: node scripts/t3s/qa/source-manifest.mjs <generate|verify> --source <dir> --manifest <file>",
  );
  let sourceDir = process.cwd();
  let manifestPath = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--source" || arg === "--repo") {
      NodeAssert.ok(rest[i + 1], `${arg} requires a directory`);
      sourceDir = NodePath.resolve(rest[i + 1]);
      i += 1;
    } else if (arg === "--manifest" || arg === "--out") {
      NodeAssert.ok(rest[i + 1], `${arg} requires a file path`);
      manifestPath = NodePath.resolve(rest[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  NodeAssert.ok(manifestPath, "--manifest (or --out) is required");
  return { mode, sourceDir, manifestPath };
}

function gitText(cwd, args) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
}

function sha256Buffer(buf) {
  return NodeCrypto.createHash("sha256").update(buf).digest("hex");
}

const { mode, sourceDir, manifestPath } = parseArgs(process.argv.slice(2));

if (mode === "generate") {
  const commit = gitText(sourceDir, ["rev-parse", "HEAD"]).trim();
  const dirty = gitText(sourceDir, ["status", "--porcelain"]).trim().length > 0;
  const rawIndex = gitText(sourceDir, ["ls-files", "-s", "-z"]);
  const records = rawIndex.split("\0").filter(Boolean);
  const files = [];

  for (const rec of records) {
    const tabIdx = rec.indexOf("\t");
    NodeAssert.ok(tabIdx > 0, `Malformed ls-files entry: ${rec}`);
    const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
    const relPath = rec.slice(tabIdx + 1);
    const fileMode = meta[0];
    const blobSha = meta[1];
    if (fileMode === "160000") {
      continue;
    }
    if (fileMode === "120000") {
      const target = gitText(sourceDir, ["cat-file", "blob", blobSha]).replace(/\r?\n$/, "");
      files.push({ path: relPath, mode: fileMode, symlink: target });
    } else {
      const fullPath = NodePath.join(sourceDir, relPath);
      const bytes = await NodeFSP.readFile(fullPath);
      // Normalize CRLF -> LF hash option for cross-OS git checkouts by storing both git blob sha and raw sha256
      const lfBytes = Buffer.from(bytes.toString("binary").replaceAll("\r\n", "\n"), "binary");
      files.push({
        path: relPath,
        mode: fileMode,
        blob: blobSha,
        sha256: sha256Buffer(bytes),
        lfSha256: sha256Buffer(lfBytes),
      });
    }
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    commit,
    dirty,
    fileCount: files.length,
    files,
  };
  await NodeFSP.mkdir(NodePath.dirname(manifestPath), { recursive: true });
  await NodeFSP.writeFile(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  process.stdout.write(
    `[source-manifest] generated commit=${commit.slice(0, 10)} dirty=${dirty} files=${files.length} -> ${manifestPath}\n`,
  );
} else {
  const manifest = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
  const mismatches = [];
  for (const item of manifest.files) {
    const fullPath = NodePath.join(sourceDir, item.path);
    let lstat = null;
    try {
      lstat = NodeFS.lstatSync(fullPath);
    } catch {
      mismatches.push({ path: item.path, reason: "missing" });
      continue;
    }
    if (item.symlink !== undefined) {
      if (hostPlatform !== "win32") {
        if (!lstat.isSymbolicLink()) {
          mismatches.push({
            path: item.path,
            reason: "expected-symlink-found-regular-file (check git core.symlinks)",
          });
          continue;
        }
        const actualTarget = NodeFS.readlinkSync(fullPath);
        if (actualTarget !== item.symlink) {
          mismatches.push({
            path: item.path,
            reason: `symlink-target-mismatch:${actualTarget}!=${item.symlink}`,
          });
        }
      }
      continue;
    }
    const bytes = await NodeFSP.readFile(fullPath);
    const actualSha = sha256Buffer(bytes);
    if (actualSha !== item.sha256 && actualSha !== item.lfSha256) {
      const lfBytes = Buffer.from(bytes.toString("binary").replaceAll("\r\n", "\n"), "binary");
      if (sha256Buffer(lfBytes) !== item.lfSha256) {
        mismatches.push({ path: item.path, reason: "sha256-mismatch" });
      }
    }
  }

  const result = {
    verifiedAt: new Date().toISOString(),
    expectedCommit: manifest.commit,
    checkedFiles: manifest.files.length,
    mismatchCount: mismatches.length,
    mismatches: mismatches.slice(0, 25),
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (mismatches.length > 0) {
    throw new Error(`Source manifest verification failed with ${mismatches.length} mismatch(es)`);
  }
}
