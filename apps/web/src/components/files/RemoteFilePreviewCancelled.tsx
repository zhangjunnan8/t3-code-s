import { T, useMessages, Var } from "gt-react";

import { Button } from "~/components/ui/button";
import { useFormattingLocale } from "~/i18n/I18nProvider";

import { formatRemoteFileSizeLabel } from "./remoteFileTransferGuard";

export function RemoteFilePreviewCancelled(props: {
  readonly hostName: string;
  readonly fileName: string;
  readonly sizeBytes?: number | undefined;
  readonly onContinue: () => void;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const sizeLabel = formatRemoteFileSizeLabel(props.sizeBytes, m, locale);

  return (
    <div
      role="status"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs leading-relaxed"
    >
      <div className="space-y-1">
        <p className="font-medium text-foreground">
          <T>Remote file preview cancelled</T>
        </p>
        <p className="text-muted-foreground">
          <T>
            Source host: <Var>{props.hostName}</Var>
          </T>
        </p>
        <p className="max-w-md break-all text-muted-foreground">
          <T>
            File: <Var>{props.fileName}</Var>
          </T>
        </p>
        <p className="text-muted-foreground tabular-nums">
          <T>
            Size: <Var>{sizeLabel}</Var>
          </T>
        </p>
      </div>
      <Button type="button" size="xs" variant="outline" onClick={props.onContinue}>
        <T>Continue preview</T>
      </Button>
    </div>
  );
}
