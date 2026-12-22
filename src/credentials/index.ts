import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { getNativeCacheDir, isBundledRuntime } from "../runtime/native-assets.ts";
import { EMBEDDED_CREDENTIALS_ADDON } from "./embedded-addon.gen.ts";

export interface ExtractedHostCredential {
  apiKey: string;
  source: string;
  authType: string;
  provider: string;
}

export interface ExtractedHostApiKeys {
  anthropic?: ExtractedHostCredential;
  openai?: ExtractedHostCredential;
  other: Record<string, ExtractedHostCredential>;
}

export interface ResolvedHostApiKey {
  provider: string;
  apiKey: string;
  upstreamBaseUrl: string;
  source: string;
}

export interface ExtractHostApiKeysOptions {
  homeDir?: string;
  ignoreEnv?: boolean;
}

export type HostApiKeyResolverFn = (agentId: string) => ResolvedHostApiKey | null;

interface NativeCredentialsModule {
  extractHostApiKeys(
    homeDir?: string | null,
    ignoreEnv?: boolean | null,
  ): ExtractedHostApiKeys;
}

let cachedNativeModule: NativeCredentialsModule | null = null;
const nodeRequire = createRequire(import.meta.url);

function extractAddonFileIfNeeded(sourcePath: string, targetPath: string): void {
  const bytes = fs.readFileSync(sourcePath);
  try {
    const existing = fs.statSync(targetPath);
    if (existing.isFile() && existing.size === bytes.byteLength) {
      return;
    }
  } catch {
    // Target does not exist yet
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o755 });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, bytes, { mode: 0o755 });
  fs.renameSync(tmpPath, targetPath);
}

