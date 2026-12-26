// oxlint-disable effecttsgo/node-builtin-import -- Verifies SQLite trajectory databases, SHA-256 digests, and isolated temp profiles on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { prepareAntigravityDeletion } from "../provider/acp/AntigravityNativeDeletion.ts";
import { resolveAntigravityStorageLayout } from "../provider/acp/AntigravityProfilePaths.ts";
import {
  detectAntigravityExternalActivity,
  listAntigravityNativeSessions,
  readAntigravitySessionWatermark,
} from "../provider/acp/AntigravitySessionFiles.ts";
import {
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
} from "../provider/antigravityAuthSupport.ts";
import { makeAntigravityUsageProbe } from "../provider/antigravityUsageLimits.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as AntigravityMigration from "./AntigravityMigration.ts";
import * as HistorySync from "./HistorySync.ts";
import * as T3CodeS from "./layer.ts";
import * as PreResumeSync from "./PreResumeSync.ts";
import * as ThreadPurge from "./ThreadPurge.ts";

const AGY_DRIVER = ProviderDriverKind.make("antigravity");
const AGY_INSTANCE = ProviderInstanceId.make("antigravity");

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
    supportsNativeResume: true,
    supportsActiveSteering: false,
    activeSteeringDuringCompaction: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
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

function encodeVarint(value: number): Uint8Array {
  const bytes: Array<number> = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Uint8Array.from(bytes);
}

function encodeLengthDelimitedField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.byteLength);
  const out = new Uint8Array(tag.byteLength + len.byteLength + payload.byteLength);
  out.set(tag, 0);
  out.set(len, tag.byteLength);
  out.set(payload, tag.byteLength + len.byteLength);
  return out;
}

function encodeStringField(fieldNumber: number, text: string): Uint8Array {
  return encodeLengthDelimitedField(fieldNumber, new TextEncoder().encode(text));
}

function concatBytes(...chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function encodeTrajectoryMetadataBlob(input: {
  readonly sessionId: string;
  readonly workspaceUri: string;
}): Uint8Array {
  const workspaceEntry = encodeStringField(1, input.workspaceUri);
  return concatBytes(
    encodeLengthDelimitedField(1, workspaceEntry),
    encodeStringField(6, input.sessionId),
    encodeStringField(7, input.workspaceUri),
  );
}

async function createMockAgyConversationDb(input: {
  readonly storeDir: string;
  readonly sessionId: string;
  readonly workspacePath: string;
  readonly title?: string | undefined;
  readonly steps: ReadonlyArray<{
    readonly idx: number;
    readonly type: number;
    readonly status: number;
    readonly text: string;
  }>;
}): Promise<string> {
  const conversationsDir = NodePath.join(input.storeDir, "conversations");
  await NodeFSP.mkdir(conversationsDir, { recursive: true });
  const dbPath = NodePath.join(conversationsDir, `${input.sessionId}.db`);
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (data BLOB);
      CREATE TABLE IF NOT EXISTS steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER NOT NULL,
        status INTEGER NOT NULL,
        step_payload BLOB
      );
    `);
    const workspaceUri = `file:///${input.workspacePath.replace(/\\/g, "/").replace(/^\/+/, "")}`;
    db.prepare("DELETE FROM trajectory_metadata_blob").run();
    db.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(
      encodeTrajectoryMetadataBlob({ sessionId: input.sessionId, workspaceUri }),
    );
    db.prepare("DELETE FROM steps").run();
    const insertStep = db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
    );
    for (const step of input.steps) {
      insertStep.run(step.idx, step.type, step.status, encodeStringField(1, step.text));
    }
  } finally {
    db.close();
  }
  if (input.title !== undefined) {
    const annotationsDir = NodePath.join(input.storeDir, "annotations");
    await NodeFSP.mkdir(annotationsDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(annotationsDir, `${input.sessionId}.pbtxt`),
      `title: ${JSON.stringify(input.title)}\n`,
      "utf8",
    );
  }
  return dbPath;
}

