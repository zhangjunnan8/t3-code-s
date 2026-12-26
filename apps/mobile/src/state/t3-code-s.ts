import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { msg } from "gt-react-native";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { clearComposerDraft } from "./use-composer-drafts";
import { scopedThreadKey } from "../lib/scopedEntities";
import { refreshArchivedThreadsForEnvironment } from "../features/archive/useArchivedThreadSnapshots";
import { createPermanentThreadDeletion } from "../features/home/permanent-thread-deletion";
import * as Dialog from "../components/ui/Dialog";

const purge = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "t3-code-s:purge",
  tag: WS_METHODS.t3CodeSPurgeThread,
});

export function supportsPermanentDeletion(environmentId: EnvironmentId) {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .homeclusterSessions === true
  );
}

export const confirmPermanentThreadDeletion = createPermanentThreadDeletion({
  dialog: Dialog,
  canDelete: (thread, m) => {
    if (
      !supportsPermanentDeletion(thread.environmentId) ||
      !appAtomRegistry.get(purge.permissionAtom(thread.environmentId))
    ) {
      Dialog.alert(
        m(msg("Could not delete thread")),
        m(
          msg(
            "This connection cannot permanently delete CLI sessions. Connect to an updated T3 Code S host with permission to change threads.",
          ),
        ),
      );
      return false;
    }
    return true;
  },
  run: async (thread, confirmedTitle) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      purge,
      {
        environmentId: thread.environmentId,
        input: { threadId: thread.id, confirmedTitle },
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  },
  onDeleted: (thread: EnvironmentThreadShell) => {
    clearComposerDraft(scopedThreadKey(thread.environmentId, thread.id));
    refreshArchivedThreadsForEnvironment(thread.environmentId);
  },
});
