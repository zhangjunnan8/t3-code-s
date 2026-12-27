// oxlint-disable effecttsgo/node-builtin-import -- Verifies isolated temp directories, sentinel files, and symlink/junction safety on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AntigravitySettings, ServerSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { AntigravityProviderCapabilities } from "../provider/acp/AntigravityConfig.ts";
import { prepareAntigravityDeletion } from "../provider/acp/AntigravityNativeDeletion.ts";
import {
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
} from "../provider/antigravityAuthSupport.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import * as T3CodeSEntry from "./entry.ts";
import * as HistorySync from "./HistorySync.ts";
import * as T3CodeS from "./layer.ts";
import * as ThreadPurge from "./ThreadPurge.ts";

const AGY_DRIVER = ProviderDriverKind.make("antigravity");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const AGY_INSTANCE = ProviderInstanceId.make("antigravity");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));

interface RecordedStartTurn {
  readonly nativeThreadId: string | null;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly name?: string; readonly id?: string }>;
}

interface ContinuityControls {
  openSessionCount: number;
  readonly resumedNativeIds: Array<string>;
  readonly ensureCalls: Array<{
    readonly forceNewNativeThread: boolean;
    readonly nativeId: string | null;
  }>;
  readonly startTurns: Array<RecordedStartTurn>;
  readonly nativeDeletionTargets: Array<string>;
  nextFreshNativeId: string;
  /** Optional custom native deletion hook for the AGY mock adapter. */
  customNativeDelete?: (
    nativeId: string,
    cwd: string,
  ) => Effect.Effect<Effect.Effect<void, string>, string>;
}

