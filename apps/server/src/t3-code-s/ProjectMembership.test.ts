// oxlint-disable effecttsgo/node-builtin-import -- Build an on-disk SQLite provider-home fixture with native temporary paths.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import {
  createMembershipReader,
  directoryExists,
  resolveProjectRoot,
} from "./ProjectMembership.ts";

describe("Codex project membership", () => {
  it("keeps the T3 project when the historical cwd is the only evidence of a move", () => {
    expect(resolveProjectRoot({ roots: [], conflict: false }, true)).toEqual({ conflict: true });
    expect(resolveProjectRoot({ roots: [], conflict: false }, false)).toEqual({ conflict: false });
    expect(resolveProjectRoot({ roots: ["/one", "/two"], conflict: false }, true)).toEqual({
      conflict: true,
    });
    expect(resolveProjectRoot({ roots: ["/one"], conflict: true }, false)).toEqual({
      conflict: true,
    });
    expect(resolveProjectRoot({ roots: ["/one"], conflict: false }, true)).toEqual({
      root: "/one",
      conflict: false,
    });
  });

  it("reads current desktop choices from SQLite even when the old JSON still exists", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-code-s-project-"));
    const rollout = NodePath.join(home, "sessions", "2026", "test.jsonl");
    const local = { projectKind: "local", projectId: "p" };
    try {
      await NodeFSP.writeFile(
        NodePath.join(home, ".codex-global-state.json"),
        JSON.stringify({
          "local-projects": { p: { rootPaths: ["/old"] } },
          "thread-project-assignments": { chosen: local, removed: local },
          "projectless-thread-ids": ["chosen"],
        }),
      );
      const db = new NodeSqlite.DatabaseSync(NodePath.join(home, ".codex-global-state.sqlite"));
      try {
        db.exec("CREATE TABLE settings(scope TEXT, key TEXT, value TEXT)");
        const insert = db.prepare("INSERT INTO settings VALUES (?, ?, ?)");
        insert.run("global", "local-projects", JSON.stringify({ p: { rootPaths: ["/chosen"] } }));
        insert.run("global", "thread-project-assignments", JSON.stringify({ chosen: local }));
        insert.run("global", "projectless-thread-ids", JSON.stringify(["projectless"]));
        insert.run("other", "thread-project-assignments", JSON.stringify({ removed: local }));
      } finally {
        db.close();
      }
      const read = createMembershipReader();
      expect(await read(rollout, "chosen")).toEqual({ roots: ["/chosen"], conflict: false });
      expect(await read(rollout, "removed")).toEqual({ roots: [], conflict: false });
      expect(await read(rollout, "projectless")).toEqual({ roots: [], conflict: true });
      const broken = new NodeSqlite.DatabaseSync(NodePath.join(home, ".codex-global-state.sqlite"));
      try {
        broken.prepare("UPDATE settings SET value = 'null' WHERE key = 'local-projects'").run();
      } finally {
        broken.close();
      }
      await expect(createMembershipReader()(rollout, "chosen")).rejects.toThrow("local-projects");
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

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
