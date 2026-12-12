import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

function parseArgs(argv) {
  let sourceDb = null;
  let backupOut = null;
  let appExe = null;
  let cliEntry = null;
  let reportPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--source-db") {
      sourceDb = NodePath.resolve(argv[++i]);
    } else if (arg === "--backup-out") {
      backupOut = NodePath.resolve(argv[++i]);
    } else if (arg === "--app-exe") {
      appExe = NodePath.resolve(argv[++i]);
    } else if (arg === "--cli-entry") {
      cliEntry = NodePath.resolve(argv[++i]);
    } else if (arg === "--report") {
      reportPath = NodePath.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  NodeAssert.ok(sourceDb, "--source-db <statev2.sqlite> is required");
  return { sourceDb, backupOut, appExe, cliEntry, reportPath };
}

function inspectDatabase(dbPath) {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    );
    const scalar = (sql) => Number(db.prepare(sql).get()?.c ?? 0);
    const maxMigration = tables.has("effect_sql_migrations")
      ? Number(db.prepare("SELECT MAX(migration_id) AS m FROM effect_sql_migrations").get()?.m ?? 0)
      : null;
    return {
      bytes: NodeFS.statSync(dbPath).size,
      maxMigrationId: maxMigration,
      projects: tables.has("projection_projects")
        ? scalar("SELECT COUNT(*) AS c FROM projection_projects WHERE deleted_at IS NULL")
        : null,
      v1Threads: tables.has("projection_threads")
        ? scalar("SELECT COUNT(*) AS c FROM projection_threads WHERE deleted_at IS NULL")
        : null,
      v2Threads: tables.has("orchestration_v2_projection_threads")
        ? scalar(
            "SELECT COUNT(*) AS c FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL",
          )
        : null,
      messages: tables.has("projection_thread_messages")
        ? scalar("SELECT COUNT(*) AS c FROM projection_thread_messages")
        : null,
    };
  } finally {
    db.close();
  }
}

function vacuumCopy(sourceDb, targetDb) {
  const db = new NodeSqlite.DatabaseSync(sourceDb, { readOnly: true });
  try {
    const escaped = targetDb.replaceAll("\\", "/").replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
}

async function getFreePort() {
  const srv = NodeNet.createServer();
  srv.listen(0, "127.0.0.1");
  await NodeEvents.once(srv, "listening");
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { sourceDb, backupOut, appExe, cliEntry, reportPath } = parseArgs(process.argv.slice(2));
NodeAssert.ok(NodeFS.existsSync(sourceDb), `Database does not exist: ${sourceDb}`);

const tempRoot = await NodeFSP.realpath(NodeOS.tmpdir());
const workDir = await NodeFSP.mkdtemp(NodePath.join(tempRoot, "t3s-db-migration-qa-"));
try {
  const snapshotPath = backupOut ?? NodePath.join(workDir, "snapshot.sqlite");
  await NodeFSP.mkdir(NodePath.dirname(snapshotPath), { recursive: true });
  if (!NodeFS.existsSync(snapshotPath)) {
    vacuumCopy(sourceDb, snapshotPath);
  }
  const before = inspectDatabase(snapshotPath);
  let after = null;

  if (appExe && cliEntry) {
    const isolatedHome = NodePath.join(workDir, "t3-home");
    const userdataDir = NodePath.join(isolatedHome, "userdata");
    await NodeFSP.mkdir(userdataDir, { recursive: true });
    const migratedDbPath = NodePath.join(userdataDir, "statev2.sqlite");
    await NodeFSP.copyFile(snapshotPath, migratedDbPath);

    const port = await getFreePort();
    const child = NodeChildProcess.spawn(
      appExe,
      [
        cliEntry,
        "--mode",
        "desktop",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--no-browser",
      ],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          T3CODE_HOME: isolatedHome,
          DO_NOT_TRACK: "1",
        },
        stdio: "ignore",
        windowsHide: true,
      },
    );
    try {
      let healthy = false;
      for (let i = 0; i < 60; i += 1) {
        const ok = await fetch(`http://127.0.0.1:${port}/health`)
          .then((r) => r.ok)
          .catch(() => false);
        if (ok) {
          healthy = true;
          break;
        }
        await delay(500);
      }
      NodeAssert.ok(healthy, "Isolated server did not become healthy during DB migration check");
    } finally {
      child.kill();
      await Promise.race([NodeEvents.once(child, "exit"), delay(5000)]);
    }

    after = inspectDatabase(migratedDbPath);
    NodeAssert.equal(after.projects, before.projects, "Project count changed after migration");
    NodeAssert.equal(after.messages, before.messages, "Message count changed after migration");
  }

  const report = {
    verifiedAt: new Date().toISOString(),
    backupPersistedAt: backupOut ?? null,
    before,
    after,
  };
  if (reportPath) {
    await NodeFSP.mkdir(NodePath.dirname(reportPath), { recursive: true });
    await NodeFSP.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  await NodeFSP.rm(workDir, { recursive: true, force: true });
}
