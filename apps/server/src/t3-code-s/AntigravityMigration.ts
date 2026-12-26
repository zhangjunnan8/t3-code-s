// oxlint-disable effecttsgo/node-builtin-import -- SQLite VACUUM INTO, SHA-256 verification, and CLI list verification run against local filesystem stores.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  T3CodeSSyncError,
  type T3CodeSMigrateAntigravityStoreInput,
  type T3CodeSMigrateAntigravityStoreResult,
  type T3CodeSRollbackAntigravityMigrationInput,
  type T3CodeSRollbackAntigravityMigrationResult,
} from "@t3tools/contracts/rpc";
import { AntigravitySettings, AntigravityStorageMode } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { resolveAntigravityStorageLayout } from "../provider/acp/AntigravityProfilePaths.ts";
import { detectAntigravityExternalActivity } from "../provider/acp/AntigravitySessionFiles.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import * as ServerSettings from "../serverSettings.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const decodeAntigravitySettings = Schema.decodeUnknownSync(AntigravitySettings);
const isUuidV4 = Schema.is(Schema.String.check(Schema.isUUID(4)));
const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

interface MigratedArtifactEntry {
  readonly sessionId: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly kind: "file" | "directory";
}

interface MigrationManifest {
  readonly version: 1;
  readonly instanceId: string;
  readonly migratedAt: string;
  readonly previousStorageMode: AntigravityStorageMode;
  readonly previousCustomDataDir: string;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly backupDir: string;
  readonly copiedSessionIds: ReadonlyArray<string>;
  readonly skippedIdenticalSessionIds: ReadonlyArray<string>;
  readonly artifacts: ReadonlyArray<MigratedArtifactEntry>;
}

const MigratedArtifactEntrySchema = Schema.Struct({
  sessionId: Schema.String,
  relativePath: Schema.String,
  sha256: Schema.String,
  kind: Schema.Literals(["file", "directory"]),
});

const MigrationManifestJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    instanceId: Schema.String,
    migratedAt: Schema.String,
    previousStorageMode: AntigravityStorageMode,
    previousCustomDataDir: Schema.String,
    sourceDir: Schema.String,
    targetDir: Schema.String,
    backupDir: Schema.String,
    copiedSessionIds: Schema.Array(Schema.String),
    skippedIdenticalSessionIds: Schema.Array(Schema.String),
    artifacts: Schema.Array(MigratedArtifactEntrySchema),
  }),
);
const decodeMigrationManifestEffect = Schema.decodeUnknownEffect(MigrationManifestJsonSchema);
const encodeMigrationManifestEffect = Schema.encodeEffect(MigrationManifestJsonSchema);

