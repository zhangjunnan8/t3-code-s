// oxlint-disable effecttsgo/node-builtin-import -- Verifies on-disk backup/journal files and SHA-256 digests in isolated temp homes.
import * as NodeCrypto from "node:crypto";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { PiAdapterDriver } from "@t3tools/provider-pi/server";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import * as T3CodeSEntry from "./entry.ts";
import * as HistorySync from "./HistorySync.ts";
import * as T3CodeS from "./layer.ts";
import { purgeJournalFolderName, writePurgeJournalAt } from "./PurgeJournal.ts";
import * as ThreadPurge from "./ThreadPurge.ts";

const PI_DRIVER = ProviderDriverKind.make("pi");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const PI_INSTANCE = ProviderInstanceId.make("pi-test");
const CODEX_INSTANCE = ProviderInstanceId.make("codex-test");

const TEST_CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkWhileSourceRunning: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    activeSteeringDuringCompaction: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
    supportsBackgroundWait: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
  runtimePolicy: {
    enforcement: "native",
  },
};

const noopSpawner = ChildProcessSpawner.make(() =>
  Effect.succeed(
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(999_999_999),
      exitCode: Effect.never,
      exitStatus: Effect.never,
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    }),
  ),
);

interface HarnessControls {
  readonly piHome: string;
  readonly piSessionsDir: string;
  readonly codexThreads: Map<
    string,
    { readonly rolloutPath: string; readonly turns?: ReadonlyArray<unknown> }
  >;
  failCodexDeleteReason: string | null;
  blockPiDeleteOn: Deferred.Deferred<void> | null;
  onPiDeleteEntered: Deferred.Deferred<void> | null;
  failPiDeleteReason: string | null;
  piLazyLoads: number;
  codexLazyLoads: number;
}

