import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { isT3CodeSVersion, T3_CODE_S_RELEASES_URL } from "../packages/shared/src/t3CodeSUpdates.ts";

// Writes the latest-linux.yml that installed S .deb packages read from the fixed update feed.
// AppImage releases stay on manual downloads, so the manifest lists only the amd64 .deb.
const [debPath, outputDir, releaseDate = new Date().toISOString()] = process.argv.slice(2);
NodeAssert.ok(
  debPath && outputDir,
  "Usage: node scripts/t3-code-s-linux-update-feed.mjs <amd64.deb> <output directory> [releaseDate]",
);
const filename = NodePath.basename(debPath);
const match = /^T3-Code-S-(.+)-amd64\.deb$/.exec(filename);
NodeAssert.ok(match, `Unexpected .deb name: ${filename}`);
const version = match[1];
NodeAssert.ok(isT3CodeSVersion(version), `Not a T3 Code S version: ${version}`);
NodeAssert.ok(!Number.isNaN(Date.parse(releaseDate)), `Invalid release date: ${releaseDate}`);
const bytes = await NodeFSP.readFile(debPath);
NodeAssert.equal(bytes.subarray(0, 8).toString("latin1"), "!<arch>\n", "Not a Debian package");
const sha512 = NodeCrypto.createHash("sha512").update(bytes).digest("base64");
// Absolute asset URLs keep a moving feed and an immutable release from racing each other.
const url = `${T3_CODE_S_RELEASES_URL}/download/v${version}/${filename}`;
const manifest = [
  `version: ${version}`,
  "files:",
  `  - url: ${url}`,
  `    sha512: ${sha512}`,
  `    size: ${bytes.length}`,
  `path: ${url}`,
  `sha512: ${sha512}`,
  `releaseDate: '${releaseDate}'`,
  "",
].join("\n");
await NodeFSP.writeFile(NodePath.join(outputDir, "latest-linux.yml"), manifest);
process.stdout.write(manifest);
