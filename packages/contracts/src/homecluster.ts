/**
 * HomeCluster additions to the T3 Code WebSocket API.
 *
 * Everything HomeCluster adds to the RPC surface lives in this file so that an upstream update
 * only has to keep three small hook points in `rpc.ts` (method names, the Rpc list and the export).
 */
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const HOMECLUSTER_WS_METHODS = {
  homeclusterSyncThread: "homecluster.syncThread",
  homeclusterSyncThreads: "homecluster.syncThreads",
  homeclusterPurgeThread: "homecluster.purgeThread",
} as const;

/** Where the provider's own record says the session runs, when it differs from T3's. */
export const HomeclusterThreadRelocation = Schema.Struct({
  providerCwd: Schema.NullOr(Schema.String),
  t3Cwd: Schema.NullOr(Schema.String),
});
export type HomeclusterThreadRelocation = typeof HomeclusterThreadRelocation.Type;

export const HomeclusterSyncThreadInput = Schema.Struct({ threadId: ThreadId });
export type HomeclusterSyncThreadInput = typeof HomeclusterSyncThreadInput.Type;

export const HomeclusterSyncThreadStatus = Schema.Literals(["synced", "up_to_date", "skipped"]);
export type HomeclusterSyncThreadStatus = typeof HomeclusterSyncThreadStatus.Type;

export const HomeclusterSyncThreadResult = Schema.Struct({
  threadId: ThreadId,
  status: HomeclusterSyncThreadStatus,
  importedTurns: NonNegativeInt,
  /** Machine-readable reason for `skipped`. */
  reason: Schema.optional(
    Schema.Literals([
      "not_codex",
      "no_native_thread",
      "running",
      "provider_active",
      "deleted",
      "diverged",
    ]),
  ),
  projectChanged: Schema.optionalKey(Schema.Boolean),
  projectConflict: Schema.optionalKey(Schema.Boolean),
  relocation: Schema.optional(HomeclusterThreadRelocation),
});
export type HomeclusterSyncThreadResult = typeof HomeclusterSyncThreadResult.Type;

export const HomeclusterSyncThreadsInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type HomeclusterSyncThreadsInput = typeof HomeclusterSyncThreadsInput.Type;

export const HomeclusterSyncThreadsResult = Schema.Struct({
  projectChanges: NonNegativeInt,
  projectConflicts: NonNegativeInt,
  checked: NonNegativeInt,
  syncedThreads: NonNegativeInt,
  importedTurns: NonNegativeInt,
  skipped: NonNegativeInt,
  failed: NonNegativeInt,
});
export type HomeclusterSyncThreadsResult = typeof HomeclusterSyncThreadsResult.Type;

export class HomeclusterSyncError extends Schema.TaggedError<HomeclusterSyncError>()(
  "HomeclusterSyncError",
  {
    threadId: Schema.optional(ThreadId),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const HomeclusterPurgeThreadInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * The thread title the person confirmed. The server rejects the purge when it no longer
   * matches, so a stale dialog never deletes a different conversation.
   */
  confirmedTitle: Schema.String,
});
export type HomeclusterPurgeThreadInput = typeof HomeclusterPurgeThreadInput.Type;

export const HomeclusterPurgedNativeThread = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  nativeThreadId: Schema.String,
  deleted: Schema.Boolean,
  detail: Schema.optional(Schema.String),
});
export type HomeclusterPurgedNativeThread = typeof HomeclusterPurgedNativeThread.Type;

export const HomeclusterPurgeThreadResult = Schema.Struct({
  threadId: ThreadId,
  /** `purged`: provider sessions and the T3 thread are gone. `native_failed`: nothing was deleted in T3. */
  status: Schema.Literals(["purged", "native_failed", "cleanup_pending"]),
  t3Deleted: Schema.Boolean,
  native: Schema.Array(HomeclusterPurgedNativeThread),
});
export type HomeclusterPurgeThreadResult = typeof HomeclusterPurgeThreadResult.Type;

export class HomeclusterPurgeError extends Schema.TaggedError<HomeclusterPurgeError>()(
  "HomeclusterPurgeError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["not_found", "running", "title_mismatch", "failed"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const WsHomeclusterSyncThreadRpc = Rpc.make(HOMECLUSTER_WS_METHODS.homeclusterSyncThread, {
  payload: HomeclusterSyncThreadInput,
  success: HomeclusterSyncThreadResult,
  error: Schema.Union([HomeclusterSyncError, EnvironmentAuthorizationError]),
});

export const WsHomeclusterSyncThreadsRpc = Rpc.make(HOMECLUSTER_WS_METHODS.homeclusterSyncThreads, {
  payload: HomeclusterSyncThreadsInput,
  success: HomeclusterSyncThreadsResult,
  error: Schema.Union([HomeclusterSyncError, EnvironmentAuthorizationError]),
});

export const WsHomeclusterPurgeThreadRpc = Rpc.make(HOMECLUSTER_WS_METHODS.homeclusterPurgeThread, {
  payload: HomeclusterPurgeThreadInput,
  success: HomeclusterPurgeThreadResult,
  error: Schema.Union([HomeclusterPurgeError, EnvironmentAuthorizationError]),
});
