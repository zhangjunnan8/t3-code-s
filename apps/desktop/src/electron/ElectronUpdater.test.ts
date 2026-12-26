// oxlint-disable effecttsgo/node-builtin-import -- Intercepts the spawn electron-updater requires natively.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater } from "electron-updater";
import type * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported.
const nativeUpdater = vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "T3 Code S",
      isPackaged: true,
      quit: () => undefined,
      once: () => undefined,
    },
    autoUpdater: new NodeEvents.EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
  return electronModule.exports.autoUpdater as InstanceType<typeof NodeEvents.EventEmitter>;
});

import * as ElectronUpdater from "./ElectronUpdater.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "ElectronUpdater macOS install",
  () => {
    it.effect(
      "retries a failed macOS install without fetching the staged archive again and stages a replacement",
      () =>
        Effect.gen(function* () {
          const updater = yield* ElectronUpdater.ElectronUpdater;
          autoUpdater.logger = null;
          yield* updater.setAutoInstallOnAppQuit(false);
          const checkForUpdates = vi
            .fn(() => nativeUpdater.emit("update-downloaded"))
            .mockImplementationOnce(() =>
              nativeUpdater.emit("error", new Error("Local feed unavailable")),
            );
          const quitAndInstall = vi.fn().mockImplementationOnce(() => {
            nativeUpdater.emit("error", new Error("Installer refused to relaunch"));
          });
          Object.assign(nativeUpdater, { checkForUpdates, quitAndInstall });
          const before = nativeUpdater.listenerCount("update-downloaded");
          const failure = yield* Effect.flip(updater.prepareInstall);
          assert.equal(failure._tag, "ElectronUpdaterQuitAndInstallError");
          assert.equal(nativeUpdater.listenerCount("update-downloaded"), before);
          assert.equal(quitAndInstall.mock.calls.length, 0);
          checkForUpdates.mockClear();
          checkForUpdates.mockImplementationOnce(() => true);
          const slow = yield* updater.prepareInstall.pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("45 seconds");
          assert.equal((yield* Fiber.join(slow))._tag, "ElectronUpdaterQuitAndInstallError");
          const retry = yield* updater.prepareInstall.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          assert.equal(checkForUpdates.mock.calls.length, 1);
          nativeUpdater.emit("update-downloaded");
          yield* Fiber.join(retry);
          assert.equal(nativeUpdater.listenerCount("update-downloaded"), before);
          assert.equal(quitAndInstall.mock.calls.length, 0);
          const onError = vi.fn();
          yield* updater.on("error", onError);
          const install = updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
          yield* install;
          assert.equal(onError.mock.calls.length, 1);

          yield* updater.prepareInstall;
          yield* install;
          assert.equal(checkForUpdates.mock.calls.length, 1);
          assert.equal(quitAndInstall.mock.calls.length, 2);

          autoUpdater.emit("update-downloaded", {
            version: "1.0.2",
            downloadedFile: "/cache/update.zip",
            files: [],
            path: "update.zip",
            sha512: "test",
            releaseDate: "2026-12-14T00:00:00Z",
          });
          yield* updater.prepareInstall;
          assert.equal(checkForUpdates.mock.calls.length, 2);
        }).pipe(Effect.provide(ElectronUpdater.layer)),
    );
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("relaunches the installed AppImage without the updating process's descriptors", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const stagedPath = path.join(dir, "T3-Code-1.0.1.AppImage");
        const fdReportPath = path.join(dir, "relaunched-fds.txt");
        yield* fileSystem.writeFileString(appImagePath, "old AppImage");
        yield* fileSystem.writeFileString(
          stagedPath,
          `#!/bin/sh\nls /proc/self/fd > '${fdReportPath}'\n`,
        );
        yield* fileSystem.chmod(stagedPath, 0o755);

        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("APPIMAGE", appImagePath)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        // Electron's main process holds the AppImage runtime's keepalive pipe and some
        // Chromium files without O_CLOEXEC. Node cannot hold such a descriptor, so the
        // relaunch runs with fd 7 opened that way to stand in for them.
        const relaunched = yield* Deferred.make<void>();
        const realSpawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = (command, args, options) => {
              const child = realSpawn(
                "bash",
                ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
                options,
              );
              child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
              return child;
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = realSpawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(relaunched);

        const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
        assert.notInclude(
          descriptors,
          "7",
          `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
        );
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);

describe("quitAndInstallReportingErrors", () => {
  const fakeInstaller = (install: (emitError: (error: unknown) => void) => void) => {
    const listeners = new Set<(error: unknown) => void>();
    return {
      listenerCount: () => listeners.size,
      installer: {
        on: (_eventName: "error", listener: (error: unknown) => void) => listeners.add(listener),
        removeListener: (_eventName: "error", listener: (error: unknown) => void) =>
          listeners.delete(listener),
        quitAndInstall: () =>
          install((error) => {
            for (const listener of listeners) listener(error);
          }),
      },
    };
  };

  it("throws when a synchronous .deb install only reports its failure as an event", () => {
    const refused = new Error("Request dismissed");
    const fake = fakeInstaller((emitError) => emitError(refused));
    assert.throws(
      () => ElectronUpdater.quitAndInstallReportingErrors(fake.installer, true, true),
      "Request dismissed",
    );
    assert.equal(fake.listenerCount(), 0);
  });

  it("returns normally after a successful install and keeps no listener", () => {
    let installs = 0;
    const fake = fakeInstaller(() => {
      installs += 1;
    });
    ElectronUpdater.quitAndInstallReportingErrors(fake.installer, true, true);
    assert.equal(installs, 1);
    assert.equal(fake.listenerCount(), 0);
  });

  it("skips DebUpdater's second elevation prompt after pkexec refuses authorization", () => {
    const runScenario = (dpkgExitCode: number) => {
      const calls: Array<ReadonlyArray<string>> = [];
      const listeners = new Set<(error: unknown) => void>();
      const proto = {
        runCommandWithSudoIfNeeded(commandWithArgs: ReadonlyArray<string>): string {
          calls.push(commandWithArgs);
          if (commandWithArgs[0] === "dpkg") {
            throw new Error(`Command pkexec exited with code ${dpkgExitCode}`);
          }
          return "";
        },
      };
      const installer = Object.assign(Object.create(proto), {
        on: (_eventName: "error", listener: (error: unknown) => void) => listeners.add(listener),
        removeListener: (_eventName: "error", listener: (error: unknown) => void) =>
          listeners.delete(listener),
        quitAndInstall(this: typeof proto) {
          const runner = this.runCommandWithSudoIfNeeded.bind(this);
          try {
            try {
              runner(["dpkg", "-i", "/tmp/update.deb"]);
            } catch {
              runner(["apt-get", "install", "-f", "-y"]);
            }
          } catch (error) {
            for (const listener of listeners) listener(error);
          }
        },
      });
      return { calls, installer, proto };
    };

    for (const refusedCode of [126, 127]) {
      const scenario = runScenario(refusedCode);
      assert.throws(
        () => ElectronUpdater.quitAndInstallReportingErrors(scenario.installer, true, true),
        `Command pkexec exited with code ${refusedCode}`,
      );
      assert.deepEqual(scenario.calls, [["dpkg", "-i", "/tmp/update.deb"]]);
      assert.isFalse(
        Object.prototype.hasOwnProperty.call(scenario.installer, "runCommandWithSudoIfNeeded"),
      );
    }

    const dependencyFailure = runScenario(1);
    ElectronUpdater.quitAndInstallReportingErrors(dependencyFailure.installer, true, true);
    assert.deepEqual(dependencyFailure.calls, [
      ["dpkg", "-i", "/tmp/update.deb"],
      ["apt-get", "install", "-f", "-y"],
    ]);
  });
});
