import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AnalyticsService from "./AnalyticsService.ts";

// T3 Code S completely disables official telemetry: no network calls, no env toggles, and no anonymous-id file.
export const layer = Layer.succeed(AnalyticsService.AnalyticsService, {
  record: Effect.fn("T3sNoopAnalytics.record")(() => Effect.succeed(false)),
  flush: Effect.void,
  recordOwners: Effect.fn("T3sNoopAnalytics.recordOwners")(() => Effect.void),
});
