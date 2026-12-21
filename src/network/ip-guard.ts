import * as dns from "node:dns";
import * as net from "node:net";
import * as os from "node:os";

export const FORBIDDEN_IPV4_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const;

export const FORBIDDEN_IPV6_CIDRS = [
  "::/128",
  "::1/128",
  "::ffff:0:0/96",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
  "100::/64",
  "2001:db8::/32",
] as const;

export const FORBIDDEN_EGRESS_CIDRS: readonly string[] = [
  ...FORBIDDEN_IPV4_CIDRS,
  ...FORBIDDEN_IPV6_CIDRS,
];

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface AssertSafeUpstreamUrlOptions {
  /**
   * Explicitly allow loopback/internal upstreams in automated tests.
   * Defaults to `false` (fail-closed).
   */
  allowInternalForTests?: boolean;
  /** Optional DNS lookup override for deterministic testing. */
  lookup?: DnsLookupFn;
}

export class ForbiddenUpstreamError extends Error {
  readonly code = "FORBIDDEN_UPSTREAM";

  constructor(message: string) {
    super(message);
    this.name = "ForbiddenUpstreamError";
  }
}

function createStaticBlockList(): net.BlockList {
  const blockList = new net.BlockList();
  for (const cidr of FORBIDDEN_IPV4_CIDRS) {
    const [network, prefixStr] = cidr.split("/");
    if (network && prefixStr) {
      blockList.addSubnet(network, Number(prefixStr), "ipv4");
    }
  }
  for (const cidr of FORBIDDEN_IPV6_CIDRS) {
    // Skip ::ffff:0:0/96 in net.BlockList because BlockList internally maps IPv4
    // addresses into ::ffff:0:0/96; adding it would block all public IPv4 addresses.
    // Instead, BlockList automatically checks IPv4-mapped IPv6 addresses (both dotted
    // ::ffff:127.0.0.1 and hex ::ffff:7f00:1) against the IPv4 rules above.
    if (cidr === "::ffff:0:0/96") {
      continue;
    }
    const [network, prefixStr] = cidr.split("/");
    if (network && prefixStr) {
      blockList.addSubnet(network, Number(prefixStr), "ipv6");
    }
  }
  return blockList;
}

const STATIC_BLOCK_LIST = createStaticBlockList();

/**
 * Strips IPv6 brackets (`[::1]`) and zone IDs (`fe80::1%eth0`).
 */
export function normalizeIpLiteral(raw: string): string {
  let value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  const zoneIdx = value.indexOf("%");
  if (zoneIdx !== -1) {
    value = value.slice(0, zoneIdx);
  }
  return value;
}

/**
 * Enumerates all non-empty IP addresses assigned to the current host's network interfaces.
 */
export function getHostInterfaceIps(): string[] {
  const interfaces = os.networkInterfaces();
  const ips = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.address && entry.address.trim().length > 0) {
        ips.add(normalizeIpLiteral(entry.address));
      }
    }
  }
  return [...ips];
}

/**
 * Returns `FORBIDDEN_EGRESS_CIDRS` plus `/32` and `/128` host interface CIDRs
 * not already covered by private ranges (e.g. a host's public NIC IP).
 */
export function getForbiddenEgressCidrs(): string[] {
  const cidrs = new Set<string>(FORBIDDEN_EGRESS_CIDRS);
  for (const ip of getHostInterfaceIps()) {
    const family = net.isIP(ip);
    if (family === 4) {
      cidrs.add(`${ip}/32`);
    } else if (family === 6) {
      cidrs.add(`${ip}/128`);
    }
  }
  return [...cidrs];
}

function buildHostInterfaceBlockList(): net.BlockList {
  const blockList = new net.BlockList();
  for (const ip of getHostInterfaceIps()) {
    const family = net.isIP(ip);
    if (family === 4) {
      blockList.addAddress(ip, "ipv4");
    } else if (family === 6) {
      blockList.addAddress(ip, "ipv6");
    }
  }
  return blockList;
}