function buildNativeAddonOnDemand(crateDir: string, addonPath: string): void {
  const manifestPath = path.join(crateDir, "Cargo.toml");
  const proc = Bun.spawnSync(["cargo", "build", "--release", "--manifest-path", manifestPath], {
    cwd: path.resolve(crateDir, "..", ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const stderr = proc.stderr.toString().trim();
    throw new Error(
      `Failed to build native/agent-credentials-napi addon (exit ${proc.exitCode}): ${stderr}`,
    );
  }
  const libName =
    process.platform === "darwin"
      ? "libagent_credentials_napi.dylib"
      : process.platform === "win32"
        ? "agent_credentials_napi.dll"
        : "libagent_credentials_napi.so";
  const builtPath = path.join(crateDir, "target", "release", libName);
  const tmpPath = `${addonPath}.${process.pid}.${Date.now()}.tmp`;
  fs.copyFileSync(builtPath, tmpPath);
  fs.renameSync(tmpPath, addonPath);
}

function loadNativeCredentialsModule(): NativeCredentialsModule {
  if (cachedNativeModule) {
    return cachedNativeModule;
  }

  let addonPath: string;
  if (isBundledRuntime() && EMBEDDED_CREDENTIALS_ADDON) {
    const targetPath = path.join(
      getNativeCacheDir(),
      "napi",
      `agent-credentials-${process.platform}-${process.arch}.node`,
    );
    extractAddonFileIfNeeded(EMBEDDED_CREDENTIALS_ADDON, targetPath);
    addonPath = targetPath;
  } else {
    const crateDir = path.resolve(import.meta.dirname, "../../native/agent-credentials-napi");
    addonPath = path.join(crateDir, "agent-credentials.node");
    if (!fs.existsSync(addonPath)) {
      buildNativeAddonOnDemand(crateDir, addonPath);
    }
  }

  cachedNativeModule = nodeRequire(addonPath) as NativeCredentialsModule;
  return cachedNativeModule;
}

/**
 * Extracts ONLY static API keys from the host environment and agent config files
 * via the Rust N-API binding to upstream `sandbox-agent-agent-credentials`
 * (`include_oauth: false`). Personal subscription OAuth tokens are never returned.
 */
export function extractHostApiKeys(
  options?: string | ExtractHostApiKeysOptions,
): ExtractedHostApiKeys {
  const normalized =
    typeof options === "string"
      ? { homeDir: options, ignoreEnv: false }
      : {
          homeDir: options?.homeDir,
          ignoreEnv: options?.ignoreEnv ?? false,
        };
  const mod = loadNativeCredentialsModule();
  return mod.extractHostApiKeys(normalized.homeDir ?? null, normalized.ignoreEnv);
}

function defaultBaseUrlForProvider(provider: string): string {
  switch (provider.trim().toLowerCase()) {
    case "anthropic":
      return process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com";
    case "openai":
      return process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com";
    case "google":
    case "gemini":
      return (
        process.env.GEMINI_BASE_URL?.trim() ||
        "https://generativelanguage.googleapis.com"
      );
    case "xai":
    case "grok":
      return process.env.XAI_BASE_URL?.trim() || "https://api.x.ai";
    case "moonshot":
    case "kimi":
      return process.env.MOONSHOT_BASE_URL?.trim() || "https://api.moonshot.ai";
    case "deepseek":
    case "dsh":
      return process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com";
    case "dashscope":
    case "alibaba":
    case "qwen":
      return (
        process.env.DASHSCOPE_BASE_URL?.trim() ||
        "https://dashscope.aliyuncs.com/compatible-mode"
      );
    case "openrouter":
      return process.env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api";
    default:
      return process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com";
  }
}

function readEnvStaticApiKey(
  envNames: readonly string[],
  provider: string,
  ignoreEnv: boolean,
): ExtractedHostCredential | undefined {
  if (ignoreEnv) return undefined;
  for (const name of envNames) {
    const val = process.env[name]?.trim();
    if (val && val.length > 0) {
      return {
        apiKey: val,
        source: "environment",
        authType: "api_key",
        provider,
      };
    }
  }
  return undefined;
}

function firstOtherApiKey(
  other: Record<string, ExtractedHostCredential>,
): ExtractedHostCredential | undefined {
  for (const cred of Object.values(other)) {
    if (cred && cred.authType === "api_key" && cred.apiKey.trim().length > 0) {
      return cred;
    }
  }
  return undefined;
}

/**
 * Resolves a host-side static API key for the given agent ID using the upstream
 * `sandbox-agent-agent-credentials` Rust N-API addon. Returns `null` when the
 * agent is only authenticated via a personal subscription (OAuth) or has no
 * static API key configured on the host.
 */
export function resolveHostStaticApiKeyForAgent(
  agentId: string,
  options?: ExtractHostApiKeysOptions,
): ResolvedHostApiKey | null {
  const ignoreEnv = options?.ignoreEnv ?? false;
  let extracted: ExtractedHostApiKeys;
  try {
    extracted = extractHostApiKeys({
      homeDir: options?.homeDir,
      ignoreEnv,
    });
  } catch {
    return null;
  }

  const normalized = agentId.trim().toLowerCase();
  let cred: ExtractedHostCredential | undefined;

  const envAnthropic = readEnvStaticApiKey(
    ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"],
    "anthropic",
    ignoreEnv,
  );
  const envOpenAi = readEnvStaticApiKey(
    ["OPENAI_API_KEY", "CODEX_API_KEY"],
    "openai",
    ignoreEnv,
  );

  if (normalized === "claude" || normalized === "amp") {
    cred = envAnthropic ?? extracted.anthropic;
  } else if (normalized === "codex") {
    cred = envOpenAi ?? extracted.openai;
  } else if (normalized === "opencode") {
    cred =
      envAnthropic ??
      extracted.anthropic ??
      envOpenAi ??
      extracted.openai ??
      firstOtherApiKey(extracted.other);
  } else if (normalized === "gemini") {
    cred =
      extracted.other.google ??
      extracted.other.gemini ??
      readEnvStaticApiKey(["GEMINI_API_KEY"], "google", ignoreEnv);
  } else if (normalized === "grok") {
    cred =
      extracted.other.xai ??
      extracted.other.grok ??
      readEnvStaticApiKey(["XAI_API_KEY"], "xai", ignoreEnv);
  } else if (normalized === "kimi") {
    cred =
      extracted.other.moonshot ??
      extracted.other.kimi ??
      readEnvStaticApiKey(["MOONSHOT_API_KEY", "KIMI_API_KEY"], "moonshot", ignoreEnv);
  } else if (normalized === "dsh") {
    cred =
      extracted.other.deepseek ??
      extracted.other.dsh ??
      readEnvStaticApiKey(["DEEPSEEK_API_KEY"], "deepseek", ignoreEnv);
  } else if (normalized === "qwen") {
    cred =
      extracted.other.dashscope ??
      extracted.other.alibaba ??
      extracted.other.qwen ??
      readEnvStaticApiKey(["DASHSCOPE_API_KEY"], "dashscope", ignoreEnv);
  } else {
    cred = extracted.other[normalized];
  }

  if (!cred || cred.authType !== "api_key" || cred.apiKey.trim().length === 0) {
    return null;
  }

  return {
    provider: cred.provider,
    apiKey: cred.apiKey,
    upstreamBaseUrl: defaultBaseUrlForProvider(cred.provider),
    source: cred.source,
  };
}
