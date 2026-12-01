import * as Layer from "effect/Layer";

import * as HistorySync from "./HistorySync.ts";
import * as ThreadPurge from "./ThreadPurge.ts";

/** Every HomeCluster server service; runtimeLayer.ts provides its upstream dependencies. */
export const layer = Layer.mergeAll(HistorySync.layer, ThreadPurge.layer);
