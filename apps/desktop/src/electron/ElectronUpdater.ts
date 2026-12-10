import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { AppImageUpdater, autoUpdater, DebUpdater } from "electron-updater";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isT3CodeSVersion, T3_CODE_S_MACOS_UPDATE_URL } from "@t3tools/shared/t3CodeSUpdates";
import { MacDmgUpdater } from "./MacDmgUpdater.ts";

type AutoUpdater = typeof autoUpdater;
type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

const relaunchWithoutInheritedDescriptors = (updater: AppImageUpdater) => {
  const spawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
    return spawnLog.call(
      this,
      "bash",
      ["-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],
      ...rest,
    );
  };
};

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];

interface SynchronousInstaller {
  readonly on: (eventName: "error", listener: (error: unknown) => void) => unknown;
  readonly removeListener: (eventName: "error", listener: (error: unknown) => void) => unknown;
  readonly quitAndInstall: (isSilent: boolean, isForceRunAfter: boolean) => void;
  runCommandWithSudoIfNeeded?: ((commandWithArgs: ReadonlyArray<string>) => string) | undefined;
}

const ELEVATION_REFUSED_PATTERN = /\bexited with code (?:126|127)\b/u;

/**
 * DebUpdater runs dpkg through pkexec before quitAndInstall returns. A refused password prompt or
 * a failed dpkg only emits "error" and keeps the app running, so surface it as a thrown failure,
 * and do not trigger DebUpdater's apt-get repair prompt when pkexec itself refused authorization.
 * @public
 */