/**
 * Returns `true` if `ip` is invalid or falls into any private, loopback,
 * link-local, CGNAT, IMDS, multicast, reserved, IPv4-mapped IPv6, or
 * current-host network interface address.
 */
export function isForbiddenInternalIp(rawIp: string): boolean {
  const ip = normalizeIpLiteral(rawIp);
  const family = net.isIP(ip);
  if (family === 0) {
    return true;
  }

  const hostBlockList = buildHostInterfaceBlockList();

  if (family === 4) {
    return STATIC_BLOCK_LIST.check(ip, "ipv4") || hostBlockList.check(ip, "ipv4");
  }

  // Explicitly unwrap dotted-decimal IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  // and check against IPv4 rules in addition to IPv6 rules.
  const mappedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip);
  if (mappedMatch?.[1] && net.isIP(mappedMatch[1]) === 4) {
    if (
      STATIC_BLOCK_LIST.check(mappedMatch[1], "ipv4") ||
      hostBlockList.check(mappedMatch[1], "ipv4")
    ) {
      return true;
    }
  }

  return STATIC_BLOCK_LIST.check(ip, "ipv6") || hostBlockList.check(ip, "ipv6");
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedAddress[]> {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records
    .filter((r): r is dns.LookupAddress & { family: 4 | 6 } => r.family === 4 || r.family === 6)
    .map((r) => ({ address: r.address, family: r.family }));
}

/**
 * Resolves a hostname (or literal IP) and validates that EVERY resolved address
 * is a safe public IP (unless `allowInternalForTests` is explicitly `true`).
 */
export async function resolveSafeHostAddresses(
  hostname: string,
  options: AssertSafeUpstreamUrlOptions = {},
): Promise<ResolvedAddress[]> {
  const normalizedHost = normalizeIpLiteral(hostname);
  if (!normalizedHost) {
    throw new ForbiddenUpstreamError("Upstream hostname must not be empty.");
  }

  const lower = normalizedHost.toLowerCase();
  if (!options.allowInternalForTests && (lower === "localhost" || lower.endsWith(".localhost"))) {
    throw new ForbiddenUpstreamError(`Blocked forbidden internal hostname: ${hostname}`);
  }

  const literalFamily = net.isIP(normalizedHost);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!options.allowInternalForTests && isForbiddenInternalIp(normalizedHost)) {
      throw new ForbiddenUpstreamError(`Blocked forbidden internal IP: ${normalizedHost}`);
    }
    return [{ address: normalizedHost, family: literalFamily }];
  }

  const lookup = options.lookup ?? defaultDnsLookup;
  let records: ResolvedAddress[];
  try {
    records = await lookup(normalizedHost);
  } catch (err) {
    throw new ForbiddenUpstreamError(
      `Failed to resolve upstream hostname "${hostname}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (records.length === 0) {
    throw new ForbiddenUpstreamError(`Upstream hostname "${hostname}" resolved to no addresses.`);
  }

  if (!options.allowInternalForTests) {
    for (const record of records) {
      if (isForbiddenInternalIp(record.address)) {
        throw new ForbiddenUpstreamError(
          `Blocked upstream "${hostname}" resolving to forbidden internal IP: ${record.address}`,
        );
      }
    }
  }

  return records;
}

/**
 * Validates that an upstream URL uses `http:` or `https:` and that neither its
 * literal host nor any of its DNS A/AAAA records point to a forbidden internal IP.
 */
export async function assertSafeUpstreamUrl(
  input: string | URL,
  options: AssertSafeUpstreamUrlOptions = {},
): Promise<{ url: URL; addresses: ResolvedAddress[] }> {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.toString()) : new URL(input);
  } catch {
    throw new ForbiddenUpstreamError(`Invalid upstream URL: ${String(input)}`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ForbiddenUpstreamError(
      `Blocked unsupported upstream protocol "${url.protocol}". Only http: and https: are allowed.`,
    );
  }

  const addresses = await resolveSafeHostAddresses(url.hostname, options);
  return { url, addresses };
}
