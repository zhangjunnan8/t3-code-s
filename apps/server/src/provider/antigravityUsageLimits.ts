import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          description: Schema.optional(Schema.Unknown),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const { groups } = decoded.value.command.data;
  // Managed accounts can return SUCCESS with instructions instead of quota readings.
  // An unexplained empty result is still a failed probe, so it preserves the last good limits.
  if (
    groups.every((group) => group.buckets?.length === 0) &&
    groups.some(
      ({ description }) =>
        typeof description === "string" &&
        /contact your administrator for usage details/i.test(description),
    )
  ) {
    return {
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message:
          "Google does not report remaining quota for this account. Ask your administrator for usage details.",
      }),
      externalUsage: {
        label: "Antigravity quota",
        url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
      },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label:
          window && family.toLowerCase() === "gemini"
            ? window.label
            : `${family} ${window?.kind ?? (bucket.name?.trim() || "quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly appDataDirectory?: string | undefined;
  readonly managesProfileConfig?: boolean | undefined;
  readonly storageMode?: AntigravitySettings["storageMode"] | undefined;
  readonly userHome?: string | undefined;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const managesProfileConfig = input.managesProfileConfig !== false;
  const allowsHostKeychainFallback =
    input.storageMode !== undefined ? input.storageMode === "shared" : !managesProfileConfig;
  const profile = input.appDataDirectory ?? path.join(input.profileDirectory, "antigravity-acp");
  const legacy = "antigravity-oauth-token";
  const unified = `${legacy}-unified`;
  const marker = `${unified}-session`;
  const allowUnified = ["", "1", "true", "on"].includes(
    (input.environment.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  // agy 1.5.30+ can keep both accounts; the session marker selects unified, while shared CLI stores
  // that only ever signed in with unified may have unified without a legacy fallback.
  const activeToken = Effect.gen(function* () {
    if (allowUnified && (yield* fs.exists(path.join(profile, marker)))) return unified;
    if (yield* fs.exists(path.join(profile, legacy))) return legacy;
    if (allowUnified && !managesProfileConfig && (yield* fs.exists(path.join(profile, unified)))) {
      return unified;
    }
    return undefined;
  });
  const tokenIdentity = Effect.fn("AntigravityUsage.tokenIdentity")(function* (file: string) {
    const text = yield* fs.readFileString(file);
    // The CLI can report an address absent from the file. Keep it only for these exact contents.
    const fingerprint = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)),
    );
    const email =
      Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined;
    return { email, fingerprint };
  });
  let lastRead:
    | {
        token: string;
        fingerprint: string;
        email: string | undefined;
      }
    | undefined;

  // Older builds left a copy in the persistent usage home.
  const removeOldCopy = fs
    .remove(path.join(input.profileDirectory, "usage-home", ".gemini", "antigravity-cli", legacy), {
      force: true,
    })
    .pipe(Effect.ignore);

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    yield* removeOldCopy;
    const token = yield* activeToken;
    const hasTokenFile =
      token !== undefined && (token !== unified || (yield* fs.exists(path.join(profile, token))));
    // Isolated and custom stores must not fall through to the host OS keyring.
    // Shared mode (official `~/.gemini/antigravity-cli`) allows official OS keyring sign-in
    // across Windows Credential Manager, macOS Keychain, and Linux Secret Service when no disk token exists.
    const useHostKeyringFallback = !hasTokenFile && allowsHostKeychainFallback;
    if (!hasTokenFile && !useHostKeyringFallback) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    const usageHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const logFile = path.join(usageHome, "usage.log");
    let stored: { readonly email: string | undefined; readonly fingerprint: string } | undefined;
    if (hasTokenFile && token !== undefined) {
      const dir = path.join(usageHome, ".gemini", "antigravity-cli");
      yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
      const copy = path.join(dir, token);
      yield* fs.copyFile(path.join(profile, token), copy);
      yield* fs.chmod(copy, 0o600);
      if (token === unified) yield* fs.writeFileString(path.join(dir, marker), "");
      stored = yield* tokenIdentity(copy);
    }
    const effectiveHome =
      useHostKeyringFallback && platform !== "win32"
        ? (input.userHome ?? input.environment.HOME ?? usageHome)
        : usageHome;
    const env = antigravityUsageEnvironment(
      platform,
      input.environment,
      effectiveHome,
      caBundlePath,
      {
        useHostKeychain: useHostKeyringFallback,
      },
    );
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(executable.executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    // The CLI used a private copy. A session may have replaced the original while it ran,
    // even when neither credential carries an email.
    if (
      hasTokenFile &&
      token !== undefined &&
      stored !== undefined &&
      ((yield* activeToken) !== token ||
        (yield* tokenIdentity(path.join(profile, token))).fingerprint !== stored.fingerprint)
    ) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }
    if (!hasTokenFile && (yield* activeToken) !== undefined) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }
    if (Number(exitCode) === 0) {
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt);
      if (!limits.windows.length) return limits;

      // The JSON omits identity; prefer this invocation's auth log over a token file without an email.
      const log = yield* collectUint8StreamText({
        stream: fs.stream(logFile, { bytesToRead: 256 * 1024 }),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const email =
        log?.text.match(
          /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
        )?.[1] ?? stored?.email;
      lastRead =
        hasTokenFile && token !== undefined && stored !== undefined
          ? { token, fingerprint: stored.fingerprint, email }
          : { token: "keychain", fingerprint: email ?? "keychain", email };
      return { ...limits, cliEmail: email };
    }
    if (/please sign in/i.test(stderr.text)) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business")
        return undefined;
      const token = yield* activeToken;
      if (token === undefined) {
        return allowsHostKeychainFallback && lastRead?.token === "keychain"
          ? lastRead.email
          : undefined;
      }
      const stored = yield* tokenIdentity(path.join(profile, token));
      return lastRead && lastRead.token === token && lastRead.fingerprint === stored.fingerprint
        ? lastRead.email
        : stored.email;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    clear: Effect.gen(function* () {
      lastRead = undefined;
      yield* removeOldCopy;
    }),
  };
});
