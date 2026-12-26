import * as Effect from "effect/Effect";

import {
  ManagedPolicyFileError,
  managedPolicyPath,
  readManagedPolicy,
  readManagedPolicyFile,
} from "./managedPolicyFile.ts";

export const T3_CODE_S_POLICY_PATH = "C:\\Program Files\\T3CodeS\\update-policy.json";

// Our pre-S deployment disabled official updates in this legacy policy. Keep its other limits;
// an administrator can set S's update policy separately without changing the official installation.
export const readT3CodeSManagedPolicy = Effect.fn("readT3CodeSManagedPolicy")(function* (
  platform: NodeJS.Platform,
  knownDrivers: ReadonlyArray<string> = [],
  checkRemote?: Parameters<typeof readManagedPolicy>[2],
) {
  const found = yield* readManagedPolicy(platform, knownDrivers, checkRemote);
  if (platform !== "win32") return found;
  const legacyUpdates = found?.document.limits?.updates;
  const legacy =
    found?.source === managedPolicyPath("win32") &&
    found.document.organization === "HomeCluster private" &&
    legacyUpdates?.mode === "off" &&
    legacyUpdates.feedUrl === undefined;
  if (found !== undefined && !legacy) return found;
  const dedicated = yield* readManagedPolicyFile(T3_CODE_S_POLICY_PATH);
  if (
    dedicated !== undefined &&
    (dedicated.settings !== undefined ||
      Object.keys(dedicated.limits ?? {}).some((key) => key !== "updates"))
  ) {
    return yield* new ManagedPolicyFileError({
      path: T3_CODE_S_POLICY_PATH,
      reason:
        "this file configures only limits.updates; keep other restrictions in the inherited machine policy",
    });
  }
  if (found === undefined) {
    return dedicated === undefined
      ? undefined
      : { source: T3_CODE_S_POLICY_PATH, document: dedicated };
  }
  const { updates: _updates, ...otherLimits } = found.document.limits ?? {};
  return {
    source: found.source,
    document: {
      ...found.document,
      limits: {
        ...otherLimits,
        ...(dedicated?.limits?.updates === undefined ? {} : { updates: dedicated.limits.updates }),
      },
    },
  };
});
