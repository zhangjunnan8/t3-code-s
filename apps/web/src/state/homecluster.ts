import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { m } from "../i18n/messages";
import { toastManager } from "../components/ui/toast";

const sync = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "codex:sync",
  tag: WS_METHODS.homeclusterSyncThreads,
});
const single = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "codex:sync-thread",
  tag: WS_METHODS.homeclusterSyncThread,
});
export const purge = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "codex:purge",
  tag: WS_METHODS.homeclusterPurgeThread,
});

const available = Atom.family((id: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(id)?.environment.capabilities
        .homeclusterSessions === true && get(sync.permissionAtom(id)),
  ),
);
export const supportsSessionTools = (id: EnvironmentId) => appAtomRegistry.get(available(id));
export const refreshTargets = Atom.make((get) =>
  get(environmentSummaries.connectedEnvironmentIdsAtom).filter((id) => get(available(id))),
);
export const purgeTarget = Atom.make<(ScopedThreadRef & { title: string }) | null>(null).pipe(
  Atom.keepAlive,
);
export function openPurge(thread: ScopedThreadRef, title: string) {
  appAtomRegistry.set(purgeTarget, { ...thread, title });
}

export async function refreshThread(thread: ScopedThreadRef) {
  const response = await runAtomCommand(
    appAtomRegistry,
    single,
    { environmentId: thread.environmentId, input: { threadId: thread.threadId } },
    { reportFailure: false },
  );
  if (response._tag === "Failure") {
    toastManager.add({
      type: "error",
      title: m(msg("Could not refresh Codex history")),
      description: String(squashAtomCommandFailure(response)),
    });
    return;
  }
  const result = response.value;
  const skipped = {
    not_codex: msg("This thread uses another provider."),
    no_native_thread: msg("There is no bound Codex session yet."),
    running: msg("Try again after this turn ends."),
    provider_active: msg("Codex is still working on this session."),
    deleted: msg("This thread has been deleted."),
    diverged: msg("No shared history was found. Existing turns were kept."),
  };
  toastManager.add({
    type: result.reason || result.projectConflict ? "warning" : "success",
    title: result.reason ? m(skipped[result.reason]) : m(msg("Codex history refreshed")),
    description: result.projectConflict
      ? m(msg("Check the Codex project and workspace folder. The current project was kept."))
      : m(msg("Added {count} turns."), { count: result.importedTurns }),
  });
}

export const refreshEnvironment = (environmentId: EnvironmentId) =>
  runAtomCommand(appAtomRegistry, sync, { environmentId, input: {} }, { reportFailure: false });