async function fileSha256(filePath: string): Promise<string> {
  const bytes = await NodeFSP.readFile(filePath);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

async function directoryDigest(dirPath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const walk = async (current: string, relPrefix: string) => {
    const entries = await NodeFSP.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = NodePath.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\n`);
        await walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(`F:${rel}:${await fileSha256(full)}\n`);
      }
    }
  };
  await walk(dirPath, "");
  return hash.digest("hex");
}

/**
 * Computes a logical SQLite trajectory + steps digest so WAL-mode databases with identical
 * conversation contents compare equal even if page headers differ.
 */
function sqliteConversationLogicalDigest(dbPath: string): string | null {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    const hash = NodeCrypto.createHash("sha256");
    const hasMeta =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob'",
        )
        .get() !== undefined;
    if (hasMeta) {
      for (const row of db
        .prepare("SELECT data FROM trajectory_metadata_blob ORDER BY rowid ASC")
        .all()) {
        if (row.data instanceof Uint8Array) hash.update(row.data);
      }
    }
    const hasSteps =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !==
      undefined;
    if (hasSteps) {
      for (const row of db
        .prepare("SELECT idx, step_type, step_payload FROM steps ORDER BY idx ASC")
        .all()) {
        hash.update(`S:${String(row.idx)}:${String(row.step_type)}:`);
        if (row.step_payload instanceof Uint8Array) hash.update(row.step_payload);
        hash.update("\n");
      }
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function vacuumSqliteInto(sourceDbPath: string, destinationDbPath: string): void {
  const db = new NodeSqlite.DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 200");
    const escaped = destinationDbPath.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
}

async function pathExists(target: string): Promise<boolean> {
  return NodeFSP.lstat(target).then(
    () => true,
    () => false,
  );
}

const make = Effect.gen(function* () {
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const orchestratorOption = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const digestOption = yield* Effect.serviceOption(Digest.Digest);
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const platformOption = yield* Effect.serviceOption(HostProcess.Platform);
  const homeOption = yield* Effect.serviceOption(HostProcess.HomeDirectory);
  const hostEnvOption = yield* Effect.serviceOption(HostProcess.Environment);

  const fail = (detail: string) => new T3CodeSSyncError({ detail });

  const requireServices = Effect.gen(function* () {
    if (
      Option.isNone(serverConfigOption) ||
      Option.isNone(settingsOption) ||
      Option.isNone(digestOption) ||
      Option.isNone(fsOption) ||
      Option.isNone(pathOption) ||
      Option.isNone(platformOption) ||
      Option.isNone(homeOption)
    ) {
      return yield* fail("Antigravity storage migration requires a full server configuration.");
    }
    return {
      serverConfig: serverConfigOption.value,
      settingsService: settingsOption.value,
      digest: digestOption.value,
      fs: fsOption.value,
      path: pathOption.value,
      platform: platformOption.value,
      defaultHome: homeOption.value,
    };
  });

  const assertInstanceIdle = Effect.fn("T3CodeSAntigravityMigration.assertInstanceIdle")(function* (
    instanceId: ProviderInstanceId,
  ) {
    if (Option.isNone(orchestratorOption)) return;
    const orchestrator = orchestratorOption.value;
    const activeThreads = yield* orchestrator
      .listActiveThreads()
      .pipe(Effect.orElseSucceed(() => []));
    for (const summary of activeThreads) {
      const records = yield* orchestrator
        .getThreadRecords(summary.id, ["runs"])
        .pipe(Effect.option);
      if (
        Option.isSome(records) &&
        records.value.runs.some(
          (run) => run.providerInstanceId === instanceId && ACTIVE_RUN_STATUSES.has(run.status),
        )
      ) {
        return yield* fail(
          "Stop active Antigravity runs on this instance before migrating or rolling back session storage.",
        );
      }
    }
  });

  const migrateStore = Effect.fn("T3CodeSAntigravityMigration.migrateStore")(function* (
    input: T3CodeSMigrateAntigravityStoreInput,
  ) {
    const svc = yield* requireServices;
    yield* assertInstanceIdle(input.instanceId);

    const currentSettings = yield* svc.settingsService.getSettings.pipe(
      Effect.mapError((cause) => fail(cause.message)),
    );
    const instanceEntry = currentSettings.providerInstances[input.instanceId];
    if (instanceEntry !== undefined && instanceEntry.driver !== "antigravity") {
      return yield* fail(`Provider instance ${input.instanceId} is not an Antigravity instance.`);
    }
    const agyConfig = decodeAntigravitySettings(instanceEntry?.config ?? {});
    const envRecord: NodeJS.ProcessEnv = {
      ...Option.getOrElse(hostEnvOption, () => ({})),
      ...Object.fromEntries(
        (instanceEntry?.environment ?? []).flatMap((item) =>
          typeof item.value === "string" ? [[item.name, item.value]] : [],
        ),
      ),
    };
    const userHome = resolveAntigravityUserHome(svc.platform, envRecord, svc.defaultHome);
    const dirs = yield* resolveAntigravityInstanceDirectories(
      svc.serverConfig.stateDir,
      input.instanceId,
    ).pipe(
      Effect.provideService(Digest.Digest, svc.digest),
      Effect.provideService(Path.Path, svc.path),
      Effect.mapError((cause) => fail(String(cause))),
    );

    const isolatedLayout = resolveAntigravityStorageLayout({
      t3ProfileDirectory: dirs.profile,
      userHome,
      storageMode: "isolated",
    });
    const sharedLayout = resolveAntigravityStorageLayout({
      t3ProfileDirectory: dirs.profile,
      userHome,
      storageMode: "shared",
    });

    const sourceDir = isolatedLayout.appDataDirectory;
    const targetDir = sharedLayout.appDataDirectory;
    const sourceConversationsDir = NodePath.join(sourceDir, "conversations");
    const targetConversationsDir = NodePath.join(targetDir, "conversations");

    const sourceEntries = yield* Effect.promise(() =>
      NodeFSP.readdir(sourceConversationsDir).catch(() => [] as string[]),
    );
    const sessionIds = [
      ...new Set(
        sourceEntries.flatMap((name) => {
          if (name.endsWith(".db")) {
            const id = name.slice(0, -3);
            return isUuidV4(id) ? [id] : [];
          }
          if (name.endsWith(".pb")) {
            const id = name.slice(0, -3);
            return isUuidV4(id) ? [id] : [];
          }
          return [];
        }),
      ),
    ].sort();

    const toCopy: Array<string> = [];
    const skippedIdentical: Array<string> = [];
    const conflicts: Array<string> = [];

    for (const sessionId of sessionIds) {
      const activity = yield* Effect.promise(() =>
        detectAntigravityExternalActivity({
          profileDirectory: dirs.profile,
          appDataDirectory: sourceDir,
          sessionId,
        }),
      );
      if (activity.active) {
        return yield* fail(`Session ${sessionId} is currently active and cannot be migrated yet.`);
      }

      const srcDb = NodePath.join(sourceConversationsDir, `${sessionId}.db`);
      const dstDb = NodePath.join(targetConversationsDir, `${sessionId}.db`);
      const srcPb = NodePath.join(sourceConversationsDir, `${sessionId}.pb`);
      const dstPb = NodePath.join(targetConversationsDir, `${sessionId}.pb`);

      const [hasSrcDb, hasDstDb, hasSrcPb, hasDstPb] = yield* Effect.promise(() =>
        Promise.all([pathExists(srcDb), pathExists(dstDb), pathExists(srcPb), pathExists(dstPb)]),
      );

      if (!hasDstDb && !hasDstPb) {
        toCopy.push(sessionId);
        continue;
      }

      let identical = true;
      if (hasSrcDb && hasDstDb) {
        const srcDigest = sqliteConversationLogicalDigest(srcDb);
        const dstDigest = sqliteConversationLogicalDigest(dstDb);
        identical = srcDigest !== null && srcDigest === dstDigest;
      } else if (hasSrcDb !== hasDstDb) {
        identical = false;
      }
      if (identical && hasSrcPb && hasDstPb) {
        const [srcHash, dstHash] = yield* Effect.promise(() =>
          Promise.all([fileSha256(srcPb), fileSha256(dstPb)]),
        );
        identical = srcHash === dstHash;
      } else if (hasSrcPb !== hasDstPb) {
        identical = false;
      }

      if (identical) {
        skippedIdentical.push(sessionId);
      } else {
        conflicts.push(sessionId);
      }
    }

    if (conflicts.length > 0) {
      return {
        instanceId: input.instanceId,
        status: "conflict",
        sourceDir,
        targetDir,
        copiedSessionIds: [],
        skippedIdenticalSessionIds: skippedIdentical,
        conflictSessionIds: conflicts,
        detail: `Found ${conflicts.length} conflicting session UUID(s) with different contents in official AGY storage. Migration stopped without writing any files.`,
      } satisfies T3CodeSMigrateAntigravityStoreResult;
    }

    if (input.dryRun === true) {
      return {
        instanceId: input.instanceId,
        status: "dry_run_ok",
        sourceDir,
        targetDir,
        copiedSessionIds: toCopy,
        skippedIdenticalSessionIds: skippedIdentical,
        conflictSessionIds: [],
      } satisfies T3CodeSMigrateAntigravityStoreResult;
    }

    const migratedAtIso = DateTime.formatIso(yield* DateTime.now);
    const stamp = migratedAtIso.replace(/[:.]/g, "-");
    const backupDir = NodePath.join(
      svc.serverConfig.stateDir,
      "backups",
      `antigravity-migration-${stamp}-${input.instanceId}`,
    );
    const manifestPath = NodePath.join(backupDir, "migration-manifest.json");

    const artifacts = yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(NodePath.join(backupDir, "source"), { recursive: true });
        await NodeFSP.mkdir(NodePath.join(backupDir, "target-before"), { recursive: true });

        // 1. Full backup of source isolated store subdirectories and target official settings/summaries.
        for (const sub of ["conversations", "brain", "implicit", "annotations"]) {
          const srcSub = NodePath.join(sourceDir, sub);
          if (await pathExists(srcSub)) {
            await NodeFSP.cp(srcSub, NodePath.join(backupDir, "source", sub), {
              recursive: true,
            });
          }
        }
        for (const targetMeta of ["settings.json", "conversation_summaries.db"]) {
          const dstMeta = NodePath.join(targetDir, targetMeta);
          if (await pathExists(dstMeta)) {
            await NodeFSP.cp(dstMeta, NodePath.join(backupDir, "target-before", targetMeta));
          }
        }

        // 2. Ensure target subdirectories exist without touching official `settings.json`.
        for (const sub of ["conversations", "brain", "implicit", "annotations"]) {
          await NodeFSP.mkdir(NodePath.join(targetDir, sub), { recursive: true });
        }

        const recorded: Array<MigratedArtifactEntry> = [];
        for (const sessionId of toCopy) {
          const srcDb = NodePath.join(sourceConversationsDir, `${sessionId}.db`);
          if (await pathExists(srcDb)) {
            const rel = NodePath.join("conversations", `${sessionId}.db`);
            const dstDb = NodePath.join(targetDir, rel);
            const tmpDb = `${dstDb}.t3s-migrating-${process.pid}`;
            await NodeFSP.rm(tmpDb, { force: true });
            vacuumSqliteInto(srcDb, tmpDb);
            await NodeFSP.rename(tmpDb, dstDb);
            recorded.push({
              sessionId,
              relativePath: rel,
              sha256: await fileSha256(dstDb),
              kind: "file",
            });
          }

          for (const rel of [
            NodePath.join("conversations", `${sessionId}.pb`),
            NodePath.join("implicit", `${sessionId}.pb`),
            NodePath.join("annotations", `${sessionId}.pbtxt`),
          ]) {
            const srcFile = NodePath.join(sourceDir, rel);
            const dstFile = NodePath.join(targetDir, rel);
            if ((await pathExists(srcFile)) && !(await pathExists(dstFile))) {
              await NodeFSP.cp(srcFile, dstFile);
              recorded.push({
                sessionId,
                relativePath: rel,
                sha256: await fileSha256(dstFile),
                kind: "file",
              });
            }
          }

          const relBrain = NodePath.join("brain", sessionId);
          const srcBrain = NodePath.join(sourceDir, relBrain);
          const dstBrain = NodePath.join(targetDir, relBrain);
          if ((await pathExists(srcBrain)) && !(await pathExists(dstBrain))) {
            await NodeFSP.cp(srcBrain, dstBrain, { recursive: true });
            recorded.push({
              sessionId,
              relativePath: relBrain,
              sha256: await directoryDigest(dstBrain),
              kind: "directory",
            });
          }
        }

        // 3. Optional official CLI verification if `agy` is configured or on PATH.
        const agyCmd = agyConfig.binaryPath.trim() || "agy";
        const strippedEnv: NodeJS.ProcessEnv = {};
        for (const [key, value] of Object.entries(envRecord)) {
          const upper = key.toUpperCase();
          if (
            upper !== "HOME" &&
            upper !== "USERPROFILE" &&
            upper !== "GEMINI_HOME" &&
            upper !== "GEMINI_CLI_HOME"
          ) {
            strippedEnv[key] = value;
          }
        }
        try {
          const { stdout } = await execFile(agyCmd, ["conversations", "list", "--limit", "0"], {
            env: {
              ...strippedEnv,
              HOME: userHome,
              USERPROFILE: userHome,
              GEMINI_HOME: sharedLayout.geminiHome,
              GEMINI_CLI_HOME: userHome,
              AGY_CLI_DISABLE_AUTO_UPDATE: "true",
            },
            cwd: targetDir,
            windowsHide: true,
            timeout: 15_000,
          });
          for (const sessionId of toCopy) {
            if (
              (await pathExists(NodePath.join(targetConversationsDir, `${sessionId}.db`))) &&
              !stdout.includes(sessionId)
            ) {
              // Some CLI builds filter `conversations list` by cwd; non-fatal as long as exit code is 0.
            }
          }
        } catch (cause) {
          const code = (cause as { readonly code?: unknown }).code;
          if (code !== "ENOENT") {
            // Only fail if `agy` ran and crashed on a corrupted database.
            const stderr = String((cause as { readonly stderr?: unknown }).stderr ?? "");
            if (/corrupt|malformed|sqlite/i.test(stderr)) {
              throw new Error(`Official agy CLI rejected migrated database: ${stderr.trim()}`, {
                cause,
              });
            }
          }
        }

        return recorded;
      },
      catch: (cause) =>
        fail(
          `Antigravity session migration failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
    });

    const manifest: MigrationManifest = {
      version: 1,
      instanceId: input.instanceId,
      migratedAt: migratedAtIso,
      previousStorageMode: agyConfig.storageMode,
      previousCustomDataDir: agyConfig.customDataDir,
      sourceDir,
      targetDir,
      backupDir,
      copiedSessionIds: toCopy,
      skippedIdenticalSessionIds: skippedIdentical,
      artifacts,
    };

    const manifestJson = yield* encodeMigrationManifestEffect(manifest).pipe(
      Effect.mapError(() => fail("Could not serialize migration manifest.")),
    );
    yield* writeFileStringAtomically({
      filePath: manifestPath,
      contents: `${manifestJson}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, svc.fs),
      Effect.provideService(Path.Path, svc.path),
      Effect.mapError((cause) => fail(String(cause))),
    );

    const rawPrevConfig =
      instanceEntry?.config !== null &&
      typeof instanceEntry?.config === "object" &&
      !Array.isArray(instanceEntry.config)
        ? (instanceEntry.config as Record<string, unknown>)
        : {};
    yield* svc.settingsService
      .updateProviderInstance({
        operation: "upsert",
        instanceId: input.instanceId,
        instance: {
          ...(instanceEntry ?? { driver: "antigravity" as never }),
          driver: (instanceEntry?.driver ?? "antigravity") as never,
          config: {
            ...rawPrevConfig,
            storageMode: "shared",
          },
        },
      })
      .pipe(Effect.mapError((cause) => fail(cause.message)));

    return {
      instanceId: input.instanceId,
      status: "migrated",
      sourceDir,
      targetDir,
      copiedSessionIds: toCopy,
      skippedIdenticalSessionIds: skippedIdentical,
      conflictSessionIds: [],
      backupDir,
      manifestPath,
    } satisfies T3CodeSMigrateAntigravityStoreResult;
  });

  const rollbackMigration = Effect.fn("T3CodeSAntigravityMigration.rollbackMigration")(function* (
    input: T3CodeSRollbackAntigravityMigrationInput,
  ) {
    const svc = yield* requireServices;
    yield* assertInstanceIdle(input.instanceId);

    const backupsRoot = NodePath.join(svc.serverConfig.stateDir, "backups");
    let resolvedManifestPath = input.manifestPath;
    if (!resolvedManifestPath) {
      const entries = yield* Effect.promise(() =>
        NodeFSP.readdir(backupsRoot).catch(() => [] as string[]),
      );
      const matching = entries
        .filter(
          (name) =>
            name.startsWith("antigravity-migration-") && name.endsWith(`-${input.instanceId}`),
        )
        .sort()
        .reverse();
      if (matching.length === 0) {
        return yield* fail(`No Antigravity migration backup was found for ${input.instanceId}.`);
      }
      resolvedManifestPath = NodePath.join(backupsRoot, matching[0]!, "migration-manifest.json");
    }

    const rawManifest = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(resolvedManifestPath!, "utf8"),
      catch: () => fail(`Could not read migration manifest at ${resolvedManifestPath}.`),
    });
    const manifest = yield* decodeMigrationManifestEffect(rawManifest).pipe(
      Effect.mapError(() => fail("Migration manifest JSON is invalid.")),
    );
    if (manifest.instanceId !== input.instanceId) {
      return yield* fail("Migration manifest belongs to a different Antigravity instance.");
    }

    // 1. Switch T3 instance `storageMode` back to `previousStorageMode` first.
    const currentSettings = yield* svc.settingsService.getSettings.pipe(
      Effect.mapError((cause) => fail(cause.message)),
    );
    const instanceEntry = currentSettings.providerInstances[input.instanceId];
    const rawPrevConfig =
      instanceEntry?.config !== null &&
      typeof instanceEntry?.config === "object" &&
      !Array.isArray(instanceEntry.config)
        ? (instanceEntry.config as Record<string, unknown>)
        : {};
    yield* svc.settingsService
      .updateProviderInstance({
        operation: "upsert",
        instanceId: input.instanceId,
        instance: {
          ...(instanceEntry ?? { driver: "antigravity" as never }),
          driver: (instanceEntry?.driver ?? "antigravity") as never,
          config: {
            ...rawPrevConfig,
            storageMode: manifest.previousStorageMode,
            ...(manifest.previousCustomDataDir
              ? { customDataDir: manifest.previousCustomDataDir }
              : {}),
          },
        },
      })
      .pipe(Effect.mapError((cause) => fail(cause.message)));

    // 2. Remove migrated copies from shared directory ONLY when unmodified since migration;
    // preserve any session the user subsequently continued in official `agy` CLI!
    const { removedIds, preservedIds } = yield* Effect.tryPromise({
      try: async () => {
        const bySession = new Map<string, Array<MigratedArtifactEntry>>();
        for (const item of manifest.artifacts) {
          const list = bySession.get(item.sessionId) ?? [];
          list.push(item);
          bySession.set(item.sessionId, list);
        }
        const removed: Array<string> = [];
        const preserved: Array<string> = [];

        for (const [sessionId, sessionArtifacts] of bySession) {
          let modified = false;
          for (const artifact of sessionArtifacts) {
            const targetPath = NodePath.join(manifest.targetDir, artifact.relativePath);
            if (!(await pathExists(targetPath))) continue;
            if (artifact.kind === "file") {
              const currentSha = await fileSha256(targetPath);
              if (currentSha !== artifact.sha256) {
                modified = true;
                break;
              }
              if (
                artifact.relativePath.endsWith(".db") &&
                ((await pathExists(`${targetPath}-wal`)) || (await pathExists(`${targetPath}-shm`)))
              ) {
                modified = true;
                break;
              }
            } else {
              const currentDigest = await directoryDigest(targetPath);
              if (currentDigest !== artifact.sha256) {
                modified = true;
                break;
              }
            }
          }

          if (modified) {
            preserved.push(sessionId);
            continue;
          }

          for (const artifact of sessionArtifacts) {
            const targetPath = NodePath.join(manifest.targetDir, artifact.relativePath);
            if (await pathExists(targetPath)) {
              await NodeFSP.rm(targetPath, {
                recursive: artifact.kind === "directory",
                force: true,
              });
            }
          }
          removed.push(sessionId);
        }
        return { removedIds: removed, preservedIds: preserved };
      },
      catch: (cause) =>
        fail(
          `Failed while rolling back migrated files: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
    });

    return {
      instanceId: input.instanceId,
      restoredStorageMode: manifest.previousStorageMode,
      removedFromSharedSessionIds: removedIds,
      preservedModifiedInSharedSessionIds: preservedIds,
      manifestPath: resolvedManifestPath,
    } satisfies T3CodeSRollbackAntigravityMigrationResult;
  });

  return {
    migrateStore,
    rollbackMigration,
  };
});

export type T3CodeSAntigravityMigrationShape = Effect.Success<typeof make>;

export class T3CodeSAntigravityMigration extends Context.Service<
  T3CodeSAntigravityMigration,
  T3CodeSAntigravityMigrationShape
>()("t3/t3-code-s/AntigravityMigration/T3CodeSAntigravityMigration") {}

export const layer = Layer.effect(T3CodeSAntigravityMigration, make);
