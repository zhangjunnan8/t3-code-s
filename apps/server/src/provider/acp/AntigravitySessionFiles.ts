// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and child_process inspect native Antigravity session databases and server status read-only.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import type { AcpRegistrySession } from "@t3tools/contracts/acpRegistry";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { protoFields } from "./AntigravityConfig.ts";
import { antigravityManagedPath, resolveAntigravityStoreBase } from "./AntigravityProfilePaths.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decodeSessionMetadata = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

// Field numbers from the runtime's TrajectoryMetadata proto in trajectory_metadata_blob.
const TRAJECTORY_WORKSPACES = 1;
const WORKSPACE_URI = 1;
const TRAJECTORY_SESSION_ID = 6;
const TRAJECTORY_WORKSPACE_URIS = 7;
const MAX_METADATA_BLOB_BYTES = 1024 * 1024;
const USER_INPUT_STEP_TYPE = 14;
const IN_FLIGHT_STEP_STATUSES = new Set([1, 2]);
const ACTIVE_STEP_RECENCY_MS = 10 * 60_000;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface AntigravitySessionWatermark {
  readonly exists: boolean;
  readonly maxStepIdx: number;
  readonly userStepIndices: ReadonlyArray<number>;
  readonly lastStepType: number | null;
  readonly lastStepStatus: number | null;
  readonly modifiedAtMs: number;
  readonly busy: boolean;
}

function decodeTrajectoryOwnership(blob: Uint8Array):
  | {
      readonly sessionId: string | undefined;
      readonly workspaceUris: ReadonlyArray<string>;
    }
  | undefined {
  try {
    let sessionId: string | undefined;
    const workspaceUris: Array<string> = [];
    for (const [field, value] of protoFields(blob)) {
      if (field === TRAJECTORY_SESSION_ID && sessionId === undefined) {
        const decoded = utf8Decoder.decode(value).trim();
        if (decoded.length > 0) sessionId = decoded;
      } else if (field === TRAJECTORY_WORKSPACES) {
        for (const [nestedField, nestedValue] of protoFields(value)) {
          if (nestedField !== WORKSPACE_URI) continue;
          const uri = utf8Decoder.decode(nestedValue).trim();
          if (uri.length > 0) workspaceUris.push(uri);
        }
      } else if (field === TRAJECTORY_WORKSPACE_URIS) {
        const uri = utf8Decoder.decode(value).trim();
        if (uri.length > 0) workspaceUris.push(uri);
      }
    }
    return { sessionId, workspaceUris };
  } catch {
    return undefined;
  }
}

