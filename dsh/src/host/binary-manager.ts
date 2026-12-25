import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_BINARY_VERSION,
  DEFAULT_RELEASE_BASE_URL,
  type BinaryStatus,
} from "../shared/types.ts";

export interface BinaryManagerOptions {
  dshHome?: string;
  binaryPath?: string;
  version?: string;
  releaseBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  onStatusChange?: (status: BinaryStatus) => void;
}

export function resolveDshHome(
  explicitHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = explicitHome?.trim() || env.DSH_HOME?.trim();
  if (candidate) {
    return path.resolve(candidate);
  }
  return path.join(os.homedir(), ".dsh");
}

export function mapPlatformAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "linux" && arch === "x64") {
    return "agent-remote-linux-x64";
  }
  if (platform === "linux" && arch === "arm64") {
    return "agent-remote-linux-arm64";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "agent-remote-darwin-arm64";
  }
  if (platform === "darwin" && arch === "x64") {
    return "agent-remote-darwin-x64";
  }
  if (platform === "win32" && arch === "x64") {
    return "agent-remote-windows-x64.exe";
  }
  throw new Error(
    `Unsupported platform/arch for agent-remote binary: ${platform}/${arch}`,
  );
}

export function getCachedBinaryPath(
  dshHome: string,
  version: string = DEFAULT_BINARY_VERSION,
  platform: NodeJS.Platform = process.platform,
): string {
  const safeVersion = version.trim().replace(/[^a-zA-Z0-9._-]+/g, "_") || DEFAULT_BINARY_VERSION;
  const filename = platform === "win32" ? "agent-remote.exe" : "agent-remote";
  return path.join(dshHome, "cache", "agent-remote", safeVersion, filename);
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const rawName = match[2]!.trim();
    const baseName = path.basename(rawName);
    map.set(rawName, hash);
    map.set(baseName, hash);
  }
  return map;
}

function isUsableBinaryFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function joinUrl(baseUrl: string, asset: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${asset.replace(/^\/+/, "")}`;
}

export class BinaryManager {
  private dshHome: string;
  private customBinaryPath: string | undefined;
  private version: string;
  private releaseBaseUrl: string;
  private platform: NodeJS.Platform;
  private arch: string;
  private env: NodeJS.ProcessEnv;
  private fetchImpl: typeof fetch;
  private onStatusChange?: (status: BinaryStatus) => void;

  private status: BinaryStatus;
  private inflight: Promise<string> | null = null;

  constructor(options: BinaryManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.dshHome = resolveDshHome(options.dshHome, this.env);
    this.customBinaryPath = options.binaryPath?.trim() || undefined;
    this.version = options.version?.trim() || DEFAULT_BINARY_VERSION;
    this.releaseBaseUrl = options.releaseBaseUrl?.trim() || DEFAULT_RELEASE_BASE_URL;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onStatusChange = options.onStatusChange;

    this.status = {
      state: "idle",
      binaryPath: null,
      version: this.version,
      source: null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      error: null,
    };
  }

  getStatus(): BinaryStatus {
    return { ...this.status };
  }

  /**
   * Synchronously resolves an already-available local binary (custom path, `AGENT_REMOTE_BIN`,
   * or cached download) without triggering any network download.
   */
  resolveExistingBinaryPath(): string | null {
    const candidates = [
      this.status.binaryPath,
      this.customBinaryPath ? path.resolve(this.customBinaryPath) : undefined,
      this.env.AGENT_REMOTE_BIN?.trim()
        ? path.resolve(this.env.AGENT_REMOTE_BIN.trim())
        : undefined,
      getCachedBinaryPath(this.dshHome, this.version, this.platform),
    ];
    for (const candidate of candidates) {
      if (candidate && isUsableBinaryFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * Synchronously marks an already-available local binary as `ready` without any network call.
   */
  syncExistingBinary(): string | null {
    if (this.customBinaryPath) {
      const resolved = path.resolve(this.customBinaryPath);
      if (isUsableBinaryFile(resolved)) {
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "custom",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }
    }
    const envBin = this.env.AGENT_REMOTE_BIN?.trim();
    if (envBin) {
      const resolved = path.resolve(envBin);
      if (isUsableBinaryFile(resolved)) {
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "env",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }
    }
    const cachePath = getCachedBinaryPath(this.dshHome, this.version, this.platform);
    if (isUsableBinaryFile(cachePath)) {
      this.updateStatus({
        state: "ready",
        binaryPath: cachePath,
        source: "cache",
        downloadedBytes: 0,
        totalBytes: null,
        percent: 100,
        error: null,
      });
      return cachePath;
    }
    return null;
  }

  configure(patch: {
    binaryPath?: string;
    version?: string;
    releaseBaseUrl?: string;
  }): void {
    if (patch.binaryPath !== undefined) {
      this.customBinaryPath = patch.binaryPath.trim() || undefined;
    }
    if (patch.version !== undefined) {
      this.version = patch.version.trim() || DEFAULT_BINARY_VERSION;
    }
    if (patch.releaseBaseUrl !== undefined) {
      this.releaseBaseUrl = patch.releaseBaseUrl.trim() || DEFAULT_RELEASE_BASE_URL;
    }
    this.updateStatus({
      version: this.version,
    });
  }

  private updateStatus(patch: Partial<BinaryStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
    };
    this.onStatusChange?.({ ...this.status });
  }

  async ensureBinary(): Promise<string> {
    if (this.inflight) {
      return this.inflight;
    }

    const promise = this.resolveOrDownload().finally(() => {
      if (this.inflight === promise) {
        this.inflight = null;
      }
    });
    this.inflight = promise;
    return promise;
  }

  private async resolveOrDownload(): Promise<string> {
    this.updateStatus({
      state: "checking",
      error: null,
      version: this.version,
    });

    try {
      // 1. Custom binaryPath from settings
      if (this.customBinaryPath) {
        const resolved = path.resolve(this.customBinaryPath);
        if (!isUsableBinaryFile(resolved)) {
          throw new Error(`Configured binaryPath does not exist or is not a file: ${resolved}`);
        }
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "custom",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }

      // 2. AGENT_REMOTE_BIN environment variable
      const envBin = this.env.AGENT_REMOTE_BIN?.trim();
      if (envBin) {
        const resolved = path.resolve(envBin);
        if (!isUsableBinaryFile(resolved)) {
          throw new Error(`AGENT_REMOTE_BIN does not exist or is not a file: ${resolved}`);
        }
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "env",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }

      // 3. Cached binary under $DSH_HOME/cache/agent-remote/<version>/agent-remote[.exe]
      const cachePath = getCachedBinaryPath(this.dshHome, this.version, this.platform);
      if (isUsableBinaryFile(cachePath)) {
        this.updateStatus({
          state: "ready",
          binaryPath: cachePath,
          source: "cache",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return cachePath;
      }

      // 4. Download from GitHub Release and verify SHA256SUMS (Fail-Closed)
      const assetName = mapPlatformAssetName(this.platform, this.arch);
      const sumsUrl = joinUrl(this.releaseBaseUrl, "SHA256SUMS");
      const binaryUrl = joinUrl(this.releaseBaseUrl, assetName);

      this.updateStatus({
        state: "downloading",
        downloadedBytes: 0,
        totalBytes: null,
        percent: 0,
        error: null,
      });

      const sumsRes = await this.fetchImpl(sumsUrl);
      if (!sumsRes.ok) {
        throw new Error(
          `Failed to download SHA256SUMS from ${sumsUrl} (HTTP ${sumsRes.status})`,
        );
      }
      const sumsText = await sumsRes.text();
      const checksums = parseSha256Sums(sumsText);
      const expectedHash = checksums.get(assetName);
      if (!expectedHash) {
        throw new Error(`SHA256SUMS does not contain an entry for "${assetName}"`);
      }

      const binRes = await this.fetchImpl(binaryUrl);
      if (!binRes.ok) {
        throw new Error(
          `Failed to download ${assetName} from ${binaryUrl} (HTTP ${binRes.status})`,
        );
      }

      const contentLengthHeader = binRes.headers.get("content-length");
      const parsedTotal = contentLengthHeader ? Number(contentLengthHeader) : NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;

      const cacheDir = path.dirname(cachePath);
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
      const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;

      const hasher = createHash("sha256");
      let downloadedBytes = 0;

      try {
        const fd = fs.openSync(tmpPath, "w", 0o600);
        try {
          if (binRes.body) {
            const reader = binRes.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                fs.writeSync(fd, value);
                hasher.update(value);
                downloadedBytes += value.byteLength;
                const percent =
                  totalBytes !== null
                    ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
                    : null;
                this.updateStatus({
                  state: "downloading",
                  downloadedBytes,
                  totalBytes,
                  percent,
                });
              }
            }
          } else {
            const buf = new Uint8Array(await binRes.arrayBuffer());
            fs.writeSync(fd, buf);
            hasher.update(buf);
            downloadedBytes = buf.byteLength;
            this.updateStatus({
              state: "downloading",
              downloadedBytes,
              totalBytes: totalBytes ?? downloadedBytes,
              percent: 100,
            });
          }
        } finally {
          fs.closeSync(fd);
        }

        this.updateStatus({
          state: "verifying",
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          percent: 100,
        });

        const actualHash = hasher.digest("hex").toLowerCase();
        if (actualHash !== expectedHash) {
          throw new Error(
            `SHA-256 checksum mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}`,
          );
        }

        if (this.platform !== "win32") {
          fs.chmodSync(tmpPath, 0o755);
        }
        fs.renameSync(tmpPath, cachePath);

        this.updateStatus({
          state: "ready",
          binaryPath: cachePath,
          source: "download",
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          percent: 100,
          error: null,
        });
        return cachePath;
      } catch (err) {
        try {
          if (fs.existsSync(tmpPath)) {
            fs.unlinkSync(tmpPath);
          }
        } catch {
          // Best-effort cleanup of temp file
        }
        throw err;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.updateStatus({
        state: "error",
        error: message,
      });
      throw err;
    }
  }
}
