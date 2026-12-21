import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ClientHostProfile {
  host: string;
  username: string;
  hostKeyFingerprint: string;
  identityPath?: string;
  password?: string;
  updatedAt: string;
}

export interface ClientConfigFile {
  version: 1;
  hosts: Record<string, ClientHostProfile>;
}

export function resolveClientConfigPath(overridePath?: string): string {
  const fromEnv = overridePath ?? process.env.AGENT_REMOTE_CONFIG;
  if (fromEnv && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv.trim());
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  const baseDir =
    xdgConfig && path.isAbsolute(xdgConfig)
      ? xdgConfig
      : path.join(os.homedir(), ".config");
  return path.join(baseDir, "agent-remote", "config.json");
}

export function normalizeHostKey(host: string, port: number): string {
  return `${host.trim().toLowerCase()}:${port}`;
}

export function parseHostPort(rawHost: string): { host: string; port: number; canonical: string } {
  const trimmed = rawHost.trim();
  if (!trimmed) {
    throw new Error("Host must not be empty");
  }

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) {
      throw new Error(`Invalid IPv6 host format: "${rawHost}"`);
    }
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) {
      return { host, port: 2222, canonical: `[${host}]:2222` };
    }
    if (!rest.startsWith(":")) {
      throw new Error(`Invalid host:port format: "${rawHost}"`);
    }
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid SSH port in "${rawHost}"`);
    }
    return { host, port, canonical: `[${host}]:${port}` };
  }

  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx === -1) {
    return { host: trimmed, port: 2222, canonical: normalizeHostKey(trimmed, 2222) };
  }

  const host = trimmed.slice(0, colonIdx);
  const port = Number(trimmed.slice(colonIdx + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid host:port format: "${rawHost}"`);
  }
  return { host, port, canonical: normalizeHostKey(host, port) };
}

export function readClientConfig(configPath = resolveClientConfigPath()): ClientConfigFile {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ClientConfigFile>;
    if (parsed && typeof parsed === "object" && parsed.hosts && typeof parsed.hosts === "object") {
      return {
        version: 1,
        hosts: parsed.hosts as Record<string, ClientHostProfile>,
      };
    }
  } catch {
    // File does not exist or is unreadable; return empty config
  }
  return { version: 1, hosts: {} };
}

/**
 * Atomically writes the client config file with strict `0600` permissions
 * (and `0700` parent directory).
 */
export function writeClientConfig(
  config: ClientConfigFile,
  configPath = resolveClientConfigPath(),
): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort
    }
  }

  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, configPath);
}

export function getSavedHostProfile(
  hostArg: string,
  configPath = resolveClientConfigPath(),
): ClientHostProfile | null {
  const { canonical } = parseHostPort(hostArg);
  const cfg = readClientConfig(configPath);
  return cfg.hosts[canonical] ?? null;
}

export function saveHostProfile(
  profile: ClientHostProfile,
  configPath = resolveClientConfigPath(),
): void {
  const { canonical } = parseHostPort(profile.host);
  const cfg = readClientConfig(configPath);
  cfg.hosts[canonical] = {
    ...profile,
    host: canonical,
    updatedAt: new Date().toISOString(),
  };
  writeClientConfig(cfg, configPath);
}