describe("Antigravity shared storage, profile protection, discovery, and quota probe", () => {
  it.effect(
    "preserves official ~/.gemini/antigravity-cli/settings.json byte-for-byte in shared oauth-personal mode and merges non-destructively otherwise",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3s-agy-profile-" });
        const userHome = path.join(root, "home");
        const stateDir = path.join(root, "t3-state");
        const officialCliDir = path.join(userHome, ".gemini", "antigravity-cli");
        yield* fs.makeDirectory(officialCliDir, { recursive: true });

        const officialSettingsPath = path.join(officialCliDir, "settings.json");
        const officialSettingsContent =
          '{\n  "agentMode": "orchestrator",\n  "orchestrator": {\n    "planner": "gemini-4-carbon-high",\n    "executor": "gemini-4-helium-xhigh"\n  },\n  "sharedServer": {\n    "enabled": true\n  },\n  "hooks": {\n    "preToolUse": ["echo ok"]\n  },\n  "mcpServers": {\n    "customServer": {\n      "command": "node"\n    }\n  }\n}\n';
        yield* fs.writeFileString(officialSettingsPath, officialSettingsContent);

        const dirs = yield* resolveAntigravityInstanceDirectories(stateDir, AGY_INSTANCE);
        const layout = resolveAntigravityStorageLayout({
          t3ProfileDirectory: dirs.profile,
          userHome,
          storageMode: "shared",
        });
        assert.strictEqual(layout.appDataDirectory, officialCliDir);
        assert.strictEqual(layout.managesProfileConfig, false);

        yield* prepareAntigravityProfile({
          profileDirectory: dirs.profile,
          layout,
          userHome,
          auth: {
            authMethod: "oauth-personal",
            apiKey: "",
            gcpProject: "",
            gcpLocation: "",
          },
        });

        // Byte-for-byte identical in default oauth-personal mode AND env-var-only API key mode!
        const afterDefault = yield* fs.readFileString(officialSettingsPath);
        assert.strictEqual(afterDefault, officialSettingsContent);

        yield* prepareAntigravityProfile({
          profileDirectory: dirs.profile,
          layout,
          userHome,
          auth: {
            authMethod: "gemini-api-key",
            apiKey: "test-env-key",
            gcpProject: "",
            gcpLocation: "",
          },
        });
        const afterApiKey = yield* fs.readFileString(officialSettingsPath);
        assert.strictEqual(afterApiKey, officialSettingsContent);

        // Non-destructive merge when non-default authMethod/gcpProject is configured
        yield* prepareAntigravityProfile({
          profileDirectory: dirs.profile,
          layout,
          userHome,
          auth: {
            authMethod: "oauth-business",
            apiKey: "",
            gcpProject: "my-corp-gcp",
            gcpLocation: "us-central1",
          },
        });
        const afterBusinessRaw = yield* fs.readFileString(officialSettingsPath);
        expect(afterBusinessRaw).toContain('"agentMode":"orchestrator"');
        expect(afterBusinessRaw).toContain('"planner":"gemini-4-carbon-high"');
        expect(afterBusinessRaw).toContain('"preToolUse":["echo ok"]');
        expect(afterBusinessRaw).toContain('"customServer":{"command":"node"}');
        expect(afterBusinessRaw).toContain('"type":"oauth-business"');
        expect(afterBusinessRaw).toContain('"project":"my-corp-gcp"');
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
  );

  it.effect(
    "discovers top-level official CLI conversations for the project workspace, excludes child subagents, and detects active CLI locks",
    () =>
      Effect.gen(function* () {
        const hostPlatform = yield* HostProcess.Platform;
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3s-agy-scan-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true })),
        );
        const storeDir = NodePath.join(tempRoot, "antigravity-cli");
        const workspaceA = NodePath.join(tempRoot, "project-a");
        const workspaceB = NodePath.join(tempRoot, "project-b");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(workspaceA, { recursive: true });
          await NodeFSP.mkdir(workspaceB, { recursive: true });
        });

        const parentId = "11111111-1111-4111-8111-111111111111";
        const childSubagentId = "22222222-2222-4222-8222-222222222222";
        const otherProjectId = "33333333-3333-4333-8333-333333333333";

        yield* Effect.promise(async () => {
          await createMockAgyConversationDb({
            storeDir,
            sessionId: parentId,
            workspacePath: workspaceA,
            title: "Top-level Official CLI Session",
            steps: [
              { idx: 0, type: 14, status: 4, text: "implement feature" },
              { idx: 1, type: 15, status: 4, text: "done" },
            ],
          });
          await createMockAgyConversationDb({
            storeDir,
            sessionId: childSubagentId,
            workspacePath: workspaceA,
            title: "Subagent Worker",
            steps: [{ idx: 0, type: 14, status: 4, text: "subtask" }],
          });
          await createMockAgyConversationDb({
            storeDir,
            sessionId: otherProjectId,
            workspacePath: workspaceB,
            title: "Other Workspace Session",
            steps: [{ idx: 0, type: 14, status: 4, text: "other" }],
          });

          const parentLogsDir = NodePath.join(
            storeDir,
            "brain",
            parentId,
            ".system_generated",
            "logs",
          );
          await NodeFSP.mkdir(parentLogsDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(parentLogsDir, "transcript.jsonl"),
            `{"tool":"invoke_subagent","conversationId":"${childSubagentId}"}\n`,
            "utf8",
          );
        });

        const listed = yield* Effect.promise(() =>
          listAntigravityNativeSessions({
            profileDirectory: tempRoot,
            appDataDirectory: storeDir,
            cwd: workspaceA,
          }),
        );
        expect(listed.map((s) => s.sessionId)).toEqual([parentId]);
        expect(listed[0]?.title).toBe("Top-level Official CLI Session");

        const idleActivity = yield* Effect.promise(() =>
          detectAntigravityExternalActivity({
            profileDirectory: tempRoot,
            appDataDirectory: storeDir,
            sessionId: parentId,
          }),
        );
        expect(idleActivity.active).toBe(false);

        // Simulate official CLI actively running step idx 2 (`status = 2`, non-terminal!)
        yield* Effect.promise(() =>
          createMockAgyConversationDb({
            storeDir,
            sessionId: parentId,
            workspacePath: workspaceA,
            title: "Top-level Official CLI Session",
            steps: [
              { idx: 0, type: 14, status: 4, text: "implement feature" },
              { idx: 1, type: 15, status: 4, text: "done" },
              { idx: 2, type: 15, status: 2, text: "streaming in CLI..." },
            ],
          }),
        );
        const busyActivity = yield* Effect.promise(() =>
          detectAntigravityExternalActivity({
            profileDirectory: tempRoot,
            appDataDirectory: storeDir,
            sessionId: parentId,
          }),
        );
        expect(busyActivity.active).toBe(true);

        // Deletion must also refuse while official CLI has an active step!
        yield* Effect.promise(() =>
          expect(
            prepareAntigravityDeletion({
              executable: process.execPath,
              platform: hostPlatform,
              profile: tempRoot,
              appDataDirectory: storeDir,
              allowSymlinkStoreRoot: true,
              environment: {},
              id: parentId,
              cwd: workspaceA,
            }),
          ).rejects.toThrow(/active|正在官方 AGY CLI 中运行/i),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
  );

  it.effect(
    "reads unified official CLI OAuth credentials, refreshes quota on external CLI account switch, and supports macOS Keychain fallback in shared mode",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3s-agy-quota-" });
        const userHome = path.join(root, "home");
        const appDataDir = path.join(userHome, ".gemini", "antigravity-cli");
        yield* fs.makeDirectory(appDataDir, { recursive: true });

        const writeUnifiedAccount = (refreshToken: string, email: string, remaining: number) =>
          Effect.gen(function* () {
            const unifiedPath = path.join(appDataDir, "antigravity-oauth-token-unified");
            yield* fs.writeFileString(
              unifiedPath,
              `{"refresh_token":"${refreshToken}","auth_email":"${email}","remaining":${remaining}}`,
            );
            yield* fs.writeFileString(`${unifiedPath}-session`, "1");
          });

        const seenEnvs: Array<Record<string, string | undefined>> = [];
        const mockSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const std = command._tag === "StandardCommand" ? command : undefined;
            const args = std?.args ?? [];
            const env = (std?.options?.env ?? {}) as Record<string, string | undefined>;
            seenEnvs.push(env);
            const logIdx = args.indexOf("--log-file");
            const logFile = logIdx >= 0 ? args[logIdx + 1] : undefined;
            let email = "keychain@example.com";
            let remaining = 0.6;
            if (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1") {
              const home = env.GEMINI_CLI_HOME ?? env.USERPROFILE ?? env.HOME ?? "";
              const tokenPath = path.join(
                home,
                ".gemini",
                "antigravity-cli",
                "antigravity-oauth-token-unified",
              );
              const raw = yield* fs.readFileString(tokenPath);
              const parsed = JSON.parse(raw) as { auth_email: string; remaining: number };
              email = parsed.auth_email;
              remaining = parsed.remaining;
            }
            if (typeof logFile === "string") {
              yield* fs.writeFileString(
                logFile,
                `I1226 12:00:00.000 1 server_oauth.go:314] applyAuthResult: email=${email}, authMethod=consumer\n`,
              );
            }
            const json = JSON.stringify({
              conversation_id: "",
              status: "SUCCESS",
              response: "",
              command: {
                name: "usage",
                data: {
                  groups: [
                    {
                      name: "Gemini Models",
                      buckets: [
                        {
                          id: "gemini-5h",
                          name: "Five Hour Limit Remaining",
                          window: "5h",
                          remaining_fraction: remaining,
                          reset_time: "2030-01-01T03:00:00Z",
                        },
                      ],
                    },
                  ],
                },
              },
            });
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(42_000),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.never,
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(new TextEncoder().encode(json)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }).pipe(Effect.orDie),
        );

        yield* writeUnifiedAccount("rt-1", "first@example.com", 0.9);
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory: path.join(root, "t3-profile"),
          appDataDirectory: appDataDir,
          managesProfileConfig: false,
          userHome,
          authMethod: "oauth-personal",
          environment: { GEMINI_CLI_HOME: "/stale-outer-env" },
          executable: Effect.succeed({ executablePath: "/usr/bin/agy", version: "1.6.4" }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner));

        const first = yield* usage.probe;
        expect(yield* usage.accountEmail).toBe("first@example.com");
        expect(first.windows[0]?.usedPercent).toBeCloseTo(10, 5);
        // Verified GEMINI_CLI_HOME was overridden to the isolated usageHome, not /stale-outer-env!
        expect(seenEnvs[0]?.GEMINI_CLI_HOME).not.toBe("/stale-outer-env");

        // External official `agy` CLI switches Google account -> unified token changes on disk!
        yield* writeUnifiedAccount("rt-2", "second@example.com", 0.25);
        expect(yield* usage.accountEmail).toBeUndefined();
        const second = yield* usage.probe;
        expect(yield* usage.accountEmail).toBe("second@example.com");
        expect(second.windows[0]?.usedPercent).toBeCloseTo(75, 5);

        // macOS shared mode without a file token falls back to the host Keychain (no forced file token storage)
        const macAppDataDir = path.join(root, "mac-home", ".gemini", "antigravity-cli");
        yield* fs.makeDirectory(macAppDataDir, { recursive: true });
        const macUsage = yield* makeAntigravityUsageProbe({
          profileDirectory: path.join(root, "t3-mac-profile"),
          appDataDirectory: macAppDataDir,
          managesProfileConfig: false,
          userHome: path.join(root, "mac-home"),
          authMethod: "oauth-personal",
          environment: {},
          executable: Effect.succeed({ executablePath: "/usr/local/bin/agy", version: "1.6.4" }),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const macResult = yield* macUsage.probe;
        expect(macResult.windows[0]?.usedPercent).toBeCloseTo(40, 5);
        expect(yield* macUsage.accountEmail).toBe("keychain@example.com");
        expect(seenEnvs.at(-1)?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();

        // Windows shared mode without a disk token ALSO reuses official Windows Credential Manager login!
        const winSharedDir = path.join(root, "win-home", ".gemini", "antigravity-cli");
        yield* fs.makeDirectory(winSharedDir, { recursive: true });
        const winUsage = yield* makeAntigravityUsageProbe({
          profileDirectory: path.join(root, "t3-win-profile"),
          appDataDirectory: winSharedDir,
          managesProfileConfig: false,
          storageMode: "shared",
          userHome: path.join(root, "win-home"),
          authMethod: "oauth-personal",
          environment: {},
          executable: Effect.succeed({ executablePath: "C:\\agy\\agy.exe", version: "1.6.4" }),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner),
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        const winResult = yield* winUsage.probe;
        expect(winResult.windows[0]?.usedPercent).toBeCloseTo(40, 5);
        expect(yield* winUsage.accountEmail).toBe("keychain@example.com");
        expect(seenEnvs.at(-1)?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();

        // macOS custom mode without a file token must NOT fall back to the host Keychain!
        const customMacDir = path.join(root, "custom-mac-dir", "antigravity-cli");
        yield* fs.makeDirectory(customMacDir, { recursive: true });
        const customMacUsage = yield* makeAntigravityUsageProbe({
          profileDirectory: path.join(root, "t3-custom-mac-profile"),
          appDataDirectory: customMacDir,
          managesProfileConfig: false,
          storageMode: "custom",
          userHome: path.join(root, "mac-home"),
          authMethod: "oauth-personal",
          environment: {},
          executable: Effect.succeed({ executablePath: "/usr/local/bin/agy", version: "1.6.4" }),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const customMacResult = yield* customMacUsage.probe;
        expect(customMacResult.windows).toEqual([]);
        expect(yield* customMacUsage.accountEmail).toBeUndefined();
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
  );
});

describe("End-to-end Antigravity HistorySync, PreResumeSync, Purge inspection, and Storage Migration", () => {
  it.effect(
    "syncs head/middle/tail turns into SQLite ProjectionStore, is 3x-idempotent, handles PreResumeSync, and migrates/rolls back isolated -> shared storage safely",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3s-agy-e2e-" });
        const workspaceDir = path.join(root, "workspace");
        const userHome = path.join(root, "user-home");
        yield* fs.makeDirectory(workspaceDir, { recursive: true });
        yield* fs.makeDirectory(userHome, { recursive: true });

        const nativeSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        const controls: {
          loadedTimeline: Array<unknown>;
          openedSnapshotModels: Array<string>;
        } = {
          loadedTimeline: [],
          openedSnapshotModels: [],
        };

        const layerConfig = ServerConfig.layerTest(workspaceDir, { prefix: "t3s-agy-cfg-" });
        const layerSettings = ServerSettings.layerTest({
          providerInstances: {
            [AGY_INSTANCE]: {
              driver: AGY_DRIVER,
              enabled: true,
              config: { storageMode: "shared" },
            },
          },
        });
        const hostPlatform = yield* HostProcess.Platform;
        const layerHome = Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, userHome),
          Layer.succeed(HostProcess.Platform, hostPlatform),
          Layer.succeed(HostProcess.Environment, {}),
        );

        const layerAdapters = Layer.effect(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          Effect.gen(function* () {
            const agyLazy = yield* makeLazyProviderAdapter({
              instanceId: AGY_INSTANCE,
              driver: AGY_DRIVER,
              getCapabilities: () => Effect.succeed(TEST_CAPABILITIES),
              planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
              loadModule: () => Promise.resolve(),
              create: () =>
                Effect.succeed(
                  ProviderAdapter.ProviderAdapter.of({
                    instanceId: AGY_INSTANCE,
                    driver: AGY_DRIVER,
                    getCapabilities: () => Effect.succeed(TEST_CAPABILITIES),
                    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
                    openSession: (openInput) =>
                      openInput.modelSelection.model !== ANTIGRAVITY_DEFAULT_MODEL
                        ? Effect.fail(
                            new ProviderAdapter.ProviderAdapterOpenSessionError({
                              driver: AGY_DRIVER,
                              providerSessionId: openInput.providerSessionId,
                              cause: new Error(
                                `Snapshot open must use ${ANTIGRAVITY_DEFAULT_MODEL}, got ${openInput.modelSelection.model}`,
                              ),
                            }),
                          )
                        : Effect.sync(() => {
                            controls.openedSnapshotModels.push(openInput.modelSelection.model);
                            return {
                              instanceId: AGY_INSTANCE,
                              driver: AGY_DRIVER,
                              providerSessionId: openInput.providerSessionId,
                              providerSession: {
                                id: openInput.providerSessionId,
                                instanceId: AGY_INSTANCE,
                                driver: AGY_DRIVER,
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
                                Effect.sync(() => ({
                                  providerThread,
                                  messages: [],
                                  runtimeRequests: [],
                                  providerPayload: {
                                    sessionId: providerThread.nativeThreadRef?.nativeId ?? "",
                                    loadedTimeline: controls.loadedTimeline,
                                  },
                                })),
                            } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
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
                        displayName: "Antigravity",
                        enabled: true,
                        continuationIdentity: { continuationKey: "agy:test" },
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

            const modelManifest = ModelManifest.ModelManifest.of({
              current: Effect.succeed({ providers: {} } as never),
              refresh: Effect.succeed({ providers: {} } as never),
              forceRefresh: Effect.succeed({ providers: {} } as never),
              refreshOnDemand: Effect.succeed({ providers: {} } as never),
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
        const layerPlatform = Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer),
          layerHome,
        );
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
        const baseLayer = layerWithRegistry({ name: "agy-e2e" }, layerAdapters, {
          databaseLayer: layerDb,
        });
        const layerProject = RuntimeLayer.layerProjectService.pipe(
          Layer.provideMerge(ProjectEnrichmentService.layer),
          Layer.provideMerge(layerWorkspacePaths),
          Layer.provideMerge(layerProjectMetadata),
          Layer.provideMerge(layerSettings),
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

        yield* Effect.gen(function* () {
          const serverConfig = yield* ServerConfig.ServerConfig;
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const projectService = yield* ProjectService.ProjectService;
          const eventSink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const historySync = yield* HistorySync.T3CodeSHistorySync;
          const preResumeRegistry = yield* PreResumeSync.T3CodeSPreResumeSyncRegistry;
          const threadPurge = yield* ThreadPurge.T3CodeSThreadPurge;
          const migrationService = yield* AntigravityMigration.T3CodeSAntigravityMigration;

          const project = yield* projectService.create({
            commandId: CommandId.make("cmd-proj-agy"),
            projectId: ProjectId.make("proj-agy"),
            workspaceRoot: workspaceDir,
            title: "AGY Continuity Project",
          });

          const sharedStoreDir = path.join(userHome, ".gemini", "antigravity-cli");
          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: sharedStoreDir,
              sessionId: nativeSessionId,
              workspacePath: workspaceDir,
              title: "Shared Continuity Thread",
              steps: [
                { idx: 0, type: 14, status: 4, text: "Head CLI turn" },
                { idx: 1, type: 15, status: 4, text: "Head CLI answer" },
                { idx: 2, type: 14, status: 4, text: "T3 existing turn" },
                { idx: 3, type: 15, status: 4, text: "T3 existing answer" },
                { idx: 4, type: 14, status: 4, text: "Middle CLI turn" },
                { idx: 5, type: 15, status: 4, text: "Middle CLI answer" },
                { idx: 6, type: 14, status: 4, text: "T3 second existing turn" },
                { idx: 7, type: 15, status: 4, text: "T3 second existing answer" },
                { idx: 8, type: 14, status: 4, text: "Tail CLI turn" },
                { idx: 9, type: 15, status: 4, text: "Tail CLI answer" },
              ],
            }),
          );

          const watermark = yield* Effect.promise(() =>
            readAntigravitySessionWatermark({
              profileDirectory: userHome,
              appDataDirectory: sharedStoreDir,
              sessionId: nativeSessionId,
            }),
          );
          expect(watermark.userStepIndices).toEqual([0, 2, 4, 6, 8]);

          // Seed a T3 thread via `orchestrator.dispatch` that currently only knows turns 2 and 4 (ordinals 1 and 2)
          const threadId = ThreadId.make("thread-agy-continuity");
          const providerThreadId = ProviderThreadId.make("pt-agy-continuity");
          const modelSelection = { instanceId: AGY_INSTANCE, model: "gemini-4-carbon" };
          const t0 = DateTime.makeUnsafe(1_796_000_000_000);
          const t1Start = DateTime.makeUnsafe(1_796_000_100_000);
          const t1End = DateTime.makeUnsafe(1_796_000_105_000);
          const t2Start = DateTime.makeUnsafe(1_796_000_200_000);
          const t2End = DateTime.makeUnsafe(1_796_000_205_000);

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create-agy-thread"),
            threadId,
            projectId: project.id,
            title: "Shared Continuity Thread",
            createdBy: "user",
            creationSource: "web",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });

          const run1Id = RunId.make("run-t3-1");
          const node1Id = NodeId.make("node-t3-1");
          const pturn1Id = ProviderTurnId.make("pturn-t3-1");
          const msgU1 = MessageId.make("msg-u-1");
          const msgA1 = MessageId.make("msg-a-1");

          const run2Id = RunId.make("run-t3-2");
          const node2Id = NodeId.make("node-t3-2");
          const pturn2Id = ProviderTurnId.make("pturn-t3-2");
          const msgU2 = MessageId.make("msg-u-2");
          const msgA2 = MessageId.make("msg-a-2");

          const providerThread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            appThreadId: threadId,
            providerInstanceId: AGY_INSTANCE,
            providerSessionId: null,
            ownerNodeId: null,
            driver: AGY_DRIVER,
            nativeThreadRef: {
              driver: AGY_DRIVER,
              nativeId: nativeSessionId,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            firstRunOrdinal: 1,
            lastRunOrdinal: 2,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            status: "idle",
            createdAt: t0,
            updatedAt: t2End,
          };

          const createdThread = (yield* orchestrator.getThreadRecords(threadId, [])).thread;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("ev-pt-create"),
                type: "provider-thread.updated",
                threadId,
                providerInstanceId: AGY_INSTANCE,
                driver: AGY_DRIVER,
                occurredAt: t0,
                payload: providerThread,
              },
              {
                id: EventId.make("ev-th-bind"),
                type: "thread.metadata-updated",
                threadId,
                providerInstanceId: AGY_INSTANCE,
                driver: AGY_DRIVER,
                occurredAt: t0,
                payload: {
                  ...createdThread,
                  activeProviderThreadId: providerThreadId,
                  updatedAt: t2End,
                },
              },
              {
                id: EventId.make("ev-r1"),
                type: "run.created",
                threadId,
                runId: run1Id,
                providerInstanceId: AGY_INSTANCE,
                driver: AGY_DRIVER,
                occurredAt: t1Start,
                payload: {
                  id: run1Id,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: AGY_INSTANCE,
                  modelSelection,
                  providerThreadId,
                  userMessageId: msgU1,
                  rootNodeId: node1Id,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: t1Start,
                  startedAt: t1Start,
                  completedAt: t1End,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("ev-n1"),
                type: "node.updated",
                threadId,
                runId: run1Id,
                nodeId: node1Id,
                occurredAt: t1End,
                payload: {
                  id: node1Id,
                  threadId,
                  runId: run1Id,
                  parentNodeId: null,
                  rootNodeId: node1Id,
                  kind: "root_turn",
                  status: "completed",
                  countsForRun: true,
                  providerThreadId,
                  providerTurnId: pturn1Id,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: t1Start,
                  completedAt: t1End,
                },
              },
              {
                id: EventId.make("ev-pt1"),
                type: "provider-turn.updated",
                threadId,
                runId: run1Id,
                occurredAt: t1End,
                payload: {
                  id: pturn1Id,
                  providerThreadId,
                  nodeId: node1Id,
                  runAttemptId: null,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "completed",
                  startedAt: t1Start,
                  completedAt: t1End,
                },
              },
              {
                id: EventId.make("ev-mu1"),
                type: "message.updated",
                threadId,
                runId: run1Id,
                occurredAt: t1Start,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: msgU1,
                  threadId,
                  runId: run1Id,
                  nodeId: node1Id,
                  role: "user",
                  text: "T3 existing turn",
                  attachments: [],
                  streaming: false,
                  createdAt: t1Start,
                  updatedAt: t1Start,
                },
              },
              {
                id: EventId.make("ev-ma1"),
                type: "message.updated",
                threadId,
                runId: run1Id,
                occurredAt: t1End,
                payload: {
                  createdBy: "agent",
                  creationSource: "provider",
                  id: msgA1,
                  threadId,
                  runId: run1Id,
                  nodeId: node1Id,
                  role: "assistant",
                  text: "T3 existing answer",
                  attachments: [],
                  streaming: false,
                  createdAt: t1End,
                  updatedAt: t1End,
                },
              },
              {
                id: EventId.make("ev-r2"),
                type: "run.created",
                threadId,
                runId: run2Id,
                providerInstanceId: AGY_INSTANCE,
                driver: AGY_DRIVER,
                occurredAt: t2Start,
                payload: {
                  id: run2Id,
                  threadId,
                  ordinal: 2,
                  providerInstanceId: AGY_INSTANCE,
                  modelSelection,
                  providerThreadId,
                  userMessageId: msgU2,
                  rootNodeId: node2Id,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: t2Start,
                  startedAt: t2Start,
                  completedAt: t2End,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("ev-n2"),
                type: "node.updated",
                threadId,
                runId: run2Id,
                nodeId: node2Id,
                occurredAt: t2End,
                payload: {
                  id: node2Id,
                  threadId,
                  runId: run2Id,
                  parentNodeId: null,
                  rootNodeId: node2Id,
                  kind: "root_turn",
                  status: "completed",
                  countsForRun: true,
                  providerThreadId,
                  providerTurnId: pturn2Id,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: t2Start,
                  completedAt: t2End,
                },
              },
              {
                id: EventId.make("ev-pt2"),
                type: "provider-turn.updated",
                threadId,
                runId: run2Id,
                occurredAt: t2End,
                payload: {
                  id: pturn2Id,
                  providerThreadId,
                  nodeId: node2Id,
                  runAttemptId: null,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "completed",
                  startedAt: t2Start,
                  completedAt: t2End,
                },
              },
              {
                id: EventId.make("ev-mu2"),
                type: "message.updated",
                threadId,
                runId: run2Id,
                occurredAt: t2Start,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: msgU2,
                  threadId,
                  runId: run2Id,
                  nodeId: node2Id,
                  role: "user",
                  text: "T3 second existing turn",
                  attachments: [],
                  streaming: false,
                  createdAt: t2Start,
                  updatedAt: t2Start,
                },
              },
              {
                id: EventId.make("ev-ma2"),
                type: "message.updated",
                threadId,
                runId: run2Id,
                occurredAt: t2End,
                payload: {
                  createdBy: "agent",
                  creationSource: "provider",
                  id: msgA2,
                  threadId,
                  runId: run2Id,
                  nodeId: node2Id,
                  role: "assistant",
                  text: "T3 second existing answer",
                  attachments: [],
                  streaming: false,
                  createdAt: t2End,
                  updatedAt: t2End,
                },
              },
            ],
          });

          controls.loadedTimeline = [
            {
              kind: "message",
              id: "u0",
              role: "user",
              text: "Head CLI turn",
              cleanUserText: "Head CLI turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a0",
              role: "assistant",
              text: "Head CLI answer",
              cleanUserText: "Head CLI answer",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "u1",
              role: "user",
              text: "T3 existing turn",
              cleanUserText: "T3 existing turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a1",
              role: "assistant",
              text: "T3 existing answer",
              cleanUserText: "T3 existing answer",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "u2",
              role: "user",
              text: "Middle CLI turn",
              cleanUserText: "Middle CLI turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a2",
              role: "assistant",
              text: "Middle CLI answer",
              cleanUserText: "Middle CLI answer",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "u3",
              role: "user",
              text: "T3 second existing turn",
              cleanUserText: "T3 second existing turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a3",
              role: "assistant",
              text: "T3 second existing answer",
              cleanUserText: "T3 second existing answer",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "u4",
              role: "user",
              text: "Tail CLI turn",
              cleanUserText: "Tail CLI turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a4",
              role: "assistant",
              text: "Tail CLI answer",
              cleanUserText: "Tail CLI answer",
              attachmentLabels: [],
            },
          ];

          // 1st manual refresh: imports all 3 missing turns (head, middle, tail) cleanly into SQLite ProjectionStore!
          const firstSync = yield* historySync.syncThread({ threadId });
          expect(firstSync).toEqual({
            threadId,
            status: "synced",
            importedTurns: 3,
          });

          // 2nd and 3rd consecutive manual refreshes: 0 duplicate turns added!
          const secondSync = yield* historySync.syncThread({ threadId });
          expect(secondSync).toEqual({ threadId, status: "up_to_date", importedTurns: 0 });
          const thirdSync = yield* historySync.syncThread({ threadId });
          expect(thirdSync).toEqual({ threadId, status: "up_to_date", importedTurns: 0 });

          // Verify ProjectionStore now holds 5 ordered runs (`1..5`) with original T3 run IDs preserved!
          const afterRecords = yield* orchestrator.getThreadRecords(threadId, [
            "runs",
            "messages",
            "providerTurns",
          ]);
          const orderedRuns = [...afterRecords.runs].sort((a, b) => a.ordinal - b.ordinal);
          expect(orderedRuns.map((r) => r.ordinal)).toEqual([1, 2, 3, 4, 5]);
          expect(orderedRuns[1]?.id).toBe(run1Id);
          expect(orderedRuns[3]?.id).toBe(run2Id);

          // Inspect purge bindings: reports shared storageMode & storePath!
          const purgeInspection = yield* threadPurge.inspectThreadPurge({ threadId });
          expect(purgeInspection.bindings).toEqual([
            {
              providerInstanceId: AGY_INSTANCE,
              driver: AGY_DRIVER,
              nativeThreadId: nativeSessionId,
              storageMode: "shared",
              storePath: sharedStoreDir,
            },
          ]);

          // PreResumeSync blocks when official CLI is actively running a new step!
          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: sharedStoreDir,
              sessionId: nativeSessionId,
              workspacePath: workspaceDir,
              steps: [
                { idx: 0, type: 14, status: 4, text: "Head CLI turn" },
                { idx: 1, type: 15, status: 4, text: "Head CLI answer" },
                { idx: 2, type: 14, status: 4, text: "T3 existing turn" },
                { idx: 3, type: 15, status: 4, text: "T3 existing answer" },
                { idx: 4, type: 14, status: 4, text: "Middle CLI turn" },
                { idx: 5, type: 15, status: 4, text: "Middle CLI answer" },
                { idx: 6, type: 14, status: 4, text: "T3 second existing turn" },
                { idx: 7, type: 15, status: 4, text: "T3 second existing answer" },
                { idx: 8, type: 14, status: 4, text: "Tail CLI turn" },
                { idx: 9, type: 15, status: 4, text: "Tail CLI answer" },
                { idx: 10, type: 15, status: 2, text: "CLI active right now" },
              ],
            }),
          );
          const blockedPreResume = yield* preResumeRegistry.run({
            threadId,
            allowActiveRunId: RunId.make("run-pending"),
            ceiling: yield* DateTime.now,
          });
          expect(blockedPreResume.blocked).toBe(true);

          // Regression (Cross-Review #1 & #2): simulate a `writeBeforeStart` blocked `failed` run (ordinal 6,
          // `startedAt: null`, no `providerTurn`, never sent to `agy`) AND a `rolled_back` run (ordinal 7) in SQLite.
          // Once official CLI finishes turn 6, T3 must NOT falsely mark the thread `diverged` and must skip
          // occupied ordinals 6 & 7 without `SQLITE_CONSTRAINT_UNIQUE`!
          const blockedRunTime = DateTime.makeUnsafe(DateTime.toEpochMillis(t2End) + 50_000);
          const blockedFailedRunId = RunId.make("run-blocked-before-start");
          const rolledBackRunId = RunId.make("run-rolled-back-slot");
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("ev-blocked-msg"),
                type: "message.updated",
                threadId,
                runId: blockedFailedRunId,
                occurredAt: blockedRunTime,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: MessageId.make("msg-blocked-unsent"),
                  threadId,
                  runId: blockedFailedRunId,
                  nodeId: null,
                  role: "user",
                  text: "Unsent T3 prompt while CLI was busy",
                  attachments: [],
                  streaming: false,
                  createdAt: blockedRunTime,
                  updatedAt: blockedRunTime,
                },
              },
              {
                id: EventId.make("ev-blocked-run"),
                type: "run.created",
                threadId,
                runId: blockedFailedRunId,
                providerInstanceId: AGY_INSTANCE,
                driver: AGY_DRIVER,
                occurredAt: blockedRunTime,
                payload: {
                  id: blockedFailedRunId,
                  threadId,
                  ordinal: 6,
                  providerInstanceId: AGY_INSTANCE,
                  modelSelection,
                  providerThreadId,
                  userMessageId: MessageId.make("msg-blocked-unsent"),
                  rootNodeId: NodeId.make("node-blocked-unsent"),
                  activeAttemptId: null,
                  status: "failed",
                  requestedAt: blockedRunTime,
                  startedAt: null,
                  completedAt: blockedRunTime,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("ev-rolled-back-msg"),
                type: "message.updated",
                threadId,
                runId: rolledBackRunId,
                occurredAt: blockedRunTime,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: MessageId.make("msg-rolled-back"),
                  threadId,
                  runId: rolledBackRunId,
                  nodeId: null,
                  role: "user",
                  text: "Rolled back prompt",
                  attachments: [],
                  streaming: false,
                  createdAt: blockedRunTime,
                  updatedAt: blockedRunTime,
                },
              },
              {
                id: EventId.make("ev-rolled-back-run"),
                type: "run.created",
                threadId,
                runId: rolledBackRunId,
                providerInstanceId: AGY_INSTANCE,
                driver: AGY_DRIVER,
                occurredAt: blockedRunTime,
                payload: {
                  id: rolledBackRunId,
                  threadId,
                  ordinal: 7,
                  providerInstanceId: AGY_INSTANCE,
                  modelSelection,
                  providerThreadId,
                  userMessageId: MessageId.make("msg-rolled-back"),
                  rootNodeId: NodeId.make("node-rolled-back"),
                  activeAttemptId: null,
                  status: "rolled_back",
                  requestedAt: blockedRunTime,
                  startedAt: blockedRunTime,
                  completedAt: blockedRunTime,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });

          // Official CLI finishes its new turn and becomes idle
          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: sharedStoreDir,
              sessionId: nativeSessionId,
              workspacePath: workspaceDir,
              steps: [
                { idx: 0, type: 14, status: 3, text: "Head CLI turn" },
                { idx: 1, type: 15, status: 3, text: "Head CLI answer" },
                { idx: 2, type: 14, status: 3, text: "T3 existing turn" },
                { idx: 3, type: 15, status: 3, text: "T3 existing answer" },
                { idx: 4, type: 14, status: 3, text: "Middle CLI turn" },
                { idx: 5, type: 15, status: 3, text: "Middle CLI answer" },
                { idx: 6, type: 14, status: 3, text: "T3 second existing turn" },
                { idx: 7, type: 15, status: 3, text: "T3 second existing answer" },
                { idx: 8, type: 14, status: 3, text: "Tail CLI turn" },
                { idx: 9, type: 15, status: 3, text: "Tail CLI answer" },
                { idx: 10, type: 14, status: 3, text: "Post-block CLI turn" },
                { idx: 11, type: 15, status: 3, text: "Post-block CLI answer" },
              ],
            }),
          );
          controls.loadedTimeline = [
            ...controls.loadedTimeline,
            {
              kind: "message",
              id: "u5",
              role: "user",
              text: "Post-block CLI turn",
              cleanUserText: "Post-block CLI turn",
              attachmentLabels: [],
            },
            {
              kind: "message",
              id: "a5",
              role: "assistant",
              text: "Post-block CLI answer",
              cleanUserText: "Post-block CLI answer",
              attachmentLabels: [],
            },
          ];

          const postBlockSync = yield* historySync.syncThread({ threadId });
          expect(postBlockSync).toEqual({
            threadId,
            status: "synced",
            importedTurns: 1,
          });
          const postBlockPreResume = yield* preResumeRegistry.run({
            threadId,
            allowActiveRunId: RunId.make("run-next-after-idle"),
            ceiling: yield* DateTime.now,
          });
          expect(postBlockPreResume.blocked).toBe(false);
          const postBlockRecords = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
          expect(postBlockRecords.runs.map((r) => r.ordinal).sort((a, b) => a - b)).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8,
          ]);

          // Test isolated -> shared migration, conflict detection, and rollback preserving post-migration CLI edits!
          yield* settingsService.updateProviderInstance({
            operation: "upsert",
            instanceId: AGY_INSTANCE,
            instance: {
              driver: AGY_DRIVER,
              enabled: true,
              config: { storageMode: "isolated" },
            },
          });
          const instanceDirs = yield* resolveAntigravityInstanceDirectories(
            serverConfig.stateDir,
            AGY_INSTANCE,
          );
          const isolatedStoreDir = path.join(instanceDirs.profile, "antigravity-acp");

          const migSessionCopy = "12121212-3434-4567-89ab-cdef01234567";
          const migSessionModifiedAfter = "98989898-7676-4543-8210-fedcba987654";
          const conflictSessionId = "deadbeef-1234-4567-89ab-000000000001";

          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: isolatedStoreDir,
              sessionId: migSessionCopy,
              workspacePath: workspaceDir,
              title: "Isolated Session 1",
              steps: [
                { idx: 0, type: 14, status: 3, text: "from isolated 1" },
                { idx: 1, type: 15, status: 3, text: "reply isolated 1" },
              ],
            }),
          );
          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: isolatedStoreDir,
              sessionId: migSessionModifiedAfter,
              workspacePath: workspaceDir,
              title: "Isolated Session 2",
              steps: [
                { idx: 0, type: 14, status: 3, text: "from isolated 2" },
                { idx: 1, type: 15, status: 3, text: "reply isolated 2" },
              ],
            }),
          );

          // Seed a same-UUID different-content conflict first -> must pause without modifying target!
          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: isolatedStoreDir,
              sessionId: conflictSessionId,
              workspacePath: workspaceDir,
              steps: [
                { idx: 0, type: 14, status: 3, text: "isolated version" },
                { idx: 1, type: 15, status: 3, text: "isolated reply" },
              ],
            }),
          );
          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: sharedStoreDir,
              sessionId: conflictSessionId,
              workspacePath: workspaceDir,
              steps: [
                { idx: 0, type: 14, status: 3, text: "different official CLI version" },
                { idx: 1, type: 15, status: 3, text: "different official CLI reply" },
              ],
            }),
          );
          const conflictTargetShaBefore = NodeCrypto.createHash("sha256")
            .update(
              yield* Effect.promise(() =>
                NodeFSP.readFile(
                  path.join(sharedStoreDir, "conversations", `${conflictSessionId}.db`),
                ),
              ),
            )
            .digest("hex");

          const conflictAttempt = yield* migrationService.migrateStore({
            instanceId: AGY_INSTANCE,
          });
          expect(conflictAttempt.status).toBe("conflict");
          expect(conflictAttempt.conflictSessionIds).toEqual([conflictSessionId]);
          const conflictTargetShaAfter = NodeCrypto.createHash("sha256")
            .update(
              yield* Effect.promise(() =>
                NodeFSP.readFile(
                  path.join(sharedStoreDir, "conversations", `${conflictSessionId}.db`),
                ),
              ),
            )
            .digest("hex");
          expect(conflictTargetShaAfter).toBe(conflictTargetShaBefore);

          // Remove the conflicting isolated file, run dry-run, then run real migration
          yield* fs.remove(path.join(isolatedStoreDir, "conversations", `${conflictSessionId}.db`));
          const dryRun = yield* migrationService.migrateStore({
            instanceId: AGY_INSTANCE,
            dryRun: true,
          });
          expect(dryRun.status).toBe("dry_run_ok");
          expect(dryRun.copiedSessionIds).toEqual([migSessionCopy, migSessionModifiedAfter]);

          const migrated = yield* migrationService.migrateStore({
            instanceId: AGY_INSTANCE,
          });
          expect(migrated.status).toBe("migrated");
          expect(migrated.backupDir).toBeDefined();
          const settingsAfterMigrate = yield* settingsService.getSettings;
          expect(settingsAfterMigrate.providerInstances[AGY_INSTANCE]?.config).toMatchObject({
            storageMode: "shared",
          });

          // Simulate official `agy` CLI modifying `migSessionModifiedAfter` AFTER migration
          yield* Effect.promise(() =>
            createMockAgyConversationDb({
              storeDir: sharedStoreDir,
              sessionId: migSessionModifiedAfter,
              workspacePath: workspaceDir,
              title: "Isolated Session 2",
              steps: [
                { idx: 0, type: 14, status: 4, text: "from isolated 2" },
                { idx: 1, type: 15, status: 4, text: "new turn added in official agy CLI!" },
              ],
            }),
          );

          // Roll back migration: restores `storageMode: "isolated"`, removes unmodified `migSessionCopy` from shared, AND preserves `migSessionModifiedAfter` in shared!
          const rolledBack = yield* migrationService.rollbackMigration({
            instanceId: AGY_INSTANCE,
            manifestPath: migrated.manifestPath,
          });
          expect(rolledBack.restoredStorageMode).toBe("isolated");
          expect(controls.openedSnapshotModels.length).toBeGreaterThan(0);
          expect(controls.openedSnapshotModels.every((m) => m === ANTIGRAVITY_DEFAULT_MODEL)).toBe(
            true,
          );
          expect(rolledBack.removedFromSharedSessionIds).toEqual([migSessionCopy]);
          expect(rolledBack.preservedModifiedInSharedSessionIds).toEqual([migSessionModifiedAfter]);
          expect(
            yield* fs.exists(path.join(sharedStoreDir, "conversations", `${migSessionCopy}.db`)),
          ).toBe(false);
          expect(
            yield* fs.exists(
              path.join(sharedStoreDir, "conversations", `${migSessionModifiedAfter}.db`),
            ),
          ).toBe(true);
        }).pipe(
          Effect.provide(fullLayer),
          Effect.provideService(Digest.Digest, yield* Digest.Digest),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
  );
});