async function readDatabaseWorkspacePaths(input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
  readonly sessionId: string;
}): Promise<ReadonlyArray<string> | undefined> {
  const base = await resolveAntigravityStoreBase(input);
  if (base === undefined) return undefined;
  const databasePath = (
    await antigravityManagedPath(
      base.root,
      [...base.prefix, "conversations", `${input.sessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;

  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 2")
      .all(MAX_METADATA_BLOB_BYTES);
    if (rows.length !== 1) return undefined;
    const row = rows[0];
    if (
      row === null ||
      typeof row !== "object" ||
      !("data" in row) ||
      !(row.data instanceof Uint8Array)
    ) {
      return undefined;
    }
    const metadata = decodeTrajectoryOwnership(row.data);
    if (
      metadata === undefined ||
      metadata.workspaceUris.length === 0 ||
      (metadata.sessionId !== undefined && metadata.sessionId !== input.sessionId)
    ) {
      return undefined;
    }
    return metadata.workspaceUris.map((uri) => NodeURL.fileURLToPath(uri));
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

// The runtime may store the resolved path (macOS `/var` -> `/private/var`) or another drive-letter case.
const pathKey = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  const resolved = yield* fs
    .realPath(target)
    .pipe(Effect.orElseSucceed(() => path.resolve(target)));
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
});

async function pathKeyAsync(target: string): Promise<string> {
  const resolved = await NodeFSP.realpath(target).catch(() => NodePath.resolve(target));
  return NodePath.sep === "\\" ? resolved.toLowerCase() : resolved;
}

/**
 * Whether `cwd` is every (or, with `some`, one) workspace the runtime recorded for the native
 * session; `undefined` when it recorded none we can read.
 */
const sessionWorkspaceMatches = Effect.fnUntraced(function* (input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
  readonly sessionId: string;
  readonly cwd: string;
  readonly some?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appDataDir = input.appDataDirectory ?? path.join(input.profileDirectory, "antigravity-acp");
  const base = path.join(appDataDir, "conversations", input.sessionId);
  if (yield* fs.exists(`${base}.meta`)) {
    const metadata = yield* fs
      .readFileString(`${base}.meta`)
      .pipe(Effect.flatMap(decodeSessionMetadata));
    return metadata.cwd === input.cwd;
  }
  // Antigravity CLI 1.5+ writes no `.meta` sidecar; workspace URIs live in the session DB.
  const workspacePaths = yield* Effect.promise(() => readDatabaseWorkspacePaths(input));
  if (workspacePaths === undefined || workspacePaths.length === 0) return undefined;
  const cwdKey = yield* pathKey(fs, path, input.cwd);
  for (const workspacePath of workspacePaths) {
    const matches = (yield* pathKey(fs, path, workspacePath)) === cwdKey;
    if (matches === (input.some === true)) return matches;
  }
  return input.some !== true;
});

/**
 * The runtime binds a session's workspace at session/new and ignores the cwd sent with
 * session/resume, so a session recorded for another workspace cannot be resumed in `cwd`.
 */
export const antigravitySessionBelongsToOtherWorkspace = (input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
  readonly sessionId: string;
  readonly cwd: string;
}) =>
  isNativeSessionId(input.sessionId)
    ? sessionWorkspaceMatches({ ...input, some: true }).pipe(
        Effect.map((matches) => matches === false),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);

/** Call after the process closes. The unique temporary cwd proves which session we own. */
export const removeAntigravitySessionFiles = Effect.fn("removeAntigravitySessionFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly appDataDirectory?: string | undefined;
    readonly sessionId: string | undefined;
    readonly cwd: string;
  }) {
    const { sessionId } = input;
    if (sessionId === undefined || !isNativeSessionId(sessionId)) {
      return;
    }
    if ((yield* sessionWorkspaceMatches({ ...input, sessionId })) !== true) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const acpDirectory =
      input.appDataDirectory ?? path.join(input.profileDirectory, "antigravity-acp");
    const base = path.join(acpDirectory, "conversations", sessionId);

    for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
      yield* fs.remove(`${base}${suffix}`, { force: true });
    }
    yield* fs.remove(path.join(acpDirectory, "brain", sessionId), {
      recursive: true,
      force: true,
    });
    yield* fs.remove(path.join(acpDirectory, "annotations", `${sessionId}.pbtxt`), {
      force: true,
    });
  },
  Effect.catch(() => Effect.logWarning("Could not remove temporary Antigravity session files.")),
);

/**
 * Lightweight zero-subprocess SQLite watermark & busy probe for `<appDataDirectory>/conversations/<sessionId>.db`.
 */
export async function readAntigravitySessionWatermark(input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
  readonly sessionId: string;
}): Promise<AntigravitySessionWatermark> {
  if (!isNativeSessionId(input.sessionId)) {
    return {
      exists: false,
      maxStepIdx: -1,
      userStepIndices: [],
      lastStepType: null,
      lastStepStatus: null,
      modifiedAtMs: 0,
      busy: false,
    };
  }
  const base = await resolveAntigravityStoreBase(input);
  if (base === undefined) {
    return {
      exists: false,
      maxStepIdx: -1,
      userStepIndices: [],
      lastStepType: null,
      lastStepStatus: null,
      modifiedAtMs: 0,
      busy: false,
    };
  }
  const managed = await antigravityManagedPath(
    base.root,
    [...base.prefix, "conversations", `${input.sessionId}.db`],
    "file",
  );
  if (managed === undefined) {
    const pbManaged = await antigravityManagedPath(
      base.root,
      [...base.prefix, "conversations", `${input.sessionId}.pb`],
      "file",
    );
    return {
      exists: pbManaged !== undefined,
      maxStepIdx: -1,
      userStepIndices: [],
      lastStepType: null,
      lastStepStatus: null,
      modifiedAtMs: pbManaged?.info.mtimeMs ?? 0,
      busy: false,
    };
  }
  const walStat = await NodeFSP.lstat(`${managed.path}-wal`).catch(() => undefined);
  const modifiedAtMs = Math.max(managed.info.mtimeMs, walStat?.mtimeMs ?? 0);

  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(managed.path, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 25");
    const hasSteps =
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get() !== undefined;
    if (!hasSteps) {
      return {
        exists: true,
        maxStepIdx: -1,
        userStepIndices: [],
        lastStepType: null,
        lastStepStatus: null,
        modifiedAtMs,
        busy: false,
      };
    }
    const columns = new Set(
      database
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .all()
        .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    const hasStatus = columns.has("status");
    const userRows = database
      .prepare("SELECT idx FROM steps WHERE step_type = ? ORDER BY idx ASC")
      .all(USER_INPUT_STEP_TYPE);
    const userStepIndices = userRows.flatMap((row) =>
      typeof row.idx === "number" ? [row.idx] : [],
    );
    const lastRow = database
      .prepare(
        `SELECT idx, step_type AS type, ${hasStatus ? "status" : "NULL"} AS status
         FROM steps ORDER BY idx DESC LIMIT 1`,
      )
      .get();
    return {
      exists: true,
      maxStepIdx: typeof lastRow?.idx === "number" ? lastRow.idx : -1,
      userStepIndices,
      lastStepType: typeof lastRow?.type === "number" ? lastRow.type : null,
      lastStepStatus: typeof lastRow?.status === "number" ? lastRow.status : null,
      modifiedAtMs,
      busy: false,
    };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const busy = /database is locked|SQLITE_BUSY/i.test(message);
    return {
      exists: true,
      maxStepIdx: -1,
      userStepIndices: [],
      lastStepType: null,
      lastStepStatus: null,
      modifiedAtMs,
      busy,
    };
  } finally {
    database?.close();
  }
}

/**
 * Checks whether an external `agy` CLI process or `agy 1.6+` local shared server is actively
 * writing or running a turn on `sessionId`.
 */
export async function detectAntigravityExternalActivity(input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
  readonly sessionId: string;
  readonly executablePath?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly cwd?: string | undefined;
  readonly nowMs?: number | undefined;
}): Promise<{ readonly active: boolean; readonly detail?: string }> {
  const watermark = await readAntigravitySessionWatermark(input);
  if (!watermark.exists) return { active: false };
  if (watermark.busy) {
    return {
      active: true,
      detail:
        "This session database is currently locked by the official Antigravity CLI. Wait for the terminal turn to finish.",
    };
  }
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const isRecent = nowMs - watermark.modifiedAtMs <= ACTIVE_STEP_RECENCY_MS;
  const stepInFlight =
    (watermark.lastStepStatus !== null && IN_FLIGHT_STEP_STATUSES.has(watermark.lastStepStatus)) ||
    (watermark.lastStepType === USER_INPUT_STEP_TYPE && nowMs - watermark.modifiedAtMs <= 30_000);
  if (isRecent && stepInFlight) {
    return {
      active: true,
      detail:
        "This session is currently active in the official Antigravity CLI. Wait for the terminal turn to finish before continuing in T3 Code S.",
    };
  }

  // AGY 1.6+ shared CLI server check when shared/custom mode points at a store with server state.
  const storeDir =
    input.appDataDirectory ?? NodePath.join(input.profileDirectory, "antigravity-acp");
  const serverDirEntries = await NodeFSP.readdir(storeDir).catch(() => [] as string[]);
  const hasServerMarker = serverDirEntries.some((name) =>
    /^(?:server|cli-server|shared-server)\b|\.(?:sock|pid|port)$/i.test(name),
  );
  if (hasServerMarker && input.executablePath) {
    try {
      const { stdout } = await execFile(input.executablePath, ["server", "status"], {
        env: {
          ...(input.environment ?? process.env),
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        },
        cwd: input.cwd ?? storeDir,
        windowsHide: true,
        timeout: 2_500,
      });
      if (
        stdout.includes(input.sessionId) &&
        /active|running|working|in[_ -]?progress/i.test(stdout)
      ) {
        return {
          active: true,
          detail:
            "This session has an active turn in the official Antigravity shared CLI server. Wait for it to finish before continuing in T3 Code S.",
        };
      }
    } catch {
      // No running shared server or older CLI without `agy server`.
    }
  }
  return { active: false };
}

function extractAnnotationTitle(pbtxt: string): string | undefined {
  const match = /\b(?:title|summary|name)\s*:\s*"((?:\\.|[^"\\])+)"/i.exec(pbtxt);
  if (!match?.[1]) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`).trim() || undefined;
  } catch {
    return match[1].trim() || undefined;
  }
}

function extractFirstPrintablePreview(payload: Uint8Array): string | undefined {
  try {
    for (const [, value] of protoFields(payload)) {
      const text = utf8Decoder.decode(value).trim();
      if (text.length >= 2 && !text.startsWith("file:///")) {
        const firstLine =
          text
            .replace(/^<t3_code(?:_orchestration)?_instructions>[\s\S]*?<user_request>\s*/i, "")
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0 && !line.startsWith("<")) ?? "";
        if (firstLine.length > 0) {
          return firstLine.length > 100 ? `${firstLine.slice(0, 97)}...` : firstLine;
        }
      }
    }
  } catch {
    // Ignore binary/non-UTF8 fields.
  }
  return undefined;
}

