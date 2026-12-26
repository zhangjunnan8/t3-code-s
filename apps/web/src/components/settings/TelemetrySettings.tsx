import { TIER_LABELS } from "~/lib/telemetryFleet.logic";
import { useGT, useMessages } from "gt-react";

import { managedTelemetryOffMessage, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** T3 Code S permanently disables telemetry on this device and all connected hosts. */
export function TelemetrySettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const primaryPolicy = usePrimaryManagedPolicy();
  const telemetryOff = managedTelemetryOffMessage(primaryPolicy, m);

  return (
    <SettingsRow
      {...setting("telemetry")}
      description={
        telemetryOff === undefined
          ? gt`T3 Code S does not collect or upload usage data.`
          : gt`T3 Code S does not collect or upload usage data. ${{ telemetryOff }}`
      }
      control={
        <div className="w-full sm:w-40">
          <Select value="off" disabled>
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt`Telemetry level`}>
              <SelectValue>{m(TIER_LABELS.off)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="off">{m(TIER_LABELS.off)}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
      }
    />
  );
}
