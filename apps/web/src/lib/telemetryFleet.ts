import { setClientLabsReader, setClientTelemetryTier } from "~/cloud/publicConfig";

// T3 Code S permanently disables official telemetry, relay tracing consent, and client error reporting.
setClientLabsReader(() => []);
setClientTelemetryTier("off");

/** Keeps client telemetry locked to off for the session. */
export function startTelemetry(): () => void {
  setClientTelemetryTier("off");
  return () => {};
}
