// oxlint-disable effecttsgo/node-builtin-import -- Synchronous SHA-256 hashing builds Windows-safe journal keys and verifies restored transcript bytes.
import * as NodeCrypto from "node:crypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { NativeThreadBackupRecord } from "@t3tools/provider-core/server/ProviderAdapter";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Optional override for tests that run without a full `ServerConfig` layer. */
export const PurgeJournalRoot = Context.Reference<string | undefined>(
  "t3/t3-code-s/PurgeJournalRoot",
  { defaultValue: () => undefined },
);

export const PurgeBackupSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file-copy"),
    restorable: Schema.Literal(true),
    originalPath: Schema.String,
    realParentDir: Schema.String,
    backupPath: Schema.String,
    sha256: Schema.String,
    extraDirectory: Schema.optionalKey(
      Schema.Struct({
        originalDir: Schema.String,
        backupDir: Schema.String,
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    restorable: Schema.Literal(false),
    backupPath: Schema.String,
  }),
]);

export const PurgeJournalItemStatus = Schema.Literals([
  "pending",
  "deleting",
  "deleted",
  "failed",
  "restored",
  "interrupted",
]);
export type PurgeJournalItemStatus = typeof PurgeJournalItemStatus.Type;

export const PurgeJournalItem = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  nativeThreadId: Schema.String,
  status: PurgeJournalItemStatus,
  detail: Schema.optional(Schema.String),
  backup: Schema.optional(PurgeBackupSchema),
  updatedAt: Schema.String,
});
export type PurgeJournalItem = typeof PurgeJournalItem.Type;

export const PurgeJournalPhase = Schema.Literals([
  "preparing",
  "deleting",
  "partial_failure",
  "interrupted",
  "restored",
]);
export type PurgeJournalPhase = typeof PurgeJournalPhase.Type;

export const PurgeJournal = Schema.Struct({
  threadId: ThreadId,
  childIds: Schema.Array(ThreadId),
  confirmedTitle: Schema.String,
  wasArchivedBeforePurge: Schema.Boolean,
  archivedByPurge: Schema.Boolean,
  phase: PurgeJournalPhase,
  backupDir: Schema.String,
  t3SnapshotPath: Schema.String,
  items: Schema.Array(PurgeJournalItem),
  startedAt: Schema.String,
  updatedAt: Schema.String,
});
export type PurgeJournal = typeof PurgeJournal.Type;

const PurgeJournalJson = Schema.fromJsonString(PurgeJournal);
const decodePurgeJournal = Schema.decodeUnknownOption(PurgeJournalJson);
const encodePurgeJournal = Schema.encodeSync(PurgeJournalJson);
const encodeUnknownJson = (value: unknown): string => JSON.stringify(value, null, 2);

export function purgeJournalFolderName(threadId: ThreadId): string {
  const safePrefix = String(threadId)
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 40);
  const digest = NodeCrypto.hash("sha256", String(threadId)).slice(0, 16);
  return `${safePrefix}-${digest}`;
}

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const readPurgeJournalAt = Effect.fn("T3CodeSPurgeJournal.readAt")(function* (
  journalFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(journalFile).pipe(Effect.option);
  if (Option.isNone(raw)) return undefined;
  return Option.getOrUndefined(decodePurgeJournal(raw.value));
});

export const writePurgeJournalAt = Effect.fn("T3CodeSPurgeJournal.writeAt")(function* (
  journalFile: string,
  journal: PurgeJournal,
) {
  yield* writeFileStringAtomically({
    filePath: journalFile,
    contents: `${encodePurgeJournal(journal)}\n`,
  }).pipe(Effect.orDie);
});

export const writeSnapshotJson = Effect.fn("T3CodeSPurgeJournal.writeSnapshotJson")(function* (
  filePath: string,
  payload: unknown,
) {
  yield* writeFileStringAtomically({
    filePath,
    contents: `${encodeUnknownJson(payload)}\n`,
  }).pipe(Effect.orDie);
});

export const removePurgeJournalDir = Effect.fn("T3CodeSPurgeJournal.removeDir")(function* (
  dir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(dir, { recursive: true }).pipe(Effect.ignore);
});

/**
 * Verifies whether a local `file-copy` original transcript is still intact on disk with its
 * exact pre-purge SHA-256 digest (for example, when an operation was interrupted before unlink).
 */
export const isOriginalFileStillIntact = Effect.fn("T3CodeSPurgeJournal.isOriginalFileStillIntact")(
  function* (backup: Extract<NativeThreadBackupRecord, { readonly kind: "file-copy" }>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(backup.originalPath);
    const realParent = yield* fs.realPath(parent).pipe(Effect.option);
    if (Option.isNone(realParent) || realParent.value !== backup.realParentDir) return false;
    const entries = yield* fs
      .readDirectoryEntries(realParent.value)
      .pipe(Effect.orElseSucceed(() => []));
    const targetName = path.basename(backup.originalPath);
    const entry = entries.find((candidate) => candidate.name === targetName);
    if (entry?.type !== "File") return false;
    const bytes = yield* fs.readFile(backup.originalPath).pipe(Effect.option);
    if (Option.isNone(bytes)) return false;
    return NodeCrypto.hash("sha256", bytes.value) === backup.sha256;
  },
);

/** Restores a file backup exclusively (`wx`) if the canonical parent matches and no target exists. */
export const restoreFileCopyBackup = Effect.fn("T3CodeSPurgeJournal.restoreFileCopyBackup")(
  function* (backup: NativeThreadBackupRecord) {
    if (backup.kind !== "file-copy" || !backup.restorable) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(backup.originalPath);
    const realParent = yield* fs.realPath(parent).pipe(Effect.option);
    if (Option.isNone(realParent) || realParent.value !== backup.realParentDir) return false;
    const entries = yield* fs.readDirectoryEntries(realParent.value).pipe(Effect.option);
    if (Option.isNone(entries)) return false;
    const fileName = path.basename(backup.originalPath);
    if (entries.value.some((entry) => entry.name === fileName)) return false;
    if (backup.extraDirectory) {
      const extraName = path.basename(backup.extraDirectory.originalDir);
      if (
        path.dirname(backup.extraDirectory.originalDir) !== parent ||
        entries.value.some((entry) => entry.name === extraName)
      ) {
        return false;
      }
    }
    const sourceBytes = yield* fs.readFile(backup.backupPath).pipe(Effect.option);
    if (Option.isNone(sourceBytes)) return false;
    if (NodeCrypto.hash("sha256", sourceBytes.value) !== backup.sha256) return false;

    const wrote = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(backup.originalPath, { flag: "wx" });
        yield* handle.writeAll(sourceBytes.value);
        yield* handle.sync;
      }),
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!wrote) {
      yield* fs.remove(backup.originalPath).pipe(Effect.ignore);
      return false;
    }
    if (backup.extraDirectory) {
      const copiedExtra = yield* fs
        .copy(backup.extraDirectory.backupDir, backup.extraDirectory.originalDir)
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (!copiedExtra) {
        yield* fs.remove(backup.originalPath).pipe(Effect.ignore);
        return false;
      }
    }
    return yield* isOriginalFileStillIntact(backup);
  },
);
