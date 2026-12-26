// oxlint-disable effecttsgo/node-builtin-import -- Electron event adapter owns a streamed file and its checksum; Effect wraps this boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { compareSemverVersions } from "@t3tools/shared/semver";
import { isT3CodeSVersion } from "@t3tools/shared/t3CodeSUpdates";

interface DmgRelease {
  version: string;
  releaseNotes: string;
  releaseDate: string;
  file: { url: string; size: number; sha256: string };
}

interface MacDmgUpdaterOptions {
  currentVersion: string;
  arch: string;
  downloadsDirectory: string;
  feedUrl: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  reveal: (file: string) => void;
}

const secureUrl = (value: string): URL => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("The Mac update source must use HTTPS without credentials.");
  }
  return url;
};

/** Manual distribution: never invokes Squirrel, mounts a disk, replaces an app, or quits. */
export class MacDmgUpdater extends NodeEvents.EventEmitter {
  private release: DmgRelease | undefined;
  private downloaded: { path: string; sha256: string; size: number } | undefined;
  private feedUrl: string;
  private busy = false;

  private readonly options: MacDmgUpdaterOptions;
  constructor(options: MacDmgUpdaterOptions) {
    super();
    this.options = options;
    this.feedUrl = options.feedUrl;
  }

  setFeedURL(url: string): void {
    const base = secureUrl(url);
    this.feedUrl = base.pathname.endsWith(".json")
      ? base.href
      : `${base.href.replace(/\/$/, "")}/macos-latest.json`;
  }

  async checkForUpdates(): Promise<void> {
    if (this.busy) throw new Error("A Mac update operation is already running.");
    this.busy = true;
    try {
      this.emit("checking-for-update");
      const response = await this.options.fetch(secureUrl(this.feedUrl).href, {
        signal: AbortSignal.timeout(30_000),
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`Mac update manifest request failed (${response.status}).`);
      const body = await response.text();
      if (body.length > 256_000) throw new Error("Mac update manifest is too large.");
      const data = JSON.parse(body);
      const file = data?.files?.[this.options.arch];
      if (
        data?.schemaVersion !== 1 ||
        typeof data.version !== "string" ||
        !isT3CodeSVersion(data.version) ||
        typeof file?.url !== "string" ||
        !Number.isSafeInteger(file.size) ||
        file.size <= 0 ||
        file.size > 2_147_483_648 ||
        typeof file.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/i.test(file.sha256)
      ) {
        throw new Error("Invalid Mac update manifest or no DMG for this architecture.");
      }
      const url = secureUrl(file.url);
      if (!/^T3-Code-S-[a-zA-Z0-9.-]+\.dmg$/.test(NodePath.posix.basename(url.pathname))) {
        throw new Error("Invalid Mac update DMG filename.");
      }
      const release: DmgRelease = {
        version: data.version,
        releaseNotes: typeof data.releaseNotes === "string" ? data.releaseNotes : "",
        releaseDate: typeof data.releaseDate === "string" ? data.releaseDate : "",
        file: { url: url.href, size: file.size, sha256: file.sha256.toLowerCase() },
      };
      const available = compareSemverVersions(release.version, this.options.currentVersion) > 0;
      this.release = available ? release : undefined;
      this.emit(available ? "update-available" : "update-not-available", release);
    } finally {
      this.busy = false;
    }
  }

  async downloadUpdate(): Promise<void> {
    const release = this.release;
    if (!release) throw new Error("Check for a newer Mac release before downloading.");
    if (this.busy) throw new Error("A Mac update operation is already running.");
    this.busy = true;
    let temporaryDirectory: string | undefined;
    try {
      await NodeFSP.mkdir(this.options.downloadsDirectory, { recursive: true });
      temporaryDirectory = await NodeFSP.mkdtemp(
        NodePath.join(this.options.downloadsDirectory, ".t3-code-s-"),
      );
      const temporaryFile = NodePath.join(temporaryDirectory, "download.part");
      const response = await this.options.fetch(release.file.url, {
        signal: AbortSignal.timeout(30 * 60_000),
      });
      if (!response.ok || !response.body)
        throw new Error(`DMG download failed (${response.status}).`);
      if (response.url) secureUrl(response.url);
      const handle = await NodeFSP.open(temporaryFile, "wx", 0o600);
      const hash = NodeCrypto.createHash("sha256");
      let received = 0;
      try {
        for await (const bytes of response.body) {
          received += bytes.byteLength;
          if (received > release.file.size) throw new Error("DMG exceeds its declared size.");
          hash.update(bytes);
          // FileHandle.write may write fewer bytes than requested.
          let offset = 0;
          while (offset < bytes.byteLength) {
            const written = await handle.write(bytes, offset, bytes.byteLength - offset);
            if (written.bytesWritten === 0) throw new Error("Unable to write the DMG download.");
            offset += written.bytesWritten;
          }
          this.emit("download-progress", {
            percent: Math.min(99, (received / release.file.size) * 100),
          });
        }
        if (received !== release.file.size || hash.digest("hex") !== release.file.sha256) {
          throw new Error("DMG size or SHA-256 verification failed. Download it again.");
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      const filename = NodePath.posix.basename(new URL(release.file.url).pathname);
      let destination = "";
      for (let suffix = 0; suffix < 1000; suffix++) {
        destination = NodePath.join(
          this.options.downloadsDirectory,
          suffix === 0 ? filename : `${filename.slice(0, -4)} (${suffix}).dmg`,
        );
        try {
          await NodeFSP.copyFile(temporaryFile, destination, NodeFSP.constants.COPYFILE_EXCL);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || suffix === 999) throw error;
        }
      }
      this.downloaded = { path: destination, sha256: release.file.sha256, size: release.file.size };
      this.emit("download-progress", { percent: 100 });
      this.emit("update-downloaded", { ...release, downloadedFile: destination });
    } finally {
      if (temporaryDirectory)
        await NodeFSP.rm(temporaryDirectory, { recursive: true, force: true });
      this.busy = false;
    }
  }

  async revealDownloadedUpdate(): Promise<void> {
    if (!this.downloaded) throw new Error("Download the Mac DMG first.");
    const hash = NodeCrypto.createHash("sha256");
    let size = 0;
    for await (const bytes of NodeFS.createReadStream(this.downloaded.path)) {
      size += bytes.length;
      hash.update(bytes);
    }
    if (size !== this.downloaded.size || hash.digest("hex") !== this.downloaded.sha256) {
      throw new Error("The saved DMG has changed. Download it again.");
    }
    this.options.reveal(this.downloaded.path);
  }
}
