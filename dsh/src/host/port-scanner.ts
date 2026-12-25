import * as net from "node:net";
import { checkPort, getPort, isUnsafePort } from "get-port-please";
import type {
  LocalServerConfig,
  SuggestLocalPortsInput,
  SuggestedLocalPorts,
} from "../shared/types.ts";

export const MIN_LOCAL_PORT = 1024;
export const MAX_LOCAL_PORT = 65535;
export const DEFAULT_SSH_PORT = 2222;
export const DEFAULT_WEB_PORT = 3000;

export interface SelfHeldPorts {
  baseIp: string;
  sshPort: number;
  webPort: number;
}

export interface IpBindabilityResult {
  bindable: boolean;
  code?: string;
  message?: string;
}

export function isValidPortNumber(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= MIN_LOCAL_PORT &&
    port <= MAX_LOCAL_PORT
  );
}

export function isValidIpv4(ip: string): boolean {
  return net.isIP(ip.trim()) === 4;
}

export function resolvePortCheckHosts(baseIp: string): string[] {
  const trimmed = baseIp.trim();
  if (trimmed === "0.0.0.0") {
    return ["0.0.0.0", "127.0.0.1"];
  }
  return [trimmed];
}

export function areBindIpsOverlapping(
  boundBaseIp: string,
  targetBaseIp: string,
): boolean {
  const a = boundBaseIp.trim();
  const b = targetBaseIp.trim();
  return a === b || a === "0.0.0.0" || b === "0.0.0.0";
}

/**
 * Probes whether `baseIp` is a valid IPv4 address that can actually be bound on
 * this host (catching `EADDRNOTAVAIL` when the IP does not belong to any local NIC).
 */
export async function probeIpBindable(
  baseIp: string,
): Promise<IpBindabilityResult> {
  const trimmed = baseIp.trim();
  if (!isValidIpv4(trimmed)) {
    return {
      bindable: false,
      code: "EINVAL",
      message: `Invalid IPv4 address: ${trimmed}`,
    };
  }

  return await new Promise<IpBindabilityResult>((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (result: IpBindabilityResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      try {
        server.close();
      } catch {
        // Ignore
      }
      finish({
        bindable: false,
        ...(err.code ? { code: err.code } : {}),
        message: err.message,
      });
    });

    server.listen(0, trimmed, () => {
      server.close(() => {
        finish({ bindable: true });
      });
    });
  });
}

export async function isPortAvailableOnIp(
  port: number,
  baseIp: string,
  exemptPorts?: ReadonlySet<number>,
): Promise<boolean> {
  if (exemptPorts?.has(port)) {
    return true;
  }
  const hosts = resolvePortCheckHosts(baseIp);
  const checked = await checkPort(port, hosts);
  return checked !== false;
}

async function findAvailablePort(options: {
  startPort: number;
  baseIp: string;
  excludePort?: number;
  requireBrowserSafe?: boolean;
  exemptPorts?: ReadonlySet<number>;
}): Promise<number> {
  const { startPort, baseIp, excludePort, requireBrowserSafe, exemptPorts } =
    options;

  const isCandidateAllowed = (port: number): boolean => {
    if (!isValidPortNumber(port)) return false;
    if (excludePort !== undefined && port === excludePort) return false;
    if (requireBrowserSafe && isUnsafePort(port)) return false;
    return true;
  };

  // Sequential scan starting from preferred port (up to +128 steps)
  const scanEnd = Math.min(MAX_LOCAL_PORT, startPort + 128);
  for (let port = startPort; port <= scanEnd; port += 1) {
    if (!isCandidateAllowed(port)) continue;
    if (await isPortAvailableOnIp(port, baseIp, exemptPorts)) {
      return port;
    }
  }

  // Fallback to UnJS `getPort` over the remaining unprivileged range
  const hostForGetPort = baseIp === "0.0.0.0" ? "0.0.0.0" : baseIp;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = await getPort({
      port: startPort,
      portRange: [Math.min(MAX_LOCAL_PORT, startPort + attempt * 50), MAX_LOCAL_PORT],
      host: hostForGetPort,
    });
    if (
      isCandidateAllowed(candidate) &&
      (await isPortAvailableOnIp(candidate, baseIp, exemptPorts))
    ) {
      return candidate;
    }
  }

  throw new Error(`No available port found on ${baseIp} starting from ${startPort}`);
}

