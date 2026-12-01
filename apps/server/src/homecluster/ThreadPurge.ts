/** Permanently remove the bound provider sessions before deleting their T3 conversation. */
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
import * as Option from "effect/Option";
import * as ProjectService from "../project/ProjectService.ts";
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
  readonly cwd: string;
  readonly modelSelection: OrchestrationV2AppThread["modelSelection"];
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;

  const prepare = Effect.fn("HomeclusterThreadPurge.prepare")(function* (
    target: NativeTarget,
    ownedNativeIds: ReadonlySet<string>,
  ) {
    const instanceId = target.providerThread.providerInstanceId;
    const adapter = yield* registry.get(instanceId);
    if (adapter.driver !== target.providerThread.driver || !adapter.nativeThreadDeletion) {
      return yield* Effect.fail(`此 CLI（${instanceId}）未提供可验证的原生会话删除方式。`);
    }
    const runtimePolicy = {
      runtimeMode: target.thread.runtimeMode,
      interactionMode: target.thread.interactionMode,
      cwd: target.cwd,
    };
    if (adapter.nativeThreadDeletion !== "session") {
      return yield* adapter.nativeThreadDeletion({
        providerThread: target.providerThread,
        nativeId: target.nativeThreadId,
        cwd: target.cwd,
        runtimePolicy,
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
    if (session.prepareNativeThreadDeletion) {
      return yield* session.prepareNativeThreadDeletion({
        providerThread: target.providerThread,
        ownedNativeIds,
      });
    }
    if (!session.deleteNativeThread)
      return yield* Effect.fail(`此 CLI（${instanceId}）无法删除原生会话。`);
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

  const removeBindings = Effect.fn("HomeclusterThreadPurge.removeBindings")(function* (
    targets: ReadonlyArray<NativeTarget>,
  ) {
    const result: HomeclusterPurgedNativeThread[] = targets.map(
      ({ providerThread, nativeThreadId }) => ({
        providerInstanceId: providerThread.providerInstanceId,
        nativeThreadId,
        deleted: false,
      }),
    );
    const actions: Array<Effect.Effect<void, Error | string>> = [];
    for (const [index, target] of targets.entries()) {
      const ownedNativeIds = new Set(
        targets
          .filter(
            (other) =>
              other.providerThread.providerInstanceId === target.providerThread.providerInstanceId,
          )
          .map((other) => other.nativeThreadId),
      );
      const prepared = yield* prepare(target, ownedNativeIds).pipe(
        Effect.timeout("2 minutes"),
        Effect.result,
      );
      if (prepared._tag === "Failure") {
        result[index] = { ...result[index]!, detail: describe(prepared.failure) };
        return result;
      }
      actions.push(prepared.success);
    }
    for (const [index, action] of actions.entries()) {
      const outcome = yield* action.pipe(Effect.timeout("2 minutes"), Effect.result);
      result[index] =
        outcome._tag === "Success"
          ? { ...result[index]!, deleted: true }
          : { ...result[index]!, detail: describe(outcome.failure) };
      if (outcome._tag === "Failure") break;
    }
    return result;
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
            .getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"])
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
          const group = new Set([threadId, ...childIds].map(String));
          for (const id of [threadId, ...childIds]) {
            const owned =
              id === threadId
                ? records
                : yield* orchestrator
                    .getThreadRecords(id, ["runs", "providerThreads", "providerTurns"])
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
            const bindings = owned.providerThreads.flatMap((provider) => [
              provider,
              ...owned.providerTurns
                .filter(
                  (turn) =>
                    turn.providerThreadId === provider.id &&
                    turn.nativeThreadRef?.nativeId &&
                    turn.nativeThreadRef.nativeId !== provider.nativeThreadRef?.nativeId,
                )
                .map((turn) => ({ ...provider, nativeThreadRef: turn.nativeThreadRef! })),
            ]);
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
              const key = `${providerThread.providerInstanceId}\0${nativeThreadId}`;
              if (seen.has(key)) continue;
              const owners = yield* sql<{
                thread_id: string;
              }>`SELECT p.thread_id FROM orchestration_v2_projection_provider_threads p
                JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
                WHERE t.deleted_at IS NULL AND p.driver = ${providerThread.driver}
                AND json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ${nativeThreadId}
                UNION SELECT u.thread_id FROM orchestration_v2_projection_provider_turns u
                JOIN orchestration_v2_projection_threads t ON t.thread_id = u.thread_id
                WHERE t.deleted_at IS NULL AND json_extract(u.payload_json, '$.nativeThreadRef.driver') = ${providerThread.driver}
                AND json_extract(u.payload_json, '$.nativeThreadRef.nativeId') = ${nativeThreadId}`.pipe(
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

          // Archiving detaches T3's own live sessions, which hold Codex's writer lock.
          const wasArchived = thread.archivedAt !== null;
          if (targets.length > 0 && !wasArchived) {
            yield* dispatch("thread.archive").pipe(
              Effect.mapError((cause) =>
                fail("failed", `Could not release the session: ${describe(cause)}`),
              ),
            );
          }
          const native = yield* removeBindings(targets).pipe(Effect.scoped);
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
                `CLI sessions were deleted, but T3 could not delete the thread: ${describe(cause)}`,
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
