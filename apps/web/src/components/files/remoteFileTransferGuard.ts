import { useAtomValue } from "@effect/atom-react";
import type { ConnectionTarget, EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ConfirmDialogOptions } from "@t3tools/contracts/ipc";
import {
  DEFAULT_REMOTE_FILE_CONFIRM_THRESHOLD_MB,
  MAX_REMOTE_FILE_CONFIRM_THRESHOLD_MB,
  MIN_REMOTE_FILE_CONFIRM_THRESHOLD_MB,
} from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { getClientSettings } from "~/hooks/useSettings";
import { getFormattingLocale } from "~/i18n/runtime";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { isClientHostEnvironment } from "~/state/clientHostEnvironment";
import { environmentPresentations } from "~/state/presentation";
import { hostEnvironmentIdAtom, readHostEnvironmentId } from "~/state/primaryEnvironment";

const NO_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null);

export const BYTES_PER_MEGABYTE = 1024 * 1024;

export type RemoteFileTransferIntent = "preview" | "download";

export type RemoteHeadFetch = (
  input: string,
  init: { readonly method: "HEAD"; readonly signal?: AbortSignal },
) => Promise<Pick<Response, "ok" | "status" | "headers">>;

export interface RemoteFileEnvironmentCheckOptions {
  readonly hostEnvironmentId?: string | null;
  readonly target?: ConnectionTarget | null;
  readonly isDesktopRenderer?: boolean;
}

export interface RemoteFileSizeProbeResult {
  readonly status: "sized" | "unknown" | "not-found";
  readonly sizeBytes?: number | undefined;
  readonly resolvedUrl?: string | undefined;
}

export type RemoteFileTransferDecision =
  | {
      readonly allowed: true;
      readonly confirmedByUser: boolean;
      readonly allowLargeFile: boolean;
      readonly notFoundFallback?: boolean | undefined;
      readonly hostName?: string | undefined;
      readonly fileName?: string | undefined;
      readonly sizeBytes?: number | undefined;
      readonly resolvedUrl?: string | undefined;
    }
  | {
      readonly allowed: false;
      readonly cancelled: true;
      readonly hostName: string;
      readonly fileName: string;
      readonly sizeBytes?: number | undefined;
      readonly resolvedUrl?: string | undefined;
    };

export type RemoteFileActionResult<T> =
  | {
      readonly status: "completed";
      readonly decision: Extract<RemoteFileTransferDecision, { readonly allowed: true }>;
      readonly value: T;
    }
  | {
      readonly status: "cancelled";
      readonly decision: Extract<RemoteFileTransferDecision, { readonly allowed: false }>;
    };

const NOT_FOUND_ASSET_ERROR_TAGS = new Set([
  "AssetWorkspaceAssetNotFoundError",
  "AssetAttachmentNotFoundError",
  "AssetWorkspacePathValidationError",
]);

const inFlightGuards = new Map<string, Promise<RemoteFileTransferDecision>>();
const inFlightActions = new Map<string, Promise<RemoteFileActionResult<unknown>>>();

function makeRemoteFileTransferKey(
  intent: RemoteFileTransferIntent,
  environmentId: EnvironmentId,
  targetKey: string,
): string {
  return `${intent}:${environmentId}:${targetKey}`;
}

function normalizeRemoteFileConfirmThresholdMb(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_REMOTE_FILE_CONFIRM_THRESHOLD_MB;
  }
  return Math.min(
    MAX_REMOTE_FILE_CONFIRM_THRESHOLD_MB,
    Math.max(MIN_REMOTE_FILE_CONFIRM_THRESHOLD_MB, Math.trunc(value)),
  );
}

export function shouldConfirmRemoteFileTransfer(
  sizeBytes: number | undefined,
  thresholdMb: number,
): boolean {
  const normalizedThresholdMb = normalizeRemoteFileConfirmThresholdMb(thresholdMb);
  const thresholdBytes = normalizedThresholdMb * BYTES_PER_MEGABYTE;
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return true;
  }
  return sizeBytes >= thresholdBytes;
}

