import { execFile } from "node:child_process";
import * as os from "node:os";
import type { NetworkInterfaceKind, NetworkInterfaceOption } from "../shared/types.ts";

export interface TailscaleStatusInfo {
  ips: string[];
  dnsName?: string;
}

export interface DetectNetworkInterfacesOptions {
  networkInterfacesFn?: typeof os.networkInterfaces;
  execTailscaleFn?: (timeoutMs: number) => Promise<string | null>;
  tailscaleTimeoutMs?: number;
}

const MACOS_APP_STORE_TAILSCALE_BIN =
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

const VIRTUAL_CONTAINER_IFACE_RE =
  /^(?:docker\d*|br-[0-9a-f]+|veth[0-9a-f]*|virbr\d*|cni\d*|flannel\.\d+|cali[0-9a-f]*|kube-ipvs\d*)$/i;

/**
 * Checks whether an interface name belongs to virtual container/bridge/CNI noise
 * (e.g., `docker0`, `br-*`, `veth*`, `virbr0`, `cni0`, `flannel.1`, `cali*`, `kube-ipvs0`).
 */
export function isVirtualContainerInterface(ifaceName: string): boolean {
  return VIRTUAL_CONTAINER_IFACE_RE.test(ifaceName.trim());
}

/**
 * Checks whether an IPv4 address belongs to Tailscale's CGNAT range (`100.64.0.0/10`).
 */
export function isTailscaleIp(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  const c = Number(parts[2]);
  const d = Number(parts[3]);
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return false;
  }
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * Checks whether an IPv4 address is a private RFC1918 / link-local LAN address.
 */
export function isPrivateLanIp(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isInteger(a) || !Number.isInteger(b)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

export function parseTailscaleStatusJson(raw: string): TailscaleStatusInfo {
  try {
    const parsed = JSON.parse(raw) as {
      Self?: {
        TailscaleIPs?: unknown;
        DNSName?: unknown;
      };
      TailscaleIPs?: unknown;
    };
    const rawIps = Array.isArray(parsed?.Self?.TailscaleIPs)
      ? parsed.Self!.TailscaleIPs
      : Array.isArray(parsed?.TailscaleIPs)
        ? parsed.TailscaleIPs
        : [];
    const ips = rawIps
      .filter((v): v is string => typeof v === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(v.trim()))
      .map((v) => v.trim());
    const rawDns =
      typeof parsed?.Self?.DNSName === "string" ? parsed.Self.DNSName.trim() : "";
    const dnsName = rawDns ? rawDns.replace(/\.+$/, "") : undefined;
    return {
      ips,
      ...(dnsName ? { dnsName } : {}),
    };
  } catch {
    return { ips: [] };
  }
}

function execTailscaleBinary(
  binary: string,
  timeoutMs: number,
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    try {
      execFile(
        binary,
        ["status", "--json"],
        { timeout: timeoutMs, maxBuffer: 512 * 1024 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          resolve(stdout);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

async function defaultExecTailscale(timeoutMs: number): Promise<string | null> {
  const primary = await execTailscaleBinary("tailscale", timeoutMs);
  if (primary) return primary;
  if (process.platform === "darwin") {
    return await execTailscaleBinary(MACOS_APP_STORE_TAILSCALE_BIN, timeoutMs);
  }
  return null;
}

function classifyIpv4(
  address: string,
  ifaceName: string,
  tailscaleIps: ReadonlySet<string>,
): NetworkInterfaceKind {
  if (address === "127.0.0.1") return "loopback";
  if (address === "0.0.0.0") return "any";
  if (
    tailscaleIps.has(address) ||
    isTailscaleIp(address) ||
    /^tailscale/i.test(ifaceName) ||
    (/^utun/i.test(ifaceName) && isTailscaleIp(address))
  ) {
    return "tailscale";
  }
  if (isPrivateLanIp(address)) return "lan";
  return "wan";
}

/**
 * Enumerates local IPv4 network interfaces plus Tailscale status (`tailscale status --json`,
 * 1.5s timeout) so the UI can offer a clean bind-interface selector and share-URI host picker.
 */
export async function detectNetworkInterfaces(
  options: DetectNetworkInterfacesOptions = {},
): Promise<NetworkInterfaceOption[]> {
  const getIfaces = options.networkInterfacesFn ?? os.networkInterfaces;
  const execTailscale = options.execTailscaleFn ?? defaultExecTailscale;
  const timeoutMs = options.tailscaleTimeoutMs ?? 1_500;

  const tailscaleRaw = await execTailscale(timeoutMs).catch(() => null);
  const tailscaleInfo = tailscaleRaw
    ? parseTailscaleStatusJson(tailscaleRaw)
    : { ips: [] };
  const tailscaleIpSet = new Set(tailscaleInfo.ips);

  const byAddress = new Map<string, NetworkInterfaceOption>();

  byAddress.set("127.0.0.1", {
    address: "127.0.0.1",
    label: "Localhost · 127.0.0.1",
    interfaceName: "lo",
    kind: "loopback",
  });
  byAddress.set("0.0.0.0", {
    address: "0.0.0.0",
    label: "All Interfaces · 0.0.0.0",
    interfaceName: "any",
    kind: "any",
  });

  // Add Tailscale IPs first (preserving MagicDNS)
  for (const ip of tailscaleInfo.ips) {
    byAddress.set(ip, {
      address: ip,
      label: tailscaleInfo.dnsName
        ? `Tailscale · ${ip} (${tailscaleInfo.dnsName})`
        : `Tailscale · ${ip}`,
      interfaceName: "tailscale0",
      kind: "tailscale",
      ...(tailscaleInfo.dnsName ? { dnsName: tailscaleInfo.dnsName } : {}),
    });
  }

  let rawIfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {};
  try {
    rawIfaces = getIfaces();
  } catch {
    rawIfaces = {};
  }

  for (const [ifaceName, addrs] of Object.entries(rawIfaces)) {
    if (!addrs) continue;
    for (const info of addrs) {
      const family = String(info.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (info.internal) continue;
      const ip = info.address.trim();
      if (!ip) continue;

      if (isVirtualContainerInterface(ifaceName) && !tailscaleIpSet.has(ip)) {
        continue;
      }

      const existing = byAddress.get(ip);
      if (existing) {
        if (existing.kind === "tailscale" && existing.interfaceName === "tailscale0") {
          existing.interfaceName = ifaceName;
        }
        continue;
      }

      const kind = classifyIpv4(ip, ifaceName, tailscaleIpSet);
      const dnsName = kind === "tailscale" ? tailscaleInfo.dnsName : undefined;
      byAddress.set(ip, {
        address: ip,
        label:
          kind === "tailscale"
            ? dnsName
              ? `Tailscale · ${ip} (${dnsName})`
              : `Tailscale · ${ip}`
            : kind === "lan"
              ? `LAN · ${ip}`
              : kind === "wan"
                ? `Public · ${ip}`
                : `${ifaceName} · ${ip}`,
        interfaceName: ifaceName,
        kind,
        ...(dnsName ? { dnsName } : {}),
      });
    }
  }

  const order: Record<NetworkInterfaceKind, number> = {
    tailscale: 0,
    lan: 1,
    wan: 2,
    other: 3,
    any: 4,
    loopback: 5,
  };

  return [...byAddress.values()].sort((a, b) => {
    const diff = order[a.kind] - order[b.kind];
    if (diff !== 0) return diff;
    return a.address.localeCompare(b.address);
  });
}
