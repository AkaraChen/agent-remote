import { spawn } from "node:child_process";
import * as net from "node:net";
import * as os from "node:os";

export type NetworkInterfaceKind = "loopback" | "all" | "tailscale" | "lan" | "public";

export interface NetworkInterfaceCandidate {
  id: string;
  kind: NetworkInterfaceKind;
  address: string;
  interfaceName: string;
  label: string;
  magicDnsName?: string;
}

export interface ProbeNetworkInterfacesResult {
  interfaces: NetworkInterfaceCandidate[];
}

export interface TailscaleStatusInfo {
  tailscaleIps: string[];
  magicDnsName?: string;
}

export interface ProbeNetworkInterfacesOptions {
  /** Override `os.networkInterfaces()` for deterministic tests. */
  networkInterfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  /** Override `tailscale status --json` probe for deterministic tests. */
  tailscaleStatus?: TailscaleStatusInfo | null;
  /** Timeout in milliseconds for `tailscale status --json` (default 1500). */
  tailscaleTimeoutMs?: number;
}

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  if (net.isIP(address) !== 4) {
    return null;
  }
  const parts = address.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function isCgnatIpv4(address: string): boolean {
  const octets = parseIpv4Octets(address);
  if (!octets) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

export function isRfc1918Ipv4(address: string): boolean {
  const octets = parseIpv4Octets(address);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isSkippedNonRoutableIpv4(address: string): boolean {
  const octets = parseIpv4Octets(address);
  if (!octets) return true;
  const [a, b] = octets;
  // 0.0.0.0/8 (unspecified), 127.0.0.0/8 (loopback), 169.254.0.0/16 (link-local), 224.0.0.0/4+ (multicast/reserved)
  return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
}

/**
 * Parses stdout of `tailscale status --json` into IPv4 Tailscale IPs and
 * normalized MagicDNS name (with trailing `.` stripped).
 */
export function parseTailscaleStatusJson(raw: string): TailscaleStatusInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as {
    TailscaleIPs?: unknown;
    Self?: {
      TailscaleIPs?: unknown;
      DNSName?: unknown;
    };
  };

  const ipSet = new Set<string>();
  const collectIps = (candidate: unknown) => {
    if (!Array.isArray(candidate)) return;
    for (const entry of candidate) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (net.isIP(trimmed) === 4) {
        ipSet.add(trimmed);
      }
    }
  };

  collectIps(record.TailscaleIPs);
  collectIps(record.Self?.TailscaleIPs);

  let magicDnsName: string | undefined;
  if (typeof record.Self?.DNSName === "string") {
    const cleaned = record.Self.DNSName.trim().replace(/\.+$/, "");
    if (cleaned.length > 0) {
      magicDnsName = cleaned;
    }
  }

  if (ipSet.size === 0 && !magicDnsName) {
    return null;
  }

  return {
    tailscaleIps: Array.from(ipSet),
    ...(magicDnsName ? { magicDnsName } : {}),
  };
}

/**
 * Non-blocking `tailscale status --json` probe with bounded timeout (default 1500ms).
 * Silently returns `null` if `tailscale` is not installed, not running, or times out.
 */
export async function probeTailscaleStatus(
  timeoutMs = 1_500,
): Promise<TailscaleStatusInfo | null> {
  return new Promise<TailscaleStatusInfo | null>((resolve) => {
    let settled = false;
    const finish = (value: TailscaleStatusInfo | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("tailscale", ["status", "--json"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve(null);
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 512 * 1024;

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (totalBytes < MAX_BYTES) {
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      }
    });

    child.once("error", () => {
      finish(null);
    });

    child.once("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      finish(parseTailscaleStatusJson(raw));
    });
  });
}

const VIRTUAL_CONTAINER_IFACE_RE =
  /^(?:docker\d*|br-[0-9a-f]+|veth[0-9a-f]*|virbr\d*|cni\d*|flannel\.\d+|cali[0-9a-f]*|kube-ipvs\d*)$/i;

export function isVirtualContainerInterface(ifaceName: string): boolean {
  return VIRTUAL_CONTAINER_IFACE_RE.test(ifaceName.trim());
}

function isTailscaleInterfaceName(name: string, address: string): boolean {
  if (/^tailscale/i.test(name)) {
    return true;
  }
  if (/^utun/i.test(name) && isCgnatIpv4(address)) {
    return true;
  }
  return false;
}

/**
 * Pure classification helper combining `os.networkInterfaces()` and optional
 * Tailscale status into a deduplicated, categorized list of bind candidates.
 */