function parseContentRangeTotal(header: string | null): number | undefined {
  if (!header) return undefined;
  const match = /^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i.exec(header.trim());
  if (!match) return undefined;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

export function parseRemoteFileSizeFromResponse(
  response: Pick<Response, "ok" | "status" | "headers">,
): number | undefined {
  if (!response.ok) return undefined;
  const rangeTotal = parseContentRangeTotal(response.headers.get("content-range"));
  if (rangeTotal !== undefined) return rangeTotal;
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") {
    return undefined;
  }
  const contentLength = response.headers.get("content-length")?.trim();
  if (!contentLength || !/^\d+$/.test(contentLength)) return undefined;
  const bytes = Number(contentLength);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

function isAssetNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    NOT_FOUND_ASSET_ERROR_TAGS.has(error._tag)
  );
}

function readSafeHostEnvironmentId(): string | null {
  try {
    const raw: unknown = readHostEnvironmentId();
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

function readSafeEnvironmentTarget(environmentId: EnvironmentId): ConnectionTarget | null {
  try {
    const presentation: unknown = appAtomRegistry.get(
      environmentPresentations.presentationAtom(environmentId),
    );
    if (
      presentation &&
      typeof presentation === "object" &&
      "entry" in presentation &&
      presentation.entry &&
      typeof presentation.entry === "object" &&
      "target" in presentation.entry
    ) {
      return presentation.entry.target as ConnectionTarget;
    }
    const catalog: unknown = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (
      catalog &&
      typeof catalog === "object" &&
      "entries" in catalog &&
      catalog.entries instanceof Map
    ) {
      const entry = catalog.entries.get(environmentId) as
        | { readonly target?: ConnectionTarget }
        | undefined;
      return entry?.target ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

export function isRemoteFileEnvironment(
  environmentId: EnvironmentId | null | undefined,
  options?: RemoteFileEnvironmentCheckOptions,
): boolean {
  if (!environmentId) return false;
  const hostEnvironmentId =
    options?.hostEnvironmentId !== undefined
      ? options.hostEnvironmentId
      : readSafeHostEnvironmentId();
  if (hostEnvironmentId !== null && environmentId === hostEnvironmentId) {
    return false;
  }
  const isDesktopRenderer =
    options?.isDesktopRenderer ??
    (typeof window !== "undefined" && window.desktopBridge !== undefined);
  const target =
    options?.target !== undefined ? options.target : readSafeEnvironmentTarget(environmentId);
  if (!isDesktopRenderer && hostEnvironmentId === null && target === null) {
    return false;
  }
  return !isClientHostEnvironment(environmentId, hostEnvironmentId, target, isDesktopRenderer);
}

export function useIsRemoteFileEnvironment(
  environmentId: EnvironmentId | null | undefined,
): boolean {
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const target = useAtomValue(
    environmentId
      ? environmentPresentations.presentationAtom(environmentId)
      : NO_ENVIRONMENT_PRESENTATION_ATOM,
    (presentation) => presentation?.entry.target ?? null,
  );
  if (!environmentId) return false;
  if (hostEnvironmentId !== null && environmentId === hostEnvironmentId) {
    return false;
  }
  const isDesktopRenderer = typeof window !== "undefined" && window.desktopBridge !== undefined;
  if (!isDesktopRenderer && hostEnvironmentId === null && target === null) {
    return false;
  }
  return !isClientHostEnvironment(environmentId, hostEnvironmentId, target, isDesktopRenderer);
}

function resolveRemoteHostDisplayName(environmentId: EnvironmentId): string {
  const target = readSafeEnvironmentTarget(environmentId);
  const label = target?.label.trim();
  return label || environmentId;
}

export function formatRemoteFileSizeLabel(
  sizeBytes: number | undefined,
  messages: M = mSource,
  locale?: string | undefined,
): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return messages(msg("Unknown"));
  }
  return formatAttachmentSize(sizeBytes, messages, locale ?? getFormattingLocale());
}

export function buildRemoteFileConfirmPrompt(input: {
  readonly intent: RemoteFileTransferIntent;
  readonly hostName: string;
  readonly fileName: string;
  readonly sizeBytes: number | undefined;
  readonly messages?: M | undefined;
  readonly locale?: string | undefined;
}): { readonly message: string; readonly options: ConfirmDialogOptions } {
  const m = input.messages ?? mSource;
  const size = formatRemoteFileSizeLabel(input.sizeBytes, m, input.locale);
  const title =
    input.intent === "preview" ? m(msg("Preview remote file?")) : m(msg("Download remote file?"));
  const confirmLabel =
    input.intent === "preview" ? m(msg("Continue preview")) : m(msg("Continue download"));
  const cancelLabel = m(msg("Cancel"));
  const message = [
    title,
    m(msg`Source host: ${{ host: input.hostName }}`),
    m(msg`File: ${{ fileName: input.fileName }}`),
    m(msg`Size: ${{ size }}`),
  ].join("\n");
  return {
    message,
    options: {
      variant: "default",
      initialFocus: "cancel",
      cancelLabel,
      confirmLabel,
    },
  };
}

export async function probeRemoteFileSize(input: {
  readonly resolveUrl?: (() => Promise<string | null>) | undefined;
  readonly allowNotFoundFallback?: boolean | undefined;
  readonly propagateResolveUrlError?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: RemoteHeadFetch | undefined;
}): Promise<RemoteFileSizeProbeResult> {
  if (!input.resolveUrl) {
    return { status: "unknown" };
  }
  let url: string | null;
  try {
    url = await input.resolveUrl();
  } catch (error) {
    if (input.allowNotFoundFallback && isAssetNotFoundError(error)) {
      return { status: "not-found" };
    }
    if (input.propagateResolveUrlError) {
      throw error;
    }
    return { status: "unknown" };
  }
  if (!url) {
    return { status: "unknown" };
  }
  const fetchImpl: RemoteHeadFetch = input.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(
      url,
      input.signal ? { method: "HEAD", signal: input.signal } : { method: "HEAD" },
    );
    if (input.allowNotFoundFallback && response.status === 404) {
      return { status: "not-found", resolvedUrl: url };
    }
    const sizeBytes = parseRemoteFileSizeFromResponse(response);
    if (sizeBytes !== undefined) {
      return { status: "sized", sizeBytes, resolvedUrl: url };
    }
    return { status: "unknown", resolvedUrl: url };
  } catch (error) {
    if (input.signal?.aborted) {
      throw error;
    }
    return { status: "unknown", resolvedUrl: url };
  }
}

async function defaultConfirmRemoteTransfer(
  message: string,
  options: ConfirmDialogOptions,
): Promise<boolean> {
  const api = readLocalApi();
  if (api) {
    return api.dialogs.confirm(message, options);
  }
  return (await requestConfirmDialog(message, options)) ?? false;
}

export interface GuardRemoteFileTransferOptions {
  readonly intent: RemoteFileTransferIntent;
  readonly environmentId: EnvironmentId | null | undefined;
  readonly targetKey: string;
  readonly fileName: string;
  readonly getFileName?: (() => string) | undefined;
  readonly localFile?: Blob | null | undefined;
  readonly knownSizeBytes?: number | undefined;
  readonly resolveUrl?: (() => Promise<string | null>) | undefined;
  readonly allowNotFoundFallback?: boolean | undefined;
  readonly propagateResolveUrlError?: boolean | undefined;
  readonly thresholdMb?: number | undefined;
  readonly hostName?: string | undefined;
  readonly messages?: M | undefined;
  readonly locale?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: RemoteHeadFetch | undefined;
  readonly confirm?:
    | ((message: string, options: ConfirmDialogOptions) => Promise<boolean>)
    | undefined;
  readonly environmentCheckOptions?: RemoteFileEnvironmentCheckOptions | undefined;
}

export async function guardRemoteFileTransfer(
  options: GuardRemoteFileTransferOptions,
): Promise<RemoteFileTransferDecision> {
  if (
    options.localFile ||
    !options.environmentId ||
    !isRemoteFileEnvironment(options.environmentId, options.environmentCheckOptions)
  ) {
    return {
      allowed: true,
      confirmedByUser: false,
      allowLargeFile: true,
      sizeBytes: options.knownSizeBytes,
    };
  }

  const environmentId = options.environmentId;
  const operationKey = makeRemoteFileTransferKey(options.intent, environmentId, options.targetKey);
  const existing = inFlightGuards.get(operationKey);
  if (existing) {
    return existing;
  }

  const run = (async (): Promise<RemoteFileTransferDecision> => {
    const thresholdMb = normalizeRemoteFileConfirmThresholdMb(
      options.thresholdMb ?? getClientSettings().remoteFileConfirmThresholdMb,
    );
    const probe: RemoteFileSizeProbeResult =
      options.knownSizeBytes !== undefined
        ? { status: "sized", sizeBytes: options.knownSizeBytes }
        : await probeRemoteFileSize({
            resolveUrl: options.resolveUrl,
            allowNotFoundFallback: options.allowNotFoundFallback,
            propagateResolveUrlError: options.propagateResolveUrlError,
            signal: options.signal,
            fetchImpl: options.fetchImpl,
          });

    if (probe.status === "not-found") {
      return {
        allowed: true,
        confirmedByUser: false,
        allowLargeFile: false,
        notFoundFallback: true,
        resolvedUrl: probe.resolvedUrl,
      };
    }

    if (!shouldConfirmRemoteFileTransfer(probe.sizeBytes, thresholdMb)) {
      return {
        allowed: true,
        confirmedByUser: false,
        allowLargeFile: true,
        sizeBytes: probe.sizeBytes,
        resolvedUrl: probe.resolvedUrl,
      };
    }

    const hostName = options.hostName ?? resolveRemoteHostDisplayName(environmentId);
    const fileName = options.getFileName?.() || options.fileName;
    const prompt = buildRemoteFileConfirmPrompt({
      intent: options.intent,
      hostName,
      fileName,
      sizeBytes: probe.sizeBytes,
      messages: options.messages,
      locale: options.locale,
    });
    const confirmImpl = options.confirm ?? defaultConfirmRemoteTransfer;
    const confirmed = await confirmImpl(prompt.message, prompt.options);
    if (!confirmed) {
      return {
        allowed: false,
        cancelled: true,
        hostName,
        fileName,
        sizeBytes: probe.sizeBytes,
        resolvedUrl: probe.resolvedUrl,
      };
    }
    return {
      allowed: true,
      confirmedByUser: true,
      allowLargeFile: true,
      hostName,
      fileName,
      sizeBytes: probe.sizeBytes,
      resolvedUrl: probe.resolvedUrl,
    };
  })();

  inFlightGuards.set(operationKey, run);
  void run.finally(() => {
    if (inFlightGuards.get(operationKey) === run) {
      inFlightGuards.delete(operationKey);
    }
  });
  return run;
}

export async function runGuardedRemoteFileAction<T>(
  options: GuardRemoteFileTransferOptions & {
    readonly action: (
      decision: Extract<RemoteFileTransferDecision, { readonly allowed: true }>,
    ) => Promise<T>;
  },
): Promise<RemoteFileActionResult<T>> {
  if (
    options.localFile ||
    !options.environmentId ||
    !isRemoteFileEnvironment(options.environmentId, options.environmentCheckOptions)
  ) {
    const decision: Extract<RemoteFileTransferDecision, { readonly allowed: true }> = {
      allowed: true,
      confirmedByUser: false,
      allowLargeFile: true,
      sizeBytes: options.knownSizeBytes,
    };
    const value = await options.action(decision);
    return { status: "completed", decision, value };
  }

  const operationKey = makeRemoteFileTransferKey(
    options.intent,
    options.environmentId,
    options.targetKey,
  );
  const existing = inFlightActions.get(operationKey);
  if (existing) {
    return existing as Promise<RemoteFileActionResult<T>>;
  }

  const run = (async (): Promise<RemoteFileActionResult<T>> => {
    const decision = await guardRemoteFileTransfer({
      ...options,
      propagateResolveUrlError: options.propagateResolveUrlError ?? true,
    });
    if (!decision.allowed) {
      return { status: "cancelled", decision };
    }
    const value = await options.action(decision);
    return { status: "completed", decision, value };
  })();

  inFlightActions.set(operationKey, run);
  void run.finally(() => {
    if (inFlightActions.get(operationKey) === run) {
      inFlightActions.delete(operationKey);
    }
  });
  return run;
}

export function resetRemoteFileTransferGuardForTests(): void {
  inFlightGuards.clear();
  inFlightActions.clear();
}
