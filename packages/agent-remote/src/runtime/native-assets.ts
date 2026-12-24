import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import mxcFfiLinuxX64 from "../../node_modules/@microsoft/mxc-sdk/bin/x64/libmxc_ffi.so" with { type: "file" };
import mxcLxcExecX64 from "../../node_modules/@microsoft/mxc-sdk/bin/x64/lxc-exec" with { type: "file" };
import mxcFfiLinuxArm64 from "../../node_modules/@microsoft/mxc-sdk/bin/arm64/libmxc_ffi.so" with { type: "file" };
import mxcLxcExecArm64 from "../../node_modules/@microsoft/mxc-sdk/bin/arm64/lxc-exec" with { type: "file" };
import mxcFfiDarwinArm64 from "../../node_modules/@microsoft/mxc-sdk/bin/arm64/libmxc_ffi.dylib" with { type: "file" };
import mxcMacExecArm64 from "../../node_modules/@microsoft/mxc-sdk/bin/arm64/mxc-exec-mac" with { type: "file" };
import mxcFfiWinX64 from "../../node_modules/@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll" with { type: "file" };
import mxcWxcExecX64 from "../../node_modules/@microsoft/mxc-sdk/bin/x64/wxc-exec.exe" with { type: "file" };

const NATIVE_ASSET_VERSION = "0.1.0-mxc1.3.0";

