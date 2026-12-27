/** Permanently remove the bound provider sessions before deleting their T3 conversation. */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import {
  T3CodeSPurgeError,
  type T3CodeSInspectPurgeBinding,
  type T3CodeSInspectThreadPurgeInput,
  type T3CodeSInspectThreadPurgeResult,
  type T3CodeSPurgeThreadInput,
  type T3CodeSPurgeThreadResult,
  type T3CodeSPurgedNativeThread,
} from "@t3tools/contracts/rpc";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { NativeThreadBackupRecord } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { DELETED_THREAD_TITLE } from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  isOriginalFileStillIntact,
  nowIso,
  type PurgeJournal,
  type PurgeJournalItem,
  PurgeJournalRoot,
  purgeJournalFolderName,
  readPurgeJournalAt,
  removePurgeJournalDir,
  restoreFileCopyBackup,
  writePurgeJournalAt,
  writeSnapshotJson,
} from "./PurgeJournal.ts";

const isPurgeError = Schema.is(T3CodeSPurgeError);
const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
/** Codex keeps one writer per session; a session T3 just released can take a moment to close. */
const DELETE_ATTEMPTS = 8;
const DELETE_RETRY_DELAY = "1500 millis";

const describe = (cause: unknown): string => {
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(cause);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface NativeTarget {
  readonly thread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeThreadId: string;
  readonly cwd: string;
  readonly modelSelection: OrchestrationV2AppThread["modelSelection"];
}

export interface PurgeRecoverySummary {
  readonly threadId: ThreadId;
  readonly phase: PurgeJournal["phase"];
  readonly fullyRestored: boolean;
  readonly restoredBindings: number;
  readonly unrecoverableBindings: number;
  readonly unarchived: boolean;
}

interface HistoricalProviderThreadBinding {
  readonly providerThreadId: string;
  readonly nativeId: string;
  readonly driver: string | null;
  readonly strength: string | null;
}

const bindingKey = (providerInstanceId: string, nativeThreadId: string) =>
  `${providerInstanceId}\0${nativeThreadId}`;

const collectHistoricalBindings = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{
    provider_thread_id: string | null;
    native_id: string | null;
    driver: string | null;
    strength: string | null;
  }>`SELECT
      json_extract(payload_json, '$.id') AS provider_thread_id,
      json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native_id,
      json_extract(payload_json, '$.nativeThreadRef.driver') AS driver,
      json_extract(payload_json, '$.nativeThreadRef.strength') AS strength
    FROM orchestration_events
    WHERE aggregate_kind = 'thread'
      AND stream_id = ${threadId}
      AND application_event_version = 2
      AND event_type IN ('provider-thread.opened', 'provider-thread.updated')
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
    ORDER BY sequence ASC`.pipe(
    Effect.map((rows): ReadonlyArray<HistoricalProviderThreadBinding> =>
      rows.flatMap((row) =>
        typeof row.provider_thread_id === "string" &&
        row.provider_thread_id !== "" &&
        typeof row.native_id === "string" &&
        row.native_id !== ""
          ? [
              {
                providerThreadId: row.provider_thread_id,
                nativeId: row.native_id,
                driver: row.driver,
                strength: row.strength,
              },
            ]
          : [],
      ),
    ),
  );

const collectProviderThreadBindings = (input: {
  readonly threadId: ThreadId;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt> | undefined;
  readonly historicalBindings: ReadonlyArray<HistoricalProviderThreadBinding>;
}): ReadonlyArray<OrchestrationV2ProviderThread> => {
  const attempts = input.attempts ?? [];
  const seen = new Set<string>();
  const result: Array<OrchestrationV2ProviderThread> = [];
  const push = (candidate: OrchestrationV2ProviderThread) => {
    const nativeId = candidate.nativeThreadRef?.nativeId;
    if (nativeId) {
      const key = bindingKey(candidate.providerInstanceId, nativeId);
      if (seen.has(key)) return;
      seen.add(key);
    }
    result.push(candidate);
  };

  for (const provider of input.providerThreads) {
    if (provider.appThreadId !== input.threadId) continue;
    push(provider);
    for (const turn of input.providerTurns) {
      if (turn.providerThreadId === provider.id && turn.nativeThreadRef?.nativeId) {
        push({ ...provider, nativeThreadRef: turn.nativeThreadRef });
      }
    }
    for (const attempt of attempts) {
      if (attempt.providerThreadId === provider.id && attempt.nativeThreadId) {
        push({
          ...provider,
          nativeThreadRef: {
            driver: provider.driver,
            nativeId: attempt.nativeThreadId as OrchestrationV2ProviderRef["nativeId"],
            strength: provider.nativeThreadRef?.strength ?? "strong",
          },
        });
      }
    }
    for (const historical of input.historicalBindings) {
      if (historical.providerThreadId === provider.id) {
        push({
          ...provider,
          nativeThreadRef: {
            driver: (historical.driver ?? "") as OrchestrationV2ProviderRef["driver"],
            nativeId: historical.nativeId as OrchestrationV2ProviderRef["nativeId"],
            strength: (historical.strength ?? "none") as OrchestrationV2ProviderRef["strength"],
          },
        });
      }
    }
  }
  return result;
};

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);

  const resolveJournalRoot = Effect.gen(function* () {
    const explicit = yield* PurgeJournalRoot;
    if (explicit !== undefined) return explicit;
    if (Option.isSome(serverConfigOption) && Option.isSome(pathOption)) {
      return pathOption.value.join(serverConfigOption.value.stateDir, "t3-code-s-purge");
    }
    return undefined;
  });

  const journalPathsFor = Effect.fn("T3CodeSThreadPurge.journalPathsFor")(function* (
    threadId: ThreadId,
  ) {
    const root = yield* resolveJournalRoot;
    if (root === undefined || Option.isNone(fsOption) || Option.isNone(pathOption)) {
      return undefined;
    }
    const path = pathOption.value;
    const dir = path.join(root, purgeJournalFolderName(threadId));
    return {
      fs: fsOption.value,
      path,
      root,
      dir,
      journalFile: path.join(dir, "journal.json"),
      t3SnapshotPath: path.join(dir, "t3-thread-backup.json"),
      backupsDir: path.join(dir, "backups"),
    };
  });

  const prepare = Effect.fn("T3CodeSThreadPurge.prepare")(function* (
    target: NativeTarget,
    ownedNativeIds: ReadonlySet<string>,
    options?: {
      readonly backupDir?: string;
      readonly onBackup?: (record: NativeThreadBackupRecord) => Effect.Effect<void>;
      readonly alreadyVerifiedDeleted?: boolean;
    },
  ) {
    const instanceId = target.providerThread.providerInstanceId;
    const adapter = yield* registry.get(instanceId);
    const nativeDeletion = adapter.resolveNativeThreadDeletion
      ? yield* adapter.resolveNativeThreadDeletion()
      : adapter.nativeThreadDeletion;
    if (adapter.driver !== target.providerThread.driver || !nativeDeletion) {
      return yield* Effect.fail(`此 CLI（${instanceId}）未提供可验证的原生会话删除方式。`);
    }
    const runtimePolicy = {
      runtimeMode: target.thread.runtimeMode,
      interactionMode: target.thread.interactionMode,
      cwd: target.cwd,
    };
    if (nativeDeletion !== "session") {
      return yield* nativeDeletion({
        providerThread: target.providerThread,
        nativeId: target.nativeThreadId,
        cwd: target.cwd,
        runtimePolicy,
        ...(options?.backupDir === undefined ? {} : { backupDir: options.backupDir }),
        ...(options?.onBackup === undefined ? {} : { onBackup: options.onBackup }),
        ...(options?.alreadyVerifiedDeleted === undefined
          ? {}
          : { alreadyVerifiedDeleted: options.alreadyVerifiedDeleted }),
      });
    }
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: instanceId,
      threadId: target.thread.id,
    });
    const session = yield* adapter.openSession({
      threadId: target.thread.id,
      providerSessionId,
      modelSelection: target.modelSelection,
      runtimePolicy,
      initialNativeThreadId: target.nativeThreadId,
    });
    if (
      options?.backupDir &&
      options.onBackup &&
      !options.alreadyVerifiedDeleted &&
      Option.isSome(fsOption) &&
      Option.isSome(pathOption)
    ) {
      const fs = fsOption.value;
      const path = pathOption.value;
      const backupDir = options.backupDir;
      const snapshot = yield* session
        .readThreadSnapshot({ providerThread: target.providerThread })
        .pipe(Effect.timeout("30 seconds"), Effect.option);
      if (Option.isSome(snapshot)) {
        yield* writeSnapshotJson(
          path.join(backupDir, "session-snapshot.json"),
          snapshot.value,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        const rawPayload = snapshot.value.providerPayload;
        const rolloutPath =
          isRecord(rawPayload) && typeof rawPayload.path === "string" ? rawPayload.path : undefined;
        if (rolloutPath && path.isAbsolute(rolloutPath)) {
          const exists = yield* fs.exists(rolloutPath).pipe(Effect.orElseSucceed(() => false));
          if (exists) {
            yield* fs
              .copy(rolloutPath, path.join(backupDir, path.basename(rolloutPath)))
              .pipe(Effect.ignore);
          }
        }
        yield* options.onBackup({ kind: "snapshot", restorable: false, backupPath: backupDir });
      }
    }
    if (session.prepareNativeThreadDeletion) {
      return yield* session.prepareNativeThreadDeletion({
        providerThread: target.providerThread,
        ownedNativeIds,
        ...(options?.backupDir === undefined ? {} : { backupDir: options.backupDir }),
        ...(options?.onBackup === undefined ? {} : { onBackup: options.onBackup }),
      });
    }
    if (!session.deleteNativeThread) {
      return yield* Effect.fail(`此 CLI（${instanceId}）无法删除原生会话。`);
    }
    const remove = session.deleteNativeThread({ providerThread: target.providerThread });
    return Effect.gen(function* () {
      for (let attempt = 1; ; attempt++) {
        const result = yield* remove.pipe(Effect.result);
        if (result._tag === "Success") return;
        if (
          attempt === DELETE_ATTEMPTS ||
          !/active writer|(?:is|still) loaded|thread is active|in use/i.test(
            describe(result.failure),
          )
        ) {
          return yield* result.failure;
        }
        yield* Effect.sleep(DELETE_RETRY_DELAY);
      }
    });
  });

  const recoverJournalItems = Effect.fn("T3CodeSThreadPurge.recoverJournalItems")(function* (
    items: ReadonlyArray<PurgeJournalItem>,
    paths: NonNullable<Effect.Success<ReturnType<typeof journalPathsFor>>> | undefined,
  ) {
    const stamp = yield* nowIso;
    const next: Array<PurgeJournalItem> = [];
    let restoredBindings = 0;
    let unrecoverableBindings = 0;

    for (const item of items) {
      if (
        item.status !== "deleted" &&
        item.status !== "deleting" &&
        item.status !== "interrupted"
      ) {
        next.push(item);
        continue;
      }
      if (paths && item.backup?.kind === "file-copy" && item.backup.restorable) {
        const intact = yield* isOriginalFileStillIntact(item.backup).pipe(
          Effect.provideService(FileSystem.FileSystem, paths.fs),
          Effect.provideService(Path.Path, paths.path),
        );
        if (intact) {
          next.push({ ...item, status: "pending", updatedAt: stamp });
          continue;
        }
        const restored = yield* restoreFileCopyBackup(item.backup).pipe(
          Effect.provideService(FileSystem.FileSystem, paths.fs),
          Effect.provideService(Path.Path, paths.path),
        );
        if (restored) {
          restoredBindings += 1;
          next.push({ ...item, status: "restored", updatedAt: stamp });
          continue;
        }
      }
      unrecoverableBindings += 1;
      next.push({
        ...item,
        status: item.status === "deleted" ? "deleted" : "interrupted",
        updatedAt: stamp,
      });
    }

    return { items: next, restoredBindings, unrecoverableBindings };
  });

  const removeBindings = Effect.fn("T3CodeSThreadPurge.removeBindings")(function* (
    targets: ReadonlyArray<NativeTarget>,
    journalContext: {
      readonly paths: NonNullable<Effect.Success<ReturnType<typeof journalPathsFor>>> | undefined;
      readonly journal: PurgeJournal;
      readonly hadPriorDeletes: boolean;
    },
  ) {
    const { paths, hadPriorDeletes } = journalContext;
    let currentJournal = journalContext.journal;

    const persistJournal = Effect.fn("T3CodeSThreadPurge.persistJournal")(function* (
      patch: Partial<PurgeJournal>,
    ) {
      const stamp = yield* nowIso;
      currentJournal = { ...currentJournal, ...patch, updatedAt: stamp };
      if (paths) {
        yield* writePurgeJournalAt(paths.journalFile, currentJournal).pipe(
          Effect.provideService(FileSystem.FileSystem, paths.fs),
          Effect.provideService(Path.Path, paths.path),
        );
      }
    });

    const toNativeResults = (
      items: ReadonlyArray<PurgeJournalItem>,
      failedDetailOverride?: { readonly index: number; readonly detail: string },
    ): T3CodeSPurgedNativeThread[] =>
      items.map((item, idx) => ({
        providerInstanceId: item.providerInstanceId,
        nativeThreadId: item.nativeThreadId,
        deleted: item.status === "deleted",
        ...(item.status === "restored" ? { restored: true } : {}),
        ...(item.backup !== undefined ? { backupSaved: true } : {}),
        ...(failedDetailOverride && failedDetailOverride.index === idx
          ? { detail: failedDetailOverride.detail }
          : item.detail !== undefined
            ? { detail: item.detail }
            : {}),
      }));

    const actions: Array<Effect.Effect<void, Error | string>> = [];
    for (const [index, target] of targets.entries()) {
      const existingItem = currentJournal.items[index]!;
      const alreadyVerifiedDeleted = existingItem.status === "deleted";
      const ownedNativeIds = new Set(
        targets
          .filter(
            (other) =>
              other.providerThread.providerInstanceId === target.providerThread.providerInstanceId,
          )
          .map((other) => other.nativeThreadId),
      );
      const itemBackupDir = paths ? paths.path.join(paths.backupsDir, String(index)) : undefined;
      let recordedBackup: NativeThreadBackupRecord | undefined = existingItem.backup;

      const prepared = yield* prepare(target, ownedNativeIds, {
        ...(itemBackupDir === undefined ? {} : { backupDir: itemBackupDir }),
        alreadyVerifiedDeleted,
        onBackup: Effect.fn("T3CodeSThreadPurge.onBackup")(function* (
          record: NativeThreadBackupRecord,
        ) {
          recordedBackup = record;
          const stamp = yield* nowIso;
          const items = currentJournal.items.slice();
          items[index] = { ...items[index]!, backup: record, updatedAt: stamp };
          yield* persistJournal({ items });
        }),
      }).pipe(Effect.timeout("2 minutes"), Effect.result);

      if (prepared._tag === "Failure") {
        const rawDetail = describe(prepared.failure);
        const stamp = yield* nowIso;
        const items = currentJournal.items.slice();
        items[index] = {
          ...items[index]!,
          ...(recordedBackup === undefined ? {} : { backup: recordedBackup }),
          status: "failed",
          detail: rawDetail,
          updatedAt: stamp,
        };
        const stillDeleted = items.filter((item) => item.status === "deleted").length;
        const detail =
          stillDeleted > 0
            ? `${rawDetail}（已保留 T3 对话${paths ? "及删除前备份" : ""}；前次已有 ${stillDeleted} 个 CLI 会话删除且无法自动回滚，修复失败项后可重试继续清理）`
            : rawDetail;
        yield* persistJournal({
          phase: stillDeleted > 0 ? "partial_failure" : "restored",
          items,
        });
        return {
          native: toNativeResults(items, { index, detail }),
          stillDeleted,
          hadPriorDeletes,
        };
      }
      actions.push(prepared.success);
    }

    yield* persistJournal({ phase: "deleting" });

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        for (const [index, action] of actions.entries()) {
          const itemBefore = currentJournal.items[index]!;
          const deletingStamp = yield* nowIso;
          const itemsBefore = currentJournal.items.slice();
          itemsBefore[index] = {
            ...itemBefore,
            status: itemBefore.status === "deleted" ? "deleted" : "deleting",
            updatedAt: deletingStamp,
          };
          yield* persistJournal({ items: itemsBefore });

          const outcomeExit = yield* Effect.exit(restore(action.pipe(Effect.timeout("2 minutes"))));

          if (Exit.isSuccess(outcomeExit)) {
            const doneStamp = yield* nowIso;
            const itemsAfter = currentJournal.items.slice();
            const { detail: _clearedDetail, ...restItem } = itemsAfter[index]!;
            itemsAfter[index] = {
              ...restItem,
              status: "deleted",
              updatedAt: doneStamp,
            };
            yield* persistJournal({ items: itemsAfter });
            continue;
          }

          if (Cause.hasInterruptsOnly(outcomeExit.cause)) {
            const recovered = yield* recoverJournalItems(currentJournal.items, paths);
            const phase: PurgeJournal["phase"] =
              recovered.unrecoverableBindings === 0 ? "restored" : "interrupted";
            yield* persistJournal({ phase, items: recovered.items });
            return yield* Effect.failCause(outcomeExit.cause);
          }

          const failureCause = Option.getOrElse(Exit.findErrorOption(outcomeExit), () =>
            Cause.squash(outcomeExit.cause),
          );
          const rawDetail = describe(failureCause);
          const failedStamp = yield* nowIso;
          const failedItems = currentJournal.items.slice();
          failedItems[index] = {
            ...failedItems[index]!,
            status: "failed",
            detail: rawDetail,
            updatedAt: failedStamp,
          };
          const recovered = yield* recoverJournalItems(failedItems, paths);
          const stillDeleted = recovered.items.filter((item) => item.status === "deleted").length;
          const hasAnyBackup = recovered.items.some((item) => item.backup !== undefined);
          const detail =
            stillDeleted > 0
              ? `${rawDetail}（已保留 T3 对话${hasAnyBackup ? "及删除前备份" : ""}；${stillDeleted} 个已删 CLI 会话无法自动回滚，修复失败项后可重试继续清理）`
              : recovered.restoredBindings > 0
                ? `${rawDetail}（已从删除前备份恢复 ${recovered.restoredBindings} 个本地 CLI 会话并保留 T3 对话）`
                : rawDetail;
          const finalItems = recovered.items.slice();
          finalItems[index] = { ...finalItems[index]!, detail };
          yield* persistJournal({
            phase: stillDeleted > 0 ? "partial_failure" : "restored",
            items: finalItems,
          });
          return {
            native: toNativeResults(finalItems, { index, detail }),
            stillDeleted,
            hadPriorDeletes,
          };
        }

        return {
          native: toNativeResults(currentJournal.items),
          stillDeleted: currentJournal.items.filter((item) => item.status === "deleted").length,
          hadPriorDeletes,
        };
      }),
    );
  });

  const getPurgeJournal = Effect.fn("T3CodeSThreadPurge.getPurgeJournal")(function* (
    threadId: ThreadId,
  ) {
    const paths = yield* journalPathsFor(threadId);
    if (!paths) return undefined;
    return yield* readPurgeJournalAt(paths.journalFile).pipe(
      Effect.provideService(FileSystem.FileSystem, paths.fs),
    );
  });

  const restorePurgeBackup = Effect.fn("T3CodeSThreadPurge.restorePurgeBackup")(function* (
    threadId: ThreadId,
  ) {
    const paths = yield* journalPathsFor(threadId);
    if (!paths) return undefined;
    const existing = yield* readPurgeJournalAt(paths.journalFile).pipe(
      Effect.provideService(FileSystem.FileSystem, paths.fs),
    );
    if (!existing) return undefined;

    const runRestore = Effect.fn("T3CodeSThreadPurge.runRestore")(function* (
      commit?: (
        type: "thread.archive" | "thread.unarchive" | "thread.delete",
        commandId: CommandId,
      ) => Effect.Effect<
        Orchestrator.OrchestratorV2DispatchResult,
        Orchestrator.OrchestratorV2Error
      >,
    ) {
      const records = yield* orchestrator.getThreadRecords(threadId, []).pipe(Effect.option);
      if (Option.isNone(records) || records.value.thread.deletedAt !== null) {
        yield* removePurgeJournalDir(paths.dir).pipe(
          Effect.provideService(FileSystem.FileSystem, paths.fs),
        );
        return undefined;
      }
      const recovered = yield* recoverJournalItems(existing.items, paths);
      let unarchived = false;
      if (
        commit &&
        existing.archivedByPurge &&
        !existing.wasArchivedBeforePurge &&
        records.value.thread.archivedAt !== null
      ) {
        const eventId = yield* idAllocator.allocate.event({ threadId });
        yield* commit("thread.unarchive", CommandId.make(`homecluster-purge:${eventId}`)).pipe(
          Effect.ignore,
        );
        unarchived = true;
      }
      const fullyRestored = recovered.unrecoverableBindings === 0;
      const phase: PurgeJournal["phase"] = fullyRestored
        ? "restored"
        : existing.phase === "partial_failure"
          ? "partial_failure"
          : "interrupted";
      const updatedAt = yield* nowIso;
      const nextJournal: PurgeJournal = {
        ...existing,
        phase,
        archivedByPurge: unarchived ? false : existing.archivedByPurge,
        items: recovered.items,
        updatedAt,
      };
      yield* writePurgeJournalAt(paths.journalFile, nextJournal).pipe(
        Effect.provideService(FileSystem.FileSystem, paths.fs),
        Effect.provideService(Path.Path, paths.path),
      );
      return {
        threadId,
        phase,
        fullyRestored,
        restoredBindings: recovered.restoredBindings,
        unrecoverableBindings: recovered.unrecoverableBindings,
        unarchived,
      } satisfies PurgeRecoverySummary;
    });

    if (orchestrator.withThreadDeletion) {
      return yield* orchestrator
        .withThreadDeletion(threadId, (_childIds, commit) => runRestore(commit))
        .pipe(Effect.orElseSucceed(() => undefined));
    }
    return yield* runRestore();
  });

  const recoverInterruptedPurges = Effect.gen(function* () {
    const root = yield* resolveJournalRoot;
    if (root === undefined || Option.isNone(fsOption) || Option.isNone(pathOption)) {
      return [] as ReadonlyArray<PurgeRecoverySummary>;
    }
    const fs = fsOption.value;
    const path = pathOption.value;
    const exists = yield* fs.exists(root).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return [] as ReadonlyArray<PurgeRecoverySummary>;
    const entries = yield* fs.readDirectoryEntries(root).pipe(Effect.orElseSucceed(() => []));
    const summaries: Array<PurgeRecoverySummary> = [];
    for (const entry of entries) {
      if (entry.type !== "Directory") continue;
      const journalFile = path.join(root, entry.name, "journal.json");
      const journal = yield* readPurgeJournalAt(journalFile).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      if (!journal) continue;
      if (journal.phase !== "preparing" && journal.phase !== "deleting") continue;
      const summary = yield* restorePurgeBackup(journal.threadId);
      if (summary) {
        yield* Effect.logWarning("T3 Code S recovered an interrupted multi-CLI thread purge", {
          ...summary,
        });
        summaries.push(summary);
      }
    }
    return summaries as ReadonlyArray<PurgeRecoverySummary>;
  });

  const purgeThread = Effect.fn("T3CodeSThreadPurge.purgeThread")(function* (
    input: T3CodeSPurgeThreadInput,
  ) {
    const threadId = input.threadId;
    const fail = (reason: T3CodeSPurgeError["reason"], detail: string) =>
      new T3CodeSPurgeError({ threadId, reason, detail });
    if (!orchestrator.withThreadDeletion) {
      return yield* fail("failed", "Thread deletion is unavailable.");
    }
    const paths = yield* journalPathsFor(threadId);
    const locked = yield* orchestrator
      .withThreadDeletion(threadId, (childIds, commit) =>
        Effect.gen(function* () {
          const dispatch = (type: "thread.archive" | "thread.unarchive" | "thread.delete") =>
            Effect.flatMap(idAllocator.allocate.event({ threadId }), (id) =>
              commit(type, CommandId.make(`homecluster-purge:${id}`)),
            );
          const records = yield* orchestrator
            .getThreadRecords(threadId, ["runs", "attempts", "providerThreads", "providerTurns"])
            .pipe(Effect.mapError(() => fail("not_found", "This thread no longer exists.")));
          const thread = records.thread;
          if (thread.deletedAt !== null) {
            if (paths) {
              yield* removePurgeJournalDir(paths.dir).pipe(
                Effect.provideService(FileSystem.FileSystem, paths.fs),
              );
            }
            return yield* fail("not_found", "This thread was already deleted.");
          }
          if (thread.title !== input.confirmedTitle) {
            return yield* fail(
              "title_mismatch",
              "The thread was renamed after you confirmed. Confirm again with its current title.",
            );
          }
          if (records.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) {
            return yield* fail("running", "Stop the thread before deleting it permanently.");
          }

          // Side chats are deleted with their parent thread, so their sessions go too.
          const targets: Array<NativeTarget> = [];
          const ownedSnapshots: Array<unknown> = [];
          const seen = new Set<string>();
          const group = new Set([threadId, ...childIds].map(String));
          for (const id of [threadId, ...childIds]) {
            const owned =
              id === threadId
                ? records
                : yield* orchestrator
                    .getThreadRecords(id, ["runs", "attempts", "providerThreads", "providerTurns"])
                    .pipe(Effect.mapError((cause) => fail("failed", describe(cause))));
            if (id !== threadId && owned.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) {
              return yield* fail("running", "Stop the thread's side chats before deleting it.");
            }
            if (
              owned.runs.length &&
              !owned.providerThreads.some(
                (provider) => provider.appThreadId === id && provider.nativeThreadRef?.nativeId,
              )
            ) {
              return yield* fail(
                "failed",
                "T3 cannot verify a native session for this thread. Its history was kept.",
              );
            }
            if (paths) {
              const fullSnapshot = yield* orchestrator
                .getThreadRecords(id, [
                  "runs",
                  "messages",
                  "turnItems",
                  "providerThreads",
                  "providerTurns",
                ])
                .pipe(Effect.orElseSucceed(() => owned));
              ownedSnapshots.push(fullSnapshot);
            }
            const historicalBindings = yield* collectHistoricalBindings(sql, id).pipe(
              Effect.mapError((cause) => fail("failed", describe(cause))),
            );
            const bindings = collectProviderThreadBindings({
              threadId: id,
              providerThreads: owned.providerThreads,
              providerTurns: owned.providerTurns,
              attempts: owned.attempts,
              historicalBindings,
            });
            for (const providerThread of bindings) {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              if (providerThread.appThreadId !== id) continue;
              if (
                !nativeThreadId ||
                providerThread.nativeThreadRef?.strength !== "strong" ||
                providerThread.nativeThreadRef.driver !== providerThread.driver
              ) {
                return yield* fail("failed", "无法核实 CLI 原生会话的绑定，已保留对话。");
              }
              const key = bindingKey(providerThread.providerInstanceId, nativeThreadId);
              if (seen.has(key)) continue;
              const owners = yield* sql<{
                thread_id: string;
              }>`SELECT p.thread_id FROM orchestration_v2_projection_provider_threads p
                JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
                WHERE t.deleted_at IS NULL AND p.driver = ${providerThread.driver}
                AND (CASE WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId') END) = ${nativeThreadId}
                UNION SELECT u.thread_id FROM orchestration_v2_projection_provider_turns u
                JOIN orchestration_v2_projection_threads t ON t.thread_id = u.thread_id
                WHERE t.deleted_at IS NULL
                AND (CASE WHEN json_valid(u.payload_json) THEN json_extract(u.payload_json, '$.nativeThreadRef.driver') END) = ${providerThread.driver}
                AND (CASE WHEN json_valid(u.payload_json) THEN json_extract(u.payload_json, '$.nativeThreadRef.nativeId') END) = ${nativeThreadId}
                UNION SELECT a.thread_id FROM orchestration_v2_projection_run_attempts a
                JOIN orchestration_v2_projection_provider_threads ap ON ap.provider_thread_id = a.provider_thread_id
                JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
                WHERE t.deleted_at IS NULL AND ap.driver = ${providerThread.driver}
                AND (CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.nativeThreadId') END) = ${nativeThreadId}`.pipe(
                Effect.mapError((cause) => fail("failed", describe(cause))),
              );
              if (owners.some((row) => !group.has(row.thread_id))) {
                return yield* fail("failed", "其他 T3 对话也绑定了这个 CLI 会话，请先核对绑定。");
              }
              const project = yield* projects.getById(owned.thread.projectId);
              const cwd =
                owned.thread.worktreePath ??
                Option.getOrNull(Option.map(project, (p) => p.workspaceRoot));
              if (!cwd) return yield* fail("failed", "无法确定这个 CLI 会话所在的工作区。");
              seen.add(key);
              const modelSelection = owned.runs.findLast(
                (run) => run.providerThreadId === providerThread.id,
              )?.modelSelection ?? {
                ...owned.thread.modelSelection,
                instanceId: providerThread.providerInstanceId,
              };
              targets.push({
                thread: owned.thread,
                providerThread,
                nativeThreadId,
                cwd,
                modelSelection,
              });
            }
          }

          const existingJournal = paths
            ? yield* readPurgeJournalAt(paths.journalFile).pipe(
                Effect.provideService(FileSystem.FileSystem, paths.fs),
              )
            : undefined;
          const priorItemsByKey = new Map(
            (existingJournal?.items ?? []).map((item) => [
              bindingKey(item.providerInstanceId, item.nativeThreadId),
              item,
            ]),
          );
          const hadPriorDeletes = (existingJournal?.items ?? []).some(
            (item) => item.status === "deleted",
          );
          const wasArchived = existingJournal
            ? existingJournal.wasArchivedBeforePurge
            : thread.archivedAt !== null;
          const stamp = yield* nowIso;

          let initialJournal: PurgeJournal = {
            threadId,
            childIds: [...childIds],
            confirmedTitle: input.confirmedTitle,
            wasArchivedBeforePurge: wasArchived,
            archivedByPurge: existingJournal?.archivedByPurge ?? false,
            phase: "preparing",
            backupDir: paths?.backupsDir ?? "",
            t3SnapshotPath: paths?.t3SnapshotPath ?? "",
            items: targets.map((target) => {
              const prior = priorItemsByKey.get(
                bindingKey(target.providerThread.providerInstanceId, target.nativeThreadId),
              );
              return {
                providerInstanceId: target.providerThread.providerInstanceId,
                driver: target.providerThread.driver,
                nativeThreadId: target.nativeThreadId,
                status: prior?.status === "deleted" ? "deleted" : "pending",
                ...(prior?.backup === undefined ? {} : { backup: prior.backup }),
                updatedAt: prior?.updatedAt ?? stamp,
              };
            }),
            startedAt: existingJournal?.startedAt ?? stamp,
            updatedAt: stamp,
          };

          if (paths && targets.length > 0) {
            if (!existingJournal) {
              yield* writeSnapshotJson(paths.t3SnapshotPath, {
                threadId,
                childIds,
                wasArchivedBeforePurge: wasArchived,
                capturedAt: stamp,
                threads: ownedSnapshots,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, paths.fs),
                Effect.provideService(Path.Path, paths.path),
              );
            }
            yield* writePurgeJournalAt(paths.journalFile, initialJournal).pipe(
              Effect.provideService(FileSystem.FileSystem, paths.fs),
              Effect.provideService(Path.Path, paths.path),
            );
          }

          // Archiving detaches T3's own live sessions, which hold Codex's writer lock.
          if (targets.length > 0 && thread.archivedAt === null) {
            yield* dispatch("thread.archive").pipe(
              Effect.mapError((cause) =>
                fail("failed", `Could not release the session: ${describe(cause)}`),
              ),
            );
            initialJournal = { ...initialJournal, archivedByPurge: true, updatedAt: yield* nowIso };
            if (paths) {
              yield* writePurgeJournalAt(paths.journalFile, initialJournal).pipe(
                Effect.provideService(FileSystem.FileSystem, paths.fs),
                Effect.provideService(Path.Path, paths.path),
              );
            }
          }

          const outcome =
            targets.length === 0
              ? {
                  native: [] as T3CodeSPurgedNativeThread[],
                  stillDeleted: 0,
                  hadPriorDeletes: false,
                }
              : yield* removeBindings(targets, {
                  paths,
                  journal: initialJournal,
                  hadPriorDeletes,
                }).pipe(
                  Effect.scoped,
                  Effect.onExit((exit) =>
                    Exit.isFailure(exit) && targets.length > 0 && !wasArchived
                      ? Effect.gen(function* () {
                          yield* dispatch("thread.unarchive").pipe(Effect.ignore);
                          if (paths) {
                            const latest = yield* readPurgeJournalAt(paths.journalFile).pipe(
                              Effect.provideService(FileSystem.FileSystem, paths.fs),
                            );
                            if (latest) {
                              yield* writePurgeJournalAt(paths.journalFile, {
                                ...latest,
                                archivedByPurge: false,
                                updatedAt: yield* nowIso,
                              }).pipe(
                                Effect.provideService(FileSystem.FileSystem, paths.fs),
                                Effect.provideService(Path.Path, paths.path),
                              );
                            }
                          }
                        }).pipe(Effect.ignore)
                      : Effect.void,
                  ),
                );

          const { native } = outcome;
          if (native.some((entry) => !entry.deleted)) {
            if (targets.length > 0 && !wasArchived) {
              yield* dispatch("thread.unarchive").pipe(Effect.ignore);
            }
            if (paths) {
              const latest = yield* readPurgeJournalAt(paths.journalFile).pipe(
                Effect.provideService(FileSystem.FileSystem, paths.fs),
              );
              if (
                latest &&
                outcome.stillDeleted === 0 &&
                !outcome.hadPriorDeletes &&
                !native.some((entry) => entry.restored)
              ) {
                // Prepare failed before any CLI session was touched: clean up the unused scratch backup.
                yield* removePurgeJournalDir(paths.dir).pipe(
                  Effect.provideService(FileSystem.FileSystem, paths.fs),
                );
              } else if (latest && !wasArchived) {
                yield* writePurgeJournalAt(paths.journalFile, {
                  ...latest,
                  archivedByPurge: false,
                  updatedAt: yield* nowIso,
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, paths.fs),
                  Effect.provideService(Path.Path, paths.path),
                );
              }
            }
            yield* Effect.logWarning("T3 Code S purge kept the thread: a native delete failed", {
              threadId,
              native,
            });
            return {
              ids: [threadId, ...childIds],
              result: {
                threadId,
                status: "native_failed",
                t3Deleted: false,
                native,
                ...(paths && outcome.stillDeleted > 0 ? { backupPath: paths.dir } : {}),
              } satisfies T3CodeSPurgeThreadResult,
            };
          }

          yield* dispatch("thread.delete").pipe(
            Effect.mapError((cause) =>
              fail(
                "failed",
                `CLI sessions were deleted, but T3 could not delete the thread: ${describe(cause)}`,
              ),
            ),
          );
          if (paths) {
            yield* removePurgeJournalDir(paths.dir).pipe(
              Effect.provideService(FileSystem.FileSystem, paths.fs),
            );
          }
          yield* Effect.logInfo("T3 Code S purge deleted a thread and its native sessions", {
            threadId,
            nativeSessions: native.length,
          });
          return {
            ids: [threadId, ...childIds],
            result: {
              threadId,
              status: "purged",
              t3Deleted: true,
              native,
            } satisfies T3CodeSPurgeThreadResult,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) => (isPurgeError(cause) ? cause : fail("failed", describe(cause)))),
      );
    if (!locked.result.t3Deleted) return locked.result;
    // The upstream outbox redacts history after detach, and a surviving fork can retain shared rows.
    for (let attempt = 0; attempt < 12; attempt++) {
      const cleaned = yield* Effect.forEach(locked.ids, (id) =>
        orchestrator.getThreadRecords(id, ["runs", "messages", "turnItems"]).pipe(
          Effect.map(
            ({ thread, runs, messages, turnItems }) =>
              thread.deletedAt !== null &&
              thread.title === DELETED_THREAD_TITLE &&
              runs.length === 0 &&
              messages.length === 0 &&
              turnItems.length === 0,
          ),
          Effect.orElseSucceed(() => false),
        ),
      );
      if (cleaned.every(Boolean)) return locked.result;
      yield* Effect.sleep("250 millis");
    }
    return { ...locked.result, status: "cleanup_pending" as const };
  });

  const inspectThreadPurge = Effect.fn("T3CodeSThreadPurge.inspectThreadPurge")(function* (
    input: T3CodeSInspectThreadPurgeInput,
  ) {
    const threadId = input.threadId;
    const fail = (reason: T3CodeSPurgeError["reason"], detail: string) =>
      new T3CodeSPurgeError({ threadId, reason, detail });
    const collectForCascade = Effect.fn("T3CodeSThreadPurge.collectCascadePurgeRecords")(function* (
      childIds: ReadonlyArray<ThreadId>,
    ) {
      const rootRecords = yield* orchestrator
        .getThreadRecords(threadId, ["attempts", "providerThreads", "providerTurns"])
        .pipe(Effect.mapError(() => fail("not_found", "This thread no longer exists.")));
      if (rootRecords.thread.deletedAt !== null) {
        return yield* fail("not_found", "This thread was already deleted.");
      }
      const allRecordSets = [{ id: threadId, records: rootRecords }];
      for (const childId of childIds) {
        if (childId === threadId) continue;
        const childRecords = yield* orchestrator
          .getThreadRecords(childId, ["attempts", "providerThreads", "providerTurns"])
          .pipe(Effect.option);
        if (Option.isSome(childRecords) && childRecords.value.thread.deletedAt === null) {
          allRecordSets.push({ id: childId, records: childRecords.value });
        }
      }
      return allRecordSets;
    });
    const allRecordSets = orchestrator.withThreadDeletion
      ? yield* orchestrator
          .withThreadDeletion(threadId, (childIds) => collectForCascade(childIds))
          .pipe(
            Effect.mapError((cause) =>
              isPurgeError(cause) ? cause : fail("failed", describe(cause)),
            ),
          )
      : yield* collectForCascade([]);
    const seen = new Set<string>();
    const bindings: Array<T3CodeSInspectPurgeBinding> = [];
    for (const entry of allRecordSets) {
      const historicalBindings = yield* collectHistoricalBindings(sql, entry.id).pipe(
        Effect.mapError((cause) => fail("failed", describe(cause))),
      );
      const candidateProviders = collectProviderThreadBindings({
        threadId: entry.id,
        providerThreads: entry.records.providerThreads,
        providerTurns: entry.records.providerTurns,
        attempts: entry.records.attempts,
        historicalBindings,
      });

      for (const providerThread of candidateProviders) {
        const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
        if (!nativeThreadId) continue;
        const key = bindingKey(providerThread.providerInstanceId, nativeThreadId);
        if (seen.has(key)) continue;
        seen.add(key);

        bindings.push({
          providerInstanceId: providerThread.providerInstanceId,
          driver: providerThread.driver,
          nativeThreadId,
        });
      }
    }

    return {
      threadId,
      bindings,
    } satisfies T3CodeSInspectThreadPurgeResult;
  });

  return {
    purgeThread,
    inspectThreadPurge,
    getPurgeJournal,
    restorePurgeBackup,
    recoverInterruptedPurges,
  };
});

export type T3CodeSThreadPurgeShape = Effect.Success<typeof make>;

export class T3CodeSThreadPurge extends Context.Service<
  T3CodeSThreadPurge,
  T3CodeSThreadPurgeShape
>()("t3/t3-code-s/ThreadPurge/T3CodeSThreadPurge") {}

export const layer = Layer.effect(T3CodeSThreadPurge, make);
