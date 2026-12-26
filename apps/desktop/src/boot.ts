// Configure the S desktop before Electron reads its application identity.
const product = require("../../../t3-code-s.config.json");
Object.assign(process.env, {
  T3CODE_DESKTOP_APP_USER_MODEL_ID: product.appId,
  T3CODE_PORT: process.env.T3CODE_PORT || process.env.T3CODE_S_PORT || "13917",
  T3CODE_RELAY_URL: product.relay,
  T3CODE_HOSTED_APP_URL: product.hostedAppUrl,
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: product.clientId,
  T3CODE_CLERK_PUBLISHABLE_KEY:
    "pk_test_" + Buffer.from(new URL(product.relay).hostname + "$").toString("base64"),
  T3CODE_DISABLE_AUTO_UPDATE:
    // oxlint-disable-next-line t3code/no-global-process-runtime -- The bootstrap runs before the Effect runtime and config are initialized.
    process.platform === "win32" || process.platform === "darwin" || process.platform === "linux"
      ? process.env.T3CODE_DISABLE_AUTO_UPDATE || "false"
      : "true",
  T3CODE_TELEMETRY_ENABLED: "false",
  DO_NOT_TRACK: "1",
  OTEL_SDK_DISABLED: "true",
});
require("./compileCache.cjs");
require("./main.cjs");
