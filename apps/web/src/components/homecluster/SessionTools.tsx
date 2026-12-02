import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { purge, purgeTarget, refreshEnvironment, refreshTargets } from "~/state/homecluster";
import { useAtomCommand } from "~/state/use-atom-command";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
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
        title: gt("Codex history refresh"),
        description: gt(
          "Added {added} turns. Moved {moved} threads. Skipped {skipped}. Folder conflicts {conflicts}. Errors {failed}.",
          { added, moved, skipped, conflicts, failed },
        ),
      });
    })().finally(() => {
      setBusy(false);
    });
  };
  return targets.length ? (
    <SidebarHeaderIconButton
      label={busy ? gt("Refreshing Codex history…") : gt("Refresh Codex history")}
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
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = () => appAtomRegistry.set(purgeTarget, null);
  const submit = async () => {
    if (busy || title !== target.title) return;
    setBusy(true);
    setError("");
    await (async () => {
      const result = await run({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, confirmedTitle: title },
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
            gt("T3 kept the thread. Removed {removed} of {total} bound CLI sessions.", {
              removed,
              total: result.value.native.length,
            }),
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
          ? gt("Thread removed. T3 history cleanup is pending.")
          : gt("Thread permanently deleted"),
      });
      close();
    })().finally(() => {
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
          <DialogTitle>{gt("Permanently delete this thread?")}</DialogTitle>
          <DialogDescription>
            {gt(
              "Permanently deletes this thread, its side chats, and their original sessions in each connected CLI. Project files and independent forks are kept.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <p className="mb-3 break-words rounded-md border bg-muted/40 px-3 py-2 text-sm font-medium">
            {target.title}
          </p>
          <Label htmlFor="confirm-thread-title">{gt("Type the thread title to confirm")}</Label>
          <Input
            id="confirm-thread-title"
            value={title}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
          />
          {error ? (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            {gt("Cancel")}
          </Button>
          <Button
            variant="destructive"
            disabled={busy || title !== target.title}
            onClick={() => void submit()}
          >
            {busy ? gt("Deleting…") : gt("Permanently delete")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