async function collectSubagentChildSessionIds(
  baseRoot: string,
  prefix: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  const childIds = new Set<string>();
  const brainDir = await antigravityManagedPath(baseRoot, [...prefix, "brain"], "directory");
  if (brainDir === undefined) return childIds;
  const parents = await NodeFSP.readdir(brainDir.path).catch(() => [] as string[]);
  for (const parentId of parents) {
    if (!isNativeSessionId(parentId)) continue;
    const subagentsDir = await antigravityManagedPath(
      baseRoot,
      [...prefix, "brain", parentId, ".system_generated", "subagents"],
      "directory",
    );
    if (subagentsDir !== undefined) {
      const files = await NodeFSP.readdir(subagentsDir.path).catch(() => [] as string[]);
      for (const file of files) {
        if (file.endsWith(".json") && isNativeSessionId(file.slice(0, -5))) {
          childIds.add(file.slice(0, -5));
        }
      }
    }
    const swarmFile = await antigravityManagedPath(
      baseRoot,
      [...prefix, "brain", parentId, ".system_generated", "swarm", "members.json"],
      "file",
    );
    if (swarmFile !== undefined && swarmFile.info.size <= MAX_METADATA_BLOB_BYTES) {
      const raw = await NodeFSP.readFile(swarmFile.path, "utf8").catch(() => undefined);
      if (raw !== undefined) {
        try {
          const parsed = JSON.parse(raw) as {
            readonly members?: Record<string, { readonly conversation_id?: unknown }>;
          };
          for (const member of Object.values(parsed.members ?? {})) {
            if (
              typeof member?.conversation_id === "string" &&
              member.conversation_id !== parentId &&
              isNativeSessionId(member.conversation_id)
            ) {
              childIds.add(member.conversation_id);
            }
          }
        } catch {
          // Ignore malformed swarm file.
        }
      }
    }
    const transcriptFile = await antigravityManagedPath(
      baseRoot,
      [...prefix, "brain", parentId, ".system_generated", "logs", "transcript.jsonl"],
      "file",
    );
    if (transcriptFile !== undefined && transcriptFile.info.size <= MAX_METADATA_BLOB_BYTES * 4) {
      const rawTranscript = await NodeFSP.readFile(transcriptFile.path, "utf8").catch(
        () => undefined,
      );
      if (rawTranscript !== undefined && rawTranscript.includes("invoke_subagent")) {
        for (const line of rawTranscript.split(/\r?\n/)) {
          if (!line.includes("invoke_subagent")) continue;
          for (const match of line.matchAll(
            /"conversationId"\\*\s*:\s*\\*"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\\*"/gi,
          )) {
            const childId = match[1];
            if (childId && childId !== parentId && isNativeSessionId(childId)) {
              childIds.add(childId);
            }
          }
        }
      }
    }
  }
  return childIds;
}

