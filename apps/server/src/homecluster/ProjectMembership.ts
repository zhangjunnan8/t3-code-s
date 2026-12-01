// @effect-diagnostics nodeBuiltinImport:off -- This read-only adapter reads Codex desktop metadata beside its native SQLite catalog.
// Read only the provider home that supplied this rollout, including when a host has several Codex instances.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";

export type Membership = { roots: readonly string[]; conflict: boolean };
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function localPath(value: string) {
  return value.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
}
export const comparablePath = (value: string) =>
  normalizeProjectPathForComparison(localPath(value));

function rolloutHome(file: string | null) {
  if (!file || !NodePath.isAbsolute(file) || /^[\\/]{2}/.test(localPath(file))) return null;
  let dir = NodePath.dirname(file);
  while (dir !== NodePath.dirname(dir)) {
    if (["sessions", "archived_sessions"].includes(NodePath.basename(dir)))
      return NodePath.dirname(dir);
    dir = NodePath.dirname(dir);
  }
  return null;
}

async function readCatalog(home: string) {
  let ui: Record<string, unknown> = {};
  try {
    ui = record(
      JSON.parse(await NodeFSP.readFile(NodePath.join(home, ".codex-global-state.json"), "utf8")),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const native = new Map<string, string[]>();
  const dbFile = NodePath.join(home, "state_5.sqlite");
  if (
    await NodeFSP.stat(dbFile).then(
      () => true,
      (e) => {
        if (e.code === "ENOENT") return false;
        throw e;
      },
    )
  ) {
    const db = new NodeSqlite.DatabaseSync(dbFile, { readOnly: true });
    try {
      if (db.prepare("SELECT name FROM sqlite_master WHERE name = 'project_roots'").get()) {
        const rows = db
          .prepare(
            "SELECT t.id, r.path FROM threads t JOIN project_roots r ON t.project_id = r.project_id ORDER BY r.position",
          )
          .all();
        for (const row of rows)
          if (typeof row.id === "string" && typeof row.path === "string") {
            const roots = native.get(row.id) ?? [];
            roots.push(row.path);
            native.set(row.id, roots);
          }
      }
    } finally {
      db.close();
    }
  }
  return (id: string): Membership => {
    const assignment = record(record(ui["thread-project-assignments"])[id]);
    const project = record(record(ui["local-projects"])[String(assignment.projectId)]);
    const roots = Array.isArray(project.rootPaths)
      ? project.rootPaths.filter((x): x is string => typeof x === "string")
      : [];
    const fromDb = native.get(id) ?? [];
    const explicit = Object.keys(assignment).length > 0;
    return {
      roots: explicit ? roots : fromDb,
      conflict:
        (Array.isArray(ui["projectless-thread-ids"]) &&
          ui["projectless-thread-ids"].includes(id)) ||
        (explicit &&
          (assignment.projectKind !== "local" ||
            roots.length !== 1 ||
            fromDb.some((r) => comparablePath(r) !== comparablePath(roots[0]!)))),
    };
  };
}

export function createMembershipReader() {
  const catalogs = new Map<string, ReturnType<typeof readCatalog>>();
  return async (file: string | null, id: string): Promise<Membership> => {
    const home = rolloutHome(file);
    if (!home) return { roots: [], conflict: true };
    let catalog = catalogs.get(home);
    if (!catalog) {
      catalog = readCatalog(home);
      catalogs.set(home, catalog);
    }
    return (await catalog)(id);
  };
}

export async function directoryExists(directory: string): Promise<boolean> {
  if (!NodePath.isAbsolute(directory) || /^[\\/]{2}/.test(localPath(directory))) return false;
  return NodeFSP.stat(directory).then(
    (s) => s.isDirectory(),
    () => false,
  );
}