const runWithPurgeHarness = <A, E>(
  name: string,
  body: (ctx: {
    readonly controls: HarnessControls;
    readonly projectId: ProjectId;
    readonly workspaceDir: string;
  }) => Effect.Effect<
    A,
    E,
    | Orchestrator.OrchestratorV2
    | EventSink.EventSinkV2
    | HistorySync.T3CodeSHistorySync
    | ThreadPurge.T3CodeSThreadPurge
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cliRoot = yield* fs.makeTempDirectoryScoped({ prefix: `t3s-purge-cli-${name}-` });
    const workspaceDir = path.join(cliRoot, "workspace");
    const piHome = path.join(cliRoot, "pi-home");
    const piSessionsDir = path.join(piHome, ".pi", "agent", "sessions");
    const codexHome = path.join(cliRoot, "codex-home", "sessions");
    yield* fs.makeDirectory(workspaceDir, { recursive: true });
    yield* fs.makeDirectory(piSessionsDir, { recursive: true });
    yield* fs.makeDirectory(codexHome, { recursive: true });

    const controls: HarnessControls = {
      piHome,
      piSessionsDir,
      codexThreads: new Map(),
      failCodexDeleteReason: null,
      blockPiDeleteOn: null,
      onPiDeleteEntered: null,
      failPiDeleteReason: null,
      piLazyLoads: 0,
      codexLazyLoads: 0,
    };

    const layerAdapters = Layer.effect(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      Effect.gen(function* () {
        const providerHost = ProviderHost.ProviderHost.of({
          paths: {
            cwd: workspaceDir,
            baseDir: path.join(cliRoot, "provider-host-base"),
            stateDir: path.join(cliRoot, "provider-host-state"),
            attachmentsDir: path.join(cliRoot, "provider-host-attachments"),
            providerStatusCacheDir: path.join(cliRoot, "provider-host-cache"),
          },
          settings: {
            get: Effect.die("unused"),
            withSnapshot: () => Effect.die("unused"),
            changes: Stream.empty,
            subscribe: Effect.succeed(Stream.empty),
          },
          shouldRunBackgroundWork: () => Effect.succeed(false),
          resolveAttachmentPath: () => null,
          credentials: () => Effect.die("unused"),
          compatibility: () => Effect.succeed({ supported: true } as never),
        });

        const realPiLazy = yield* makeLazyProviderAdapter({
          instanceId: PI_INSTANCE,
          driver: PI_DRIVER,
          getCapabilities: () => Effect.succeed(TEST_CAPABILITIES),
          planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
          loadModule: () => Promise.resolve(),
          create: () =>
            Effect.gen(function* () {
              controls.piLazyLoads += 1;
              const inner = yield* PiAdapterDriver.create({
                instanceId: PI_INSTANCE,
                displayName: "Pi Test",
                enabled: true,
                environment: [
                  { name: "HOME", value: piHome, sensitive: false },
                  { name: "USERPROFILE", value: piHome, sensitive: false },
                  { name: "PI_CODING_AGENT_SESSION_DIR", value: piSessionsDir, sensitive: false },
                ],
                config: {
                  enabled: true,
                  binaryPath: "pi",
                  launchArgs: "",
                  customModels: [],
                },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noopSpawner),
                Effect.provideService(ProviderHost.ProviderHost, providerHost),
                Effect.provideService(HostProcess.HomeDirectory, piHome),
                Effect.provideService(HostProcess.Environment, {}),
                Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
                  offer: () => Effect.void,
                  take: Effect.never,
                }),
                Effect.provideService(ProviderEventLoggers.ProviderEventLoggers, {
                  native: Option.none(),
                  canonical: Option.none(),
                } as never),
                Effect.orDie,
              );
              const innerDelete = inner.nativeThreadDeletion;
              return ProviderAdapter.ProviderAdapter.of({
                ...inner,
                ...(typeof innerDelete === "function"
                  ? {
                      nativeThreadDeletion: (input) =>
                        innerDelete(input).pipe(
                          Effect.map((removeAction) =>
                            Effect.gen(function* () {
                              if (controls.onPiDeleteEntered !== null) {
                                yield* Deferred.succeed(controls.onPiDeleteEntered, undefined);
                              }
                              if (controls.blockPiDeleteOn !== null) {
                                yield* Deferred.await(controls.blockPiDeleteOn);
                              }
                              if (controls.failPiDeleteReason !== null) {
                                return yield* Effect.fail(controls.failPiDeleteReason);
                              }
                              yield* removeAction;
                            }),
                          ),
                        ),
                    }
                  : {}),
              });
            }),
        });

        const codexLazy = yield* makeLazyProviderAdapter({
          instanceId: CODEX_INSTANCE,
          driver: CODEX_DRIVER,
          getCapabilities: () => Effect.succeed(TEST_CAPABILITIES),
          planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
          loadModule: () => Promise.resolve(),
          create: () =>
            Effect.sync(() => {
              controls.codexLazyLoads += 1;
              return ProviderAdapter.ProviderAdapter.of({
                instanceId: CODEX_INSTANCE,
                driver: CODEX_DRIVER,
                getCapabilities: () => Effect.succeed(TEST_CAPABILITIES),
                planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
                nativeThreadDeletion: "session",
                openSession: (openInput) =>
                  Effect.succeed({
                    instanceId: CODEX_INSTANCE,
                    driver: CODEX_DRIVER,
                    providerSessionId: openInput.providerSessionId,
                    providerSession: {
                      id: openInput.providerSessionId,
                      instanceId: CODEX_INSTANCE,
                      driver: CODEX_DRIVER,
                      threadId: openInput.threadId,
                      status: "ready",
                      createdAt: DateTime.makeUnsafe(0),
                      updatedAt: DateTime.makeUnsafe(0),
                    } as never,
                    events: Stream.empty,
                    ensureThread: () => Effect.die("unused"),
                    resumeThread: () => Effect.die("unused"),
                    startTurn: () => Effect.die("unused"),
                    steerTurn: () => Effect.die("unused"),
                    interruptTurn: () => Effect.die("unused"),
                    respondToRuntimeRequest: () => Effect.die("unused"),
                    rollbackThread: () => Effect.die("unused"),
                    forkThread: () => Effect.die("unused"),
                    readThreadSnapshot: ({ providerThread }) =>
                      Effect.sync(() => {
                        const nativeId = providerThread.nativeThreadRef?.nativeId ?? "";
                        const entry = controls.codexThreads.get(nativeId);
                        return {
                          providerThread,
                          messages: [],
                          runtimeRequests: [],
                          providerPayload: {
                            id: nativeId,
                            cwd: workspaceDir,
                            path: entry?.rolloutPath ?? null,
                            turns: entry?.turns ?? [],
                          },
                        };
                      }),
                    deleteNativeThread: ({ providerThread }) =>
                      Effect.gen(function* () {
                        if (controls.failCodexDeleteReason !== null) {
                          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                            driver: CODEX_DRIVER,
                            detail: controls.failCodexDeleteReason,
                          });
                        }
                        const nativeId = providerThread.nativeThreadRef?.nativeId ?? "";
                        const entry = controls.codexThreads.get(nativeId);
                        if (entry) {
                          yield* fs.remove(entry.rolloutPath).pipe(Effect.ignore);
                          controls.codexThreads.delete(nativeId);
                        }
                      }),
                  } satisfies ProviderAdapter.ProviderAdapterSessionRuntime),
              });
            }),
        });

        // Wrap through ProviderAdapterRegistry.layerFromProviderInstanceRegistry's exact spread shape.
        const instances = ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
          getInstance: (id) =>
            Effect.succeed(
              id === PI_INSTANCE
                ? ({
                    instanceId: PI_INSTANCE,
                    driverKind: PI_DRIVER,
                    displayName: "Pi Test",
                    enabled: true,
                    continuationIdentity: { continuationKey: "pi:test" },
                    orchestrationAdapter: realPiLazy,
                    snapshot: {
                      getSnapshot: Effect.succeed({ version: undefined } as never),
                      refresh: Effect.succeed({ version: undefined } as never),
                    },
                  } as never)
                : id === CODEX_INSTANCE
                  ? ({
                      instanceId: CODEX_INSTANCE,
                      driverKind: CODEX_DRIVER,
                      displayName: "Codex Test",
                      enabled: true,
                      continuationIdentity: { continuationKey: "codex:test" },
                      orchestrationAdapter: codexLazy,
                      snapshot: {
                        getSnapshot: Effect.succeed({ version: undefined } as never),
                        refresh: Effect.succeed({ version: undefined } as never),
                      },
                    } as never)
                  : undefined,
            ),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.die("unused"),
        });

        const emptyManifest = { providers: {} } as never;
        const modelManifest = ModelManifest.ModelManifest.of({
          current: Effect.succeed(emptyManifest),
          refresh: Effect.succeed(emptyManifest),
          forceRefresh: Effect.succeed(emptyManifest),
          refreshOnDemand: Effect.succeed(emptyManifest),
          refreshInBackground: Effect.void,
        });

        return yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2.pipe(
          Effect.provide(
            ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, instances),
                  Layer.succeed(ModelManifest.ModelManifest, modelManifest),
                ),
              ),
            ),
          ),
        );
      }),
    ).pipe(
      Layer.provide(IdAllocator.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(NodePlatformCrypto.layer),
      Layer.provide(NodeServices.layer),
    );

    const layerDb = SqlitePersistence.layerMemory;
    const layerConfig = ServerConfig.layerTest(workspaceDir, { prefix: `t3s-purge-${name}-` });
    const layerPlatform = Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer);
    const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
        Effect.succeed({ absolutePath: path.join(workspaceRoot, relativePath), relativePath }),
    });
    const layerProjectMetadata = Layer.merge(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    );

    const baseLayer = layerWithRegistry({ name }, layerAdapters, { databaseLayer: layerDb });
    const layerProject = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(layerWorkspacePaths),
      Layer.provideMerge(layerProjectMetadata),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provide(baseLayer),
      Layer.provide(layerDb),
      Layer.provide(layerConfig),
      Layer.provide(layerPlatform),
    );
    const fullLayer = T3CodeS.layer.pipe(
      Layer.provideMerge(layerProject),
      Layer.provideMerge(baseLayer),
      Layer.provideMerge(layerConfig),
      Layer.provide(IdAllocator.layer),
      Layer.provide(ThreadCommandExecutor.layer),
      Layer.provideMerge(layerDb),
      Layer.provideMerge(layerPlatform),
    );

    return yield* Effect.gen(function* () {
      const projectService = yield* ProjectService.ProjectService;
      const created = yield* projectService.create({
        commandId: CommandId.make("cmd-create-project"),
        projectId: ProjectId.make("project-purge-test"),
        workspaceRoot: workspaceDir,
        title: "Isolated Purge Project",
      });
      return yield* body({ controls, projectId: created.id, workspaceDir });
    }).pipe(Effect.provide(fullLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const seedBoundThread = Effect.fn("test.seedBoundThread")(function* (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly parentSideChatOf?: ThreadId;
  readonly bindings: ReadonlyArray<{
    readonly providerThreadId: ProviderThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly nativeId: string;
    readonly turnNativeId?: string;
  }>;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
  const primary = input.bindings[0]!;

  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd-create-${input.threadId}`),
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    createdBy: "user",
    creationSource: "web",
    modelSelection: { instanceId: primary.instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });

  if (input.parentSideChatOf !== undefined) {
    const current = (yield* orchestrator.getThreadRecords(input.threadId, [])).thread;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`evt-sidechat-${input.threadId}`),
          type: "thread.metadata-updated",
          threadId: input.threadId,
          providerInstanceId: primary.instanceId,
          occurredAt: now,
          payload: {
            ...current,
            lineage: {
              ...current.lineage,
              parentThreadId: input.parentSideChatOf,
              relationshipToParent: "fork",
              rootThreadId: input.parentSideChatOf,
              sideChat: true,
            },
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`evt-sidechat-xfer-${input.threadId}`),
          type: "context-transfer.created",
          threadId: input.threadId,
          providerInstanceId: primary.instanceId,
          occurredAt: now,
          payload: {
            id: ContextTransferId.make(`xfer-sidechat-${input.threadId}`),
            type: "fork",
            sourceThreadId: input.parentSideChatOf,
            targetThreadId: input.threadId,
            sourcePoint: { threadId: input.parentSideChatOf },
            basePoint: null,
            sourceProviderInstanceId: primary.instanceId,
            targetProviderInstanceId: primary.instanceId,
            targetRunId: null,
            status: "consumed",
            resolution: null,
            createdBy: "user",
            error: null,
            createdAt: now,
            updatedAt: now,
            consumedAt: now,
          },
        },
      ],
    });
  }

  for (const [idx, binding] of input.bindings.entries()) {
    const ordinal = idx + 1;
    const runId = RunId.make(`run-${input.threadId}-${ordinal}`);
    const rootNodeId = NodeId.make(`node-${input.threadId}-${ordinal}`);
    const userMsgId = MessageId.make(`msg-${input.threadId}-${ordinal}`);
    const turnId = ProviderTurnId.make(`pturn-${input.threadId}-${ordinal}`);
    const providerThread: OrchestrationV2ProviderThread = {
      id: binding.providerThreadId,
      appThreadId: input.threadId,
      providerInstanceId: binding.instanceId,
      providerSessionId: null,
      ownerNodeId: null,
      driver: binding.driver,
      nativeThreadRef: {
        driver: binding.driver,
        nativeId: binding.nativeId,
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      firstRunOrdinal: ordinal,
      lastRunOrdinal: ordinal,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: null,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`evt-pthread-${binding.providerThreadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          providerInstanceId: binding.instanceId,
          driver: binding.driver,
          occurredAt: now,
          payload: providerThread,
        },
        {
          id: EventId.make(`evt-msg-${userMsgId}`),
          type: "message.updated",
          threadId: input.threadId,
          runId,
          providerInstanceId: binding.instanceId,
          driver: binding.driver,
          occurredAt: now,
          payload: {
            id: userMsgId,
            threadId: input.threadId,
            runId,
            nodeId: rootNodeId,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: `hello ${ordinal}`,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`evt-run-${runId}`),
          type: "run.created",
          threadId: input.threadId,
          runId,
          providerInstanceId: binding.instanceId,
          driver: binding.driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: input.threadId,
            ordinal,
            providerInstanceId: binding.instanceId,
            modelSelection: { instanceId: binding.instanceId, model: "test-model" },
            providerThreadId: binding.providerThreadId,
            userMessageId: userMsgId,
            rootNodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`evt-pturn-${turnId}`),
          type: "provider-turn.updated",
          threadId: input.threadId,
          runId,
          providerInstanceId: binding.instanceId,
          driver: binding.driver,
          occurredAt: now,
          payload: {
            id: turnId,
            providerThreadId: binding.providerThreadId,
            nodeId: rootNodeId,
            runAttemptId: null,
            nativeTurnRef: {
              driver: binding.driver,
              nativeId: `turn-${ordinal}`,
              strength: "strong",
            },
            ...(binding.turnNativeId === undefined
              ? {}
              : {
                  nativeThreadRef: {
                    driver: binding.driver,
                    nativeId: binding.turnNativeId,
                    strength: "strong" as const,
                  },
                }),
            ordinal,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
      ],
    });
  }

  const latest = (yield* orchestrator.getThreadRecords(input.threadId, [])).thread;
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`evt-active-pt-${input.threadId}`),
        type: "thread.metadata-updated",
        threadId: input.threadId,
        providerInstanceId: primary.instanceId,
        occurredAt: now,
        payload: {
          ...latest,
          activeProviderThreadId: input.bindings.at(-1)!.providerThreadId,
          updatedAt: now,
        },
      },
    ],
  });
});