/**
 * Zero-subprocess native session listing from `<appDataDirectory>/conversations/*.db`.
 * Filters to top-level user sessions matching `cwd` (excluding spawned child subagents).
 */
export async function listAntigravityNativeSessions(input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
  readonly cwd: string;
  readonly limit?: number | undefined;
}): Promise<ReadonlyArray<AcpRegistrySession>> {
  const base = await resolveAntigravityStoreBase(input);
  if (base === undefined) return [];
  const conversationsDir = await antigravityManagedPath(
    base.root,
    [...base.prefix, "conversations"],
    "directory",
  );
  if (conversationsDir === undefined) return [];

  const [entries, childSessionIds, targetCwdKey] = await Promise.all([
    NodeFSP.readdir(conversationsDir.path).catch(() => [] as string[]),
    collectSubagentChildSessionIds(base.root, base.prefix),
    pathKeyAsync(input.cwd),
  ]);

  const candidates: Array<{
    readonly sessionId: string;
    readonly dbPath: string;
    readonly updatedAtMs: number;
  }> = [];

  for (const name of entries) {
    if (!name.endsWith(".db")) continue;
    const sessionId = name.slice(0, -3);
    if (!isNativeSessionId(sessionId) || childSessionIds.has(sessionId)) continue;
    const managed = await antigravityManagedPath(
      base.root,
      [...base.prefix, "conversations", name],
      "file",
    );
    if (managed === undefined) continue;
    const walStat = await NodeFSP.lstat(`${managed.path}-wal`).catch(() => undefined);
    candidates.push({
      sessionId,
      dbPath: managed.path,
      updatedAtMs: Math.max(managed.info.mtimeMs, walStat?.mtimeMs ?? 0),
    });
  }

  candidates.sort((left, right) => right.updatedAtMs - left.updatedAtMs);
  const limit = input.limit ?? 100;
  const sessions: Array<AcpRegistrySession> = [];

  for (const candidate of candidates) {
    if (sessions.length >= limit) break;
    let database: NodeSqlite.DatabaseSync | undefined;
    try {
      database = new NodeSqlite.DatabaseSync(candidate.dbPath, { readOnly: true });
      database.exec("PRAGMA busy_timeout = 50");
      const hasMeta =
        database
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob'",
          )
          .get() !== undefined;
      if (!hasMeta) continue;
      const rows = database
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 2")
        .all(MAX_METADATA_BLOB_BYTES);
      if (rows.length !== 1) continue;
      const row = rows[0];
      if (
        row === null ||
        typeof row !== "object" ||
        !("data" in row) ||
        !(row.data instanceof Uint8Array)
      ) {
        continue;
      }
      const ownership = decodeTrajectoryOwnership(row.data);
      if (
        ownership === undefined ||
        ownership.workspaceUris.length === 0 ||
        (ownership.sessionId !== undefined && ownership.sessionId !== candidate.sessionId)
      ) {
        continue;
      }
      let matchedWorkspace: string | undefined;
      for (const uri of ownership.workspaceUris) {
        try {
          const wsPath = NodeURL.fileURLToPath(uri);
          if ((await pathKeyAsync(wsPath)) === targetCwdKey) {
            matchedWorkspace = wsPath;
            break;
          }
        } catch {
          // Skip non-file URI.
        }
      }
      if (matchedWorkspace === undefined) continue;

      let title: string | undefined;
      const annotationFile = await antigravityManagedPath(
        base.root,
        [...base.prefix, "annotations", `${candidate.sessionId}.pbtxt`],
        "file",
      );
      if (annotationFile !== undefined && annotationFile.info.size <= 64 * 1024) {
        const pbtxt = await NodeFSP.readFile(annotationFile.path, "utf8").catch(() => undefined);
        if (pbtxt !== undefined) title = extractAnnotationTitle(pbtxt);
      }
      if (title === undefined) {
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        if (hasSteps) {
          const firstUser = database
            .prepare(
              "SELECT substr(step_payload, 1, 8192) AS payload FROM steps WHERE step_type = ? ORDER BY idx ASC LIMIT 1",
            )
            .get(USER_INPUT_STEP_TYPE);
          if (firstUser?.payload instanceof Uint8Array) {
            title = extractFirstPrintablePreview(firstUser.payload);
          }
        }
      }

      sessions.push({
        sessionId: candidate.sessionId,
        cwd: matchedWorkspace,
        additionalDirectories: [],
        title: title ?? null,
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(candidate.updatedAtMs)),
        importedThreadId: null,
      });
    } catch {
      // Skip unreadable or locked foreign database.
    } finally {
      database?.close();
    }
  }

  return sessions;
}

