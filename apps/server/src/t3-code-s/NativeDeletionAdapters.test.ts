// oxlint-disable effecttsgo/node-builtin-import -- Builds isolated temporary Claude and Antigravity homes on disk to test native CLI deletion safety.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { prepareAntigravityDeletion } from "../provider/acp/AntigravityNativeDeletion.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

describe("Native CLI deletion workers (Claude & Antigravity)", () => {
  it("deletes only the bound Claude transcript in an isolated CLAUDE_CONFIG_DIR and rejects duplicates", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3s-claude-del-"));
    const claudeConfigDir = NodePath.join(root, "claude-config");
    const projectA = NodePath.join(claudeConfigDir, "projects", "proj-a");
    const projectB = NodePath.join(claudeConfigDir, "projects", "proj-b");
    const targetId = "11111111-2222-4333-8444-555555555555";
    const bystanderId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const workerEntry = NodePath.resolve(import.meta.dirname, "../claude-history-worker.ts");

    const runWorker = (sessionId: string) =>
      execFile(
        process.execPath,
        ["--experimental-strip-types", workerEntry, "deleteSession", sessionId, "{}"],
        {
          env: {
            ...process.env,
            CLAUDE_CONFIG_DIR: claudeConfigDir,
            HOME: root,
            USERPROFILE: root,
          },
          windowsHide: true,
        },
      );

    try {
      await NodeFSP.mkdir(projectA, { recursive: true });
      await NodeFSP.mkdir(projectB, { recursive: true });
      const targetFile = NodePath.join(projectA, `${targetId}.jsonl`);
      const bystanderFile = NodePath.join(projectA, `${bystanderId}.jsonl`);
      const transcriptLine = JSON.stringify({
        type: "user",
        uuid: "00000000-0000-4000-8000-000000000001",
        sessionId: targetId,
        message: { role: "user", content: "hello" },
      });
      await NodeFSP.writeFile(targetFile, `${transcriptLine}\n`, "utf8");
      await NodeFSP.writeFile(bystanderFile, `${transcriptLine}\n`, "utf8");

      // Duplicate across two project dirs must be rejected without deleting bystander or duplicate.
      const dupFile = NodePath.join(projectB, `${targetId}.jsonl`);
      await NodeFSP.writeFile(dupFile, `${transcriptLine}\n`, "utf8");
      await expect(runWorker(targetId)).rejects.toThrow();
      await expect(NodeFSP.stat(targetFile)).resolves.toBeDefined();
      await expect(NodeFSP.stat(dupFile)).resolves.toBeDefined();

      await NodeFSP.unlink(dupFile);
      await runWorker(targetId);
      // Idempotent second call when already deleted.
      await runWorker(targetId);

      await expect(NodeFSP.stat(targetFile)).rejects.toThrow();
      await expect(NodeFSP.stat(bystanderFile)).resolves.toBeDefined();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it.effect(
    "isolates Antigravity deletion via temporary HOME junction, refuses multi-match dry-run, and cleans brain/implicit artifacts",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const execPath = yield* HostProcess.ExecutablePath;
        const hostEnv = yield* HostProcess.Environment;
        yield* Effect.promise(async () => {
          const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3s-agy-del-"));
          const profileDir = NodePath.join(root, "profile");
          const store = NodePath.join(profileDir, "antigravity-acp");
          const fakeDefaultHome = NodePath.join(root, "real-user-home");
          const fakeDefaultStore = NodePath.join(
            fakeDefaultHome,
            ".gemini",
            "antigravity-cli",
            "conversations",
          );
          const targetId = "22222222-3333-4444-8555-666666666666";
          const bystanderId = "99999999-8888-4777-8666-555555555555";
          // With executable = node.exe and cwd = root, `execFile(node, ["conversations", "clean", ...])` runs `root/conversations`.
          const fakeCliScript = NodePath.join(root, "conversations");

          try {
            await NodeFSP.mkdir(NodePath.join(store, "conversations"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(store, "brain", targetId), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(store, "brain", bystanderId), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(store, "implicit"), { recursive: true });
            await NodeFSP.mkdir(fakeDefaultStore, { recursive: true });

            const userHomeSentinel = NodePath.join(fakeDefaultStore, `${targetId}.pb`);
            await NodeFSP.writeFile(userHomeSentinel, "must-never-be-touched", "utf8");

            await NodeFSP.writeFile(
              NodePath.join(store, "conversations", `${targetId}.pb`),
              "pb",
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(store, "conversations", `${targetId}.db`),
              "db",
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(store, "conversations", `${bystanderId}.pb`),
              "bystander",
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(store, "brain", targetId, "note.md"),
              "artifact",
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(store, "brain", bystanderId, "note.md"),
              "bystander-artifact",
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(store, "implicit", `${targetId}.pb`),
              "imp",
              "utf8",
            );

            await NodeFSP.writeFile(
              fakeCliScript,
              [
                'const fs = require("node:fs");',
                'const path = require("node:path");',
                "const [sub2, flag, id] = process.argv.slice(2);",
                'if (sub2 !== "clean") process.exit(2);',
                'const home = process.env.HOME || process.env.USERPROFILE || "";',
                'const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");',
                'if (process.env.FAKE_AGY_MULTI_MATCH === "1") {',
                "  process.stdout.write(`Matched 2 conversation(s) to delete:\\n  ${id}\\n  other-id\\n`);",
                "  process.exit(0);",
                "}",
                "const pb = path.join(convDir, `${id}.pb`);",
                "const db = path.join(convDir, `${id}.db`);",
                "if (!fs.existsSync(pb) && !fs.existsSync(db)) {",
                '  process.stderr.write(`Error: conversation "${id}" not found\\n`);',
                "  process.exit(1);",
                "}",
                'if (flag === "--dry-run") {',
                "  process.stdout.write(`Matched 1 conversation(s) to delete:\\n  ${id}  title\\n`);",
                "  process.exit(0);",
                "}",
                'if (flag === "--yes") {',
                "  for (const ext of ['.pb', '.db', '.db-wal', '.db-shm']) {",
                "    const f = path.join(convDir, `${id}${ext}`);",
                "    if (fs.existsSync(f)) fs.unlinkSync(f);",
                "  }",
                "  process.stdout.write('Deleted 1 conversation(s).\\n');",
                "  process.exit(0);",
                "}",
                "process.exit(2);",
              ].join("\n"),
              "utf8",
            );

            // Multi-match dry-run must refuse before touching anything.
            await expect(
              prepareAntigravityDeletion({
                executable: execPath,
                platform,
                profile: profileDir,
                environment: {
                  ...hostEnv,
                  HOME: fakeDefaultHome,
                  USERPROFILE: fakeDefaultHome,
                  FAKE_AGY_MULTI_MATCH: "1",
                },
                id: targetId,
                cwd: root,
              }),
            ).rejects.toThrow("其他会话");

            const remove = await prepareAntigravityDeletion({
              executable: execPath,
              platform,
              profile: profileDir,
              environment: {
                ...hostEnv,
                HOME: fakeDefaultHome,
                USERPROFILE: fakeDefaultHome,
              },
              id: targetId,
              cwd: root,
            });
            // Prepare must not delete yet.
            await expect(
              NodeFSP.stat(NodePath.join(store, "conversations", `${targetId}.pb`)),
            ).resolves.toBeDefined();

            await remove();
            // Idempotent second call when already deleted.
            const removeAgain = await prepareAntigravityDeletion({
              executable: execPath,
              platform,
              profile: profileDir,
              environment: {
                ...hostEnv,
                HOME: fakeDefaultHome,
                USERPROFILE: fakeDefaultHome,
              },
              id: targetId,
              cwd: root,
            });
            await removeAgain();

            await expect(
              NodeFSP.stat(NodePath.join(store, "conversations", `${targetId}.pb`)),
            ).rejects.toThrow();
            await expect(NodeFSP.stat(NodePath.join(store, "brain", targetId))).rejects.toThrow();
            await expect(
              NodeFSP.stat(NodePath.join(store, "implicit", `${targetId}.pb`)),
            ).rejects.toThrow();

            // Bystander in the ACP store and sentinel in real user HOME are completely untouched.
            await expect(
              NodeFSP.stat(NodePath.join(store, "conversations", `${bystanderId}.pb`)),
            ).resolves.toBeDefined();
            await expect(
              NodeFSP.stat(NodePath.join(store, "brain", bystanderId, "note.md")),
            ).resolves.toBeDefined();
            await expect(NodeFSP.stat(userHomeSentinel)).resolves.toBeDefined();
          } finally {
            await NodeFSP.rm(root, { recursive: true, force: true });
          }
        });
      }),
  );
});
