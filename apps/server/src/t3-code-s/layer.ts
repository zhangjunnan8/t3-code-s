import * as Layer from "effect/Layer";

import * as AntigravityMigration from "./AntigravityMigration.ts";
import * as HistorySync from "./HistorySync.ts";
import * as PreResumeSync from "./PreResumeSync.ts";
import * as ThreadPurge from "./ThreadPurge.ts";

/** Every T3 Code S server service; runtimeLayer.ts provides its upstream dependencies. */
export const layer = Layer.mergeAll(
  HistorySync.layer,
  ThreadPurge.layer,
  AntigravityMigration.layer,
).pipe(Layer.provideMerge(PreResumeSync.layer));