describe("T3CodeSThreadPurge multi-CLI lazy deletion and failure recovery", () => {
  it.live(
    "purges parent and side-chat across lazy adapters, refuses shared native bindings, and preserves bystanders",
    () =>
      runWithPurgeHarness("cascade-and-shared", ({ controls, projectId, workspaceDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const purge = yield* ThreadPurge.T3CodeSThreadPurge;
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          const piTarget = path.join(controls.piSessionsDir, "target.jsonl");
          const piBystander = path.join(controls.piSessionsDir, "bystander.jsonl");
          for (const [file, id] of [
            [piTarget, "pi-target"],
            [piBystander, "pi-bystander"],
          ] as const) {
            yield* fs.writeFileString(
              file,
              `${JSON.stringify({ type: "session", id, cwd: workspaceDir })}\n`,
            );
          }

          const codexRollout = path.join(workspaceDir, "codex-sidechat-rollout.jsonl");
          yield* fs.writeFileString(codexRollout, '{"id":"codex-side-1"}\n');
          controls.codexThreads.set("codex-side-1", { rolloutPath: codexRollout });

          const parentId = ThreadId.make("thread-parent");
          const sideChatId = ThreadId.make("thread-sidechat");
          const sharedOtherId = ThreadId.make("thread-shared-other");
          const bystanderId = ThreadId.make("thread-bystander");

          yield* seedBoundThread({
            projectId,
            threadId: parentId,
            title: "Parent Multi-CLI",
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-parent-pi"),
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: piTarget,
              },
            ],
          });
          yield* seedBoundThread({
            projectId,
            threadId: sideChatId,
            title: "Side chat",
            parentSideChatOf: parentId,
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-side-codex"),
                instanceId: CODEX_INSTANCE,
                driver: CODEX_DRIVER,
                nativeId: "codex-side-1",
              },
            ],
          });
          yield* seedBoundThread({
            projectId,
            threadId: bystanderId,
            title: "Bystander Thread",
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-bystander-pi"),
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: piBystander,
              },
            ],
          });

          // Neither lazy adapter has been constructed before purge runs.
          assert.strictEqual(controls.piLazyLoads, 0);
          assert.strictEqual(controls.codexLazyLoads, 0);

          // Another active thread sharing the same native session blocks the purge before any delete.
          yield* seedBoundThread({
            projectId,
            threadId: sharedOtherId,
            title: "Shared Binding Thread",
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-shared-pi"),
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: piTarget,
              },
            ],
          });

          const blocked = yield* Effect.exit(
            purge.purgeThread({ threadId: parentId, confirmedTitle: "Parent Multi-CLI" }),
          );
          assert.isTrue(Exit.isFailure(blocked));
          assert.isTrue(yield* fs.exists(piTarget));
          assert.isTrue(controls.codexThreads.has("codex-side-1"));

          // Delete the duplicate T3-only reference so parent + side-chat are sole owners.
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("cmd-del-shared-other"),
            threadId: sharedOtherId,
          });

          const purged = yield* purge.purgeThread({
            threadId: parentId,
            confirmedTitle: "Parent Multi-CLI",
          });
          assert.isTrue(purged.t3Deleted);
          assert.lengthOf(purged.native, 2);
          assert.isTrue(purged.native.every((entry) => entry.deleted));
          assert.strictEqual(controls.piLazyLoads, 1);
          assert.strictEqual(controls.codexLazyLoads, 1);

          // Both CLI sessions and temporary purge backups are gone; bystander is untouched.
          assert.isFalse(yield* fs.exists(piTarget));
          assert.isFalse(controls.codexThreads.has("codex-side-1"));
          assert.isUndefined(yield* purge.getPurgeJournal(parentId));
          assert.isTrue(yield* fs.exists(piBystander));
          assert.isNull((yield* orchestrator.getThreadRecords(bystanderId, [])).thread.deletedAt);
          assert.isNotNull((yield* orchestrator.getThreadRecords(parentId, [])).thread.deletedAt);
          assert.isNotNull((yield* orchestrator.getThreadRecords(sideChatId, [])).thread.deletedAt);
        }),
      ),
  );

  it.live(
    "restores a deleted local transcript from its verified backup when a later CLI binding fails",
    () =>
      runWithPurgeHarness(
        "restore-first-on-second-failure",
        ({ controls, projectId, workspaceDir }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const purge = yield* ThreadPurge.T3CodeSThreadPurge;
            const orchestrator = yield* Orchestrator.OrchestratorV2;

            const piFile = path.join(controls.piSessionsDir, "multi-first.jsonl");
            const piContent = `${JSON.stringify({ type: "session", id: "pi-1", cwd: workspaceDir })}\n{"type":"message","text":"important work"}\n`;
            const expectedSha = NodeCrypto.hash("sha256", Buffer.from(piContent, "utf8"));
            yield* fs.writeFileString(piFile, piContent);

            const codexRollout = path.join(workspaceDir, "codex-second.jsonl");
            yield* fs.writeFileString(codexRollout, '{"id":"codex-2"}\n');
            controls.codexThreads.set("codex-2", { rolloutPath: codexRollout });
            controls.failCodexDeleteReason = "codex storage locked";

            const threadId = ThreadId.make("thread-pi-then-codex");
            yield* seedBoundThread({
              projectId,
              threadId,
              title: "Pi Then Codex",
              bindings: [
                {
                  providerThreadId: ProviderThreadId.make("pt-1-pi"),
                  instanceId: PI_INSTANCE,
                  driver: PI_DRIVER,
                  nativeId: piFile,
                },
                {
                  providerThreadId: ProviderThreadId.make("pt-2-codex"),
                  instanceId: CODEX_INSTANCE,
                  driver: CODEX_DRIVER,
                  nativeId: "codex-2",
                },
              ],
            });

            const failedResult = yield* purge.purgeThread({
              threadId,
              confirmedTitle: "Pi Then Codex",
            });
            assert.strictEqual(failedResult.status, "native_failed");
            assert.isFalse(failedResult.t3Deleted);
            // First binding (Pi) was deleted and then verifiably restored from backup -> deleted: false, restored: true.
            assert.strictEqual(failedResult.native[0]?.deleted, false);
            assert.strictEqual(failedResult.native[0]?.restored, true);
            assert.strictEqual(failedResult.native[1]?.deleted, false);
            assert.include(failedResult.native[1]?.detail ?? "", "codex storage locked");

            const restoredBytes = yield* fs.readFile(piFile);
            assert.strictEqual(NodeCrypto.hash("sha256", restoredBytes), expectedSha);

            const threadAfter = (yield* orchestrator.getThreadRecords(threadId, [])).thread;
            assert.isNull(threadAfter.deletedAt);
            assert.isNull(threadAfter.archivedAt);

            const journal = yield* purge.getPurgeJournal(threadId);
            assert.strictEqual(journal?.phase, "restored");
          }),
      ),
  );

  it.live(
    "never falsely reports full restore when a daemon CLI binding was already deleted, preserves backup, and completes on retry",
    () =>
      runWithPurgeHarness("honest-partial-and-retry", ({ controls, projectId, workspaceDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const purge = yield* ThreadPurge.T3CodeSThreadPurge;
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          const codexRollout = path.join(workspaceDir, "codex-first.jsonl");
          yield* fs.writeFileString(codexRollout, '{"id":"codex-first","turns":[{"id":"t1"}]}\n');
          controls.codexThreads.set("codex-first", { rolloutPath: codexRollout });

          const piFile = path.join(controls.piSessionsDir, "pi-second.jsonl");
          yield* fs.writeFileString(
            piFile,
            `${JSON.stringify({ type: "session", id: "pi-2", cwd: workspaceDir })}\n`,
          );
          controls.failPiDeleteReason = "simulated EPERM on second CLI";

          const threadId = ThreadId.make("thread-codex-then-pi");
          yield* seedBoundThread({
            projectId,
            threadId,
            title: "Codex Then Pi",
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-first-codex"),
                instanceId: CODEX_INSTANCE,
                driver: CODEX_DRIVER,
                nativeId: "codex-first",
              },
              {
                providerThreadId: ProviderThreadId.make("pt-second-pi"),
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: piFile,
              },
            ],
          });

          const partial = yield* purge.purgeThread({
            threadId,
            confirmedTitle: "Codex Then Pi",
          });
          assert.strictEqual(partial.status, "native_failed");
          assert.isFalse(partial.t3Deleted);
          // Codex session cannot be rolled back in app-server: MUST stay deleted: true (no false restore claim!).
          assert.strictEqual(partial.native[0]?.deleted, true);
          assert.isUndefined(partial.native[0]?.restored);
          assert.strictEqual(partial.native[1]?.deleted, false);
          assert.include(partial.native[1]?.detail ?? "", "无法自动回滚");
          assert.isDefined(partial.backupPath);
          assert.isTrue(
            yield* fs.exists(
              path.join(partial.backupPath!, "backups", "0", "session-snapshot.json"),
            ),
          );
          assert.isTrue(yield* fs.exists(path.join(partial.backupPath!, "t3-thread-backup.json")));

          // Explicit restorePurgeBackup also refuses to falsely claim full restoration.
          const attemptedRestore = yield* purge.restorePurgeBackup(threadId);
          assert.isDefined(attemptedRestore);
          assert.isFalse(attemptedRestore!.fullyRestored);
          assert.strictEqual(attemptedRestore!.unrecoverableBindings, 1);

          // Thread remains unarchived and readable in T3; second CLI file is still intact.
          const threadKept = (yield* orchestrator.getThreadRecords(threadId, [])).thread;
          assert.isNull(threadKept.deletedAt);
          assert.isNull(threadKept.archivedAt);
          assert.isTrue(yield* fs.exists(piFile));

          // Fix the second CLI failure and retry permanent deletion ("继续处理").
          controls.failPiDeleteReason = null;
          const completed = yield* purge.purgeThread({
            threadId,
            confirmedTitle: "Codex Then Pi",
          });
          assert.isTrue(completed.t3Deleted);
          assert.isTrue(completed.native.every((entry) => entry.deleted));
          assert.isFalse(yield* fs.exists(piFile));
          assert.isFalse(yield* fs.exists(partial.backupPath!));
          assert.isNotNull((yield* orchestrator.getThreadRecords(threadId, [])).thread.deletedAt);
        }),
      ),
  );

  it.live(
    "recovers from mid-way fiber interruption and simulated crash journals at startup without touching other sessions",
    () =>
      runWithPurgeHarness("midway-exit-recovery", ({ controls, projectId, workspaceDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const purge = yield* ThreadPurge.T3CodeSThreadPurge;
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          // Part A: In-process fiber interruption while Pi delete is blocked mid-flight.
          const piInterruptedFile = path.join(controls.piSessionsDir, "pi-interrupted.jsonl");
          const piBystanderFile = path.join(controls.piSessionsDir, "pi-bystander-2.jsonl");
          const piBody = `${JSON.stringify({ type: "session", id: "pi-int", cwd: workspaceDir })}\n`;
          yield* fs.writeFileString(piInterruptedFile, piBody);
          yield* fs.writeFileString(piBystanderFile, piBody);

          const gate = yield* Deferred.make<void>();
          const entered = yield* Deferred.make<void>();
          controls.blockPiDeleteOn = gate;
          controls.onPiDeleteEntered = entered;

          const interruptedThreadId = ThreadId.make("thread-interrupted");
          yield* seedBoundThread({
            projectId,
            threadId: interruptedThreadId,
            title: "Interrupted Purge",
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-int-pi"),
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: piInterruptedFile,
              },
            ],
          });

          const runningFiber = yield* purge
            .purgeThread({ threadId: interruptedThreadId, confirmedTitle: "Interrupted Purge" })
            .pipe(Effect.forkChild({ startImmediately: true }));

          yield* Deferred.await(entered);
          yield* Fiber.interrupt(runningFiber);
          controls.blockPiDeleteOn = null;
          controls.onPiDeleteEntered = null;

          const afterInterrupt = (yield* orchestrator.getThreadRecords(interruptedThreadId, []))
            .thread;
          assert.isNull(afterInterrupt.deletedAt);
          assert.isNull(afterInterrupt.archivedAt);
          assert.isTrue(yield* fs.exists(piInterruptedFile));
          assert.isTrue(yield* fs.exists(piBystanderFile));

          // Part B: Simulated hard process crash leaving phase="deleting", archived thread, 1 non-restorable deleted + 1 unlinked file-copy backup.
          const piCrashedFile = path.join(controls.piSessionsDir, "pi-crashed.jsonl");
          const crashedBytes = Buffer.from(
            `${JSON.stringify({ type: "session", id: "pi-crash", cwd: workspaceDir })}\n`,
            "utf8",
          );
          const crashedThreadId = ThreadId.make("thread-crashed");
          yield* seedBoundThread({
            projectId,
            threadId: crashedThreadId,
            title: "Crashed Mid-Purge",
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-crash-codex"),
                instanceId: CODEX_INSTANCE,
                driver: CODEX_DRIVER,
                nativeId: "codex-crashed-1",
              },
              {
                providerThreadId: ProviderThreadId.make("pt-crash-pi"),
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: piCrashedFile,
              },
            ],
          });
          // Simulate archive + crash mid-delete on disk.
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("cmd-crash-archive"),
            threadId: crashedThreadId,
          });
          const serverConfig = yield* ServerConfig.ServerConfig;
          const canonicalDir = path.join(
            serverConfig.stateDir,
            "t3-code-s-purge",
            purgeJournalFolderName(crashedThreadId),
          );
          const canonicalBackupFile = path.join(canonicalDir, "backups", "1", "pi-crashed.jsonl");
          yield* fs.makeDirectory(path.dirname(canonicalBackupFile), { recursive: true });
          yield* fs.writeFile(canonicalBackupFile, crashedBytes);
          const realParentDir = yield* fs.realPath(controls.piSessionsDir);
          yield* writePurgeJournalAt(path.join(canonicalDir, "journal.json"), {
            threadId: crashedThreadId,
            childIds: [],
            confirmedTitle: "Crashed Mid-Purge",
            wasArchivedBeforePurge: false,
            archivedByPurge: true,
            phase: "deleting",
            backupDir: path.join(canonicalDir, "backups"),
            t3SnapshotPath: path.join(canonicalDir, "t3-thread-backup.json"),
            items: [
              {
                providerInstanceId: CODEX_INSTANCE,
                driver: CODEX_DRIVER,
                nativeThreadId: "codex-crashed-1",
                status: "deleted",
                updatedAt: "2026-12-26T00:00:00.000Z",
              },
              {
                providerInstanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeThreadId: piCrashedFile,
                status: "deleting",
                backup: {
                  kind: "file-copy",
                  restorable: true,
                  originalPath: piCrashedFile,
                  realParentDir,
                  backupPath: canonicalBackupFile,
                  sha256: NodeCrypto.hash("sha256", crashedBytes),
                },
                updatedAt: "2026-12-26T00:00:00.000Z",
              },
            ],
            startedAt: "2026-12-26T00:00:00.000Z",
            updatedAt: "2026-12-26T00:00:00.000Z",
          });

          // Startup hook recovers the crashed journal: restores Pi file, unarchives T3, keeps honest unrecoverable count=1.
          const summaries = yield* purge.recoverInterruptedPurges;
          assert.lengthOf(summaries, 1);
          assert.strictEqual(summaries[0]?.threadId, crashedThreadId);
          assert.isFalse(summaries[0]!.fullyRestored);
          assert.strictEqual(summaries[0]?.restoredBindings, 1);
          assert.strictEqual(summaries[0]?.unrecoverableBindings, 1);
          assert.isTrue(summaries[0]!.unarchived);
          assert.isTrue(yield* fs.exists(piCrashedFile));
          assert.isNull(
            (yield* orchestrator.getThreadRecords(crashedThreadId, [])).thread.archivedAt,
          );
          assert.isTrue(yield* fs.exists(piBystanderFile));

          // Also exercise T3CodeSEntry.startupHistorySync directly (idempotent once recovered).
          yield* T3CodeSEntry.startupHistorySync;

          // Subsequent retry completes deletion cleanly.
          const retried = yield* purge.purgeThread({
            threadId: crashedThreadId,
            confirmedTitle: "Crashed Mid-Purge",
          });
          assert.isTrue(retried.t3Deleted);
          assert.isFalse(yield* fs.exists(piCrashedFile));
          assert.isTrue(yield* fs.exists(piBystanderFile));
        }),
      ),
  );

  it.live(
    "syncs external Codex history turns idempotently and serves T3CodeSEntry RPC handlers end-to-end",
    () =>
      runWithPurgeHarness("history-sync-and-rpc", ({ controls, projectId, workspaceDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const wsHandlers = yield* T3CodeSEntry.makeWsHandlers;

          const rolloutPath = path.join(workspaceDir, "codex-sync-rollout.jsonl");
          yield* fs.writeFileString(
            rolloutPath,
            `${JSON.stringify({ type: "session_meta", payload: { cwd: workspaceDir } })}\n`,
          );
          controls.codexThreads.set("codex-sync-1", {
            rolloutPath,
            turns: [
              {
                id: "turn-1",
                status: "completed",
                startedAt: 1_766_700_000,
                completedAt: 1_766_700_010,
                items: [
                  { id: "u1", type: "userMessage", content: [{ type: "text", text: "hello 1" }] },
                  { id: "a1", type: "agentMessage", text: "reply 1" },
                ],
              },
              {
                id: "turn-2",
                status: "completed",
                startedAt: 1_766_700_100,
                completedAt: 1_766_700_120,
                items: [
                  {
                    id: "u2",
                    type: "userMessage",
                    content: [{ type: "text", text: "external follow-up" }],
                  },
                  {
                    id: "r2",
                    type: "reasoning",
                    summary: ["checked workspace"],
                  },
                  {
                    id: "cmd2",
                    type: "commandExecution",
                    command: "git status",
                    aggregatedOutput: "clean",
                    exitCode: 0,
                    status: "completed",
                  },
                  {
                    id: "a2",
                    type: "agentMessage",
                    text: "external reply",
                  },
                ],
              },
            ],
          });

          const threadId = ThreadId.make("thread-codex-sync");
          yield* seedBoundThread({
            projectId,
            threadId,
            title: "Codex History Sync",
            bindings: [
              {
                providerThreadId: ProviderThreadId.make("pt-codex-sync"),
                instanceId: CODEX_INSTANCE,
                driver: CODEX_DRIVER,
                nativeId: "codex-sync-1",
              },
            ],
          });

          assert.strictEqual(WS_METHODS.t3CodeSSyncThread, "homecluster.syncThread");
          const firstSync = yield* wsHandlers[WS_METHODS.t3CodeSSyncThread]({ threadId });
          assert.strictEqual(firstSync.status, "synced");
          assert.strictEqual(firstSync.importedTurns, 1);

          // Manual re-sync via syncThreads is deduplicated/idempotent.
          const secondSync = yield* wsHandlers[WS_METHODS.t3CodeSSyncThreads]({ projectId });
          assert.strictEqual(secondSync.checked, 1);
          assert.strictEqual(secondSync.syncedThreads, 0);
          assert.strictEqual(secondSync.importedTurns, 0);
          assert.strictEqual(secondSync.failed, 0);

          const syncedRecords = yield* orchestrator.getThreadRecords(threadId, [
            "runs",
            "messages",
            "turnItems",
            "providerTurns",
          ]);
          assert.lengthOf(syncedRecords.runs, 2);
          assert.isTrue(
            syncedRecords.messages.some(
              (m) => m.role === "assistant" && m.text === "external reply",
            ),
          );
          assert.isTrue(
            syncedRecords.turnItems.some(
              (item) => item.type === "command_execution" && item.input === "git status",
            ),
          );

          // Purge through the WS RPC handler too.
          const purged = yield* wsHandlers[WS_METHODS.t3CodeSPurgeThread]({
            threadId,
            confirmedTitle: "Codex History Sync",
          });
          assert.isTrue(purged.t3Deleted);
          assert.isFalse(controls.codexThreads.has("codex-sync-1"));
        }),
      ),
  );

  it.live(
    "inspects and purges rotated historical native sessions across attempts and events while protecting forks and shared attempt owners",
    () =>
      runWithPurgeHarness("rotated-native-sessions", ({ controls, projectId, workspaceDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const purge = yield* ThreadPurge.T3CodeSThreadPurge;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.makeUnsafe("2026-12-27T00:00:00.000Z");

          const u1 = path.join(controls.piSessionsDir, "rotated-u1.jsonl");
          const uMid = path.join(controls.piSessionsDir, "rotated-u-mid.jsonl");
          const u2 = path.join(controls.piSessionsDir, "rotated-u2.jsonl");
          const uFork = path.join(controls.piSessionsDir, "fork-u-fork.jsonl");
          const uOther = path.join(controls.piSessionsDir, "other-u-other.jsonl");
          for (const [file, id] of [
            [u1, "u1"],
            [uMid, "u-mid"],
            [u2, "u2"],
            [uFork, "u-fork"],
            [uOther, "u-other"],
          ] as const) {
            yield* fs.writeFileString(
              file,
              `${JSON.stringify({ type: "session", id, cwd: workspaceDir })}\n`,
            );
          }

          const mainThreadId = ThreadId.make("thread-rotated");
          const mainPtId = ProviderThreadId.make("pt-rotated");
          const forkThreadId = ThreadId.make("thread-fork-child");
          const forkPtId = ProviderThreadId.make("pt-fork-child");
          const otherAttemptOwnerId = ThreadId.make("thread-attempt-owner");
          const otherPtId = ProviderThreadId.make("pt-attempt-owner");

          // Main thread starts on U1 (with providerTurns having NO nativeThreadRef, like ACP),
          // records U1 in a run_attempt, then rotates twice on the same providerThread.id:
          // U1 -> U_mid (no turn/attempt, only event) -> U2 (current).
          yield* seedBoundThread({
            projectId,
            threadId: mainThreadId,
            title: "Rotated ACP-like Thread",
            bindings: [
              {
                providerThreadId: mainPtId,
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: u1,
              },
            ],
          });
          const mainRunId = RunId.make(`run-${mainThreadId}-1`);
          const mainNodeId = NodeId.make(`node-${mainThreadId}-1`);
          const mainTurnId = ProviderTurnId.make(`pturn-${mainThreadId}-1`);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("evt-main-attempt-u1"),
                type: "run-attempt.created",
                threadId: mainThreadId,
                runId: mainRunId,
                providerInstanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                occurredAt: now,
                payload: {
                  id: RunAttemptId.make("attempt-main-1"),
                  nativeThreadId: u1,
                  runId: mainRunId,
                  attemptOrdinal: 1,
                  rootNodeId: mainNodeId,
                  providerInstanceId: PI_INSTANCE,
                  providerThreadId: mainPtId,
                  providerTurnId: mainTurnId,
                  reason: "initial",
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make("evt-main-rotate-mid"),
                type: "provider-thread.updated",
                threadId: mainThreadId,
                providerInstanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                occurredAt: now,
                payload: {
                  id: mainPtId,
                  appThreadId: mainThreadId,
                  providerInstanceId: PI_INSTANCE,
                  providerSessionId: null,
                  ownerNodeId: null,
                  driver: PI_DRIVER,
                  nativeThreadRef: { driver: PI_DRIVER, nativeId: uMid, strength: "strong" },
                  nativeConversationHeadRef: null,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  contextUsage: null,
                  nativeMetadata: null,
                  goal: null,
                  status: "idle",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("evt-main-rotate-u2"),
                type: "provider-thread.updated",
                threadId: mainThreadId,
                providerInstanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                occurredAt: now,
                payload: {
                  id: mainPtId,
                  appThreadId: mainThreadId,
                  providerInstanceId: PI_INSTANCE,
                  providerSessionId: null,
                  ownerNodeId: null,
                  driver: PI_DRIVER,
                  nativeThreadRef: { driver: PI_DRIVER, nativeId: u2, strength: "strong" },
                  nativeConversationHeadRef: null,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  contextUsage: null,
                  nativeMetadata: null,
                  goal: null,
                  status: "idle",
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });

          // Independent fork thread whose event payload has forkedFrom.nativeThreadRef pointing to U1.
          yield* seedBoundThread({
            projectId,
            threadId: forkThreadId,
            title: "Independent Fork Child",
            bindings: [
              {
                providerThreadId: forkPtId,
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: uFork,
              },
            ],
          });
          yield* sql`INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              command_id, causation_event_id, correlation_id, actor_kind, payload_json,
              metadata_json, application_event_version
            ) VALUES (
              ${"evt-fork-opened-with-forked-from"},
              ${"thread"},
              ${forkThreadId},
              ${999},
              ${"provider-thread.opened"},
              ${"2026-12-27T00:00:00.000Z"},
              ${null},
              ${null},
              ${null},
              ${"server"},
              ${JSON.stringify({
                id: forkPtId,
                appThreadId: forkThreadId,
                providerInstanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeThreadRef: { driver: PI_DRIVER, nativeId: uFork, strength: "strong" },
                forkedFrom: {
                  providerThreadId: mainPtId,
                  nativeThreadRef: { driver: PI_DRIVER, nativeId: u1, strength: "strong" },
                },
              })},
              ${"{}"},
              ${2}
            )`;

          // inspectThreadPurge on the rotated thread returns U2, U1, and U_mid.
          const inspectedMain = yield* purge.inspectThreadPurge({ threadId: mainThreadId });
          assert.deepStrictEqual(
            inspectedMain.bindings.map((b) => b.nativeThreadId).toSorted(),
            [u1, u2, uMid].toSorted(),
          );

          // inspectThreadPurge on the fork child returns ONLY U_fork (never forkedFrom.nativeThreadRef = U1).
          const inspectedFork = yield* purge.inspectThreadPurge({ threadId: forkThreadId });
          assert.deepStrictEqual(
            inspectedFork.bindings.map((b) => b.nativeThreadId),
            [uFork],
          );

          // Another undeleted thread whose current providerThread is U_other, but whose run_attempt
          // still references U1, must block purging the main thread.
          yield* seedBoundThread({
            projectId,
            threadId: otherAttemptOwnerId,
            title: "Other Thread Sharing U1 In Attempts",
            bindings: [
              {
                providerThreadId: otherPtId,
                instanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                nativeId: uOther,
              },
            ],
          });
          const otherRunId = RunId.make(`run-${otherAttemptOwnerId}-1`);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("evt-other-attempt-u1"),
                type: "run-attempt.created",
                threadId: otherAttemptOwnerId,
                runId: otherRunId,
                providerInstanceId: PI_INSTANCE,
                driver: PI_DRIVER,
                occurredAt: now,
                payload: {
                  id: RunAttemptId.make("attempt-other-1"),
                  nativeThreadId: u1,
                  runId: otherRunId,
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make(`node-${otherAttemptOwnerId}-1`),
                  providerInstanceId: PI_INSTANCE,
                  providerThreadId: otherPtId,
                  providerTurnId: ProviderTurnId.make(`pturn-${otherAttemptOwnerId}-1`),
                  reason: "initial",
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });

          const blocked = yield* Effect.exit(
            purge.purgeThread({
              threadId: mainThreadId,
              confirmedTitle: "Rotated ACP-like Thread",
            }),
          );
          assert.isTrue(Exit.isFailure(blocked));
          assert.isTrue(yield* fs.exists(u1));
          assert.isTrue(yield* fs.exists(uMid));
          assert.isTrue(yield* fs.exists(u2));
          assert.isTrue(yield* fs.exists(uFork));
          assert.isTrue(yield* fs.exists(uOther));

          // Once the other thread is deleted, purging main removes U2, U1, and U_mid with 0 residue,
          // while leaving the independent fork child's U_fork and U_other untouched.
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("cmd-del-other-attempt-owner"),
            threadId: otherAttemptOwnerId,
          });

          const purged = yield* purge.purgeThread({
            threadId: mainThreadId,
            confirmedTitle: "Rotated ACP-like Thread",
          });
          assert.isTrue(purged.t3Deleted);
          assert.deepStrictEqual(
            purged.native.map((entry) => entry.nativeThreadId).toSorted(),
            [u1, u2, uMid].toSorted(),
          );
          assert.isTrue(purged.native.every((entry) => entry.deleted));
          assert.isFalse(yield* fs.exists(u1));
          assert.isFalse(yield* fs.exists(uMid));
          assert.isFalse(yield* fs.exists(u2));
          assert.isUndefined(yield* purge.getPurgeJournal(mainThreadId));
          assert.isTrue(yield* fs.exists(uFork));
          assert.isTrue(yield* fs.exists(uOther));
          assert.isNull((yield* orchestrator.getThreadRecords(forkThreadId, [])).thread.deletedAt);
        }),
      ),
  );
});