const makeContinuityHarness = <A, E>(
  name: string,
  body: (ctx: {
    readonly controls: ContinuityControls;
    readonly projectId: ProjectId;
    readonly workspaceDir: string;
    readonly stateDir: string;
    readonly profileDir: string;
    readonly acpStoreDir: string;
    readonly fakeUserHome: string;
    readonly fakeExternalAcpDir: string;
    readonly fakeCustomDir: string;
  }) => Effect.Effect<
    A,
    E,
    | Orchestrator.OrchestratorV2
    | EffectWorker.OrchestrationEffectWorkerV2
    | ProviderSessionManager.ProviderSessionManagerV2
    | EventSink.EventSinkV2
    | HistorySync.T3CodeSHistorySync
    | ThreadPurge.T3CodeSThreadPurge
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
  >,
  options?: { readonly runEffectWorker?: boolean },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: `t3s-agy-cont-${name}-` });
    const workspaceDir = path.join(root, "workspace");
    const stateDir = path.join(root, "userdata");
    const fakeUserHome = path.join(root, "fake-home");
    const fakeExternalAcpDir = path.join(fakeUserHome, ".gemini", "antigravity-cli");
    const fakeCustomDir = path.join(root, "fake-custom-agy");
    yield* fs.makeDirectory(workspaceDir, { recursive: true });
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.makeDirectory(path.join(fakeExternalAcpDir, "conversations"), { recursive: true });

    const dirs = yield* resolveAntigravityInstanceDirectories(stateDir, AGY_INSTANCE);
    const profileDir = dirs.profile;
    const acpStoreDir = path.join(profileDir, "antigravity-acp");

    const controls: ContinuityControls = {
      openSessionCount: 0,
      resumedNativeIds: [],
      ensureCalls: [],
      startTurns: [],
      nativeDeletionTargets: [],
      nextFreshNativeId: "99999999-0000-4000-8000-000000000001",
    };

    const layerAdapters = Layer.effect(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      Effect.gen(function* () {
        const makeAgySession = (openInput: {
          readonly threadId: ThreadId;
          readonly providerSessionId: ProviderSessionId;
          readonly initialNativeThreadId?: string;
        }) =>
          Effect.gen(function* () {
            const eventPubSub = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            const now = yield* DateTime.now;
            const session = {
              id: openInput.providerSessionId,
              driver: AGY_DRIVER,
              providerInstanceId: AGY_INSTANCE,
              status: "ready" as const,
              cwd: workspaceDir,
              model: "gemini-3.8-flash",
              capabilities: AntigravityProviderCapabilities,
              extensionStatuses: [],
              createdAt: now,
              updatedAt: now,
              lastError: null,
            };
            const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
              PubSub.publish(eventPubSub, event);

            const makeNativeThread = (
              existing: OrchestrationV2ProviderThread | undefined,
              nativeId: string,
            ): OrchestrationV2ProviderThread => ({
              id: existing?.id ?? ProviderThreadId.make(`pt-gen-${nativeId}`),
              appThreadId: existing?.appThreadId ?? openInput.threadId,
              providerInstanceId: AGY_INSTANCE,
              providerSessionId: openInput.providerSessionId,
              ownerNodeId: existing?.ownerNodeId ?? null,
              driver: AGY_DRIVER,
              nativeThreadRef: {
                driver: AGY_DRIVER,
                nativeId,
                strength: "strong",
              },
              nativeConversationHeadRef: existing?.nativeConversationHeadRef ?? null,
              firstRunOrdinal: existing?.firstRunOrdinal ?? null,
              lastRunOrdinal: existing?.lastRunOrdinal ?? null,
              handoffIds: existing?.handoffIds ?? [],
              forkedFrom: existing?.forkedFrom ?? null,
              pendingBackgroundTasks: existing?.pendingBackgroundTasks ?? [],
              contextUsage: existing?.contextUsage ?? null,
              nativeMetadata: existing?.nativeMetadata ?? null,
              goal: existing?.goal ?? null,
              status: "idle",
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            });

            return {
              instanceId: AGY_INSTANCE,
              driver: AGY_DRIVER,
              providerSessionId: openInput.providerSessionId,
              providerSession: session as never,
              canResumeAfterRestart: true,
              events: Stream.fromPubSub(eventPubSub),
              subscribeEvents: (accept) =>
                Effect.gen(function* () {
                  const subScope = yield* Scope.make();
                  const sub = yield* PubSub.subscribe(eventPubSub).pipe(
                    Effect.provideService(Scope.Scope, subScope),
                  );
                  return {
                    events: Stream.fromSubscription(sub).pipe(
                      Stream.filter((event) => (accept ? accept(event) : true)),
                    ),
                    close: Scope.close(subScope, Exit.void),
                  };
                }),
              ensureThread: (input) =>
                Effect.sync(() => {
                  const forceNew = input.forceNewNativeThread === true;
                  const existingNative =
                    input.existingProviderThread?.nativeThreadRef?.nativeId ?? null;
                  const nativeId =
                    forceNew || existingNative === null
                      ? controls.nextFreshNativeId
                      : existingNative;
                  controls.ensureCalls.push({
                    forceNewNativeThread: forceNew,
                    nativeId: existingNative,
                  });
                  return makeNativeThread(input.existingProviderThread, nativeId);
                }),
              resumeThread: (input) =>
                Effect.sync(() => {
                  const nativeId = input.providerThread.nativeThreadRef?.nativeId ?? "";
                  controls.resumedNativeIds.push(nativeId);
                  return {
                    ...input.providerThread,
                    providerSessionId: openInput.providerSessionId,
                    status: "idle" as const,
                    updatedAt: now,
                  };
                }),
              startTurn: (input) =>
                Effect.gen(function* () {
                  const nativeId = input.providerThread.nativeThreadRef?.nativeId ?? null;
                  controls.startTurns.push({
                    nativeThreadId: nativeId,
                    providerThreadId: input.providerThread.id,
                    text: input.message.text,
                    attachments: input.message.attachments.map((att) => ({
                      name: att.name,
                      id: att.id,
                    })),
                  });
                  const tNow = yield* DateTime.now;
                  const turnId = ProviderTurnId.make(`pturn-${input.runId}`);
                  yield* emit({
                    type: "provider_turn.updated",
                    driver: AGY_DRIVER,
                    threadId: openInput.threadId,
                    providerTurn: {
                      id: turnId,
                      providerThreadId: input.providerThread.id,
                      nodeId: input.rootNodeId,
                      runAttemptId: input.attemptId,
                      nativeTurnRef: {
                        driver: AGY_DRIVER,
                        nativeId: `native-turn-${input.runId}`,
                        strength: "strong",
                      },
                      ...(nativeId === null
                        ? {}
                        : {
                            nativeThreadRef: {
                              driver: AGY_DRIVER,
                              nativeId,
                              strength: "strong",
                            },
                          }),
                      ordinal: input.providerTurnOrdinal,
                      status: "running",
                      startedAt: tNow,
                      completedAt: null,
                    },
                  });
                  yield* emit({
                    type: "provider_turn.updated",
                    driver: AGY_DRIVER,
                    threadId: openInput.threadId,
                    providerTurn: {
                      id: turnId,
                      providerThreadId: input.providerThread.id,
                      nodeId: input.rootNodeId,
                      runAttemptId: input.attemptId,
                      nativeTurnRef: {
                        driver: AGY_DRIVER,
                        nativeId: `native-turn-${input.runId}`,
                        strength: "strong",
                      },
                      ...(nativeId === null
                        ? {}
                        : {
                            nativeThreadRef: {
                              driver: AGY_DRIVER,
                              nativeId,
                              strength: "strong",
                            },
                          }),
                      ordinal: input.providerTurnOrdinal,
                      status: "completed",
                      startedAt: tNow,
                      completedAt: tNow,
                    },
                  });
                  yield* emit({
                    type: "turn.terminal",
                    driver: AGY_DRIVER,
                    providerThreadId: input.providerThread.id,
                    providerTurnId: turnId,
                    runOrdinal: input.runOrdinal,
                    status: "completed",
                    failure: null,
                    threadDisposition: "reusable",
                  });
                }),
              steerTurn: () => Effect.void,
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
            } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
          });

        const agyLazy = yield* makeLazyProviderAdapter({
          instanceId: AGY_INSTANCE,
          driver: AGY_DRIVER,
          getCapabilities: () => Effect.succeed(AntigravityProviderCapabilities),
          planSelectionTransition: (input) => Effect.succeed(acpSelectionTransition(input)),
          loadModule: () => Promise.resolve(),
          create: () =>
            Effect.succeed(
              ProviderAdapter.ProviderAdapter.of({
                instanceId: AGY_INSTANCE,
                driver: AGY_DRIVER,
                getCapabilities: () => Effect.succeed(AntigravityProviderCapabilities),
                planSelectionTransition: (input) => Effect.succeed(acpSelectionTransition(input)),
                nativeThreadDeletion: (input) => {
                  controls.nativeDeletionTargets.push(input.nativeId);
                  if (controls.customNativeDelete !== undefined) {
                    return controls.customNativeDelete(input.nativeId, input.cwd);
                  }
                  return Effect.succeed(Effect.void);
                },
                openSession: (openInput) =>
                  Effect.suspend(() => {
                    controls.openSessionCount += 1;
                    return makeAgySession({
                      threadId: openInput.threadId,
                      providerSessionId: openInput.providerSessionId,
                      ...(openInput.initialNativeThreadId === undefined
                        ? {}
                        : { initialNativeThreadId: openInput.initialNativeThreadId }),
                    });
                  }),
              }),
            ),
        });

        const instances = ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
          getInstance: (id) =>
            Effect.succeed(
              id === AGY_INSTANCE
                ? ({
                    instanceId: AGY_INSTANCE,
                    driverKind: AGY_DRIVER,
                    displayName: "Antigravity Test",
                    enabled: true,
                    continuationIdentity: { continuationKey: "antigravity:test" },
                    orchestrationAdapter: agyLazy,
                    snapshot: {
                      getSnapshot: Effect.succeed({ version: "1.6.4" } as never),
                      refresh: Effect.succeed({ version: "1.6.4" } as never),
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
    const layerConfig = ServerConfig.layerTest(workspaceDir, { prefix: `t3s-agy-cfg-${name}-` });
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

    const baseLayer = layerWithRegistry({ name }, layerAdapters, {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      settings: {
        providerInstances: {
          [AGY_INSTANCE]: { driver: AGY_DRIVER, enabled: true },
        },
      },
    });
    const layerProject = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(layerWorkspacePaths),
      Layer.provideMerge(layerProjectMetadata),
      Layer.provideMerge(
        ServerSettingsModule.layerTest({
          providerInstances: {
            [AGY_INSTANCE]: { driver: AGY_DRIVER, enabled: true },
          },
        }),
      ),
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
      Layer.provide(layerDb),
      Layer.provideMerge(layerPlatform),
    );

    return yield* Effect.gen(function* () {
      const projectService = yield* ProjectService.ProjectService;
      const created = yield* projectService.create({
        commandId: CommandId.make(`cmd-proj-${name}`),
        projectId: ProjectId.make(`project-agy-${name}`),
        workspaceRoot: workspaceDir,
        title: `AGY Continuity ${name}`,
      });
      return yield* body({
        controls,
        projectId: created.id,
        workspaceDir,
        stateDir,
        profileDir,
        acpStoreDir,
        fakeUserHome,
        fakeExternalAcpDir,
        fakeCustomDir,
      });
    }).pipe(Effect.provide(fullLayer));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  );

interface SeedTurnSpec {
  readonly ordinal: number;
  readonly driver?: ProviderDriverKind;
  readonly instanceId?: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly model?: string;
  readonly nativeThreadId: string;
  readonly status: "completed" | "rolled_back";
  readonly userText: string;
  readonly assistantText: string;
  readonly createdBy?: "user" | "agent";
  readonly creationSource?: "web" | "server" | "mcp";
  readonly attachments?: ReadonlyArray<{
    readonly type: "file";
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }>;
  readonly includeHandoffFrom?: {
    readonly fromProviderThreadId: ProviderThreadId;
    readonly fromInstanceId: ProviderInstanceId;
    readonly summary: string;
  };
}

const seedConversationHistory = Effect.fn("test.seedConversationHistory")(function* (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly activeProviderThreadId: ProviderThreadId;
  readonly activeNativeThreadId: string;
  readonly providerThreads: ReadonlyArray<{
    readonly id: ProviderThreadId;
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly nativeThreadId: string;
    readonly firstRunOrdinal: number;
    readonly lastRunOrdinal: number;
  }>;
  readonly turns: ReadonlyArray<SeedTurnSpec>;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const baseMs = Date.parse("2026-12-27T01:00:00.000Z");

  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd-create-${input.threadId}`),
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    createdBy: "user",
    creationSource: "web",
    modelSelection: { instanceId: AGY_INSTANCE, model: "gemini-3.8-flash" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });

  const events: Array<OrchestrationV2DomainEvent> = [];
  for (const pt of input.providerThreads) {
    const t = DateTime.makeUnsafe(baseMs + pt.firstRunOrdinal * 1000);
    const providerThread: OrchestrationV2ProviderThread = {
      id: pt.id,
      appThreadId: input.threadId,
      providerInstanceId: pt.instanceId,
      providerSessionId: null,
      ownerNodeId: null,
      driver: pt.driver,
      nativeThreadRef: {
        driver: pt.driver,
        nativeId: pt.nativeThreadId,
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      firstRunOrdinal: pt.firstRunOrdinal,
      lastRunOrdinal: pt.lastRunOrdinal,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: null,
      status: "idle",
      createdAt: t,
      updatedAt: t,
    };
    events.push({
      id: EventId.make(`evt-pt-${input.threadId}-${pt.id}`),
      type: "provider-thread.updated",
      threadId: input.threadId,
      driver: pt.driver,
      providerInstanceId: pt.instanceId,
      occurredAt: t,
      payload: providerThread,
    });
  }

  for (const turn of input.turns) {
    const driver = turn.driver ?? AGY_DRIVER;
    const instanceId = turn.instanceId ?? AGY_INSTANCE;
    const model = turn.model ?? "gemini-3.8-flash";
    const t = DateTime.makeUnsafe(baseMs + turn.ordinal * 10_000);
    const runId = RunId.make(`run-${input.threadId}-${turn.ordinal}`);
    const attemptId = RunAttemptId.make(`attempt-${input.threadId}-${turn.ordinal}`);
    const rootNodeId = NodeId.make(`node-${input.threadId}-${turn.ordinal}`);
    const userMsgId = MessageId.make(`msg-u-${input.threadId}-${turn.ordinal}`);
    const assistantMsgId = MessageId.make(`msg-a-${input.threadId}-${turn.ordinal}`);
    const userItemId = TurnItemId.make(`item-u-${input.threadId}-${turn.ordinal}`);
    const assistantItemId = TurnItemId.make(`item-a-${input.threadId}-${turn.ordinal}`);
    const providerTurnId = ProviderTurnId.make(`pturn-${input.threadId}-${turn.ordinal}`);
    const createdBy = turn.createdBy ?? "user";
    const creationSource = turn.creationSource ?? "web";
    const attachments = (turn.attachments ?? []) as OrchestrationV2TurnItem extends infer _T
      ? ReadonlyArray<never>
      : never;

    if (turn.includeHandoffFrom !== undefined) {
      const transferId = ContextTransferId.make(`xfer-ho-${input.threadId}-${turn.ordinal}`);
      const handoffId = ContextHandoffId.make(`ho-${input.threadId}-${turn.ordinal}`);
      events.push({
        id: EventId.make(`evt-ho-${input.threadId}-${turn.ordinal}`),
        type: "context-handoff.updated",
        threadId: input.threadId,
        runId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          id: handoffId,
          transferId,
          threadId: input.threadId,
          targetRunId: runId,
          fromProviderThreadIds: [turn.includeHandoffFrom.fromProviderThreadId],
          toProviderThreadId: turn.providerThreadId,
          coveredRunOrdinals: { from: 1, to: Math.max(1, turn.ordinal - 1) },
          strategy: "delta_since_target_last_seen",
          status: "ready",
          summaryMessageId: null,
          summaryText: turn.includeHandoffFrom.summary,
          createdByProviderInstanceId: turn.includeHandoffFrom.fromInstanceId,
          createdAt: t,
          updatedAt: t,
        },
      });
    }

    events.push(
      {
        id: EventId.make(`evt-umsg-${input.threadId}-${turn.ordinal}`),
        type: "message.updated",
        threadId: input.threadId,
        runId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          id: userMsgId,
          threadId: input.threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          createdBy,
          creationSource,
          text: turn.userText,
          attachments: (turn.attachments ?? []) as never,
          streaming: false,
          createdAt: t,
          updatedAt: t,
        },
      },
      {
        id: EventId.make(`evt-amsg-${input.threadId}-${turn.ordinal}`),
        type: "message.updated",
        threadId: input.threadId,
        runId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          id: assistantMsgId,
          threadId: input.threadId,
          runId,
          nodeId: rootNodeId,
          role: "assistant",
          createdBy: "agent",
          creationSource: "provider",
          text: turn.assistantText,
          attachments: [],
          streaming: false,
          createdAt: t,
          updatedAt: t,
        },
      },
      {
        id: EventId.make(`evt-run-${input.threadId}-${turn.ordinal}`),
        type: "run.created",
        threadId: input.threadId,
        runId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          id: runId,
          threadId: input.threadId,
          ordinal: turn.ordinal,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model },
          providerThreadId: turn.providerThreadId,
          userMessageId: userMsgId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: turn.status,
          requestedAt: t,
          startedAt: t,
          completedAt: t,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`evt-attempt-${input.threadId}-${turn.ordinal}`),
        type: "run-attempt.updated",
        threadId: input.threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          id: attemptId,
          nativeThreadId: turn.nativeThreadId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: instanceId,
          providerThreadId: turn.providerThreadId,
          providerTurnId,
          reason: "initial",
          status: turn.status === "rolled_back" ? "cancelled" : "completed",
          startedAt: t,
          completedAt: t,
        },
      },
      {
        id: EventId.make(`evt-pturn-${input.threadId}-${turn.ordinal}`),
        type: "provider-turn.updated",
        threadId: input.threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          id: providerTurnId,
          providerThreadId: turn.providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: {
            driver,
            nativeId: `orig-turn-${turn.ordinal}`,
            strength: "strong",
          },
          nativeThreadRef: {
            driver,
            nativeId: turn.nativeThreadId,
            strength: "strong",
          },
          ordinal: turn.ordinal,
          status: turn.status === "rolled_back" ? "cancelled" : "completed",
          startedAt: t,
          completedAt: t,
        },
      },
      {
        id: EventId.make(`evt-uitem-${input.threadId}-${turn.ordinal}`),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          type: "user_message",
          id: userItemId,
          threadId: input.threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: turn.providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          messageId: userMsgId,
          createdBy,
          creationSource,
          inputIntent: "turn_start",
          text: turn.userText,
          attachments: (turn.attachments ?? []) as typeof attachments,
          ordinal: turn.ordinal * 10 + 1,
          status: "completed",
          title: null,
          startedAt: t,
          completedAt: t,
          updatedAt: t,
        },
      },
      {
        id: EventId.make(`evt-aitem-${input.threadId}-${turn.ordinal}`),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: t,
        payload: {
          type: "assistant_message",
          id: assistantItemId,
          threadId: input.threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: turn.providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          messageId: assistantMsgId,
          text: turn.assistantText,
          streaming: false,
          ordinal: turn.ordinal * 10 + 2,
          status: "completed",
          title: null,
          startedAt: t,
          completedAt: t,
          updatedAt: t,
        },
      },
    );
  }

  const latest = (yield* orchestrator.getThreadRecords(input.threadId, [])).thread;
  const activePt = input.providerThreads.find((pt) => pt.id === input.activeProviderThreadId)!;
  const activeT = DateTime.makeUnsafe(baseMs + (input.turns.length + 1) * 10_000);
  events.push({
    id: EventId.make(`evt-active-meta-${input.threadId}`),
    type: "thread.metadata-updated",
    threadId: input.threadId,
    providerInstanceId: activePt.instanceId,
    occurredAt: activeT,
    payload: {
      ...(latest as OrchestrationV2AppThread),
      activeProviderThreadId: input.activeProviderThreadId,
      modelSelection: { instanceId: activePt.instanceId, model: "gemini-3.8-flash" },
      updatedAt: activeT,
    },
  });

  yield* eventSink.write({ events });
});

const sendAndStartTurn = Effect.fn("test.sendAndStartTurn")(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly useDaemon?: boolean;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`cmd-send-${input.messageId}`),
    threadId: input.threadId,
    messageId: input.messageId,
    text: input.text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    modelSelection: { instanceId: AGY_INSTANCE, model: "gemini-3.8-flash" },
    dispatchMode: { type: "start_immediately" },
  });
  const records = yield* orchestrator.getThreadRecords(input.threadId, ["runs"]);
  const run = records.runs.find((r) => r.userMessageId === input.messageId);
  assert.isDefined(run, `expected run for message ${input.messageId}`);
  const settledFiber = yield* eventSink.stream({ threadId: input.threadId }).pipe(
    Stream.filter(
      (stored) =>
        stored.event.type === "run.updated" &&
        stored.event.payload.id === run!.id &&
        (stored.event.payload.status === "completed" ||
          stored.event.payload.status === "failed" ||
          stored.event.payload.status === "cancelled" ||
          stored.event.payload.status === "interrupted"),
    ),
    Stream.take(1),
    Stream.runDrain,
    Effect.timeoutOption("5 seconds"),
    Effect.forkScoped,
  );
  if (input.useDaemon !== true) {
    let drained = 0;
    while (drained < 10 && (yield* worker.runOnce())) {
      drained += 1;
    }
    assert.isAbove(
      drained,
      0,
      `expected EffectWorker to execute turn start for ${input.messageId}`,
    );
  }
  yield* Fiber.join(settledFiber);
  const afterRecords = yield* orchestrator.getThreadRecords(input.threadId, ["runs"]);
  const afterRun = afterRecords.runs.find((r) => r.id === run!.id);
  assert.equal(
    afterRun?.status,
    "completed",
    `expected run ${run!.id} (${input.messageId}) to settle as completed, got ${afterRun?.status} (all runs: ${JSON.stringify(afterRecords.runs.map((r) => ({ id: r.id, ordinal: r.ordinal, status: r.status })))})`,
  );
  return afterRun!;
});

const detachActiveSession = Effect.fn("test.detachActiveSession")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const records = yield* orchestrator.getThreadRecords(threadId, ["providerThreads"]);
  for (const pt of records.providerThreads) {
    if (pt.providerSessionId !== null) {
      yield* sessions.detach({
        providerSessionId: pt.providerSessionId,
        threadId,
        detail: "simulated reopen",
      });
    }
  }
});

describe("T3 Code S — Antigravity isolated continuity, legacy settings & purge safety", () => {
  it.effect(
    "loads legacy 0.1.15-s.3 and 0.1.18-s.1 settings without losing valid fields or touching external directories",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3s-agy-settings-" });
          const fakeHome = path.join(root, "fake-home");
          const fakeExternal = path.join(fakeHome, ".gemini", "antigravity-cli");
          const fakeCustom = path.join(root, "fake-custom");
          yield* fs.makeDirectory(fakeExternal, { recursive: true });
          const sentinelPath = path.join(fakeExternal, "sentinel.txt");
          yield* fs.writeFileString(sentinelPath, "must-remain-untouched");

          // 1) Decode AntigravitySettings for isolated, shared, and custom legacy shapes.
          for (const storageMode of ["isolated", "shared", "custom"] as const) {
            const decoded = yield* decodeAntigravitySettings({
              enabled: true,
              authMethod: "oauth-personal",
              binaryPath: "/fake/agy",
              customModels: ["gemini-custom-test"],
              storageMode,
              customDataDir: "C:\\fake\\agy-custom",
            });
            assert.equal(decoded.enabled, true);
            assert.equal(decoded.authMethod, "oauth-personal");
            assert.equal(decoded.binaryPath, "/fake/agy");
            assert.deepEqual(decoded.customModels, ["gemini-custom-test"]);
          }

          // 2) Full ServerSettingsService disk round-trip for 0.1.15-s.3 legacy providers.antigravity.
          const legacyDir = path.join(root, "legacy-0115");
          yield* fs.makeDirectory(legacyDir, { recursive: true });
          const legacyLayer = ServerSettingsModule.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
            Layer.provideMerge(
              Layer.fresh(ServerConfig.layerTest(legacyDir, { prefix: "t3s-agy-0115-" })),
            ),
          );
          yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            yield* fs.writeFileString(
              config.settingsPath,
              JSON.stringify({
                providers: {
                  antigravity: {
                    enabled: true,
                    authMethod: "oauth-personal",
                    binaryPath: "/fake/agy-0115",
                    customModels: ["gemini-legacy-0115"],
                  },
                },
              }),
            );
            const service = yield* ServerSettingsModule.ServerSettingsService;
            yield* service.start;
            const loaded = yield* service.getSettings;
            const instance = loaded.providerInstances[AGY_INSTANCE];
            assert.isDefined(instance);
            assert.equal(instance?.enabled, true);
            const cfg = yield* decodeAntigravitySettings({
              ...(instance?.config as Record<string, unknown> | undefined),
              enabled: instance?.enabled ?? false,
            });
            assert.equal(cfg.authMethod, "oauth-personal");
            assert.equal(cfg.binaryPath, "/fake/agy-0115");
            assert.deepEqual(cfg.customModels, ["gemini-legacy-0115"]);

            // Updating an unrelated setting must not drop or reset Antigravity config.
            yield* service.updateSettings({ enableProviderUpdateChecks: false });
            const persisted = yield* decodeServerSettingsJson(
              yield* fs.readFileString(config.settingsPath),
            );
            const persistedInstance = persisted.providerInstances[AGY_INSTANCE];
            assert.isDefined(persistedInstance);
            assert.equal(persistedInstance?.enabled, true);
            const persistedCfg = yield* decodeAntigravitySettings({
              ...(persistedInstance?.config as Record<string, unknown> | undefined),
              enabled: persistedInstance?.enabled ?? false,
            });
            assert.equal(persistedCfg.binaryPath, "/fake/agy-0115");
            assert.deepEqual(persistedCfg.customModels, ["gemini-legacy-0115"]);
          }).pipe(Effect.provide(legacyLayer));

          // 3) Full ServerSettingsService disk round-trip for 0.1.18-s.1 storageMode + customDataDir.
          const s1Dir = path.join(root, "s1-legacy");
          yield* fs.makeDirectory(s1Dir, { recursive: true });
          const s1Layer = ServerSettingsModule.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
            Layer.provideMerge(
              Layer.fresh(ServerConfig.layerTest(s1Dir, { prefix: "t3s-agy-s1-" })),
            ),
          );
          yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const sharedId = ProviderInstanceId.make("antigravity_shared");
            const customId = ProviderInstanceId.make("antigravity_custom");
            yield* fs.writeFileString(
              config.settingsPath,
              JSON.stringify({
                providerInstances: {
                  [AGY_INSTANCE]: {
                    driver: "antigravity",
                    enabled: true,
                    config: {
                      authMethod: "oauth-personal",
                      binaryPath: "/fake/agy-isolated",
                      customModels: ["model-iso"],
                      storageMode: "isolated",
                    },
                  },
                  [sharedId]: {
                    driver: "antigravity",
                    enabled: true,
                    config: {
                      authMethod: "oauth-personal",
                      binaryPath: "/fake/agy-shared",
                      customModels: ["model-shared"],
                      storageMode: "shared",
                    },
                  },
                  [customId]: {
                    driver: "antigravity",
                    enabled: true,
                    config: {
                      authMethod: "gemini-api-key",
                      binaryPath: "/fake/agy-custom",
                      customModels: ["model-custom"],
                      storageMode: "custom",
                      customDataDir: "C:\\fake\\agy-custom",
                    },
                  },
                },
              }),
            );
            const service = yield* ServerSettingsModule.ServerSettingsService;
            yield* service.start;
            const loaded = yield* service.getSettings;
            for (const [id, expectedBin, expectedModel, expectedAuth] of [
              [AGY_INSTANCE, "/fake/agy-isolated", "model-iso", "oauth-personal"],
              [sharedId, "/fake/agy-shared", "model-shared", "oauth-personal"],
              [customId, "/fake/agy-custom", "model-custom", "gemini-api-key"],
            ] as const) {
              const inst = loaded.providerInstances[id];
              assert.isDefined(inst);
              assert.equal(inst?.enabled, true);
              const cfg = yield* decodeAntigravitySettings({
                ...(inst?.config as Record<string, unknown> | undefined),
                enabled: true,
              });
              assert.equal(cfg.binaryPath, expectedBin);
              assert.deepEqual(cfg.customModels, [expectedModel]);
              assert.equal(cfg.authMethod, expectedAuth);
            }

            yield* service.updateSettings({ enableProviderUpdateChecks: false });
            const roundTripped = yield* decodeServerSettingsJson(
              yield* fs.readFileString(config.settingsPath),
            );
            for (const [id, expectedBin, expectedModel, expectedAuth] of [
              [AGY_INSTANCE, "/fake/agy-isolated", "model-iso", "oauth-personal"],
              [sharedId, "/fake/agy-shared", "model-shared", "oauth-personal"],
              [customId, "/fake/agy-custom", "model-custom", "gemini-api-key"],
            ] as const) {
              const inst = roundTripped.providerInstances[id];
              assert.isDefined(inst);
              assert.equal(inst?.enabled, true);
              const cfg = yield* decodeAntigravitySettings({
                ...(inst?.config as Record<string, unknown> | undefined),
                enabled: true,
              });
              assert.equal(cfg.binaryPath, expectedBin);
              assert.deepEqual(cfg.customModels, [expectedModel]);
              assert.equal(cfg.authMethod, expectedAuth);
            }

            // 4) Resolved storage path is always strictly under isolated <stateDir>/providers/antigravity/.../antigravity-acp.
            const dirs = yield* resolveAntigravityInstanceDirectories(config.stateDir, customId);
            assert.isTrue(
              dirs.profile.startsWith(path.join(config.stateDir, "providers", "antigravity")),
            );
            assert.isFalse(dirs.profile.startsWith(fakeExternal));
            assert.isFalse(dirs.profile.startsWith(fakeCustom));
            yield* prepareAntigravityProfile({
              profileDirectory: dirs.profile,
              userHome: fakeHome,
              runtimeExecutablePath: process.execPath,
              baseEnv: {},
            }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome));
            assert.isTrue(yield* fs.exists(path.join(dirs.profile, "antigravity-acp")));
            assert.deepEqual(yield* fs.readDirectory(fakeExternal), ["sentinel.txt"]);
            assert.equal(yield* fs.readFileString(sentinelPath), "must-remain-untouched");
            assert.isFalse(yield* fs.exists(fakeCustom));
          }).pipe(Effect.provide(s1Layer));
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
      ),
  );

  it.effect(
    "skips Antigravity threads on startupHistorySync, syncThreads, and manual syncThread without opening AGY",
    () =>
      makeContinuityHarness("skip-sync", ({ controls, projectId }) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-agy-skip-sync");
          const ptId = ProviderThreadId.make("pt-agy-skip-sync");
          const nativeId = "11111111-1111-4111-8111-111111111111";
          yield* seedConversationHistory({
            projectId,
            threadId,
            title: "AGY Skip Sync",
            activeProviderThreadId: ptId,
            activeNativeThreadId: nativeId,
            providerThreads: [
              {
                id: ptId,
                driver: AGY_DRIVER,
                instanceId: AGY_INSTANCE,
                nativeThreadId: nativeId,
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
              },
            ],
            turns: [
              {
                ordinal: 1,
                providerThreadId: ptId,
                nativeThreadId: nativeId,
                status: "completed",
                userText: "kept turn 1",
                assistantText: "kept reply 1",
              },
            ],
          });

          const historySync = yield* HistorySync.T3CodeSHistorySync;
          const single = yield* historySync.syncThread({ threadId });
          assert.deepEqual(single, {
            threadId,
            status: "skipped",
            importedTurns: 0,
            reason: "not_codex",
          });
          const batch = yield* historySync.syncThreads({});
          assert.equal(batch.checked, 1);
          assert.equal(batch.skipped, 1);
          assert.equal(batch.syncedThreads, 0);
          assert.equal(batch.importedTurns, 0);
          assert.equal(batch.failed, 0);

          yield* T3CodeSEntry.startupHistorySync;
          assert.equal(controls.openSessionCount, 0);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const after = yield* orchestrator.getThreadRecords(threadId, ["runs", "providerTurns"]);
          assert.equal(after.runs.length, 1);
          assert.equal(after.providerTurns.length, 1);
        }),
      ),
  );

  it.live(
    "resumes original native UUID across 0.1.15-s.3 upgrade, s.1 unmigrated isolated, and s.1 migrated-back isolated states",
    () =>
      makeContinuityHarness("three-states", ({ controls, projectId, acpStoreDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(acpStoreDir, "conversations"), { recursive: true });

          const cases = [
            {
              key: "legacy-0115-direct",
              nativeId: "22222222-2222-4222-8222-222222222201",
            },
            {
              key: "s1-unmigrated-isolated",
              nativeId: "22222222-2222-4222-8222-222222222202",
            },
            {
              key: "s1-shared-migrated-back",
              nativeId: "22222222-2222-4222-8222-222222222203",
            },
          ] as const;

          for (const entry of cases) {
            yield* fs.writeFileString(
              path.join(acpStoreDir, "conversations", `${entry.nativeId}.pb`),
              `isolated-pb-${entry.key}`,
            );
            const threadId = ThreadId.make(`thread-${entry.key}`);
            const ptId = ProviderThreadId.make(`pt-${entry.key}`);
            yield* seedConversationHistory({
              projectId,
              threadId,
              title: entry.key,
              activeProviderThreadId: ptId,
              activeNativeThreadId: entry.nativeId,
              providerThreads: [
                {
                  id: ptId,
                  driver: AGY_DRIVER,
                  instanceId: AGY_INSTANCE,
                  nativeThreadId: entry.nativeId,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                },
              ],
              turns: [
                {
                  ordinal: 1,
                  providerThreadId: ptId,
                  nativeThreadId: entry.nativeId,
                  status: "completed",
                  userText: `init ${entry.key}`,
                  assistantText: `reply ${entry.key}`,
                },
              ],
            });

            const turnIdxBefore = controls.startTurns.length;
            yield* sendAndStartTurn({
              threadId,
              messageId: MessageId.make(`msg-follow-${entry.key}`),
              text: `follow up ${entry.key}`,
            });

            assert.include(controls.resumedNativeIds, entry.nativeId);
            const started = controls.startTurns[turnIdxBefore];
            assert.isDefined(started);
            assert.equal(started?.nativeThreadId, entry.nativeId);
            assert.equal(started?.text, `follow up ${entry.key}`);

            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const after = yield* orchestrator.getThreadRecords(threadId, ["turnItems"]);
            assert.isFalse(
              after.turnItems.some(
                (item) => item.type === "handoff" && item.title === "Recovered context",
              ),
            );
          }
          assert.equal(controls.ensureCalls.filter((c) => c.forceNewNativeThread).length, 0);
        }),
      ),
  );

  it.live(
    "protects external ~/.gemini/antigravity-cli data from sync, inspect, normal delete, purge, and symlink traversal",
    () =>
      makeContinuityHarness(
        "external-protection",
        ({ controls, projectId, profileDir, acpStoreDir, fakeExternalAcpDir, workspaceDir }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const externalId = "33333333-3333-4333-8333-333333333301";
            const externalId2 = "33333333-3333-4333-8333-333333333302";
            const externalPb1 = path.join(fakeExternalAcpDir, "conversations", `${externalId}.pb`);
            const externalPb2 = path.join(fakeExternalAcpDir, "conversations", `${externalId2}.pb`);
            yield* fs.writeFileString(externalPb1, "external-only-history-1");
            yield* fs.writeFileString(externalPb2, "external-only-history-2");
            yield* fs.makeDirectory(path.join(acpStoreDir, "conversations"), { recursive: true });

            // Thread 1: inspect + normal delete
            const threadId1 = ThreadId.make("thread-ext-normal-del");
            const ptId1 = ProviderThreadId.make("pt-ext-normal-del");
            yield* seedConversationHistory({
              projectId,
              threadId: threadId1,
              title: "External Only Normal Delete",
              activeProviderThreadId: ptId1,
              activeNativeThreadId: externalId,
              providerThreads: [
                {
                  id: ptId1,
                  driver: AGY_DRIVER,
                  instanceId: AGY_INSTANCE,
                  nativeThreadId: externalId,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                },
              ],
              turns: [
                {
                  ordinal: 1,
                  providerThreadId: ptId1,
                  nativeThreadId: externalId,
                  status: "completed",
                  userText: "only local prompt",
                  assistantText: "only local reply",
                },
              ],
            });

            const historySync = yield* HistorySync.T3CodeSHistorySync;
            const syncResult = yield* historySync.syncThread({ threadId: threadId1 });
            assert.equal(syncResult.status, "skipped");
            assert.equal(syncResult.reason, "not_codex");
            assert.equal(syncResult.importedTurns, 0);

            const purge = yield* ThreadPurge.T3CodeSThreadPurge;
            const inspected = yield* purge.inspectThreadPurge({ threadId: threadId1 });
            assert.equal(inspected.bindings.length, 1);
            const binding = inspected.bindings[0]!;
            assert.equal(binding.providerInstanceId, AGY_INSTANCE);
            assert.equal(binding.driver, AGY_DRIVER);
            assert.equal(binding.nativeThreadId, externalId);
            assert.isFalse("storageMode" in binding);
            assert.isFalse("storePath" in binding);

            const orchestrator = yield* Orchestrator.OrchestratorV2;
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("cmd-del-ext-1"),
              threadId: threadId1,
            });
            assert.equal(yield* fs.readFileString(externalPb1), "external-only-history-1");

            // Thread 2: purgeThread with isolated native deletion wrapper
            const threadId2 = ThreadId.make("thread-ext-purge");
            const ptId2 = ProviderThreadId.make("pt-ext-purge");
            yield* seedConversationHistory({
              projectId,
              threadId: threadId2,
              title: "External Only Purge",
              activeProviderThreadId: ptId2,
              activeNativeThreadId: externalId2,
              providerThreads: [
                {
                  id: ptId2,
                  driver: AGY_DRIVER,
                  instanceId: AGY_INSTANCE,
                  nativeThreadId: externalId2,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                },
              ],
              turns: [
                {
                  ordinal: 1,
                  providerThreadId: ptId2,
                  nativeThreadId: externalId2,
                  status: "completed",
                  userText: "purge me",
                  assistantText: "ok",
                },
              ],
            });

            const platform = yield* HostProcess.Platform;
            const execPath = yield* HostProcess.ExecutablePath;
            const hostEnv = yield* HostProcess.Environment;
            const fakeCli = path.join(workspaceDir, "conversations");
            yield* fs.writeFileString(
              fakeCli,
              [
                'const path = require("node:path");',
                'const fs = require("node:fs");',
                "const [, , sub2, flag, id] = process.argv;",
                'if (sub2 !== "clean") process.exit(2);',
                'const home = process.env.HOME || process.env.USERPROFILE || "";',
                'const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");',
                "const pb = path.join(convDir, `${id}.pb`);",
                "if (!fs.existsSync(pb)) {",
                '  process.stderr.write(`Error: conversation "${id}" not found`);',
                "  process.exit(1);",
                "}",
                'if (flag === "--dry-run") {',
                "  process.stdout.write(`Matched 1 conversation(s) to delete:\\n  ${id}\\n`);",
                "  process.exit(0);",
                "}",
                "fs.unlinkSync(pb);",
              ].join("\n"),
            );
            controls.customNativeDelete = (nativeId, cwd) =>
              Effect.tryPromise({
                try: () =>
                  prepareAntigravityDeletion({
                    executable: execPath,
                    platform,
                    profile: profileDir,
                    environment: hostEnv,
                    id: nativeId,
                    cwd,
                  }),
                catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
              }).pipe(
                Effect.map((runRemove) =>
                  Effect.tryPromise({
                    try: runRemove,
                    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
                  }),
                ),
              );

            const purged = yield* purge.purgeThread({
              threadId: threadId2,
              confirmedTitle: "External Only Purge",
            });
            assert.equal(purged.status, "purged");
            assert.equal(purged.t3Deleted, true);
            assert.equal(yield* fs.readFileString(externalPb2), "external-only-history-2");

            // Symlink/junction guard inside <profile>/antigravity-acp must fail closed via lstat.
            yield* Effect.promise(async () => {
              const symRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3s-agy-sym-"));
              const symProfile = NodePath.join(symRoot, "profile");
              const targetDir = NodePath.join(symRoot, "external-target");
              try {
                await NodeFSP.mkdir(symProfile, { recursive: true });
                await NodeFSP.mkdir(NodePath.join(targetDir, "conversations"), { recursive: true });
                const targetPb = NodePath.join(targetDir, "conversations", `${externalId2}.pb`);
                await NodeFSP.writeFile(targetPb, "must-not-traverse", "utf8");
                await NodeFSP.symlink(
                  targetDir,
                  NodePath.join(symProfile, "antigravity-acp"),
                  platform === "win32" ? "junction" : "dir",
                );
                await expect(
                  prepareAntigravityDeletion({
                    executable: execPath,
                    platform,
                    profile: symProfile,
                    environment: hostEnv,
                    id: externalId2,
                    cwd: symRoot,
                  }),
                ).rejects.toThrow("不是普通目录");
                expect(await NodeFSP.readFile(targetPb, "utf8")).toBe("must-not-traverse");
              } finally {
                await NodeFSP.rm(symRoot, { recursive: true, force: true });
              }
            });
          }),
        { runEffectWorker: true },
      ),
  );

  it.live(
    "recovers 4/4/0 post-rollback empty binding via real ProviderTurnStartService with background wakeup, attachment, and delegate prefix",
    () =>
      makeContinuityHarness(
        "rollback-4-4-0",
        ({ controls, projectId }) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make("thread-rollback-4-4-0");
            const ptId = ProviderThreadId.make("pt-rollback-4-4-0");
            const origNativeId = "44444444-4444-4444-8444-444444440001";
            const emptyNativeId = "44444444-4444-4444-8444-444444440002";

            yield* seedConversationHistory({
              projectId,
              threadId,
              title: "Rollback 4/4/0",
              activeProviderThreadId: ptId,
              activeNativeThreadId: emptyNativeId,
              providerThreads: [
                {
                  id: ptId,
                  driver: AGY_DRIVER,
                  instanceId: AGY_INSTANCE,
                  nativeThreadId: emptyNativeId,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 5,
                },
              ],
              turns: [
                {
                  ordinal: 1,
                  providerThreadId: ptId,
                  nativeThreadId: origNativeId,
                  status: "completed",
                  userText: "sanitize-req-4-r1",
                  assistantText: "sanitize-ans-4-r1",
                },
                {
                  ordinal: 2,
                  providerThreadId: ptId,
                  nativeThreadId: origNativeId,
                  status: "completed",
                  userText: "sanitize-req-4-r2 with attachment",
                  assistantText: "sanitize-ans-4-r2",
                  attachments: [
                    {
                      type: "file",
                      id: "att-4-spec",
                      name: "sanitized-spec-4.txt",
                      mimeType: "text/plain",
                      sizeBytes: 128,
                    },
                  ],
                },
                {
                  ordinal: 3,
                  providerThreadId: ptId,
                  nativeThreadId: origNativeId,
                  status: "completed",
                  createdBy: "agent",
                  creationSource: "server",
                  userText: "Background task finished: bg-task-4-done",
                  assistantText: "sanitize-ans-4-r3",
                },
                {
                  ordinal: 4,
                  providerThreadId: ptId,
                  nativeThreadId: origNativeId,
                  status: "completed",
                  userText:
                    "[T3 Code: the agent in T3 thread thread-parent-4 asked you to do this task] sanitize-delegate-4",
                  assistantText: "sanitize-ans-4-r4",
                },
                {
                  ordinal: 5,
                  providerThreadId: ptId,
                  nativeThreadId: origNativeId,
                  status: "rolled_back",
                  userText: "REVERTED_TURN_5_USER_SENTINEL",
                  assistantText: "REVERTED_TURN_5_ASSISTANT_SENTINEL",
                },
              ],
            });

            // Run 6: triggers real nativeSessionMissesKeptTurns + recoveryHandoff on emptyNativeId.
            yield* sendAndStartTurn({
              threadId,
              messageId: MessageId.make("msg-4-r6"),
              text: "follow-up-4-after-rollback",
              useDaemon: true,
            });

            assert.equal(controls.startTurns.length, 1);
            const firstPrompt = controls.startTurns[0]!;
            assert.equal(firstPrompt.nativeThreadId, emptyNativeId);
            assert.include(firstPrompt.text, "sanitize-req-4-r1");
            assert.include(firstPrompt.text, "sanitize-req-4-r2");
            assert.include(firstPrompt.text, "bg-task-4-done");
            assert.include(firstPrompt.text, "sanitize-delegate-4");
            assert.include(firstPrompt.text, "follow-up-4-after-rollback");
            assert.notInclude(firstPrompt.text, "REVERTED_TURN_5_USER_SENTINEL");
            assert.notInclude(firstPrompt.text, "REVERTED_TURN_5_ASSISTANT_SENTINEL");

            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const afterR6 = yield* orchestrator.getThreadRecords(threadId, [
              "turnItems",
              "contextHandoffs",
            ]);
            assert.equal(
              afterR6.turnItems.filter(
                (item) => item.type === "handoff" && item.title === "Recovered context",
              ).length,
              1,
            );

            // Simulate reopen (detach live session) and send turn 7: must reuse emptyNativeId with no duplicate handoff/history.
            yield* detachActiveSession(threadId);
            yield* sendAndStartTurn({
              threadId,
              messageId: MessageId.make("msg-4-r7"),
              text: "second-turn-after-rollback-4",
              useDaemon: true,
            });
            assert.equal(controls.startTurns.length, 2);
            assert.isAtLeast(
              controls.resumedNativeIds.filter((id) => id === emptyNativeId).length,
              2,
            );
            const secondPrompt = controls.startTurns[1]!;
            assert.equal(secondPrompt.nativeThreadId, emptyNativeId);
            assert.equal(secondPrompt.text, "second-turn-after-rollback-4");
            assert.notInclude(secondPrompt.text, "sanitize-req-4-r1");

            const afterR7 = yield* orchestrator.getThreadRecords(threadId, ["turnItems"]);
            assert.equal(
              afterR7.turnItems.filter(
                (item) => item.type === "handoff" && item.title === "Recovered context",
              ).length,
              1,
            );
          }),
        { runEffectWorker: true },
      ),
  );

  it.live(
    "recovers 11/10/0 post-rollback empty binding via real ProviderTurnStartService including cross-provider handoff, background wakeup, attachment, and delegate prefix",
    () =>
      makeContinuityHarness(
        "rollback-11-10-0",
        ({ controls, projectId }) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make("thread-rollback-11-10-0");
            const codexPtId = ProviderThreadId.make("pt-codex-11-10-0");
            const agyPtId = ProviderThreadId.make("pt-agy-11-10-0");
            const codexNativeId = "55555555-5555-4555-8555-555555550000";
            const origAgyNativeId = "55555555-5555-4555-8555-555555550001";
            const emptyAgyNativeId = "55555555-5555-4555-8555-555555550002";

            const turns: Array<SeedTurnSpec> = [
              {
                ordinal: 1,
                driver: CODEX_DRIVER,
                instanceId: CODEX_INSTANCE,
                providerThreadId: codexPtId,
                model: "codex-test",
                nativeThreadId: codexNativeId,
                status: "completed",
                userText: "cross-provider-origin-11-r1",
                assistantText: "cross-provider-reply-11-r1",
              },
              {
                ordinal: 2,
                providerThreadId: agyPtId,
                nativeThreadId: origAgyNativeId,
                status: "completed",
                userText: "sanitize-req-11-r2-after-switch",
                assistantText: "sanitize-ans-11-r2",
                includeHandoffFrom: {
                  fromProviderThreadId: codexPtId,
                  fromInstanceId: CODEX_INSTANCE,
                  summary: "handoff-from-codex-marker",
                },
              },
            ];
            for (let ord = 3; ord <= 11; ord += 1) {
              if (ord === 5) {
                turns.push({
                  ordinal: ord,
                  providerThreadId: agyPtId,
                  nativeThreadId: origAgyNativeId,
                  status: "completed",
                  userText: "sanitize-req-11-r5 with attachment",
                  assistantText: "sanitize-ans-11-r5",
                  attachments: [
                    {
                      type: "file",
                      id: "att-11-notes",
                      name: "sanitized-notes-11.txt",
                      mimeType: "text/plain",
                      sizeBytes: 256,
                    },
                  ],
                });
              } else if (ord === 7) {
                turns.push({
                  ordinal: ord,
                  providerThreadId: agyPtId,
                  nativeThreadId: origAgyNativeId,
                  status: "completed",
                  createdBy: "agent",
                  creationSource: "server",
                  userText: "Background task finished: bg-task-11-done",
                  assistantText: "sanitize-ans-11-r7",
                });
              } else if (ord === 9) {
                turns.push({
                  ordinal: ord,
                  providerThreadId: agyPtId,
                  nativeThreadId: origAgyNativeId,
                  status: "completed",
                  userText:
                    "[T3 Code: the agent in T3 thread thread-parent-11 asked you to do this task] sanitize-delegate-11",
                  assistantText: "sanitize-ans-11-r9",
                });
              } else {
                turns.push({
                  ordinal: ord,
                  providerThreadId: agyPtId,
                  nativeThreadId: origAgyNativeId,
                  status: "completed",
                  userText: `sanitize-req-11-r${ord}`,
                  assistantText: `sanitize-ans-11-r${ord}`,
                });
              }
            }
            turns.push({
              ordinal: 12,
              providerThreadId: agyPtId,
              nativeThreadId: origAgyNativeId,
              status: "rolled_back",
              userText: "REVERTED_TURN_12_USER_SENTINEL",
              assistantText: "REVERTED_TURN_12_ASSISTANT_SENTINEL",
            });

            yield* seedConversationHistory({
              projectId,
              threadId,
              title: "Rollback 11/10/0",
              activeProviderThreadId: agyPtId,
              activeNativeThreadId: emptyAgyNativeId,
              providerThreads: [
                {
                  id: codexPtId,
                  driver: CODEX_DRIVER,
                  instanceId: CODEX_INSTANCE,
                  nativeThreadId: codexNativeId,
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                },
                {
                  id: agyPtId,
                  driver: AGY_DRIVER,
                  instanceId: AGY_INSTANCE,
                  nativeThreadId: emptyAgyNativeId,
                  firstRunOrdinal: 2,
                  lastRunOrdinal: 12,
                },
              ],
              turns,
            });

            // Run 13: triggers real nativeSessionMissesKeptTurns + recoveryHandoff on emptyAgyNativeId.
            yield* sendAndStartTurn({
              threadId,
              messageId: MessageId.make("msg-11-r13"),
              text: "follow-up-11-after-rollback",
              useDaemon: true,
            });

            assert.equal(controls.startTurns.length, 1);
            const firstPrompt = controls.startTurns[0]!;
            assert.equal(firstPrompt.nativeThreadId, emptyAgyNativeId);
            assert.include(firstPrompt.text, "cross-provider-origin-11-r1");
            assert.include(firstPrompt.text, "sanitize-req-11-r2-after-switch");
            assert.include(firstPrompt.text, "sanitize-req-11-r5");
            assert.include(firstPrompt.text, "bg-task-11-done");
            assert.include(firstPrompt.text, "sanitize-delegate-11");
            assert.include(firstPrompt.text, "sanitize-req-11-r11");
            assert.include(firstPrompt.text, "follow-up-11-after-rollback");
            assert.notInclude(firstPrompt.text, "REVERTED_TURN_12_USER_SENTINEL");
            assert.notInclude(firstPrompt.text, "REVERTED_TURN_12_ASSISTANT_SENTINEL");

            // Simulate reopen (detach live session) and send turn 14: must reuse emptyAgyNativeId with no duplicate handoff/history.
            yield* detachActiveSession(threadId);
            yield* sendAndStartTurn({
              threadId,
              messageId: MessageId.make("msg-11-r14"),
              text: "second-turn-after-rollback-11",
              useDaemon: true,
            });
            assert.equal(controls.startTurns.length, 2);
            assert.isAtLeast(
              controls.resumedNativeIds.filter((id) => id === emptyAgyNativeId).length,
              2,
            );
            const secondPrompt = controls.startTurns[1]!;
            assert.equal(secondPrompt.nativeThreadId, emptyAgyNativeId);
            assert.equal(secondPrompt.text, "second-turn-after-rollback-11");
            assert.notInclude(secondPrompt.text, "cross-provider-origin-11-r1");

            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const afterR14 = yield* orchestrator.getThreadRecords(threadId, ["turnItems"]);
            assert.equal(
              afterR14.turnItems.filter(
                (item) => item.type === "handoff" && item.title === "Recovered context",
              ).length,
              1,
            );
          }),
        { runEffectWorker: true },
      ),
  );
});
