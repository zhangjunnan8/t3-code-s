import { TelemetryLockedError, type ServerTelemetryStatus } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as AnalyticsService from "./AnalyticsService.ts";

export const T3S_TELEMETRY_STATUS: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
  lockedBy: "environment",
  lockDetail: "T3 Code S",
};

// T3 Code S completely disables official telemetry: no network calls, no env toggles, and no anonymous-id file.
export const layer = Layer.succeed(
  AnalyticsService.AnalyticsService,
  AnalyticsService.AnalyticsService.of({
    status: Effect.succeed(T3S_TELEMETRY_STATUS),
    statusChanges: Stream.make(T3S_TELEMETRY_STATUS),
    record: Effect.fn("T3sNoopAnalytics.record")(() => Effect.succeed(false)),
    recordError: Effect.fn("T3sNoopAnalytics.recordError")(() => Effect.succeed(false)),
    setTier: Effect.fn("T3sNoopAnalytics.setTier")(() =>
      Effect.fail(
        new TelemetryLockedError({
          lockedBy: "environment",
          lockDetail: "T3 Code S",
          effectiveTier: "off",
        }),
      ),
    ),
    flush: Effect.void,
    recordOwners: Effect.fn("T3sNoopAnalytics.recordOwners")(() => Effect.void),
    watchOwners: Effect.fn("T3sNoopAnalytics.watchOwners")(() => Effect.void),
  }),
);
