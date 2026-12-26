import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { FORBIDDEN_RULES, parseArgs, runPrivacyCheck } from "./privacy-check.mjs";

function buildMinimalAsar(files) {
  const headerFiles = {};
  const chunks = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const buf = Buffer.from(content, "utf8");
    headerFiles[name] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const jsonBuf = Buffer.from(JSON.stringify({ files: headerFiles }), "utf8");
  const alignedJsonLen = Math.ceil(jsonBuf.length / 4) * 4;
  const headerPayloadSize = 4 + alignedJsonLen;
  const headerBuf = Buffer.alloc(16 + alignedJsonLen);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(4 + headerPayloadSize, 4);
  headerBuf.writeUInt32LE(headerPayloadSize, 8);
  headerBuf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(headerBuf, 16);
  return Buffer.concat([headerBuf, ...chunks]);
}

describe("t3s privacy-check", () => {
  it("parses CLI flags and accepts allowlisted https/wss endpoints without unlisted domains", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3s-privacy-clean-"));
    try {
      const bundleFile = NodePath.join(root, "app.js");
      const reportFile = NodePath.join(root, "report.json");
      await NodeFSP.writeFile(
        bundleFile,
        [
          'const auth = "https://hct3-s7-auth.xinytech.top/oauth";',
          'const relay = "wss://hct3-s7-client.xinytech.top/ws";',
          'const docs = "https://docs.cloud.google.com/codeassist/quotas";',
          'const icon = "https://t2.gstatic.com/faviconV2";',
        ].join("\n"),
        "utf8",
      );

      const parsed = parseArgs(["--targets-only", "--target", root, "--report", reportFile]);
      expect(parsed.targetsOnly).toBe(true);
      expect(parsed.targets).toEqual([NodePath.resolve(root)]);
      expect(FORBIDDEN_RULES.length).toBeGreaterThanOrEqual(8);

      const report = await runPrivacyCheck(
        ["--targets-only", "--target", root, "--report", reportFile],
        { env: {}, quiet: true },
      );
      expect(report.ok).toBe(true);
      expect(report.violations).toEqual([]);
      expect(report.unlistedDomains).toEqual([]);
      const allowlisted = report.allowlistedDomains.map((entry) => entry.domain);
      expect(allowlisted).toContain("docs.cloud.google.com");
      expect(allowlisted).toContain("t2.gstatic.com");
      expect(allowlisted).toContain("hct3-s7-auth.xinytech.top");
      expect(allowlisted).toContain("hct3-s7-client.xinytech.top");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects forbidden telemetry hosts, privacy policy links, companion .asar.unpacked leaks, and Hermes bundles", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3s-privacy-dirty-"));
    try {
      const asarPath = NodePath.join(root, "app.asar");
      await NodeFSP.writeFile(
        asarPath,
        buildMinimalAsar({
          "package.json": JSON.stringify({ name: "t3-code-s", version: "0.1.18-s.1" }),
          "index.js": 'export const policy = "https://t3.codes/privacy-policy";',
        }),
      );
      const unpackedDir = `${asarPath}.unpacked`;
      await NodeFSP.mkdir(NodePath.join(unpackedDir, "node_modules", "bad-pkg"), {
        recursive: true,
      });
      await NodeFSP.writeFile(
        NodePath.join(unpackedDir, "node_modules", "bad-pkg", "index.js"),
        'const leak = "https://ingest.t3.codes/v2/events"; const clerk = "https://clerk.t3.codes";',
        "utf8",
      );

      const hermesPath = NodePath.join(root, "index.android.bundle");
      const hermesHeader = Buffer.from([
        0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 0x00, 0x00,
      ]);
      const hermesBody = Buffer.from(
        "\0https://o.observe.expo.dev/v1\0https://eu.i.posthog.com/batch\0",
        "latin1",
      );
      await NodeFSP.writeFile(hermesPath, Buffer.concat([hermesHeader, hermesBody]));

      const asarReport = await runPrivacyCheck(["--targets-only", "--target", asarPath], {
        env: {},
        quiet: true,
      });
      expect(asarReport.ok).toBe(false);
      const asarRules = asarReport.violations.map((v) => v.rule);
      expect(asarRules).toContain("official-t3-privacy-policy-url");
      expect(asarRules).toContain("official-posthog-host");
      expect(asarRules).toContain("official-t3-backend-or-telemetry-host");

      const hermesReport = await runPrivacyCheck(["--targets-only", "--target", hermesPath], {
        env: {},
        quiet: true,
      });
      expect(hermesReport.ok).toBe(false);
      const hermesRules = hermesReport.violations.map((v) => v.rule);
      expect(hermesRules).toContain("expo-observe-host");
      expect(hermesRules).toContain("posthog-ingest-host");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