const warnRuntimeTempLeftovers = Effect.logWarning(
  "Could not remove leftover Antigravity runtime temp files.",
);

/**
 * Sweep only private runtimes before launch; Windows does not protect live extracted data files from deletion.
 * Moves leftovers aside and returns their slow deletion (seconds on Windows) to run off the startup path.
 */
export const retireAntigravityRuntimeTempDirs = Effect.fn("retireAntigravityRuntimeTempDirs")(
  function* (tempDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(tempDirectory);
    const prefix = `${path.basename(tempDirectory)}.old-`;
    if (yield* fs.exists(tempDirectory)) {
      yield* fs.makeTempDirectory({ directory: parent, prefix }).pipe(
        Effect.flatMap((retired) => fs.rename(tempDirectory, path.join(retired, "runtime"))),
        Effect.catch(() => fs.remove(tempDirectory, { recursive: true, force: true })),
      );
    }
    const entries = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []));
    return Effect.forEach(
      entries.filter((entry) => entry.startsWith(prefix)),
      (entry) =>
        fs
          .remove(path.join(parent, entry), { recursive: true, force: true })
          .pipe(Effect.catch(() => warnRuntimeTempLeftovers)),
      { discard: true },
    );
  },
  Effect.catch(() => warnRuntimeTempLeftovers.pipe(Effect.as(Effect.void))),
);
