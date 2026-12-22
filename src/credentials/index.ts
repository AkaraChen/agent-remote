import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import embeddedCredentialsAddon from "../../native/agent-credentials-napi/agent-credentials.napi" with { type: "file" };
import { getNativeCacheDir, isBundledRuntime } from "../runtime/native-assets.ts";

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

interface NativeCredentialsModule {
  extractHostApiKeys(homeDir?: string | null): ExtractedHostApiKeys;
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

function loadNativeCredentialsModule(): NativeCredentialsModule {
  if (cachedNativeModule) {
    return cachedNativeModule;
  }

  let addonPath: string;
  if (isBundledRuntime()) {
    const targetPath = path.join(
      getNativeCacheDir(),
      "napi",
      `agent-credentials-${process.platform}-${process.arch}.node`,
    );
    extractAddonFileIfNeeded(embeddedCredentialsAddon, targetPath);
    addonPath = targetPath;
  } else {
    addonPath = path.resolve(
      import.meta.dirname,
      "../../native/agent-credentials-napi/agent-credentials.node",
    );
  }

  cachedNativeModule = nodeRequire(addonPath) as NativeCredentialsModule;
  return cachedNativeModule;
}

/**
 * Extracts ONLY static API keys from the host environment and agent config files
 * via the Rust N-API binding to upstream `sandbox-agent-agent-credentials`
 * (`include_oauth: false`). Personal subscription OAuth tokens are never returned.
 */
export function extractHostApiKeys(homeDir?: string): ExtractedHostApiKeys {
  const mod = loadNativeCredentialsModule();
  return mod.extractHostApiKeys(homeDir ?? null);
}

function defaultBaseUrlForProvider(provider: string): string {
  switch (provider.toLowerCase()) {
    case "anthropic":
      return process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com";
    case "openai":
      return process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com";
    case "xai":
    case "grok":
      return process.env.XAI_BASE_URL?.trim() || "https://api.x.ai";
    case "moonshot":
    case "kimi":
      return process.env.MOONSHOT_BASE_URL?.trim() || "https://api.moonshot.ai";
    default:
      return "https://api.openai.com";
  }
}

/**
 * Resolves a host-side static API key for the given agent ID using the upstream
 * `sandbox-agent-agent-credentials` Rust N-API addon. Returns `null` when the
 * agent is only authenticated via a personal subscription (OAuth) or has no
 * static API key configured on the host.
 */
export function resolveHostStaticApiKeyForAgent(
  agentId: string,
  options?: { homeDir?: string },
): ResolvedHostApiKey | null {
  let extracted: ExtractedHostApiKeys;
  try {
    extracted = extractHostApiKeys(options?.homeDir);
  } catch {
    return null;
  }

  const normalized = agentId.trim().toLowerCase();
  let cred: ExtractedHostCredential | undefined;

  if (normalized === "claude" || normalized === "amp") {
    cred = extracted.anthropic;
  } else if (normalized === "codex") {
    cred = extracted.openai;
  } else if (normalized === "opencode") {
    cred = extracted.anthropic ?? extracted.openai;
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
