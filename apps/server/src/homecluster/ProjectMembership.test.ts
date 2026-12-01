// @effect-diagnostics nodeBuiltinImport:off -- Build an on-disk SQLite provider-home fixture with native temporary paths.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import { createMembershipReader, directoryExists } from "./ProjectMembership.ts";

describe("Codex project membership", () => {
  it("uses the rollout owner's catalog and reports conflicting or ambiguous roots", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hc-project-test-"));
    const project = NodePath.join(home, "workspace");
    const other = NodePath.join(home, "other");
    try {
      await NodeFSP.mkdir(project);
      const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "state_5.sqlite"));
      try {
        db.exec(
          "CREATE TABLE threads(id TEXT, project_id TEXT); CREATE TABLE project_roots(project_id TEXT, path TEXT, position INTEGER)",
        );
        db.prepare("INSERT INTO project_roots VALUES (?, ?, 0)").run("a", project);
        for (const id of ["native", "agrees", "conflicts", "multi"])
          db.prepare("INSERT INTO threads VALUES (?, 'a')").run(id);
      } finally {
        db.close();
      }
      await NodeFSP.writeFile(
        NodePath.join(home, ".codex-global-state.json"),
        JSON.stringify({
          "local-projects": {
            a: { rootPaths: [project] },
            b: { rootPaths: [other] },
            c: { rootPaths: [project, other] },
          },
          "thread-project-assignments": {
            agrees: { projectId: "a", projectKind: "local" },
            conflicts: { projectId: "b", projectKind: "local" },
            multi: { projectId: "c", projectKind: "local" },
          },
        }),
      );
      const read = createMembershipReader();
      const rollout = NodePath.join(home, "sessions", "2026", "test.jsonl");
      expect(await read(rollout, "native")).toEqual({ roots: [project], conflict: false });
      expect(await read(rollout, "agrees")).toEqual({ roots: [project], conflict: false });
      expect((await read(rollout, "conflicts")).conflict).toBe(true);
      expect((await read(rollout, "multi")).conflict).toBe(true);
      expect((await read(null, "native")).conflict).toBe(true);
      expect(await directoryExists(project)).toBe(true);
      expect(await directoryExists(other)).toBe(false);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });
});
