/**
 * T3 Code S: bring T3 threads up to date with turns added to their Codex sessions elsewhere
 * (Codex CLI, the Codex app, another T3). Runs at server start and on request from the UI.
 *
 * Reads use Codex `thread/read`, which does not take the session's writer lock, so a sync never
 * blocks Codex. Writes hold the thread's command lock, like every other thread mutation.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  T3CodeSSyncError,
  type T3CodeSSyncThreadResult,
  type T3CodeSSyncThreadsInput,
  type T3CodeSSyncThreadsResult,
} from "@t3tools/contracts/rpc";
import {
  comparablePath,
  localPath,
  createMembershipReader,
  directoryExists,
  resolveProjectRoot,
} from "./ProjectMembership.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  codexHistoryEvents,
  parseCodexHistoryThread,
  planCodexHistoryImport,
  type CodexHistoryThread,
} from "./codexHistoryMapping.ts";

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const READ_TIMEOUT = "2 minutes";
const isSyncError = Schema.is(T3CodeSSyncError);

const describe = (cause: unknown): string => {
  if (cause instanceof Error && cause.message) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(cause);
};

interface SyncCandidate {
  readonly thread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly cwd: string | null;
}

type SyncSkipReason = NonNullable<T3CodeSSyncThreadResult["reason"]>;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const projects = yield* ProjectService.ProjectService;

  const loadRecords = (threadId: ThreadId) =>
    orchestrator.getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"]);

  const skipped = (threadId: ThreadId, reason: SyncSkipReason): T3CodeSSyncThreadResult => ({
    threadId,
    status: "skipped",
    importedTurns: 0,
    reason,
  });

  /** A thread that is Codex-bound, idle and not deleted; otherwise why it is skipped. */
  const candidateFor = Effect.fn("T3CodeSHistorySync.candidateFor")(function* (threadId: ThreadId) {
    const records = yield* loadRecords(threadId);
    const thread = records.thread;
    if (thread.deletedAt !== null) return skipped(threadId, "deleted");
    const providerThread = records.providerThreads.find(
      (candidate) => candidate.id === thread.activeProviderThreadId,
    );
    if (providerThread === undefined || providerThread.driver !== "codex") {
      return skipped(threadId, "not_codex");
    }
    if (providerThread.nativeThreadRef === null) return skipped(threadId, "no_native_thread");
    if (records.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) {
      return skipped(threadId, "running");
    }
    const project = yield* projects.getById(thread.projectId);
    const cwd =
      thread.worktreePath ?? Option.getOrNull(Option.map(project, (p) => p.workspaceRoot));
    return { thread, providerThread, cwd } satisfies SyncCandidate;
  });

  /** One Codex app-server per provider instance; `thread/read` names the thread per call. */
  const withReader = Effect.fn("T3CodeSHistorySync.withReader")(function* <A, E, R>(
    first: SyncCandidate,
    use: (
      read: (candidate: SyncCandidate) => Effect.Effect<CodexHistoryThread, T3CodeSSyncError>,
    ) => Effect.Effect<A, E, R>,
  ) {
    return yield* Effect.gen(function* () {
      const instanceId: ProviderInstanceId = first.providerThread.providerInstanceId;
      const adapter = yield* registry.get(instanceId);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: instanceId,
        threadId: first.thread.id,
      });
      const session = yield* adapter.openSession({
        threadId: first.thread.id,
        providerSessionId,
        modelSelection: first.thread.modelSelection,
        runtimePolicy: {
          runtimeMode: first.thread.runtimeMode,
          interactionMode: first.thread.interactionMode,
          cwd: first.cwd,
        },
        ...(first.providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: first.providerThread.nativeThreadRef.nativeId }),
      });
      const read = (candidate: SyncCandidate) =>
        session.readThreadSnapshot({ providerThread: candidate.providerThread }).pipe(
          Effect.timeout(READ_TIMEOUT),
          Effect.mapError(
            (cause) =>
              new T3CodeSSyncError({
                threadId: candidate.thread.id,
                detail: `Could not read the Codex session: ${describe(cause)}`,
              }),
          ),
          Effect.flatMap((snapshot) => {
            const parsed = parseCodexHistoryThread(snapshot.providerPayload);
            return parsed === null
              ? Effect.fail(
                  new T3CodeSSyncError({
                    threadId: candidate.thread.id,
                    detail: "Codex returned no readable thread.",
                  }),
                )
              : Effect.succeed(parsed);
          }),
        );
      return yield* use(read);
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        isSyncError(cause)
          ? cause
          : new T3CodeSSyncError({
              threadId: first.thread.id,
              detail: `Could not open the Codex provider: ${describe(cause)}`,
            }),
      ),
    );
  });

  const relocationOf = (candidate: SyncCandidate, codexThread: CodexHistoryThread) => {
    if (codexThread.cwd === null || candidate.cwd === null) return undefined;
    return comparablePath(codexThread.cwd) === comparablePath(candidate.cwd)
      ? undefined
      : { providerCwd: codexThread.cwd, t3Cwd: candidate.cwd };
  };

  /** Re-reads the thread under its lock and appends what Codex has beyond it. */
  const apply = (
    candidate: SyncCandidate,
    codexThread: CodexHistoryThread,
    membership = createMembershipReader(),
  ) =>
    threadCommands
      .withLock(
        candidate.thread.id,
        Effect.gen(function* () {
          const threadId = candidate.thread.id;
          const relocation = relocationOf(candidate, codexThread);
          const withRelocation = (result: T3CodeSSyncThreadResult) =>
            relocation === undefined ? result : { ...result, relocation };
          const current = yield* loadRecords(threadId);
          if (current.thread.deletedAt !== null)
            return withRelocation(skipped(threadId, "deleted"));
          if (current.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) {
            return withRelocation(skipped(threadId, "running"));
          }
          const providerThread = current.providerThreads.find(
            (thread) => thread.id === candidate.providerThread.id,
          );
          if (
            providerThread === undefined ||
            current.thread.activeProviderThreadId !== providerThread.id ||
            providerThread.nativeThreadRef?.nativeId !== codexThread.id
          ) {
            return withRelocation(skipped(threadId, "no_native_thread"));
          }
          if (
            codexThread.statusType === "active" ||
            codexThread.turns.some((turn) => turn.status === "inProgress")
          ) {
            return withRelocation(skipped(threadId, "provider_active"));
          }
          const facts = yield* Effect.promise(() =>
            membership(codexThread.rolloutPath, codexThread.id).catch(() => ({
              roots: [] as readonly string[],
              conflict: true,
            })),
          );
          const assignment = resolveProjectRoot(facts, Boolean(relocation));
          const root = assignment.root;
          const normalizedCwd = codexThread.cwd && comparablePath(codexThread.cwd);
          let projectChanged = false;
          let projectConflict = assignment.conflict;
          if (!projectConflict && root && normalizedCwd) {
            const exists = yield* Effect.promise(() => directoryExists(root));
            const target = exists
              ? yield* projects.getByWorkspaceRoot(localPath(root))
              : Option.none();
            // A directory reported by the Codex UI is not proof that the files or active cwd moved.
            if (Option.isSome(target) && target.value.id === current.thread.projectId && exists) {
              projectConflict = Boolean(relocation);
            } else if (
              exists &&
              comparablePath(root) === normalizedCwd &&
              Option.isSome(target) &&
              !current.thread.worktreePath &&
              !current.thread.lineage.parentThreadId &&
              !current.thread.forkedFrom &&
              target.value.archivedAt == null &&
              current.thread.projectId === candidate.thread.projectId
            ) {
              const now = yield* DateTime.now;
              const eventId = yield* idAllocator.allocate.event({ threadId });
              yield* eventSink.write({
                events: [
                  {
                    id: eventId,
                    type: "thread.metadata-updated",
                    threadId,
                    providerInstanceId: current.thread.providerInstanceId,
                    occurredAt: now,
                    payload: { ...current.thread, projectId: target.value.id, updatedAt: now },
                  },
                ],
              });
              projectChanged = true;
            } else {
              projectConflict = !exists || Boolean(relocation) || facts.roots.length > 0;
            }
          }
          const report = (result: T3CodeSSyncThreadResult): T3CodeSSyncThreadResult => ({
            ...withRelocation(result),
            projectChanged,
            projectConflict,
          });
          const knownNativeTurnIds = new Set(
            current.providerTurns.flatMap((turn) =>
              turn.providerThreadId !== providerThread.id || turn.nativeTurnRef?.nativeId == null
                ? []
                : [turn.nativeTurnRef.nativeId],
            ),
          );
          const legacy =
            current.runs.length === 0 && knownNativeTurnIds.size === 0
              ? yield* orchestrator.getThreadRecords(threadId, ["messages", "turnItems"])
              : null;
          if (
            legacy?.turnItems.some(
              (item) => item.type === "system_notice" && item.id.includes(":history-truncated:"),
            )
          ) {
            return report(skipped(threadId, "diverged"));
          }
          const plan = planCodexHistoryImport({
            ...(legacy ? { legacyMessages: legacy.messages } : {}),
            codexThread,
            knownNativeTurnIds,
            threadHasRuns: current.runs.length > 0,
          });
          if (plan.kind === "up_to_date") {
            return report({ threadId, status: "up_to_date", importedTurns: 0 });
          }
          if (plan.kind === "provider_active") {
            return report(skipped(threadId, "provider_active"));
          }
          if (plan.kind === "diverged") {
            yield* Effect.logWarning("T3 Code S history sync skipped a diverged thread", {
              threadId,
              detail: plan.detail,
            });
            return report(skipped(threadId, "diverged"));
          }
          const events = codexHistoryEvents({
            threadId,
            providerInstanceId: providerThread.providerInstanceId,
            modelSelection: current.thread.modelSelection,
            providerThread,
            turns: plan.turns,
            lastRunOrdinal: Math.max(0, ...current.runs.map((run) => run.ordinal)),
            lastProviderTurnOrdinal: Math.max(
              0,
              ...current.providerTurns
                .filter((turn) => turn.providerThreadId === providerThread.id)
                .map((turn) => turn.ordinal),
            ),
            now: yield* DateTime.now,
          });
          const stored = yield* eventSink.write({
            events,
            unlessNativeThreadOwned: providerThread,
          });
          if (stored.length === 0) return report(skipped(threadId, "no_native_thread"));
          yield* Effect.logInfo("T3 Code S history sync imported Codex turns", {
            threadId,
            importedTurns: plan.turns.length,
          });
          return report({ threadId, status: "synced", importedTurns: plan.turns.length });
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isSyncError(cause)
            ? cause
            : new T3CodeSSyncError({
                threadId: candidate.thread.id,
                detail: `Could not save the synced turns: ${describe(cause)}`,
              }),
        ),
      );

  const toSyncError = (threadId: ThreadId | undefined) => (cause: unknown) =>
    isSyncError(cause)
      ? cause
      : new T3CodeSSyncError({
          ...(threadId === undefined ? {} : { threadId }),
          detail: describe(cause),
        });

  const syncThread = Effect.fn("T3CodeSHistorySync.syncThread")(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const candidate = yield* candidateFor(input.threadId).pipe(
      Effect.mapError(toSyncError(input.threadId)),
    );
    if ("status" in candidate) return candidate;
    return yield* withReader(candidate, (read) =>
      read(candidate).pipe(Effect.flatMap((codexThread) => apply(candidate, codexThread))),
    );
  });

  const syncThreads = Effect.fn("T3CodeSHistorySync.syncThreads")(function* (
    input: T3CodeSSyncThreadsInput = {},
  ) {
    const entries = yield* orchestrator
      .listActiveThreads(input.projectId)
      .pipe(Effect.mapError(toSyncError(undefined)));
    const membership = createMembershipReader();
    const result = {
      projectChanges: 0,
      projectConflicts: 0,
      checked: 0,
      syncedThreads: 0,
      importedTurns: 0,
      skipped: 0,
      failed: 0,
    };
    const groups = new Map<ProviderInstanceId, Array<SyncCandidate>>();
    for (const entry of entries) {
      result.checked += 1;
      const candidate = yield* candidateFor(entry.id).pipe(Effect.option);
      if (Option.isNone(candidate)) {
        result.failed += 1;
        continue;
      }
      if ("status" in candidate.value) {
        result.skipped += 1;
        continue;
      }
      const instanceId = candidate.value.providerThread.providerInstanceId;
      const group = groups.get(instanceId) ?? [];
      group.push(candidate.value);
      groups.set(instanceId, group);
    }
    for (const candidates of groups.values()) {
      const first = candidates[0];
      if (first === undefined) continue;
      const opened = yield* withReader(first, (read) =>
        Effect.forEach(
          candidates,
          (candidate) =>
            read(candidate).pipe(
              Effect.flatMap((codexThread) => apply(candidate, codexThread, membership)),
              Effect.tap((synced) =>
                Effect.sync(() => {
                  if (synced.projectChanged) result.projectChanges += 1;
                  if (synced.projectConflict) result.projectConflicts += 1;
                  if (synced.status === "synced") {
                    result.syncedThreads += 1;
                    result.importedTurns += synced.importedTurns;
                  } else if (synced.status === "skipped") {
                    result.skipped += 1;
                  }
                }),
              ),
              Effect.catch((error) =>
                Effect.logWarning("T3 Code S history sync failed for a thread", {
                  threadId: candidate.thread.id,
                  detail: error.detail,
                }).pipe(Effect.andThen(Effect.sync(() => (result.failed += 1)))),
              ),
            ),
          { concurrency: 1, discard: true },
        ),
      ).pipe(Effect.result);
      if (opened._tag === "Failure") {
        result.failed += candidates.length;
        yield* Effect.logWarning("T3 Code S history sync could not open a provider", {
          providerInstanceId: first.providerThread.providerInstanceId,
          detail: opened.failure.detail,
        });
      }
    }
    return result satisfies T3CodeSSyncThreadsResult;
  });

  return { syncThread, syncThreads };
});

export type T3CodeSHistorySyncShape = Effect.Success<typeof make>;

export class T3CodeSHistorySync extends Context.Service<
  T3CodeSHistorySync,
  T3CodeSHistorySyncShape
>()("t3/t3-code-s/HistorySync/T3CodeSHistorySync") {}

export const layer = Layer.effect(T3CodeSHistorySync, make);