export function quitAndInstallReportingErrors(
  updater: SynchronousInstaller,
  isSilent: boolean,
  isForceRunAfter: boolean,
): void {
  let failure: { readonly error: unknown } | undefined;
  let refusedElevation: unknown;
  const originalRunner = updater.runCommandWithSudoIfNeeded;
  const hadOwnRunner = Object.prototype.hasOwnProperty.call(updater, "runCommandWithSudoIfNeeded");
  const onError = (error: unknown) => {
    failure ??= { error };
  };
  if (typeof originalRunner === "function") {
    updater.runCommandWithSudoIfNeeded = function (commandWithArgs) {
      if (refusedElevation !== undefined && commandWithArgs[0] === "apt-get") {
        throw refusedElevation;
      }
      try {
        return originalRunner.call(this, commandWithArgs);
      } catch (error) {
        if (
          commandWithArgs[0] === "dpkg" &&
          error instanceof Error &&
          ELEVATION_REFUSED_PATTERN.test(error.message)
        ) {
          refusedElevation = error;
        }
        throw error;
      }
    };
  }
  updater.on("error", onError);
  try {
    updater.quitAndInstall(isSilent, isForceRunAfter);
  } finally {
    updater.removeListener("error", onError);
    if (typeof originalRunner === "function") {
      if (hadOwnRunner) {
        updater.runCommandWithSudoIfNeeded = originalRunner;
      } else {
        delete updater.runCommandWithSudoIfNeeded;
      }
    }
  }
  if (failure !== undefined) {
    throw failure.error ?? new Error("The .deb update did not install.");
  }
}

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to check for updates on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to download the update on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    channel: Schema.NullOr(Schema.String),
    isSilent: Schema.Boolean,
    isForceRunAfter: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to quit and install the update on channel ${this.channel ?? "default"} (silent: ${this.isSilent}, force run after: ${this.isForceRunAfter}).`;
  }
}

export const ElectronUpdaterError = Schema.Union([
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
]);
export type ElectronUpdaterError = typeof ElectronUpdaterError.Type;

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly revealDownloadedUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronUpdater") {}

/** @public */
export const make = ElectronUpdater.of({
  revealDownloadedUpdate: Effect.fail(
    new ElectronUpdaterDownloadUpdateError({
      channel: null,
      cause: new Error("Manual DMG updates are only available on macOS."),
    }),
  ),
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(function (options) {
    return Effect.suspend(() => {
      autoUpdater.setFeedURL(options);
      return Effect.void;
    });
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoDownload = value;
      return Effect.void;
    });
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoInstallOnAppQuit = value;
      return Effect.void;
    });
  }),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function (channel) {
    return Effect.suspend(() => {
      autoUpdater.channel = channel;
      return Effect.void;
    });
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowPrerelease = value;
      return Effect.void;
    });
  }),
  allowDowngrade: Effect.sync(() => autoUpdater.allowDowngrade),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowDowngrade = value;
      return Effect.void;
    });
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.fullChangelog = value;
      return Effect.void;
    });
  }),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    function (value) {
      return Effect.suspend(() => {
        autoUpdater.disableDifferentialDownload = value;
        return Effect.void;
      });
    },
  ),
  checkForUpdates: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    return Effect.tryPromise({
      try: () => autoUpdater.checkForUpdates(),
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
    }).pipe(Effect.asVoid);
  }),
  downloadUpdate: Effect.suspend(() => {
    const channel = autoUpdater.channel;
    return Effect.tryPromise({
      try: () => autoUpdater.downloadUpdate(),
      catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel, cause }),
    }).pipe(Effect.asVoid);
  }),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(function ({
    isSilent,
    isForceRunAfter,
  }) {
    return Effect.suspend(() => {
      const channel = autoUpdater.channel;
      if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);
      return Effect.try({
        try: () =>
          autoUpdater instanceof DebUpdater
            ? quitAndInstallReportingErrors(
                autoUpdater as unknown as SynchronousInstaller,
                isSilent,
                isForceRunAfter,
              )
            : autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function (eventName, listener) {
    const eventTarget = autoUpdater as unknown as {
      on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
    };
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    return Effect.acquireRelease(
      Effect.sync(() => {
        eventTarget.on(eventName, untypedListener);
      }),
      () =>
        Effect.sync(() => {
          eventTarget.removeListener(eventName, untypedListener);
        }),
    ).pipe(Effect.asVoid);
  }),
});

export const layer = Layer.effect(
  ElectronUpdater,
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "darwin") return make;
    const { app, net, shell } = yield* Effect.promise(() => import("electron"));
    if (!isT3CodeSVersion(app.getVersion())) return make;
    const updater = new MacDmgUpdater({
      currentVersion: app.getVersion(),
      arch: yield* HostProcess.Architecture,
      downloadsDirectory: app.getPath("downloads"),
      feedUrl: `${T3_CODE_S_MACOS_UPDATE_URL}/macos-latest.json`,
      fetch: net.fetch.bind(net),
      reveal: (file) => shell.showItemInFolder(file),
    });
    const ignoreSetting = Effect.fn("MacDmgUpdater.ignoreAutomaticInstallSetting")(
      (_value: unknown) => Effect.void,
    );
    return ElectronUpdater.of({
      setFeedURL: Effect.fn("MacDmgUpdater.setFeedURL")((options: ElectronUpdaterFeedUrl) =>
        Effect.sync(() => {
          if (typeof options === "string") updater.setFeedURL(options);
          else if (
            options.provider === "generic" &&
            "url" in options &&
            typeof options.url === "string"
          )
            updater.setFeedURL(options.url);
          else throw new Error("Mac DMG updates require a generic HTTPS manifest source.");
        }),
      ),
      setAutoDownload: ignoreSetting,
      setAutoInstallOnAppQuit: ignoreSetting,
      setChannel: ignoreSetting,
      setAllowPrerelease: ignoreSetting,
      allowDowngrade: Effect.succeed(false),
      setAllowDowngrade: ignoreSetting,
      setFullChangelog: ignoreSetting,
      setDisableDifferentialDownload: ignoreSetting,
      checkForUpdates: Effect.tryPromise({
        try: () => updater.checkForUpdates(),
        catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel: "latest", cause }),
      }),
      downloadUpdate: Effect.tryPromise({
        try: () => updater.downloadUpdate(),
        catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel: "latest", cause }),
      }),
      revealDownloadedUpdate: Effect.tryPromise({
        try: () => updater.revealDownloadedUpdate(),
        catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel: "latest", cause }),
      }),
      quitAndInstall: Effect.fn("MacDmgUpdater.quitAndInstall")(
        ({ isSilent, isForceRunAfter }: { isSilent: boolean; isForceRunAfter: boolean }) =>
          Effect.fail(
            new ElectronUpdaterQuitAndInstallError({
              channel: "latest",
              isSilent,
              isForceRunAfter,
              cause: new Error("Install the downloaded Mac DMG manually."),
            }),
          ),
      ),
      on: Effect.fn("MacDmgUpdater.on")(
        <Args extends ReadonlyArray<unknown>>(
          eventName: string,
          listener: (...args: Args) => void,
        ) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              updater.on(eventName, listener);
            }),
            () =>
              Effect.sync(() => {
                updater.removeListener(eventName, listener);
              }),
          ).pipe(Effect.asVoid),
      ),
    });
  }),
);
