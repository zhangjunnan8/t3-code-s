export const ANDROID_UPDATE_FEED =
  "https://github.com/zhangjunnan8/t3-code-s/releases/download/update-feed/android-latest.json";
export const ANDROID_APPLICATION_ID = "top.xinytech.t3codes.mobile";

export function httpsUpdateUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new Error("Invalid update URL.");
  const url = new URL(value.trim());
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash) {
    throw new Error("The update source must be an HTTPS URL without credentials or a fragment.");
  }
  return url.href;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Android update manifest.");
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error("Invalid update manifest number.");
  return value;
}

export function parseAndroidUpdate(
  value: unknown,
  installed: { versionCode: number; sdk: number; abis: readonly string[] },
) {
  const manifest = record(value);
  if (manifest.schemaVersion !== 1 || manifest.applicationId !== ANDROID_APPLICATION_ID)
    throw new Error("This update is not for T3 Code S Android.");
  const versionCode = integer(manifest.versionCode, 1, 2147483647);
  if (
    typeof manifest.versionName !== "string" ||
    !/^\d+\.\d+\.\d+-s\.[1-9]\d*$/.test(manifest.versionName)
  )
    throw new Error("Invalid T3 Code S version.");
  const minSdk = integer(manifest.minSdk, 24, 1000);
  if (versionCode <= installed.versionCode) return null;
  if (minSdk > installed.sdk) throw new Error("This update requires a newer Android version.");
  if (!Array.isArray(manifest.files) || manifest.files.length > 10)
    throw new Error("Missing Android update files.");
  const files = manifest.files.map(record);
  const file =
    installed.abis.map((abi) => files.find((entry) => entry.abi === abi)).find(Boolean) ??
    files.find((entry) => entry.abi === "universal");
  if (!file) throw new Error("No update is available for this device architecture.");
  if (typeof file.sha256 !== "string" || !/^[a-f\d]{64}$/i.test(file.sha256))
    throw new Error("Missing APK checksum.");
  return {
    versionName: manifest.versionName,
    versionCode,
    url: httpsUpdateUrl(file.url),
    size: integer(file.size, 1, 512 * 1024 * 1024),
    sha256: file.sha256.toLowerCase(),
    notes: typeof manifest.notes === "string" ? manifest.notes.slice(0, 6000) : "",
  };
}
export type AndroidUpdate = NonNullable<ReturnType<typeof parseAndroidUpdate>>;
