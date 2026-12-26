/**
 * T3 Code S: bring T3 threads up to date with turns added to their Codex or Antigravity (`agy`)
 * sessions elsewhere (official terminal CLIs, Codex app, or another T3). Runs at server start,
 * before Antigravity `session/resume`, and on request from the UI.
 */
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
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
import { AntigravitySettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { resolveAntigravityStorageLayout } from "../provider/acp/AntigravityProfilePaths.ts";
import {
  detectAntigravityExternalActivity,
  readAntigravitySessionWatermark,
  type AntigravitySessionWatermark,
} from "../provider/acp/AntigravitySessionFiles.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  agyHistoryEvents,
  type AgyHistoryThread,
  type ExistingT3Turn,
  makeAgyOrdinalAnchor,
  makeAgyTurnAnchor,
  parseAgyHistoryThread,
  planAgyHistorySync,
} from "./agyHistoryMapping.ts";
import {
  codexHistoryEvents,
  parseCodexHistoryThread,
  planCodexHistoryImport,
  type CodexHistoryThread,
} from "./codexHistoryMapping.ts";
import {
  T3CodeSPreResumeSyncRegistry,
  type PreResumeSyncInput,
  type PreResumeSyncOutcome,
} from "./PreResumeSync.ts";
import {
  comparablePath,
  createMembershipReader,
  directoryExists,
  localPath,
  resolveProjectRoot,
} from "./ProjectMembership.ts";

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const READ_TIMEOUT = "2 minutes";
const isSyncError = Schema.is(T3CodeSSyncError);
const decodeAntigravitySettings = Schema.decodeUnknownSync(AntigravitySettings);