export async function suggestLocalPorts(
  input: SuggestLocalPortsInput,
  selfHeld?: SelfHeldPorts | null,
): Promise<SuggestedLocalPorts> {
  const baseIp = input.baseIp.trim();
  const preferredSsh = isValidPortNumber(input.preferredSshPort)
    ? input.preferredSshPort
    : DEFAULT_SSH_PORT;
  const preferredWeb = isValidPortNumber(input.preferredWebPort)
    ? input.preferredWebPort
    : DEFAULT_WEB_PORT;

  const bindCheck = await probeIpBindable(baseIp);
  if (!bindCheck.bindable) {
    const fallbackWeb =
      preferredWeb === preferredSsh
        ? preferredWeb < MAX_LOCAL_PORT
          ? preferredWeb + 1
          : preferredWeb - 1
        : preferredWeb;
    return {
      baseIp,
      ipBindable: false,
      sshPort: preferredSsh,
      webPort: fallbackWeb,
      sshPortChanged: false,
      webPortChanged: false,
      error:
        bindCheck.code === "EADDRNOTAVAIL"
          ? `IP ${baseIp} 不属于本机可绑定网卡 (EADDRNOTAVAIL)`
          : `IP ${baseIp} 无法绑定${bindCheck.code ? ` (${bindCheck.code})` : ""}`,
    };
  }

  const sshExemptPorts =
    selfHeld && areBindIpsOverlapping(selfHeld.baseIp, baseIp)
      ? new Set<number>([selfHeld.sshPort])
      : undefined;
  const webExemptPorts = selfHeld
    ? new Set<number>([selfHeld.webPort])
    : undefined;

  const sshPort = await findAvailablePort({
    startPort: preferredSsh,
    baseIp,
    requireBrowserSafe: false,
    exemptPorts: sshExemptPorts,
  });

  const webPort = await findAvailablePort({
    startPort: preferredWeb,
    baseIp: "127.0.0.1",
    excludePort: sshPort,
    requireBrowserSafe: true,
    exemptPorts: webExemptPorts,
  });

  return {
    baseIp,
    ipBindable: true,
    sshPort,
    webPort,
    sshPortChanged: sshPort !== preferredSsh,
    webPortChanged: webPort !== preferredWeb,
  };
}

export interface ValidateLocalServerConfigOptions {
  skipSsh?: boolean;
  checkBindable?: boolean;
  checkPortsAvailable?: boolean;
}

export async function validateLocalServerConfig(
  config: LocalServerConfig,
  selfHeld?: SelfHeldPorts | null,
  options: ValidateLocalServerConfigOptions = {},
): Promise<void> {
  const baseIp = config.baseIp.trim();
  if (!isValidIpv4(baseIp)) {
    throw new Error(`无效的监听 IPv4 地址: "${config.baseIp}"`);
  }

  if (!isValidPortNumber(config.sshPort)) {
    throw new Error(
      `SSH 端口必须为 ${MIN_LOCAL_PORT}–${MAX_LOCAL_PORT} 之间的整数`,
    );
  }

  if (!isValidPortNumber(config.webPort)) {
    throw new Error(
      `Web 端口必须为 ${MIN_LOCAL_PORT}–${MAX_LOCAL_PORT} 之间的整数`,
    );
  }

  if (config.sshPort === config.webPort) {
    throw new Error(`SSH 端口与 Web 端口不能相同 (${config.sshPort})`);
  }

  if (isUnsafePort(config.webPort)) {
    throw new Error(
      `Web 端口 ${config.webPort} 为浏览器禁用不安全端口 (ERR_UNSAFE_PORT)，请更换其他端口`,
    );
  }

  const shouldCheckBindable = options.checkBindable ?? config.enabled;
  if (shouldCheckBindable) {
    const bindCheck = await probeIpBindable(baseIp);
    if (!bindCheck.bindable) {
      throw new Error(
        bindCheck.code === "EADDRNOTAVAIL"
          ? `监听地址 ${baseIp} 不属于本机可绑定网卡 (EADDRNOTAVAIL)`
          : `监听地址 ${baseIp} 无法绑定${bindCheck.code ? ` (${bindCheck.code})` : ""}`,
      );
    }
  }

  const shouldCheckPorts = options.checkPortsAvailable ?? config.enabled;
  if (shouldCheckPorts) {
    const sshExemptPorts =
      selfHeld && areBindIpsOverlapping(selfHeld.baseIp, baseIp)
        ? new Set<number>([selfHeld.sshPort])
        : undefined;
    const webExemptPorts = selfHeld
      ? new Set<number>([selfHeld.webPort])
      : undefined;

    const sshAvailable = options.skipSsh || await isPortAvailableOnIp(
      config.sshPort,
      baseIp,
      sshExemptPorts,
    );
    if (!sshAvailable) {
      throw new Error(
        `SSH 端口 ${config.sshPort} 在 ${baseIp} 上已被占用 (EADDRINUSE)`,
      );
    }

    const webAvailable = await isPortAvailableOnIp(
      config.webPort,
      "127.0.0.1",
      webExemptPorts,
    );
    if (!webAvailable) {
      throw new Error(
        `Web 端口 ${config.webPort} 在 127.0.0.1 上已被占用 (EADDRINUSE)`,
      );
    }
  }
}

export { isUnsafePort };
