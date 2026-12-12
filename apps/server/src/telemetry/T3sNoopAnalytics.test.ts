import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { listFeedbackReports } from "../feedback/FeedbackList.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as T3sNoopAnalytics from "./T3sNoopAnalytics.ts";

it.layer(NodeServices.layer)("T3sNoopAnalytics", (it) => {
  it.effect(
    "ignores T3CODE_TELEMETRY_ENABLED=true, sends zero HTTP requests, and creates no anonymous-id",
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
        const runtimeLayer = T3sNoopAnalytics.layer.pipe(
          Layer.provideMerge(configLayer),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                T3CODE_TELEMETRY_ENABLED: true,
                T3CODE_TELEMETRY_HOST: "https://example.invalid",
                T3CODE_TELEMETRY_KEY: "test_key",
              }),
            ),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, client),
              Layer.succeed(HostProcess.Environment, {
                T3CODE_TELEMETRY_ENABLED: "true",
                T3CODE_TELEMETRY_HOST: "https://example.invalid",
              }),
            ),
          ),
        );

        const anonymousIdExists = yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const serverConfig = yield* ServerConfig.ServerConfig;
          const analytics = yield* AnalyticsService.AnalyticsService;
          const queued = yield* analytics.record("test.event", { sample: 1 });
          assert.isFalse(queued);
          yield* analytics.recordOwners([{ source: "connect", ownerId: "user-1" }], "server");
          yield* analytics.flush;
          return yield* fs.exists(path.join(serverConfig.stateDir, "anonymous-id"));
        }).pipe(Effect.provide(runtimeLayer));

        assert.equal(httpRequests, 0);
        assert.isFalse(anonymousIdExists);
      }),
  );

  it.effect("keeps FeedbackStore reports saved locally while marking them unsent", () =>
    Effect.gen(function* () {
      const settingsWithAutoFeedback = {
        ...DEFAULT_SERVER_SETTINGS,
        agentFeedback: { ...DEFAULT_SERVER_SETTINGS.agentFeedback, mode: "auto" as const },
      };
      const feedbackLayer = FeedbackStore.layer.pipe(
        Layer.provideMerge(T3sNoopAnalytics.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(Threads.ThreadManagementService)({}),
            Layer.mock(Providers.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(Settings.ServerSettingsService)({
              getSettings: Effect.succeed(settingsWithAutoFeedback),
              withSettingsSnapshot: (use) => use(settingsWithAutoFeedback),
            }),
          ),
        ),
        Layer.provideMerge(SqlitePersistence.layerMemory),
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
