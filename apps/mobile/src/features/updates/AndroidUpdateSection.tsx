import { useSyncExternalStore } from "react";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { androidUpdates } from "../../native/T3CodeSUpdates";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  ANDROID_UPDATE_FEED,
  httpsUpdateUrl,
  parseAndroidUpdate,
  type AndroidUpdate,
} from "./android-update-manifest";

type UpdateState = {
  status: "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "installing";
  update: AndroidUpdate | null;
  progress: number;
  source: string;
};
let state: UpdateState = {
  status: "idle",
  update: null,
  progress: 0,
  source: androidUpdates?.configuration().source || ANDROID_UPDATE_FEED,
};
const listeners = new Set<() => void>();
function setState(patch: Partial<UpdateState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function snapshot() {
  return state;
}
function isBusy() {
  return ["checking", "downloading", "installing"].includes(state.status);
}

export function AndroidUpdateSection() {
  const gt = useGT();
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!androidUpdates) return null;
  const client = androidUpdates;
  const busy = isBusy();
  function failed(error: unknown) {
    Dialog.alert(gt("Update failed"), error instanceof Error ? error.message : String(error));
  }
  async function check() {
    if (isBusy()) return;
    setState({ status: "checking", update: null });
    try {
      const update = parseAndroidUpdate(
        JSON.parse(await client.readManifest(state.source)),
        client.configuration(),
      );
      setState({ status: update ? "available" : "current", update });
    } catch (error) {
      setState({ status: "idle" });
      failed(error);
    }
  }
  async function download() {
    const update = state.update;
    if (!update || isBusy()) return;
    setState({ status: "downloading", progress: 0 });
    const subscription = client.addListener("downloadProgress", ({ percent }) =>
      setState({ progress: percent }),
    );
    try {
      await client.download(update.url, update.size, update.sha256, update.versionCode);
      setState({ status: "ready" });
    } catch (error) {
      setState({ status: "available" });
      failed(error);
    } finally {
      subscription.remove();
    }
  }
  async function install() {
    if (state.status !== "ready") return;
    setState({ status: "installing" });
    try {
      await client.verifyReady();
      const result = await client.install();
      setState({ status: "ready" });
      if (result === "permission")
        Dialog.alert(
          gt("Allow app updates"),
          gt(
            "Allow T3 Code S to install apps in Android settings, then return here and tap Install update again.",
          ),
        );
    } catch (error) {
      setState({ status: "available" });
      failed(error);
    }
  }
  function editSource() {
    if (isBusy()) return;
    Dialog.prompt({
      title: gt("Update source"),
      message: gt("Use an HTTPS Android update manifest. Leave blank to restore GitHub Releases."),
      initialValue: current.source,
      confirmText: gt("Save"),
      onConfirm: async (value) => {
        if (isBusy()) return;
        try {
          const source = httpsUpdateUrl(value.trim() || ANDROID_UPDATE_FEED);
          await client.setSource(source);
          setState({ source, status: "idle", update: null });
        } catch (error) {
          failed(error);
        }
      },
    });
  }
  const status =
    current.status === "checking"
      ? gt("Checking…")
      : current.status === "downloading"
        ? gt("Downloading… {percent}%", { percent: current.progress })
        : current.status === "current"
          ? gt("Up to date")
          : current.status === "installing"
            ? gt("Verifying update…")
            : current.status === "ready"
              ? gt("Update ready")
              : current.update
                ? gt("Version {version}", { version: current.update.versionName })
                : undefined;
  return (
    <SettingsSection title={gt("App updates")}>
      <SettingsRow
        icon="arrow.clockwise"
        label={gt("Check for updates")}
        value={status}
        disabled={busy}
        onPress={() => void check()}
      />
      {current.update ? (
        <SettingsRow
          icon="arrow.down.circle"
          disabled={busy}
          label={current.status === "ready" ? gt("Install update") : gt("Download update")}
          value={`${current.update.versionName} · ${(current.update.size / 1024 / 1024).toFixed(1)} MB`}
          onPress={() => {
            if (current.status === "ready")
              Dialog.confirm({
                title: gt("Install update?"),
                message: gt(
                  "Android will ask you to confirm the update. Your app data will be kept.",
                ),
                confirmText: gt("Continue"),
                onConfirm: () => void install(),
              });
            else void download();
          }}
        />
      ) : null}
      <SettingsRow
        icon="link"
        label={gt("Update source")}
        value={current.source}
        disabled={busy}
        onPress={editSource}
      />
      <View className="gap-2 px-4 pb-4">
        <Text className="text-xs text-foreground-muted">
          <T>Updates are downloaded in the app and installed after your confirmation in Android.</T>
        </Text>
        {current.update?.notes ? (
          <Text className="text-sm text-foreground">{current.update.notes}</Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}