async function resolveEmbeddedKoffiAddon(): Promise<{ triplet: string; source: string } | null> {
  if (process.platform === "linux" && process.arch === "x64") {
    try {
      const mod = await import("@koromix/koffi-linux-x64/linux_x64/koffi.node", {
        with: { type: "file" },
      });
      return { triplet: "linux_x64", source: mod.default };
    } catch {
      return null;
    }
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    try {
      const mod = await import("@koromix/koffi-linux-arm64/linux_arm64/koffi.node", {
        with: { type: "file" },
      });
      return { triplet: "linux_arm64", source: mod.default };
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    try {
      const mod = await import("@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node", {
        with: { type: "file" },
      });
      return { triplet: "darwin_arm64", source: mod.default };
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    try {
      const mod = await import("@koromix/koffi-darwin-x64/darwin_x64/koffi.node", {
        with: { type: "file" },
      });
      return { triplet: "darwin_x64", source: mod.default };
    } catch {
      return null;
    }
  }
  if (process.platform === "win32" && process.arch === "x64") {
    try {
      const mod = await import("@koromix/koffi-win32-x64/win32_x64/koffi.node", {
        with: { type: "file" },
      });
      return { triplet: "win32_x64", source: mod.default };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Extracts the embedded `koffi.node` N-API addon when running in a compiled
 * `$bunfs` binary and configures `process.resourcesPath` so `koffi` locates it
 * without needing `node_modules` on disk.
 */
export async function ensureKoffiAddonExtracted(cacheDir = getNativeCacheDir()): Promise<string | null> {
  if (!isBundledRuntime()) {
    return null;
  }
  const addon = await resolveEmbeddedKoffiAddon();
  if (!addon) {
    return null;
  }
  const targetPath = path.join(cacheDir, "koffi", addon.triplet, "koffi.node");
  extractFileIfNeeded(addon.source, targetPath);
  const proc = process as NodeJS.Process & { resourcesPath?: string };
  if (!proc.resourcesPath) {
    proc.resourcesPath = cacheDir;
  }
  return targetPath;
}

export interface ExtractedNativeAssets {
  extracted: boolean;
  cacheDir: string;
  ffiDir?: string;
  binDir?: string;
}

interface EmbeddedMxcAssetSet {
  sdkArch: "x64" | "arm64";
  ffiFileName: string;
  ffiSource: string;
  execFileName: string;
  execSource: string;
}

let cachedExtraction: ExtractedNativeAssets | null = null;
let cachedRgPath: string | null = null;

/**
 * Returns true when running inside a `bun build --compile` single-file
 * executable virtual filesystem (`/$bunfs/` on Unix or `~BUN` on Windows).
 */
export function isBundledRuntime(): boolean {
  const dir = import.meta.dir ?? "";
  const url = import.meta.url ?? "";
  return (
    dir.includes("$bunfs") ||
    url.includes("$bunfs") ||
    dir.includes("~BUN") ||
    url.includes("~BUN")
  );
}

export function getNativeCacheDir(version = NATIVE_ASSET_VERSION): string {
  const xdgCache = process.env.XDG_CACHE_HOME;
  const baseCache =
    xdgCache && path.isAbsolute(xdgCache) ? xdgCache : path.join(os.homedir(), ".cache");
  return path.join(baseCache, "agent-remote", `native-${version}`);
}

function getEmbeddedMxcAssets(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): EmbeddedMxcAssetSet | null {
  if (platform === "linux" && arch === "x64") {
    return {
      sdkArch: "x64",
      ffiFileName: "libmxc_ffi.so",
      ffiSource: mxcFfiLinuxX64,
      execFileName: "lxc-exec",
      execSource: mxcLxcExecX64,
    };
  }
  if (platform === "linux" && arch === "arm64") {
    return {
      sdkArch: "arm64",
      ffiFileName: "libmxc_ffi.so",
      ffiSource: mxcFfiLinuxArm64,
      execFileName: "lxc-exec",
      execSource: mxcLxcExecArm64,
    };
  }
  if (platform === "darwin" && arch === "arm64") {
    return {
      sdkArch: "arm64",
      ffiFileName: "libmxc_ffi.dylib",
      ffiSource: mxcFfiDarwinArm64,
      execFileName: "mxc-exec-mac",
      execSource: mxcMacExecArm64,
    };
  }
  if (platform === "win32" && arch === "x64") {
    return {
      sdkArch: "x64",
      ffiFileName: "mxc_ffi.dll",
      ffiSource: mxcFfiWinX64,
      execFileName: "wxc-exec.exe",
      execSource: mxcWxcExecX64,
    };
  }
  return null;
}

function extractFileIfNeeded(sourcePath: string, targetPath: string): void {
  const bytes = fs.readFileSync(sourcePath);
  try {
    const existing = fs.statSync(targetPath);
    if (existing.isFile() && existing.size === bytes.byteLength) {
      if (process.platform !== "win32") {
        fs.chmodSync(targetPath, 0o755);
      }
      return;
    }
  } catch {
    // Target does not exist yet; proceed with atomic extraction.
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o755 });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, bytes, { mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o755);
  }
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Ensures embedded MXC native libraries & executables are extracted to a real
 * filesystem directory when running inside a `bun build --compile` binary, and
 * populates `MXC_FFI_DIR` / `MXC_BIN_DIR` before `@microsoft/mxc-sdk` loads them.
 */
export function ensureNativeAssetsExtracted(options?: {
  force?: boolean;
  cacheDir?: string;
}): ExtractedNativeAssets {
  const cacheDir = options?.cacheDir ?? getNativeCacheDir();
  if (!options?.force && cachedExtraction && cachedExtraction.cacheDir === cacheDir) {
    return cachedExtraction;
  }

  if (!options?.force && !isBundledRuntime()) {
    const result: ExtractedNativeAssets = { extracted: false, cacheDir };
    cachedExtraction = result;
    return result;
  }

  const assets = getEmbeddedMxcAssets();
  if (!assets) {
    const result: ExtractedNativeAssets = { extracted: false, cacheDir };
    cachedExtraction = result;
    return result;
  }

  const binDir = path.join(cacheDir, "bin");
  const archDir = path.join(binDir, assets.sdkArch);

  extractFileIfNeeded(assets.ffiSource, path.join(archDir, assets.ffiFileName));
  extractFileIfNeeded(assets.execSource, path.join(archDir, assets.execFileName));

  if (!process.env.MXC_FFI_DIR) {
    process.env.MXC_FFI_DIR = archDir;
  }
  if (!process.env.MXC_BIN_DIR) {
    process.env.MXC_BIN_DIR = binDir;
  }

  const result: ExtractedNativeAssets = {
    extracted: true,
    cacheDir,
    ffiDir: archDir,
    binDir,
  };
  cachedExtraction = result;
  return result;
}

/**
 * Resolves a usable `rg` binary path:
 * 1. `@vscode/ripgrep`'s `rgPath` (extracting from `$bunfs` if needed)
 * 2. System `rg` via `Bun.which("rg")`
 */
export async function resolveRipgrepPath(): Promise<string> {
  if (cachedRgPath && fs.existsSync(cachedRgPath)) {
    return cachedRgPath;
  }

  try {
    const mod = await import("@vscode/ripgrep");
    if (mod.rgPath) {
      if (mod.rgPath.includes("$bunfs") || mod.rgPath.includes("~BUN")) {
        const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
        const target = path.join(getNativeCacheDir(), "bin", binaryName);
        extractFileIfNeeded(mod.rgPath, target);
        cachedRgPath = target;
        return target;
      }
      if (fs.existsSync(mod.rgPath)) {
        cachedRgPath = mod.rgPath;
        return mod.rgPath;
      }
    }
  } catch {
    // Fall through to system ripgrep lookup
  }

  const systemRg = Bun.which("rg");
  if (systemRg) {
    cachedRgPath = systemRg;
    return systemRg;
  }

  throw new Error(
    "Could not locate ripgrep (`rg`) binary from @vscode/ripgrep or PATH.",
  );
}
