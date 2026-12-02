// @effect-diagnostics nodeBuiltinImport:off -- Establish the isolated profile before Electron loads any application modules.
const lab = require("../../../homecluster.config.json");
const os = require("node:os");
const path = require("node:path");
const labHome = path.join(os.homedir(), lab.dataDirectoryName);
require("node:fs").mkdirSync(path.join(labHome, "codex"), { recursive: true });
Object.assign(process.env, {
  T3CODE_DESKTOP_APP_USER_MODEL_ID: lab.appId,
  T3CODE_HOME: labHome,
  CODEX_HOME: path.join(labHome, "codex"),
  T3CODE_PORT: process.env.HOMECLUSTER_SESSIONS_PORT || "13917",
  T3CODE_RELAY_URL: lab.relay,
  T3CODE_HOSTED_APP_URL: lab.hostedAppUrl,
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: lab.clientId,
  T3CODE_CLERK_PUBLISHABLE_KEY:
    "pk_test_" + Buffer.from(new URL(lab.relay).hostname + "$").toString("base64"),
  T3CODE_DISABLE_AUTO_UPDATE: "true",
  T3CODE_TELEMETRY_ENABLED: "false",
  DO_NOT_TRACK: "1",
  OTEL_SDK_DISABLED: "true",
});
require("./compileCache.cjs");
require("./main.cjs");
