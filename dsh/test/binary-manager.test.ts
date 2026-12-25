import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  BinaryManager,
  getCachedBinaryPath,
  mapPlatformAssetName,
} from "../src/host/binary-manager.ts";
import type { BinaryStatus } from "../src/shared/types.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("BinaryManager", () => {
  it("downloads from mock GitHub Release, verifies SHA256SUMS, caches, and shares concurrent downloads", async () => {
    const dshHome = createTempDir("dsh-bin-ok-");
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const payload = Buffer.from("#!/bin/sh\necho ok\n", "utf8");
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const sumsBody = `${expectedSha}  ${assetName}\n`;

    let binaryRequests = 0;
    let sumsRequests = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/SHA256SUMS") {
          sumsRequests += 1;
          return new Response(sumsBody, { status: 200 });
        }
        if (url.pathname === `/${assetName}`) {
          binaryRequests += 1;
          await Bun.sleep(40);
          return new Response(payload, {
            status: 200,
            headers: { "content-length": String(payload.byteLength) },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const statuses: BinaryStatus[] = [];
      const manager = new BinaryManager({
        dshHome,
        version: "v0.1.0",
        releaseBaseUrl: `http://127.0.0.1:${server.port}`,
        env: {},
        onStatusChange: (s) => statuses.push(s),
      });

      // Concurrent calls must share one in-flight download
      const [p1, p2, p3] = await Promise.all([
        manager.ensureBinary(),
        manager.ensureBinary(),
        manager.ensureBinary(),
      ]);

      const expectedCachePath = getCachedBinaryPath(dshHome, "v0.1.0", process.platform);
      expect(p1).toBe(expectedCachePath);
      expect(p2).toBe(expectedCachePath);
      expect(p3).toBe(expectedCachePath);
      expect(binaryRequests).toBe(1);
      expect(sumsRequests).toBe(1);
      expect(fs.existsSync(expectedCachePath)).toBe(true);
      expect(fs.readFileSync(expectedCachePath)).toEqual(payload);

      if (process.platform !== "win32") {
        const mode = fs.statSync(expectedCachePath).mode & 0o777;
        expect(mode & 0o111).toBeGreaterThan(0);
      }

      expect(statuses.some((s) => s.state === "downloading")).toBe(true);
      expect(statuses.some((s) => s.state === "verifying")).toBe(true);
      expect(manager.getStatus().state).toBe("ready");
      expect(manager.getStatus().source).toBe("download");

      // Subsequent call hits cache with zero extra HTTP requests
      const p4 = await manager.ensureBinary();
      expect(p4).toBe(expectedCachePath);
      expect(binaryRequests).toBe(1);
      expect(sumsRequests).toBe(1);
      expect(manager.getStatus().source).toBe("cache");
    } finally {
      server.stop(true);
    }
  });

  it("fails closed on SHA-256 mismatch and immediately deletes the .tmp file", async () => {
    const dshHome = createTempDir("dsh-bin-bad-");
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const tamperedPayload = Buffer.from("tampered-binary-content", "utf8");
    const wrongSha = "0".repeat(64);
    const sumsBody = `${wrongSha}  ${assetName}\n`;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/SHA256SUMS") {
          return new Response(sumsBody, { status: 200 });
        }
        if (url.pathname === `/${assetName}`) {
          return new Response(tamperedPayload, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const manager = new BinaryManager({
        dshHome,
        version: "v0.1.0",
        releaseBaseUrl: `http://127.0.0.1:${server.port}`,
        env: {},
      });

      await expect(manager.ensureBinary()).rejects.toThrow(/SHA-256 checksum mismatch/);
      expect(manager.getStatus().state).toBe("error");

      const cachePath = getCachedBinaryPath(dshHome, "v0.1.0", process.platform);
      expect(fs.existsSync(cachePath)).toBe(false);

      const cacheDir = path.dirname(cachePath);
      if (fs.existsSync(cacheDir)) {
        const leftovers = fs.readdirSync(cacheDir);
        expect(leftovers).toEqual([]);
      }
    } finally {
      server.stop(true);
    }
  });

  it("resolves custom binaryPath before AGENT_REMOTE_BIN and cache", async () => {
    const dshHome = createTempDir("dsh-bin-prio-");
    const customBin = path.join(dshHome, "custom-agent-remote");
    const envBin = path.join(dshHome, "env-agent-remote");
    fs.writeFileSync(customBin, "custom", { mode: 0o755 });
    fs.writeFileSync(envBin, "env", { mode: 0o755 });

    const m1 = new BinaryManager({
      dshHome,
      binaryPath: customBin,
      env: { AGENT_REMOTE_BIN: envBin },
    });
    expect(await m1.ensureBinary()).toBe(customBin);
    expect(m1.getStatus().source).toBe("custom");

    const m2 = new BinaryManager({
      dshHome,
      env: { AGENT_REMOTE_BIN: envBin },
    });
    expect(await m2.ensureBinary()).toBe(envBin);
    expect(m2.getStatus().source).toBe("env");
  });
});

describe("packaged CLI", () => {
  it("extracts a verified executable once and rejects modified cache entries", async () => {
    const { packagedBinary } = await import("../src/host/packaged-binary.ts");
    const { zstdCompressSync } = await import("node:zlib");
    const root = createTempDir("device-native-");
    const manifest = path.join(root, "manifest.json");
    const data = Buffer.from("agent-remote");
    const sha256 = createHash("sha256").update(data).digest("hex");
    fs.writeFileSync(manifest, JSON.stringify({
      version: "1.0.0", platforms: { "linux-x64": { size: data.length, sha256 } },
    }));
    fs.writeFileSync(path.join(root, "agent-remote.zst"), zstdCompressSync(data));
    const bin = packagedBinary(root, "linux", "x64", manifest)!;
    expect(fs.readFileSync(await bin.install())).toEqual(data);
    if (process.platform !== "win32") expect(fs.statSync(bin.executable).mode & 0o777).toBe(0o700);
    expect(await bin.install()).toBe(bin.executable);
    fs.writeFileSync(bin.executable, "tampered");
    await expect(bin.install()).rejects.toThrow(/checksum mismatch/);
    expect(() => packagedBinary(root, "linux", "arm64", manifest)).toThrow(/linux-arm64/);
  });

  it("rejects a broken payload or missing optional package without using a download", async () => {
    const { packagedBinary } = await import("../src/host/packaged-binary.ts");
    const root = createTempDir("device-native-");
    const manifest = path.join(root, "manifest.json");
    const entry = { sha256: "0".repeat(64), size: 42 };
    fs.writeFileSync(manifest, JSON.stringify({ version: "1", platforms: { "linux-x64": entry } }));
    fs.writeFileSync(path.join(root, "agent-remote.zst"), "broken");
    const bin = packagedBinary(root, "linux", "x64", manifest)!;
    await expect(bin.install()).rejects.toThrow();
    expect(fs.readdirSync(path.dirname(bin.executable))).toEqual([]);
    fs.writeFileSync(manifest, JSON.stringify({
      version: "1", platforms: { "linux-x64": { ...entry, package: "dsh-agent-share-linux-x64" } },
    }));
    await expect(packagedBinary(root, "linux", "x64", manifest)!.install()).rejects.toThrow(/optional dependencies/);
  });
});
