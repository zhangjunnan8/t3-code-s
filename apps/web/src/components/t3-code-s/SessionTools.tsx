import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { T3CodeSInspectPurgeBinding } from "@t3tools/contracts/t3-code-s";
import { useGT } from "gt-react";
import { AlertTriangleIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  inspectPurge,
  purge,
  purgeTarget,
  refreshEnvironment,
  refreshTargets,
} from "~/state/t3-code-s";
import { useAtomCommand } from "~/state/use-atom-command";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogPanel,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";

const requests = new Map<EnvironmentId, ReturnType<typeof refreshEnvironment>>();
function refresh(id: EnvironmentId) {
  const existing = requests.get(id);
  if (existing) return existing;
  const request = refreshEnvironment(id).finally(() => requests.delete(id));
  requests.set(id, request);
  return request;
}

export function RefreshHistoryButton() {
  const gt = useGT();
  const targets = useAtomValue(refreshTargets);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    await (async () => {
      const results = await Promise.all(targets.map(refresh));
      let added = 0,
        moved = 0,
        failed = 0,
        conflicts = 0,
        skipped = 0;
      for (const result of results) {
        if (result._tag === "Failure") {
          failed++;
          continue;
        }
        added += result.value.importedTurns;
        moved += result.value.projectChanges;
        failed += result.value.failed;
        conflicts += result.value.projectConflicts;
        skipped += result.value.skipped;
      }
      toastManager.add({
        type: failed || conflicts ? "warning" : "success",
        title: gt`Codex history refresh`,
        description: gt`Added ${{ added }} turns. Moved ${{ moved }} threads. Skipped ${{ skipped }}. Folder conflicts ${{ conflicts }}. Errors ${{ failed }}.`,
      });
    })().finally(() => {
      setBusy(false);
    });
  };
  return targets.length ? (
    <SidebarHeaderIconButton
      label={busy ? gt`Refreshing Codex history…` : gt`Refresh Codex history`}
      disabled={busy}
      aria-busy={busy}
      onClick={() => void run()}
    >
      <RefreshCwIcon />
    </SidebarHeaderIconButton>
  ) : null;
}

export function SessionToolsHost() {
  const targets = useAtomValue(refreshTargets);
  const target = useAtomValue(purgeTarget);
  const requested = useRef(new Set<EnvironmentId>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remote servers can stay up while the client closes and Codex history changes.
  useEffect(() => {
    for (const id of targets) {
      if (requested.current.has(id)) continue;
      requested.current.add(id);
      void refresh(id);
    }
  }, [targets]);
  return target ? (
    <PurgeDialog key={target.environmentId + target.threadId} target={target} />
  ) : null;
}

function PurgeDialog({ target }: { target: ScopedThreadRef & { title: string } }) {
  const gt = useGT();
  const run = useAtomCommand(purge, { reportFailure: false });
  const inspect = useAtomCommand(inspectPurge, { reportFailure: false });
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [bindings, setBindings] = useState<ReadonlyArray<T3CodeSInspectPurgeBinding> | null>(null);
  const [inspectFailed, setInspectFailed] = useState(false);
  const close = () => appAtomRegistry.set(purgeTarget, null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads bound CLI session targets on dialog open, falling back cleanly on older 0.1.15-s.3 hosts.
  useEffect(() => {
    let cancelled = false;
    void inspect({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }).then((result) => {
      if (cancelled) return;
      if (result._tag !== "Success") {
        setInspectFailed(true);
        return;
      }
      setInspectFailed(false);
      setBindings(result.value.bindings);
    });
    return () => {
      cancelled = true;
    };
  }, [inspect, target.environmentId, target.threadId]);
  const sharedAntigravity = bindings?.find(
    (entry) =>
      entry.driver === "antigravity" &&
      (entry.storageMode === "shared" || entry.storageMode === "custom"),
  );
  const submit = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    await (async () => {
      const result = await run({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, confirmedTitle: target.title },
      });
      if (result._tag === "Failure") {
        setError(String(squashAtomCommandFailure(result)));
        return;
      }
      if (!result.value.t3Deleted) {
        const removed = result.value.native.filter((entry) => entry.deleted).length;
        const failed = result.value.native.find((entry) => entry.detail);
        const detail = failed ? `${failed.providerInstanceId} · ${failed.detail}` : undefined;
        setError(
          [
            gt`T3 kept the thread. Removed ${{ removed }} of ${{ total: result.value.native.length }} bound CLI sessions.`,
            detail,
          ]
            .filter(Boolean)
            .join(" "),
        );
        return;
      }
      const pending = result.value.status === "cleanup_pending";
      toastManager.add({
        type: pending ? "warning" : "success",
        title: pending
          ? gt`Thread removed. T3 history cleanup is pending.`
          : gt`Thread permanently deleted`,
      });
      close();
    })().finally(() => {
      submitting.current = false;
      setBusy(false);
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{gt`Permanently delete this thread?`}</DialogTitle>
          <DialogDescription>
            {gt`Regular delete only removes this thread from T3 Code S and keeps CLI sessions. Permanent delete removes this thread, its side chats, and their original sessions in each connected CLI. Project files and independent forks are kept.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <p className="mb-3 break-words rounded-md border bg-muted/40 px-3 py-2 text-sm font-medium">
            {target.title}
          </p>
          {inspectFailed ? (
            <div
              role="note"
              className="mb-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-foreground"
            >
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
              <div className="min-w-0 space-y-1">
                <p className="font-medium text-foreground">
                  {gt`Connected host uses an older deletion protocol`}
                </p>
                <p className="text-muted-foreground">
                  {gt`Bound CLI sessions cannot be listed in advance on this host, and multi-CLI failure recovery is unavailable until the host is updated.`}
                </p>
              </div>
            </div>
          ) : null}
          {sharedAntigravity ? (
            <div
              role="note"
              className="mb-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
            >
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="min-w-0 space-y-1">
                <p className="font-medium text-destructive">
                  {gt`Shared official Antigravity CLI session will also be deleted`}
                </p>
                <p className="text-muted-foreground">
                  {gt`This thread shares native session files with official agy CLI (${{ storePath: sharedAntigravity.storePath ?? "~/.gemini/antigravity-cli" }}). Permanently deleting it removes the conversation from official agy CLI as well.`}
                </p>
              </div>
            </div>
          ) : null}
          {bindings && bindings.length > 0 ? (
            <div className="mb-3 space-y-1 rounded-md border border-border/60 bg-background/60 px-3 py-2 text-xs">
              <p className="font-medium text-muted-foreground">
                {gt`Bound native CLI sessions (${{ count: bindings.length }})`}
              </p>
              <ul className="space-y-0.5 font-mono text-2xs text-foreground">
                {bindings.map((binding) => (
                  <li
                    key={`${binding.providerInstanceId}:${binding.nativeThreadId}`}
                    className="truncate"
                  >
                    {binding.providerInstanceId} · {binding.nativeThreadId}
                    {binding.storageMode ? ` (${binding.storageMode})` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" autoFocus disabled={busy} onClick={close}>
            {gt`Cancel`}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void submit()}>
            {busy ? gt`Deleting…` : gt`Permanently delete`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
