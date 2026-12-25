import type {
  AgentPlacement,
  RemoteTransportMode,
  ToolsLocation,
} from "./types.ts";

export interface ParsedShareUri {
  transport: RemoteTransportMode;
  host: string;
  port?: number;
  dshRemoteDeviceId?: string;
  legacyP2p?: boolean;
  username: string;
  password?: string;
  name?: string;
  fingerprint?: string;
  tools?: ToolsLocation;
  placement?: AgentPlacement;
}

export interface BuildDirectShareUriOptions {
  host: string;
  sshPort: number;
  username?: string;
  password?: string;
  fingerprint?: string | null;
  name?: string;
}

export interface BuildP2pShareUriOptions {
  deviceId: string;
  username?: string;
  password?: string;
  fingerprint?: string | null;
  name?: string;
}

const SHARE_SCHEME = "agent-remote://";

function formatHostForUri(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/**
 * Builds a direct `agent-remote://` share URI:
 * - without password: `agent-remote://<user>@<host>:<sshPort>?fp=SHA256:...`
 * - with password: `agent-remote://<user>:<pwd>@<host>:<sshPort>?fp=SHA256:...`
 */
export function buildDirectShareUri(options: BuildDirectShareUriOptions): string {
  const host = options.host.trim();
  if (!host) {
    throw new Error("Host is required to build a direct share URI");
  }
  const user = encodeURIComponent((options.username ?? "admin").trim() || "admin");
  const pwd = options.password?.trim()
    ? `:${encodeURIComponent(options.password.trim())}`
    : "";
  const params = new URLSearchParams();
  if (options.fingerprint?.trim()) {
    params.set("fp", options.fingerprint.trim());
  }
  if (options.name?.trim()) {
    params.set("name", options.name.trim());
  }
  const query = params.toString();
  return `${SHARE_SCHEME}${user}${pwd}@${formatHostForUri(host)}:${options.sshPort}${query ? `?${query}` : ""}`;
}

/**
 * Builds a P2P `agent-remote://` share URI:
 * - without password: `agent-remote://p2p/<deviceId>?user=<user>&fp=...`
 * - with password: `agent-remote://<user>:<pwd>@p2p/<deviceId>?fp=...`
 */
export function buildP2pShareUri(options: BuildP2pShareUriOptions): string {
  const deviceId = options.deviceId.trim();
  if (!deviceId) {
    throw new Error("Device ID is required to build a P2P share URI");
  }
  const username = (options.username ?? "admin").trim() || "admin";
  const params = new URLSearchParams();
  if (options.fingerprint?.trim()) {
    params.set("fp", options.fingerprint.trim());
  }
  if (options.name?.trim()) {
    params.set("name", options.name.trim());
  }
  if (options.password?.trim()) {
    const query = params.toString();
    return `${SHARE_SCHEME}${encodeURIComponent(username)}:${encodeURIComponent(options.password.trim())}@p2p/${encodeURIComponent(deviceId)}${query ? `?${query}` : ""}`;
  }
  const legacyParams = new URLSearchParams();
  legacyParams.set("user", username);
  if (options.fingerprint?.trim()) {
    legacyParams.set("fp", options.fingerprint.trim());
  }
  if (options.name?.trim()) {
    legacyParams.set("name", options.name.trim());
  }
  return `${SHARE_SCHEME}p2p/${encodeURIComponent(deviceId)}?${legacyParams.toString()}`;
}

/**
 * Checks whether a string looks like an `agent-remote://` share URI.
 */
export function isAgentRemoteShareUri(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith(SHARE_SCHEME);
}

/**
 * Parses an `agent-remote://` share URI (direct or P2P), including optional embedded password.
 */
export function parseAgentRemoteShareUri(raw: string): ParsedShareUri | null {
  const trimmed = raw.trim();
  if (!isAgentRemoteShareUri(trimmed)) {
    return null;
  }

  // Replace custom scheme with http:// so standard URL parser handles IPv6, userinfo, port, query
  const normalized = `http://${trimmed.slice(SHARE_SCHEME.length)}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const fpRaw = parsed.searchParams.get("fp") ?? parsed.searchParams.get("fingerprint") ?? undefined;
  const fingerprint = fpRaw?.trim() || undefined;
  const nameRaw = parsed.searchParams.get("name") ?? undefined;
  const name = nameRaw?.trim() || undefined;
  const toolsRaw = parsed.searchParams.get("tools");
  const tools: ToolsLocation | undefined =
    toolsRaw === "client" || toolsRaw === "sandbox" ? toolsRaw : undefined;
  const placementRaw = parsed.searchParams.get("placement");
  const placement: AgentPlacement | undefined =
    placementRaw === "inside" || placementRaw === "outside" ? placementRaw : undefined;

  let password: string | undefined;
  if (parsed.password) {
    try {
      password = decodeURIComponent(parsed.password) || undefined;
    } catch {
      password = parsed.password || undefined;
    }
  }

  // P2P form: agent-remote://p2p/<deviceId>?user=admin or agent-remote://user:pwd@p2p/<deviceId>?fp=...
  if (parsed.hostname.toLowerCase() === "p2p") {
    const match = /^\/([^/:]+)(?::(\d+))?$/.exec(parsed.pathname);
    if (!match || parsed.port) return null;
    let deviceId: string;
    try {
      deviceId = decodeURIComponent(match[1]!);
    } catch {
      return null;
    }
    if (!deviceId || deviceId.trim() !== deviceId) return null;
    const username =
      parsed.searchParams.get("user")?.trim() ||
      decodeURIComponent(parsed.username || "").trim() ||
      "admin";

    return {
      transport: "dsh-remote-p2p",
      host: `dsh-remote://${deviceId}`,
      dshRemoteDeviceId: deviceId,
      ...(match[2] ? { legacyP2p: true } : {}),
      username,
      ...(password ? { password } : {}),
      ...(name ? { name } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(tools ? { tools } : {}),
      ...(placement ? { placement } : {}),
    };
  }

  // Direct form: agent-remote://user[:pwd]@host:2222?fp=SHA256:...
  const hostname = parsed.hostname.trim();
  if (!hostname) return null;
  const port = parsed.port ? Number(parsed.port) : 2222;
  const effectivePort =
    Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 2222;
  const host = `${hostname.includes(":") ? `[${hostname}]` : hostname}:${effectivePort}`;
  const username =
    decodeURIComponent(parsed.username || "").trim() ||
    parsed.searchParams.get("user")?.trim() ||
    "admin";

  return {
    transport: "direct",
    host,
    port: effectivePort,
    username,
    ...(password ? { password } : {}),
    ...(name ? { name } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(tools ? { tools } : {}),
    ...(placement ? { placement } : {}),
  };
}
