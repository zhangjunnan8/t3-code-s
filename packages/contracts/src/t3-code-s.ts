/**
 * T3 Code S additions to the WebSocket API.
 *
 * Everything T3 Code S adds to the RPC surface lives in this file so that an upstream update
 * only has to keep three small hook points in `rpc.ts` (method names, the Rpc list and the export).
 */
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const T3_CODE_S_WS_METHODS = {
  // Existing desktop and host versions exchange these method names and error tags.
  t3CodeSSyncThread: "homecluster.syncThread",
  t3CodeSSyncThreads: "homecluster.syncThreads",
  t3CodeSPurgeThread: "homecluster.purgeThread",
  t3CodeSInspectThreadPurge: "homecluster.inspectThreadPurge",
} as const;

/** Where the provider's own record says the session runs, when it differs from T3's. */
export const T3CodeSThreadRelocation = Schema.Struct({
  providerCwd: Schema.NullOr(Schema.String),
  t3Cwd: Schema.NullOr(Schema.String),
});
export type T3CodeSThreadRelocation = typeof T3CodeSThreadRelocation.Type;

export const T3CodeSSyncThreadInput = Schema.Struct({ threadId: ThreadId });
export type T3CodeSSyncThreadInput = typeof T3CodeSSyncThreadInput.Type;

export const T3CodeSSyncThreadStatus = Schema.Literals(["synced", "up_to_date", "skipped"]);
export type T3CodeSSyncThreadStatus = typeof T3CodeSSyncThreadStatus.Type;

export const T3CodeSSyncThreadResult = Schema.Struct({
  threadId: ThreadId,
  status: T3CodeSSyncThreadStatus,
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
  /** Optional diagnostic detail (e.g. divergence, ambiguous duplicate-text match, or active CLI lock). */
  detail: Schema.optional(Schema.String),
  projectChanged: Schema.optionalKey(Schema.Boolean),
  projectConflict: Schema.optionalKey(Schema.Boolean),
  relocation: Schema.optional(T3CodeSThreadRelocation),
});
export type T3CodeSSyncThreadResult = typeof T3CodeSSyncThreadResult.Type;

export const T3CodeSSyncThreadsInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type T3CodeSSyncThreadsInput = typeof T3CodeSSyncThreadsInput.Type;

export const T3CodeSSyncThreadsResult = Schema.Struct({
  projectChanges: NonNegativeInt,
  projectConflicts: NonNegativeInt,
  checked: NonNegativeInt,
  syncedThreads: NonNegativeInt,
  importedTurns: NonNegativeInt,
  skipped: NonNegativeInt,
  failed: NonNegativeInt,
});
export type T3CodeSSyncThreadsResult = typeof T3CodeSSyncThreadsResult.Type;

export class T3CodeSSyncError extends Schema.TaggedError<T3CodeSSyncError>()(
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

export const T3CodeSPurgeThreadInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * The thread title the person confirmed. The server rejects the purge when it no longer
   * matches, so a stale dialog never deletes a different conversation.
   */
  confirmedTitle: Schema.String,
});
export type T3CodeSPurgeThreadInput = typeof T3CodeSPurgeThreadInput.Type;

export const T3CodeSPurgedNativeThread = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  nativeThreadId: Schema.String,
  deleted: Schema.Boolean,
  restored: Schema.optional(Schema.Boolean),
  backupSaved: Schema.optional(Schema.Boolean),
  detail: Schema.optional(Schema.String),
});
export type T3CodeSPurgedNativeThread = typeof T3CodeSPurgedNativeThread.Type;

export const T3CodeSPurgeThreadResult = Schema.Struct({
  threadId: ThreadId,
  /** `purged`: provider sessions and the T3 thread are gone. `native_failed`: nothing was deleted in T3. */
  status: Schema.Literals(["purged", "native_failed", "cleanup_pending"]),
  t3Deleted: Schema.Boolean,
  native: Schema.Array(T3CodeSPurgedNativeThread),
  backupPath: Schema.optional(Schema.String),
});
export type T3CodeSPurgeThreadResult = typeof T3CodeSPurgeThreadResult.Type;

export class T3CodeSPurgeError extends Schema.TaggedError<T3CodeSPurgeError>()(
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

export const T3CodeSInspectThreadPurgeInput = Schema.Struct({
  threadId: ThreadId,
});
export type T3CodeSInspectThreadPurgeInput = typeof T3CodeSInspectThreadPurgeInput.Type;

export const T3CodeSInspectPurgeBinding = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  nativeThreadId: Schema.String,
  /** Optional fields retained for decoding responses from remote 0.1.18-s.1 hosts. */
  storageMode: Schema.optional(Schema.Literals(["isolated", "shared", "custom"])),
  storePath: Schema.optional(Schema.String),
});
export type T3CodeSInspectPurgeBinding = typeof T3CodeSInspectPurgeBinding.Type;

export const T3CodeSInspectThreadPurgeResult = Schema.Struct({
  threadId: ThreadId,
  bindings: Schema.Array(T3CodeSInspectPurgeBinding),
});
export type T3CodeSInspectThreadPurgeResult = typeof T3CodeSInspectThreadPurgeResult.Type;

export const WsT3CodeSSyncThreadRpc = Rpc.make(T3_CODE_S_WS_METHODS.t3CodeSSyncThread, {
  payload: T3CodeSSyncThreadInput,
  success: T3CodeSSyncThreadResult,
  error: Schema.Union([T3CodeSSyncError, EnvironmentAuthorizationError]),
});

export const WsT3CodeSSyncThreadsRpc = Rpc.make(T3_CODE_S_WS_METHODS.t3CodeSSyncThreads, {
  payload: T3CodeSSyncThreadsInput,
  success: T3CodeSSyncThreadsResult,
  error: Schema.Union([T3CodeSSyncError, EnvironmentAuthorizationError]),
});

export const WsT3CodeSPurgeThreadRpc = Rpc.make(T3_CODE_S_WS_METHODS.t3CodeSPurgeThread, {
  payload: T3CodeSPurgeThreadInput,
  success: T3CodeSPurgeThreadResult,
  error: Schema.Union([T3CodeSPurgeError, EnvironmentAuthorizationError]),
});

export const WsT3CodeSInspectThreadPurgeRpc = Rpc.make(
  T3_CODE_S_WS_METHODS.t3CodeSInspectThreadPurge,
  {
    payload: T3CodeSInspectThreadPurgeInput,
    success: T3CodeSInspectThreadPurgeResult,
    error: Schema.Union([T3CodeSPurgeError, EnvironmentAuthorizationError]),
  },
);
