/**
 * HomeCluster entry points for upstream modules. ws.ts and serverRuntimeStartup.ts call these
 * through one line each; the services are optional so upstream tests that build those modules
 * with their own layers keep compiling and running unchanged.
 */
import {
  HomeclusterPurgeError,
  HomeclusterSyncError,
  type HomeclusterPurgeThreadInput,
  type HomeclusterSyncThreadInput,
  type HomeclusterSyncThreadsInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as HistorySync from "./HistorySync.ts";
import * as ThreadPurge from "./ThreadPurge.ts";

const UNAVAILABLE = "This server was built without HomeCluster session tools.";

/** Handlers to spread into `ServerWsRpcGroup.of({...})`. */
export const makeWsHandlers = Effect.gen(function* () {
  const sync = yield* Effect.serviceOption(HistorySync.HomeclusterHistorySync);
  const purge = yield* Effect.serviceOption(ThreadPurge.HomeclusterThreadPurge);
  return {
    [WS_METHODS.homeclusterSyncThread]: (input: HomeclusterSyncThreadInput) =>
      Option.isSome(sync)
        ? sync.value.syncThread(input)
        : Effect.fail(new HomeclusterSyncError({ threadId: input.threadId, detail: UNAVAILABLE })),
    [WS_METHODS.homeclusterSyncThreads]: (input: HomeclusterSyncThreadsInput) =>
      Option.isSome(sync)
        ? sync.value.syncThreads(input)
        : Effect.fail(new HomeclusterSyncError({ detail: UNAVAILABLE })),
    [WS_METHODS.homeclusterPurgeThread]: (input: HomeclusterPurgeThreadInput) =>
      Option.isSome(purge)
        ? purge.value.purgeThread(input)
        : Effect.fail(
            new HomeclusterPurgeError({
              threadId: input.threadId,
              reason: "failed",
              detail: UNAVAILABLE,
            }),
          ),
  } as const;
});

/** Startup: pick up turns added to Codex sessions while this server was not running. */
export const startupHistorySync = Effect.gen(function* () {
  const sync = yield* Effect.serviceOption(HistorySync.HomeclusterHistorySync);
  if (Option.isNone(sync)) return;
  yield* sync.value.syncThreads({}).pipe(
    Effect.tap((summary) => Effect.logInfo("HomeCluster startup history sync", summary)),
    Effect.catch((error) =>
      Effect.logWarning("HomeCluster startup history sync failed", { detail: error.detail }),
    ),
  );
});