const describe = (cause: unknown): string => {
  const parts: Array<string> = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
    let text: string | undefined;
    if (current instanceof Error && current.message) {
      text = current.message;
    } else if (typeof current === "object") {
      const record = current as { readonly message?: unknown; readonly detail?: unknown };
      if (typeof record.message === "string" && record.message !== "") {
        text = record.message;
      } else if (typeof record.detail === "string" && record.detail !== "") {
        text = record.detail;
      }
    }
    if (text !== undefined && !parts.includes(text)) {
      parts.push(text);
    }
    current =
      typeof current === "object" && current !== null && "cause" in current
        ? (current as { readonly cause?: unknown }).cause
        : undefined;
  }
  return parts.length > 0 ? parts.join(": ") : String(cause);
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
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const digestOption = yield* Effect.serviceOption(Digest.Digest);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const platformOption = yield* Effect.serviceOption(HostProcess.Platform);
  const homeOption = yield* Effect.serviceOption(HostProcess.HomeDirectory);
  const hostEnvOption = yield* Effect.serviceOption(HostProcess.Environment);
  const preResumeRegistryOption = yield* Effect.serviceOption(T3CodeSPreResumeSyncRegistry);

  const loadRecords = (threadId: ThreadId) =>
    orchestrator.getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"]);

  const skipped = (
    threadId: ThreadId,
    reason: SyncSkipReason,
    detail?: string,
  ): T3CodeSSyncThreadResult => ({
    threadId,
    status: "skipped",
    importedTurns: 0,
    reason,
    ...(detail === undefined ? {} : { detail }),
  });

  const resolveAntigravityStoreDirs = Effect.fn("T3CodeSHistorySync.resolveAntigravityStoreDirs")(
    function* (instanceId: ProviderInstanceId) {
      if (
        Option.isNone(serverConfigOption) ||
        Option.isNone(digestOption) ||
        Option.isNone(pathOption) ||
        Option.isNone(platformOption) ||
        Option.isNone(homeOption)
      ) {
        return undefined;
      }
      const platform = platformOption.value;
      const defaultHome = homeOption.value;
      const currentSettings = Option.isSome(settingsOption)
        ? yield* settingsOption.value.getSettings.pipe(Effect.option)
        : Option.none();
      const instanceEntry = Option.isSome(currentSettings)
        ? currentSettings.value.providerInstances[instanceId]
        : undefined;
      const agyConfig = decodeAntigravitySettings(instanceEntry?.config ?? {});
      const envRecord: NodeJS.ProcessEnv = {
        ...Option.getOrElse(hostEnvOption, () => ({})),
        ...Object.fromEntries(
          (instanceEntry?.environment ?? []).flatMap((item) =>
            typeof item.value === "string" ? [[item.name, item.value]] : [],
          ),
        ),
      };
      const userHome = resolveAntigravityUserHome(platform, envRecord, defaultHome);
      const dirs = yield* resolveAntigravityInstanceDirectories(
        serverConfigOption.value.stateDir,
        instanceId,
      ).pipe(
        Effect.provideService(Digest.Digest, digestOption.value),
        Effect.provideService(Path.Path, pathOption.value),
        Effect.orElseSucceed(() => undefined),
      );
      if (dirs === undefined) return undefined;
      const layout = resolveAntigravityStorageLayout({
        t3ProfileDirectory: dirs.profile,
        userHome,
        storageMode: agyConfig.storageMode,
        customDataDir: agyConfig.customDataDir,
      });
      return {
        profileDirectory: dirs.profile,
        appDataDirectory: layout.appDataDirectory,
        binaryPath: agyConfig.binaryPath.trim() || undefined,
        envRecord,
      };
    },
  );

  /** A thread that is Codex- or Antigravity-bound, idle and not deleted; otherwise why it is skipped. */
  const candidateFor = Effect.fn("T3CodeSHistorySync.candidateFor")(function* (
    threadId: ThreadId,
    options?: { readonly allowActiveRunId?: RunId | undefined },
  ) {
    const records = yield* loadRecords(threadId);
    const thread = records.thread;
    if (thread.deletedAt !== null) return skipped(threadId, "deleted");
    const providerThread = records.providerThreads.find(
      (candidate) => candidate.id === thread.activeProviderThreadId,
    );
    if (
      providerThread === undefined ||
      (providerThread.driver !== "codex" && providerThread.driver !== "antigravity")
    ) {
      return skipped(threadId, "not_codex");
    }
    if (providerThread.nativeThreadRef === null) return skipped(threadId, "no_native_thread");
    const hasBlockingRun = records.runs.some(
      (run) => run.id !== options?.allowActiveRunId && ACTIVE_RUN_STATUSES.has(run.status),
    );
    if (hasBlockingRun) {
      return skipped(threadId, "running");
    }
    const project = yield* projects.getById(thread.projectId);
    const cwd =
      thread.worktreePath ?? Option.getOrNull(Option.map(project, (p) => p.workspaceRoot));
    return { thread, providerThread, cwd } satisfies SyncCandidate;
  });

  /**
   * Zero-subprocess precheck for Antigravity threads:
   * - Detects active external CLI / `agy 1.6+` shared server turns (`provider_active`).
   * - Compares SQLite `steps` user-turn anchors against T3's recorded `providerTurns` so unchanged
   *   conversations return `up_to_date` without spawning a 1 GB `agy acp` process!
   */
  const precheckAntigravityCandidate = Effect.fn("T3CodeSHistorySync.precheckAntigravityCandidate")(
    function* (
      candidate: SyncCandidate,
      options?: { readonly allowActiveRunId?: RunId | undefined },
    ) {
      const sessionId = candidate.providerThread.nativeThreadRef?.nativeId;
      if (!sessionId) {
        return {
          outcome: skipped(candidate.thread.id, "no_native_thread"),
          watermark: undefined as AntigravitySessionWatermark | undefined,
        };
      }
      const storeDirs = yield* resolveAntigravityStoreDirs(
        candidate.providerThread.providerInstanceId,
      );
      if (storeDirs === undefined) {
        return { outcome: undefined, watermark: undefined };
      }
      const activity = yield* Effect.promise(() =>
        detectAntigravityExternalActivity({
          profileDirectory: storeDirs.profileDirectory,
          appDataDirectory: storeDirs.appDataDirectory,
          sessionId,
          executablePath: storeDirs.binaryPath,
          environment: storeDirs.envRecord,
          cwd: candidate.cwd ?? undefined,
        }),
      );
      if (activity.active) {
        return {
          outcome: skipped(candidate.thread.id, "provider_active", activity.detail),
          watermark: undefined,
        };
      }
      const watermark = yield* Effect.promise(() =>
        readAntigravitySessionWatermark({
          profileDirectory: storeDirs.profileDirectory,
          appDataDirectory: storeDirs.appDataDirectory,
          sessionId,
        }),
      );
      if (!watermark.exists) {
        return {
          outcome: {
            threadId: candidate.thread.id,
            status: "up_to_date" as const,
            importedTurns: 0,
          },
          watermark,
        };
      }
      const records = yield* loadRecords(candidate.thread.id);
      const isUnsentBeforeStart = (run: (typeof records.runs)[number]) =>
        (run.status === "failed" || run.status === "cancelled") &&
        run.startedAt === null &&
        !records.providerTurns.some(
          (pt) => pt.providerThreadId === run.providerThreadId && pt.nodeId === run.rootNodeId,
        );
      const completedRuns = records.runs.filter(
        (run) =>
          run.id !== options?.allowActiveRunId &&
          run.providerThreadId === candidate.providerThread.id &&
          run.status !== "rolled_back" &&
          !isUnsentBeforeStart(run),
      );
      if (
        completedRuns.length > 0 &&
        watermark.userStepIndices.length > 0 &&
        completedRuns.length === watermark.userStepIndices.length
      ) {
        const knownRefs = new Set(
          records.providerTurns
            .filter((pt) => pt.providerThreadId === candidate.providerThread.id)
            .flatMap((pt) => (pt.nativeTurnRef?.nativeId ? [pt.nativeTurnRef.nativeId] : [])),
        );
        const allAnchored = watermark.userStepIndices.every(
          (stepIdx, ordIdx) =>
            knownRefs.has(makeAgyTurnAnchor(sessionId, stepIdx)) ||
            knownRefs.has(makeAgyOrdinalAnchor(sessionId, ordIdx)),
        );
        if (allAnchored) {
          return {
            outcome: {
              threadId: candidate.thread.id,
              status: "up_to_date" as const,
              importedTurns: 0,
            },
            watermark,
          };
        }
      }
      return { outcome: undefined, watermark };
    },
  );

  /** One provider session runtime per provider instance to read snapshots cleanly. */
  const withCodexReader = Effect.fn("T3CodeSHistorySync.withCodexReader")(function* <A, E, R>(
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

  const readAntigravitySnapshot = Effect.fn("T3CodeSHistorySync.readAntigravitySnapshot")(
    function* (candidate: SyncCandidate, watermark: AntigravitySessionWatermark | undefined) {
      const sessionId = candidate.providerThread.nativeThreadRef?.nativeId;
      if (!sessionId) {
        return yield* new T3CodeSSyncError({
          threadId: candidate.thread.id,
          detail: "Antigravity thread has no bound native session ID.",
        });
      }
      return yield* Effect.gen(function* () {
        const instanceId = candidate.providerThread.providerInstanceId;
        const adapter = yield* registry.get(instanceId);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: instanceId,
          threadId: candidate.thread.id,
        });
        const session = yield* adapter.openSession({
          threadId: candidate.thread.id,
          providerSessionId,
          modelSelection: {
            instanceId,
            model: ANTIGRAVITY_DEFAULT_MODEL,
          },
          runtimePolicy: {
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: candidate.cwd,
          },
          initialNativeThreadId: sessionId,
        });
        const snapshot = yield* session
          .readThreadSnapshot({ providerThread: candidate.providerThread })
          .pipe(
            Effect.timeout(READ_TIMEOUT),
            Effect.mapError(
              (cause) =>
                new T3CodeSSyncError({
                  threadId: candidate.thread.id,
                  detail: `Could not load Antigravity session history: ${describe(cause)}`,
                }),
            ),
          );
        return parseAgyHistoryThread({
          sessionId,
          snapshot,
          userStepIndices: watermark?.userStepIndices,
        });
      }).pipe(
        Effect.scoped,
        Effect.mapError((cause) =>
          isSyncError(cause)
            ? cause
            : new T3CodeSSyncError({
                threadId: candidate.thread.id,
                detail: `Could not open Antigravity for history sync: ${describe(cause)}`,
              }),
        ),
      );
    },
  );

  const relocationOf = (candidate: SyncCandidate, codexThread: CodexHistoryThread) => {
    if (codexThread.cwd === null || candidate.cwd === null) return undefined;
    return comparablePath(codexThread.cwd) === comparablePath(candidate.cwd)
      ? undefined
      : { providerCwd: codexThread.cwd, t3Cwd: candidate.cwd };
  };

  /** Re-reads the Codex thread under its lock and appends what Codex has beyond it. */
  const applyCodex = (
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
            return report(skipped(threadId, "diverged", plan.detail));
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

  /** Re-reads the Antigravity thread under its lock and inserts head/middle/tail missing turns. */
  const applyAntigravity = (
    candidate: SyncCandidate,
    agyThread: AgyHistoryThread,
    options?: {
      readonly allowActiveRunId?: RunId | undefined;
      readonly ceiling?: DateTime.Utc | undefined;
    },
  ) =>
    threadCommands
      .withLock(
        candidate.thread.id,
        Effect.gen(function* () {
          const threadId = candidate.thread.id;
          const full = yield* orchestrator.getThreadRecords(threadId, [
            "runs",
            "nodes",
            "messages",
            "turnItems",
            "providerThreads",
            "providerTurns",
          ]);
          if (full.thread.deletedAt !== null) return skipped(threadId, "deleted");
          const hasBlockingRun = full.runs.some(
            (run) => run.id !== options?.allowActiveRunId && ACTIVE_RUN_STATUSES.has(run.status),
          );
          if (hasBlockingRun) return skipped(threadId, "running");

          const providerThread = full.providerThreads.find(
            (pt) => pt.id === candidate.providerThread.id,
          );
          if (
            providerThread === undefined ||
            full.thread.activeProviderThreadId !== providerThread.id ||
            providerThread.nativeThreadRef?.nativeId !== agyThread.sessionId
          ) {
            return skipped(threadId, "no_native_thread");
          }

          if (
            full.turnItems.some(
              (item) => item.type === "system_notice" && item.id.includes(":history-truncated:"),
            )
          ) {
            return skipped(threadId, "diverged", "会话历史曾被截断，已跳过自动同步。");
          }

          // Re-verify external CLI activity under the thread lock right before committing.
          const storeDirs = yield* resolveAntigravityStoreDirs(providerThread.providerInstanceId);
          if (storeDirs !== undefined) {
            const activity = yield* Effect.promise(() =>
              detectAntigravityExternalActivity({
                profileDirectory: storeDirs.profileDirectory,
                appDataDirectory: storeDirs.appDataDirectory,
                sessionId: agyThread.sessionId,
                executablePath: storeDirs.binaryPath,
                environment: storeDirs.envRecord,
                cwd: candidate.cwd ?? undefined,
              }),
            );
            if (activity.active) {
              return skipped(threadId, "provider_active", activity.detail);
            }
          }

          const isUnsentBeforeStart = (run: (typeof full.runs)[number]) =>
            (run.status === "failed" || run.status === "cancelled") &&
            run.startedAt === null &&
            !full.providerTurns.some(
              (pt) => pt.providerThreadId === run.providerThreadId && pt.nodeId === run.rootNodeId,
            );
          const sortedRuns = [...full.runs]
            .filter((run) => run.status !== "rolled_back" && !isUnsentBeforeStart(run))
            .sort((a, b) => a.ordinal - b.ordinal);
          const trailingRun =
            options?.allowActiveRunId !== undefined
              ? sortedRuns.find((run) => run.id === options.allowActiveRunId)
              : undefined;
          const priorRuns = sortedRuns.filter((run) => run.id !== options?.allowActiveRunId);

          // Separate any earlier runs belonging to a different providerThread (multi-provider thread)
          // so we only align the runs belonging to `providerThread.id`.
          const earlierOtherProviderRuns = priorRuns.filter(
            (run) => run.providerThreadId !== providerThread.id,
          );
          const agyRuns = priorRuns.filter((run) => run.providerThreadId === providerThread.id);
          const baseRunOrdinalOffset = Math.max(
            0,
            ...earlierOtherProviderRuns.map((run) => run.ordinal),
          );
          const otherRunIds = new Set(earlierOtherProviderRuns.map((run) => run.id));
          const baseTurnItemOrdinalOffset = Math.max(
            0,
            ...full.turnItems
              .filter((item) => item.runId !== null && otherRunIds.has(item.runId))
              .map((item) => item.ordinal),
          );

          const messagesById = new Map(full.messages.map((m) => [m.id, m]));
          const nodesById = new Map(full.nodes.map((n) => [n.id, n]));

          const existingTurns: Array<ExistingT3Turn> = agyRuns.map((run) => {
            const runItems = full.turnItems
              .filter((item) => item.runId === run.id)
              .sort((a, b) => a.ordinal - b.ordinal);
            const providerTurn = full.providerTurns.find(
              (pt) => pt.providerThreadId === providerThread.id && pt.nodeId === run.rootNodeId,
            );
            const userMsg =
              messagesById.get(run.userMessageId) ??
              full.messages.find((m) => m.runId === run.id && m.role === "user");
            const assistantMessages = full.messages
              .filter((m) => m.runId === run.id && m.role === "assistant")
              .sort(
                (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
              );
            const startedAtMs = DateTime.toEpochMillis(run.startedAt ?? run.requestedAt);
            const completedAtMs = DateTime.toEpochMillis(
              run.completedAt ?? run.startedAt ?? run.requestedAt,
            );
            return {
              run,
              rootNode: run.rootNodeId === null ? undefined : nodesById.get(run.rootNodeId),
              providerTurn,
              nativeTurnId: providerTurn?.nativeTurnRef?.nativeId ?? undefined,
              userText: userMsg?.text ?? "",
              lastAssistantText: assistantMessages.at(-1)?.text ?? "",
              startedAtMs,
              completedAtMs,
              turnItems: runItems,
            };
          });

          const legacyMessages =
            agyRuns.length === 0 && priorRuns.length === 0
              ? full.messages.filter((m) => trailingRun === undefined || m.runId !== trailingRun.id)
              : undefined;

          const plan = planAgyHistorySync({
            agyThread,
            existingTurns,
            ...(legacyMessages && legacyMessages.length > 0 ? { legacyMessages } : {}),
          });

          if (plan.kind === "up_to_date") {
            return { threadId, status: "up_to_date" as const, importedTurns: 0 };
          }
          if (plan.kind === "diverged") {
            yield* Effect.logWarning("T3 Code S Antigravity history sync stopped on divergence", {
              threadId,
              detail: plan.detail,
            });
            return skipped(threadId, "diverged", plan.detail);
          }

          const now = yield* DateTime.now;
          const trailingActiveRun =
            trailingRun === undefined
              ? undefined
              : {
                  run: trailingRun,
                  providerTurn: full.providerTurns.find(
                    (pt) =>
                      pt.providerThreadId === providerThread.id &&
                      pt.nodeId === trailingRun.rootNodeId,
                  ),
                  turnItems: full.turnItems.filter((item) => item.runId === trailingRun.id),
                };

          // When extending a legacy v1_import thread with no runs, preserve its existing turnItem ordinals.
          const legacyMaxItemOrd =
            existingTurns.length === 0 && legacyMessages && legacyMessages.length > 0
              ? Math.max(
                  baseTurnItemOrdinalOffset,
                  ...full.turnItems
                    .filter((item) => trailingRun === undefined || item.runId !== trailingRun.id)
                    .map((item) => item.ordinal),
                )
              : baseTurnItemOrdinalOffset;

          const effectiveAgyThread: AgyHistoryThread =
            existingTurns.length === 0 && legacyMessages && legacyMessages.length > 0
              ? {
                  ...agyThread,
                  turns: plan.missingNativeIndices.map((idx, offset) => ({
                    ...agyThread.turns[idx]!,
                    index: offset,
                  })),
                }
              : agyThread;

          const movableRunIds = new Set<RunId>([
            ...existingTurns.map((turn) => turn.run.id),
            ...(trailingActiveRun === undefined ? [] : [trailingActiveRun.run.id]),
          ]);
          const reservedRunOrdinals = new Set<number>(
            full.runs.filter((run) => !movableRunIds.has(run.id)).map((run) => run.ordinal),
          );
          const movableProviderTurnIds = new Set([
            ...existingTurns.flatMap((turn) =>
              turn.providerTurn === undefined ? [] : [turn.providerTurn.id],
            ),
            ...(trailingActiveRun?.providerTurn === undefined
              ? []
              : [trailingActiveRun.providerTurn.id]),
          ]);
          const reservedProviderTurnOrdinals = new Set<number>(
            full.providerTurns
              .filter(
                (pt) =>
                  pt.providerThreadId === providerThread.id && !movableProviderTurnIds.has(pt.id),
              )
              .map((pt) => pt.ordinal),
          );
          const reservedTurnItemOrdinals = new Set<number>(
            full.turnItems
              .filter((item) => item.runId === null || !movableRunIds.has(item.runId))
              .map((item) => item.ordinal),
          );

          const events = agyHistoryEvents({
            threadId,
            providerInstanceId: providerThread.providerInstanceId,
            modelSelection: full.thread.modelSelection,
            providerThread,
            agyThread: effectiveAgyThread,
            existingTurns,
            matchedNativeIndices: plan.matchedNativeIndices,
            trailingActiveRun,
            baseRunOrdinalOffset,
            baseTurnItemOrdinalOffset: legacyMaxItemOrd,
            reservedRunOrdinals,
            reservedProviderTurnOrdinals,
            reservedTurnItemOrdinals,
            now,
            ceilingMs:
              options?.ceiling !== undefined ? DateTime.toEpochMillis(options.ceiling) : undefined,
          });

          if (events.length === 0) {
            return { threadId, status: "up_to_date" as const, importedTurns: 0 };
          }

          const stored = yield* eventSink.write({
            events,
            unlessNativeThreadOwned: providerThread,
          });
          if (stored.length === 0) return skipped(threadId, "no_native_thread");

          yield* Effect.logInfo("T3 Code S history sync imported Antigravity turns", {
            threadId,
            importedTurns: plan.missingNativeIndices.length,
          });
          return {
            threadId,
            status:
              plan.missingNativeIndices.length > 0 ? ("synced" as const) : ("up_to_date" as const),
            importedTurns: plan.missingNativeIndices.length,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isSyncError(cause)
            ? cause
            : new T3CodeSSyncError({
                threadId: candidate.thread.id,
                detail: `Could not save synced Antigravity turns: ${describe(cause)}`,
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

  const syncAntigravityCandidate = Effect.fn("T3CodeSHistorySync.syncAntigravityCandidate")(
    function* (
      candidate: SyncCandidate,
      options?: {
        readonly allowActiveRunId?: RunId | undefined;
        readonly ceiling?: DateTime.Utc | undefined;
      },
    ) {
      const precheck = yield* precheckAntigravityCandidate(candidate, options).pipe(
        Effect.mapError(toSyncError(candidate.thread.id)),
      );
      if (precheck.outcome !== undefined) return precheck.outcome;
      const agyThread = yield* readAntigravitySnapshot(candidate, precheck.watermark);
      return yield* applyAntigravity(candidate, agyThread, options);
    },
  );

  const syncThread = Effect.fn("T3CodeSHistorySync.syncThread")(function* (input: {
    readonly threadId: ThreadId;
  }) {
    const candidate = yield* candidateFor(input.threadId).pipe(
      Effect.mapError(toSyncError(input.threadId)),
    );
    if ("status" in candidate) return candidate;
    if (candidate.providerThread.driver === "antigravity") {
      return yield* syncAntigravityCandidate(candidate);
    }
    return yield* withCodexReader(candidate, (read) =>
      read(candidate).pipe(Effect.flatMap((codexThread) => applyCodex(candidate, codexThread))),
    );
  });

  const preResumeSync = Effect.fn("T3CodeSHistorySync.preResumeSync")(function* (
    input: PreResumeSyncInput,
  ): Effect.fn.Return<PreResumeSyncOutcome> {
    const candidateExit = yield* candidateFor(input.threadId, {
      allowActiveRunId: input.allowActiveRunId,
    }).pipe(Effect.result);
    if (candidateExit._tag === "Failure") {
      return { blocked: false };
    }
    const candidate = candidateExit.success;
    if ("status" in candidate) {
      if (candidate.reason === "provider_active" || candidate.reason === "diverged") {
        return {
          blocked: true,
          ...(candidate.detail ? { detail: candidate.detail } : {}),
        };
      }
      return { blocked: false };
    }
    if (candidate.providerThread.driver !== "antigravity") {
      return { blocked: false };
    }
    const synced = yield* syncAntigravityCandidate(candidate, {
      allowActiveRunId: input.allowActiveRunId,
      ceiling: input.ceiling,
    }).pipe(Effect.result);
    if (synced._tag === "Failure") {
      // Non-blocking if `agy acp` couldn't open for snapshot; `resumeThread` itself will report setup errors.
      return { blocked: false };
    }
    if (
      synced.success.status === "skipped" &&
      (synced.success.reason === "provider_active" || synced.success.reason === "diverged")
    ) {
      return {
        blocked: true,
        detail:
          synced.success.detail ??
          (synced.success.reason === "provider_active"
            ? "该会话正在官方 AGY CLI 中运行，请等待当前任务完成后再在 T3 继续。"
            : "原生会话历史已发生分叉或存在重复文本歧义，已停止续写以保护原会话记录。"),
      };
    }
    return {
      blocked: false,
      importedTurns: synced.success.importedTurns,
    };
  });

  if (Option.isSome(preResumeRegistryOption)) {
    yield* preResumeRegistryOption.value.register(preResumeSync);
  }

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
    const codexGroups = new Map<ProviderInstanceId, Array<SyncCandidate>>();
    const agyCandidates: Array<SyncCandidate> = [];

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
      if (candidate.value.providerThread.driver === "antigravity") {
        agyCandidates.push(candidate.value);
        continue;
      }
      const instanceId = candidate.value.providerThread.providerInstanceId;
      const group = codexGroups.get(instanceId) ?? [];
      group.push(candidate.value);
      codexGroups.set(instanceId, group);
    }

    for (const candidates of codexGroups.values()) {
      const first = candidates[0];
      if (first === undefined) continue;
      const opened = yield* withCodexReader(first, (read) =>
        Effect.forEach(
          candidates,
          (candidate) =>
            read(candidate).pipe(
              Effect.flatMap((codexThread) => applyCodex(candidate, codexThread, membership)),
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

    for (const candidate of agyCandidates) {
      const synced = yield* syncAntigravityCandidate(candidate).pipe(Effect.result);
      if (synced._tag === "Failure") {
        result.failed += 1;
        yield* Effect.logWarning("T3 Code S Antigravity history sync failed for a thread", {
          threadId: candidate.thread.id,
          detail: describe(synced.failure),
        });
        continue;
      }
      if (synced.success.status === "synced") {
        result.syncedThreads += 1;
        result.importedTurns += synced.success.importedTurns;
      } else if (synced.success.status === "skipped") {
        result.skipped += 1;
      }
    }

    return result satisfies T3CodeSSyncThreadsResult;
  });

  return { syncThread, syncThreads, preResumeSync };
});

export type T3CodeSHistorySyncShape = Effect.Success<typeof make>;

export class T3CodeSHistorySync extends Context.Service<
  T3CodeSHistorySync,
  T3CodeSHistorySyncShape
>()("t3/t3-code-s/HistorySync/T3CodeSHistorySync") {}

export const layer = Layer.effect(T3CodeSHistorySync, make);
