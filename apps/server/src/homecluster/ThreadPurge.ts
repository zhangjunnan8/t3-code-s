/**
 * HomeCluster: permanently delete a thread, including its Codex sessions.
 *
 * Upstream "Delete" removes the conversation from T3 but leaves Codex's own history, so Codex
 * can still show and resume it. Purge deletes the native sessions first and only then deletes
 * the T3 thread: if Codex refuses, nothing is deleted in T3 and the person can try again.
 */
import {
  CommandId,
  HomeclusterPurgeError,
  type HomeclusterPurgeThreadInput,
  type HomeclusterPurgeThreadResult,
  type HomeclusterPurgedNativeThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DELETED_THREAD_TITLE } from "../orchestration-v2/ProjectionMaintenance.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";

const isPurgeError = Schema.is(HomeclusterPurgeError);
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

interface NativeTarget {
  readonly thread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeThreadId: string;
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;

  /** Deletes one native session and confirms Codex no longer has it. */
  const deleteNative = Effect.fn("HomeclusterThreadPurge.deleteNative")(function* (
    target: NativeTarget,
  ) {
    return yield* Effect.gen(function* () {
      const instanceId = target.providerThread.providerInstanceId;
      const adapter = yield* registry.get(instanceId);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: instanceId,
        threadId: target.thread.id,
      });
      const session = yield* adapter.openSession({
        threadId: target.thread.id,
        providerSessionId,
        modelSelection: target.thread.modelSelection,
        runtimePolicy: {
          runtimeMode: target.thread.runtimeMode,
          interactionMode: target.thread.interactionMode,
          cwd: null,
        },
        initialNativeThreadId: target.nativeThreadId,
      });
      const deleteNativeThread = session.deleteNativeThread;
      if (deleteNativeThread === undefined) {
        return yield* Effect.fail(
          `${target.providerThread.driver} cannot delete its sessions from T3 Code.`,
        );
      }
      let lastError = "";
      for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt += 1) {
        const outcome = yield* deleteNativeThread({ providerThread: target.providerThread }).pipe(
          Effect.result,
        );
        if (outcome._tag === "Success") {
          lastError = "";
          break;
        }
        lastError = describe(outcome.failure);
        if (
          attempt === DELETE_ATTEMPTS ||
          !/active writer|(?:is|still) loaded|thread is active|in use/i.test(lastError)
        )
          break;
        yield* Effect.sleep(DELETE_RETRY_DELAY);
      }
      if (lastError !== "") return yield* Effect.fail(lastError);
    }).pipe(
      Effect.scoped,
      Effect.timeout("2 minutes"),
      Effect.match({
        onSuccess: (): HomeclusterPurgedNativeThread => ({
          providerInstanceId: target.providerThread.providerInstanceId,
          nativeThreadId: target.nativeThreadId,
          deleted: true,
        }),
        onFailure: (cause): HomeclusterPurgedNativeThread => ({
          providerInstanceId: target.providerThread.providerInstanceId,
          nativeThreadId: target.nativeThreadId,
          deleted: false,
          detail: describe(cause),
        }),
      }),
    );
  });

  const purgeThread = Effect.fn("HomeclusterThreadPurge.purgeThread")(function* (
    input: HomeclusterPurgeThreadInput,
  ) {
    const threadId = input.threadId;
    const fail = (reason: HomeclusterPurgeError["reason"], detail: string) =>
      new HomeclusterPurgeError({ threadId, reason, detail });
    if (!orchestrator.withThreadDeletion)
      return yield* fail("failed", "Thread deletion is unavailable.");
    const locked = yield* orchestrator
      .withThreadDeletion(threadId, (childIds, commit) =>
        Effect.gen(function* () {
          const dispatch = (type: "thread.archive" | "thread.unarchive" | "thread.delete") =>
            Effect.flatMap(idAllocator.allocate.event({ threadId }), (id) =>
              commit(type, CommandId.make(`homecluster-purge:${id}`)),
            );
          const records = yield* orchestrator
            .getThreadRecords(threadId, ["runs", "providerThreads"])
            .pipe(Effect.mapError(() => fail("not_found", "This thread no longer exists.")));
          const thread = records.thread;
          if (thread.deletedAt !== null) {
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
          const seen = new Set<string>();
          for (const id of [threadId, ...childIds]) {
            const owned =
              id === threadId
                ? records
                : yield* orchestrator
                    .getThreadRecords(id, ["runs", "providerThreads"])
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
            for (const providerThread of owned.providerThreads) {
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              if (
                providerThread.appThreadId !== id ||
                nativeThreadId == null ||
                seen.has(`${providerThread.providerInstanceId}:${nativeThreadId}`)
              ) {
                continue;
              }
              if (
                providerThread.driver !== "codex" ||
                providerThread.nativeThreadRef?.strength !== "strong"
              ) {
                return yield* fail(
                  "failed",
                  "Only confirmed Codex session bindings can be permanently deleted.",
                );
              }
              const shared = yield* sql`SELECT 1 FROM orchestration_v2_projection_provider_threads p
          JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
          WHERE t.deleted_at IS NULL AND p.thread_id <> ${id} AND p.driver = 'codex'
          AND json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ${nativeThreadId} LIMIT 1`.pipe(
                Effect.mapError((cause) => fail("failed", describe(cause))),
              );
              if (shared.length)
                return yield* fail("failed", "Another T3 thread also owns this native session.");
              seen.add(`${providerThread.providerInstanceId}:${nativeThreadId}`);
              targets.push({ thread: owned.thread, providerThread, nativeThreadId });
            }
          }

          // Archiving detaches T3's own live sessions, which hold Codex's writer lock.
          const wasArchived = thread.archivedAt !== null;
          if (targets.length > 0 && !wasArchived) {
            yield* dispatch("thread.archive").pipe(
              Effect.mapError((cause) =>
                fail("failed", `Could not release the session: ${describe(cause)}`),
              ),
            );
          }
          const native = yield* Effect.forEach(targets, deleteNative, { concurrency: 1 });
          if (native.some((entry) => !entry.deleted)) {
            if (targets.length > 0 && !wasArchived) {
              yield* dispatch("thread.unarchive").pipe(Effect.ignore);
            }
            yield* Effect.logWarning("homecluster purge kept the thread: a native delete failed", {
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
              } satisfies HomeclusterPurgeThreadResult,
            };
          }
          yield* dispatch("thread.delete").pipe(
            Effect.mapError((cause) =>
              fail(
                "failed",
                `Codex sessions were deleted, but T3 could not delete the thread: ${describe(cause)}`,
              ),
            ),
          );
          yield* Effect.logInfo("homecluster purge deleted a thread and its native sessions", {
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
            } satisfies HomeclusterPurgeThreadResult,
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

  return { purgeThread };
});

export type HomeclusterThreadPurgeShape = Effect.Success<typeof make>;

export class HomeclusterThreadPurge extends Context.Service<
  HomeclusterThreadPurge,
  HomeclusterThreadPurgeShape
>()("t3/homecluster/ThreadPurge/HomeclusterThreadPurge") {}

export const layer = Layer.effect(HomeclusterThreadPurge, make);
