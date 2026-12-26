import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { TelemetryLockedError } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import { listFeedbackReports } from "../feedback/FeedbackList.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as HealthTelemetry from "./HealthTelemetry.ts";
import * as T3sNoopAnalytics from "./T3sNoopAnalytics.ts";

it.layer(NodeServices.layer)("T3sNoopAnalytics", (it) => {
  it.effect(
    "locks telemetry to off, ignores T3CODE_TELEMETRY_* env toggles, sends zero HTTP requests, and creates no anonymous-id or telemetry-health.json",
    () =>
      Effect.gen(function* () {
        let httpRequests = 0;
        const client = HttpClient.make((request) => {
          httpRequests += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
          );
        });
        const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "t3s-noop-telemetry-",
        });
        const noopAndHealthLayer = Layer.merge(
          T3sNoopAnalytics.layer,
          HealthTelemetry.layer.pipe(Layer.provide(T3sNoopAnalytics.layer)),
        );
        const runtimeLayer = noopAndHealthLayer.pipe(
          Layer.provideMerge(configLayer),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                T3CODE_TELEMETRY_ENABLED: true,
                T3CODE_TELEMETRY_TIER: "full",
                T3CODE_TELEMETRY_HOST: "https://example.invalid",
              }),
            ),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, client),
              Layer.succeed(HostProcess.Environment, {
                T3CODE_TELEMETRY_ENABLED: "true",
                T3CODE_TELEMETRY_TIER: "full",
                T3CODE_TELEMETRY_HOST: "https://example.invalid",
              }),
              Layer.succeed(HostProcess.Platform, "linux"),
            ),
          ),
        );

        const { anonymousIdExists, healthStateExists, status, firstStatusChange, setTierExit } =
          yield* Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const serverConfig = yield* ServerConfig.ServerConfig;
            const analytics = yield* AnalyticsService.AnalyticsService;
            const health = yield* HealthTelemetry.HealthTelemetry;

            const currentStatus = yield* analytics.status;
            const streamItems = yield* Stream.runCollect(Stream.take(analytics.statusChanges, 1));
            const queued = yield* analytics.record("test.event", { sample: 1 });
            assert.isFalse(queued);
            const errorQueued = yield* analytics.recordError({
              runtime: "server",
              source: "test",
              errorTag: "TestError",
            });
            assert.isFalse(errorQueued);

            const tierExit = yield* Effect.exit(analytics.setTier({ tier: "full", raise: true }));

            yield* analytics.recordOwners([{ source: "connect", ownerId: "user-1" }], "server");
            yield* Effect.scoped(
              analytics.watchOwners([{ source: "connect", ownerId: "user-2" }], "client"),
            );
            yield* health.updateSettled({
              id: "update-noop-1",
              fromVersion: "0.1.15-s.3",
              targetVersion: "0.1.18-s.1",
              status: "committed",
            });
            yield* analytics.flush;

            return {
              anonymousIdExists: yield* fs.exists(path.join(serverConfig.stateDir, "anonymous-id")),
              healthStateExists: yield* fs.exists(
                path.join(serverConfig.stateDir, "telemetry-health.json"),
              ),
              status: currentStatus,
              firstStatusChange: streamItems,
              setTierExit: tierExit,
            };
          }).pipe(Effect.provide(runtimeLayer));

        assert.equal(httpRequests, 0);
        assert.isFalse(anonymousIdExists);
        assert.isFalse(healthStateExists);
        assert.deepEqual(status, T3sNoopAnalytics.T3S_TELEMETRY_STATUS);
        assert.deepEqual(firstStatusChange, [T3sNoopAnalytics.T3S_TELEMETRY_STATUS]);
        assert.isTrue(Exit.isFailure(setTierExit));
        if (Exit.isFailure(setTierExit)) {
          const failure = setTierExit.cause.reasons[0];
          assert.isDefined(failure);
          if (failure?._tag === "Fail") {
            assert.instanceOf(failure.error, TelemetryLockedError);
            assert.equal(failure.error.effectiveTier, "off");
            assert.equal(failure.error.lockedBy, "environment");
            assert.equal(failure.error.lockDetail, "T3 Code S");
          } else {
            assert.fail("expected Fail cause with TelemetryLockedError");
          }
        }
      }),
  );

  it.effect("keeps FeedbackStore reports saved locally while marking them unsent", () =>
    Effect.gen(function* () {
      const layerDb = SqlitePersistence.layerMemory;
      const layerCore = ProviderReplayHarness.layerWithRegistry(
        { name: "t3s-noop-feedback" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        {
          databaseLayer: layerDb,
          runEffectWorker: false,
        },
      );
      const feedbackLayer = FeedbackStore.layer.pipe(
        Layer.provideMerge(T3sNoopAnalytics.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            layerCore,
            layerDb,
            Providers.layerEmpty,
            Settings.layerTest({ agentFeedback: { mode: "auto" } }),
            NodeCrypto.layerSecureRandom,
          ),
        ),
      );

      const { returned, stored } = yield* Effect.gen(function* () {
        const store = yield* FeedbackStore.FeedbackStore;
        const report = yield* store.store({
          id: "report-noop-1",
          source: "cli",
          threadId: null,
          runId: null,
          errorCode: undefined,
          dimensions: {},
          preview: {
            kind: "bug",
            subject: "general",
            expected: "Telemetry stays disabled",
            actual: "Feedback kept locally only",
            workaround: "",
            trace: null,
          },
        });
        const rows = yield* listFeedbackReports;
        return { returned: report, stored: rows };
      }).pipe(Effect.provide(feedbackLayer));

      assert.isFalse(returned.sent);
      assert.equal(stored.length, 1);
      assert.equal(stored[0]?.id, "report-noop-1");
      assert.isFalse(stored[0]?.sent ?? true);
      assert.equal(stored[0]?.actual, "Feedback kept locally only");
    }),
  );
});
