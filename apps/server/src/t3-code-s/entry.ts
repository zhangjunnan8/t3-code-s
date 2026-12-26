/**
 * T3 Code S entry points for upstream modules. ws.ts and serverRuntimeStartup.ts call these
 * through one line each; the services are optional so upstream tests that build those modules
 * with their own layers keep compiling and running unchanged.
 */
import {
  T3CodeSPurgeError,
  T3CodeSSyncError,
  type T3CodeSInspectThreadPurgeInput,
  type T3CodeSMigrateAntigravityStoreInput,
  type T3CodeSPurgeThreadInput,
  type T3CodeSRollbackAntigravityMigrationInput,
  type T3CodeSSyncThreadInput,
  type T3CodeSSyncThreadsInput,
  WS_METHODS,
} from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AntigravityMigration from "./AntigravityMigration.ts";
import * as HistorySync from "./HistorySync.ts";
import * as ThreadPurge from "./ThreadPurge.ts";

const UNAVAILABLE = "This server was built without T3 Code S session tools.";

/** Handlers to spread into `RemainingWsRpcGroup.of({...})`. */
export const makeWsHandlers = Effect.gen(function* () {
  const sync = yield* Effect.serviceOption(HistorySync.T3CodeSHistorySync);
  const purge = yield* Effect.serviceOption(ThreadPurge.T3CodeSThreadPurge);
  const agyMigration = yield* Effect.serviceOption(
    AntigravityMigration.T3CodeSAntigravityMigration,
  );
  return {
    [WS_METHODS.t3CodeSSyncThread]: (input: T3CodeSSyncThreadInput) =>
      Option.isSome(sync)
        ? sync.value.syncThread(input)
        : Effect.fail(new T3CodeSSyncError({ threadId: input.threadId, detail: UNAVAILABLE })),
    [WS_METHODS.t3CodeSSyncThreads]: (input: T3CodeSSyncThreadsInput) =>
      Option.isSome(sync)
        ? sync.value.syncThreads(input)
        : Effect.fail(new T3CodeSSyncError({ detail: UNAVAILABLE })),
    [WS_METHODS.t3CodeSPurgeThread]: (input: T3CodeSPurgeThreadInput) =>
      Option.isSome(purge)
        ? purge.value.purgeThread(input)
        : Effect.fail(
            new T3CodeSPurgeError({
              threadId: input.threadId,
              reason: "failed",
              detail: UNAVAILABLE,
            }),
          ),
    [WS_METHODS.t3CodeSInspectThreadPurge]: (input: T3CodeSInspectThreadPurgeInput) =>
      Option.isSome(purge)
        ? purge.value.inspectThreadPurge(input)
        : Effect.fail(
            new T3CodeSPurgeError({
              threadId: input.threadId,
              reason: "failed",
              detail: UNAVAILABLE,
            }),
          ),
    [WS_METHODS.t3CodeSMigrateAntigravityStore]: (input: T3CodeSMigrateAntigravityStoreInput) =>
      Option.isSome(agyMigration)
        ? agyMigration.value.migrateStore(input)
        : Effect.fail(new T3CodeSSyncError({ detail: UNAVAILABLE })),
    [WS_METHODS.t3CodeSRollbackAntigravityMigration]: (
      input: T3CodeSRollbackAntigravityMigrationInput,
    ) =>
      Option.isSome(agyMigration)
        ? agyMigration.value.rollbackMigration(input)
        : Effect.fail(new T3CodeSSyncError({ detail: UNAVAILABLE })),
  } as const;
});

/** Startup: recover any mid-exit purge journals, then pick up external Codex turns. */
export const startupHistorySync = Effect.gen(function* () {
  const purge = yield* Effect.serviceOption(ThreadPurge.T3CodeSThreadPurge);
  if (Option.isSome(purge) && purge.value.recoverInterruptedPurges) {
    yield* purge.value.recoverInterruptedPurges.pipe(
      Effect.catch((error) =>
        Effect.logWarning("T3 Code S interrupted purge recovery failed", {
          detail: String(error),
        }),
      ),
    );
  }
  const sync = yield* Effect.serviceOption(HistorySync.T3CodeSHistorySync);
  if (Option.isNone(sync)) return;
  yield* sync.value.syncThreads({}).pipe(
    Effect.tap((summary) => Effect.logInfo("T3 Code S startup history sync", summary)),
    Effect.catch((error) =>
      Effect.logWarning("T3 Code S startup history sync failed", { detail: error.detail }),
    ),
  );
});