export function classifyNetworkInterfaces(
  rawInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  tailscaleStatus: TailscaleStatusInfo | null,
): ProbeNetworkInterfacesResult {
  const tailscaleIpSet = new Set<string>(tailscaleStatus?.tailscaleIps ?? []);
  const magicDnsName = tailscaleStatus?.magicDnsName;

  let loopbackInterfaceName = process.platform === "darwin" ? "lo0" : "lo";
  for (const [ifaceName, entries] of Object.entries(rawInterfaces)) {
    if (!entries) continue;
    if (entries.some((entry) => entry.address === "127.0.0.1")) {
      loopbackInterfaceName = ifaceName;
      break;
    }
  }

  const loopbackCandidate: NetworkInterfaceCandidate = {
    id: "loopback:127.0.0.1",
    kind: "loopback",
    address: "127.0.0.1",
    interfaceName: loopbackInterfaceName,
    label: "Loopback (127.0.0.1)",
  };

  const allCandidate: NetworkInterfaceCandidate = {
    id: "all:0.0.0.0",
    kind: "all",
    address: "0.0.0.0",
    interfaceName: "*",
    label: "All Interfaces (0.0.0.0)",
  };

  const seenAddresses = new Set<string>(["127.0.0.1", "0.0.0.0"]);
  const tailscaleCandidates: NetworkInterfaceCandidate[] = [];
  const lanCandidates: NetworkInterfaceCandidate[] = [];
  const publicCandidates: NetworkInterfaceCandidate[] = [];

  for (const [ifaceName, entries] of Object.entries(rawInterfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      const address = entry.address.trim();
      if (!address || net.isIP(address) !== 4) continue;
      if (seenAddresses.has(address)) continue;
      if (isSkippedNonRoutableIpv4(address)) continue;
      if (isVirtualContainerInterface(ifaceName) && !tailscaleIpSet.has(address)) {
        continue;
      }

      seenAddresses.add(address);

      if (tailscaleIpSet.has(address) || isTailscaleInterfaceName(ifaceName, address)) {
        tailscaleCandidates.push({
          id: `tailscale:${address}`,
          kind: "tailscale",
          address,
          interfaceName: ifaceName,
          label: magicDnsName
            ? `Tailscale · ${magicDnsName} (${address})`
            : `Tailscale · ${ifaceName} (${address})`,
          ...(magicDnsName ? { magicDnsName } : {}),
        });
      } else if (isRfc1918Ipv4(address) || isCgnatIpv4(address)) {
        lanCandidates.push({
          id: `lan:${address}`,
          kind: "lan",
          address,
          interfaceName: ifaceName,
          label: `LAN · ${ifaceName} (${address})`,
        });
      } else {
        publicCandidates.push({
          id: `public:${address}`,
          kind: "public",
          address,
          interfaceName: ifaceName,
          label: `Public · ${ifaceName} (${address})`,
        });
      }
    }
  }

  // Include any IPv4 Tailscale IPs reported by `tailscale status --json`
  // that were not surfaced by `os.networkInterfaces()`.
  for (const tsIp of tailscaleIpSet) {
    if (seenAddresses.has(tsIp) || net.isIP(tsIp) !== 4) continue;
    seenAddresses.add(tsIp);
    tailscaleCandidates.push({
      id: `tailscale:${tsIp}`,
      kind: "tailscale",
      address: tsIp,
      interfaceName: "tailscale0",
      label: magicDnsName
        ? `Tailscale · ${magicDnsName} (${tsIp})`
        : `Tailscale (${tsIp})`,
      ...(magicDnsName ? { magicDnsName } : {}),
    });
  }

  return {
    interfaces: [
      loopbackCandidate,
      ...tailscaleCandidates,
      ...lanCandidates,
      ...publicCandidates,
      allCandidate,
    ],
  };
}

/**
 * Enumerates host network interfaces and probes `tailscale status --json`
 * (non-blocking, 1500ms timeout) to produce categorized bind-address candidates.
 */
export async function probeNetworkInterfaces(
  options: ProbeNetworkInterfacesOptions = {},
): Promise<ProbeNetworkInterfacesResult> {
  const rawInterfaces = options.networkInterfaces ?? os.networkInterfaces();
  const tailscaleStatus =
    options.tailscaleStatus !== undefined
      ? options.tailscaleStatus
      : await probeTailscaleStatus(options.tailscaleTimeoutMs ?? 1_500);

  return classifyNetworkInterfaces(rawInterfaces, tailscaleStatus);
}
