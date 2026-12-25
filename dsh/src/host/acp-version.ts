import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { ACP_ADAPTER_PACKAGE } from "../shared/types.ts";

export const NPM_REGISTRY_ACP_URL =
  "https://registry.npmjs.org/@zaimokuza%2Fdsh-acp-adapter";
export const NPMMIRROR_REGISTRY_ACP_URL =
  "https://registry.npmmirror.com/@zaimokuza%2Fdsh-acp-adapter";

const DEFAULT_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 10 * 60 * 1_000;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
}

const SEMVER_RE =
  /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  if (
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    !Number.isInteger(patch)
  ) {
    return null;
  }
  const prerelease: Array<number | string> = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = typeof ai === "number";
    const bNum = typeof bi === "number";
    if (aNum && bNum) return ai - bi;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

interface Comparator {
  op: "=" | ">" | ">=" | "<" | "<=";
  version: ParsedSemver;
  hasPrerelease: boolean;
}

function expandTokenToComparators(token: string): Comparator[] | null {
  const t = token.trim();
  if (!t || t === "*" || t === "x" || t === "X") {
    return [];
  }

  // Caret range: ^major.minor.patch[-pre]
  if (t.startsWith("^")) {
    const v = parseSemver(t.slice(1));
    if (!v) return null;
    let upper: ParsedSemver;
    if (v.major > 0) {
      upper = { major: v.major + 1, minor: 0, patch: 0, prerelease: [] };
    } else if (v.minor > 0) {
      upper = { major: 0, minor: v.minor + 1, patch: 0, prerelease: [] };
    } else {
      upper = { major: 0, minor: 0, patch: v.patch + 1, prerelease: [] };
    }
    return [
      { op: ">=", version: v, hasPrerelease: v.prerelease.length > 0 },
      { op: "<", version: upper, hasPrerelease: false },
    ];
  }

  // Tilde range: ~major.minor.patch[-pre]
  if (t.startsWith("~")) {
    const raw = t.slice(1);
    const v = parseSemver(raw);
    if (!v) return null;
    const dotCount = raw.split("-")[0]!.split(".").length;
    const upper: ParsedSemver =
      dotCount === 1
        ? { major: v.major + 1, minor: 0, patch: 0, prerelease: [] }
        : { major: v.major, minor: v.minor + 1, patch: 0, prerelease: [] };
    return [
      { op: ">=", version: v, hasPrerelease: v.prerelease.length > 0 },
      { op: "<", version: upper, hasPrerelease: false },
    ];
  }

  const opMatch = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(t);
  if (!opMatch) return null;
  const op = (opMatch[1] ?? "=") as Comparator["op"];
  const rawVer = opMatch[2]!.trim();

  // Handle wildcard like 0.3.x or 0.3.*
  if (/[xX*]/.test(rawVer)) {
    const parts = rawVer.replace(/^v/, "").split(".");
    const major = parts[0] && /^\d+$/.test(parts[0]) ? Number(parts[0]) : null;
    const minor = parts[1] && /^\d+$/.test(parts[1]) ? Number(parts[1]) : null;
    if (major === null) return [];
    if (minor === null) {
      return [
        {
          op: ">=",
          version: { major, minor: 0, patch: 0, prerelease: [] },
          hasPrerelease: false,
        },
        {
          op: "<",
          version: { major: major + 1, minor: 0, patch: 0, prerelease: [] },
          hasPrerelease: false,
        },
      ];
    }
    return [
      {
        op: ">=",
        version: { major, minor, patch: 0, prerelease: [] },
        hasPrerelease: false,
      },
      {
        op: "<",
        version: { major, minor: minor + 1, patch: 0, prerelease: [] },
        hasPrerelease: false,
      },
    ];
  }

  const v = parseSemver(rawVer);
  if (!v) return null;
  return [{ op, version: v, hasPrerelease: v.prerelease.length > 0 }];
}

function testComparator(target: ParsedSemver, comp: Comparator): boolean {
  const cmp = compareSemver(target, comp.version);
  switch (comp.op) {
    case "=":
      return cmp === 0;
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
  }
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  const target = parseSemver(version);
  if (!target) return false;
  const trimmedRange = range.trim();
  if (!trimmedRange) return false;

  const orClauses = trimmedRange.split("||");
  for (const clause of orClauses) {
    const tokens = clause
      .trim()
      .replace(/([<>]=?|=)\s+/g, "$1")
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) continue;

    const comparators: Comparator[] = [];
    let validClause = true;
    for (const token of tokens) {
      const expanded = expandTokenToComparators(token);
      if (expanded === null) {
        validClause = false;
        break;
      }
      comparators.push(...expanded);
    }
    if (!validClause) continue;

    if (comparators.length === 0) {
      // Wildcard `*` only matches non-prerelease versions
      if (target.prerelease.length === 0) return true;
      continue;
    }

    // Standard SemVer prerelease matching: if target has a prerelease tag,
    // at least one comparator in the set must have the same [major, minor, patch] tuple
    // with a prerelease tag.
    if (target.prerelease.length > 0) {
      const allowedByPrereleaseTuple = comparators.some(
        (c) =>
          c.hasPrerelease &&
          c.version.major === target.major &&
          c.version.minor === target.minor &&
          c.version.patch === target.patch,
      );
      if (!allowedByPrereleaseTuple) {
        continue;
      }
    }

    if (comparators.every((c) => testComparator(target, c))) {
      return true;
    }
  }
  return false;
}

const DSH_HOST_PACKAGE_NAMES = new Set([
  "@deepseek-ai/dsh",
  "@deepseek-ai/dsh-plugin-manager",
]);

function readPackageVersionFromDirWalk(startPath: string): string | null {
  try {
    let dir = path.resolve(startPath);
    try {
      if (fs.statSync(dir).isFile()) {
        dir = path.dirname(dir);
      }
    } catch {
      dir = path.dirname(dir);
    }
    for (let depth = 0; depth < 8; depth += 1) {
      const pkgPath = path.join(dir, "package.json");
      if (fs.existsSync(pkgPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
            name?: unknown;
            version?: unknown;
          };
          if (
            typeof parsed.name === "string" &&
            DSH_HOST_PACKAGE_NAMES.has(parsed.name) &&
            typeof parsed.version === "string" &&
            parsed.version.trim()
          ) {
            return parsed.version.trim();
          }
        } catch {
          // Ignore unreadable package.json
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Ignore
  }
  return null;
}

export function detectDshRuntimeVersion(options?: {
  dshRuntimeVersion?: string | null;
  argv1?: string;
}): string | null {
  if (options && "dshRuntimeVersion" in options) {
    const trimmed = options.dshRuntimeVersion?.trim();
    return trimmed ? trimmed : null;
  }

  const argv1 = options?.argv1 ?? process.argv[1];
  if (argv1) {
    const fromArgv = readPackageVersionFromDirWalk(argv1);
    if (fromArgv) return fromArgv;
  }

  const requireBases = [
    ...(argv1 ? [argv1] : []),
    import.meta.url,
  ];
  for (const base of requireBases) {
    try {
      const req = createRequire(base);
      for (const pkgName of [
        "@deepseek-ai/dsh/package.json",
        "@deepseek-ai/dsh-plugin-manager/package.json",
      ]) {
        try {
          const pkg = req(pkgName) as { version?: unknown };
          if (typeof pkg?.version === "string" && pkg.version.trim()) {
            return pkg.version.trim();
          }
        } catch {
          // Try next package
        }
      }
    } catch {
      // Try next require base
    }
  }

  return null;
}

interface NpmRegistryDocument {
  versions?: Record<
    string,
    {
      version?: string;
      engines?: {
        dsh?: string;
      };
    }
  >;
}

export function selectMatchingAcpAdapterVersion(
  registryDoc: NpmRegistryDocument,
  dshRuntimeVersion: string,
): string | null {
  if (!registryDoc?.versions || typeof registryDoc.versions !== "object") {
    return null;
  }
  let bestVersion: string | null = null;
  let bestParsed: ParsedSemver | null = null;

  for (const [verKey, meta] of Object.entries(registryDoc.versions)) {
    const dshRange = meta?.engines?.dsh;
    if (typeof dshRange !== "string" || !dshRange.trim()) continue;
    if (!satisfiesSemverRange(dshRuntimeVersion, dshRange)) continue;
    const parsed = parseSemver(verKey);
    if (!parsed) continue;
    if (!bestParsed || compareSemver(parsed, bestParsed) > 0) {
      bestParsed = parsed;
      bestVersion = verKey;
    }
  }

  return bestVersion;
}

interface CacheEntry {
  spec: string;
  expiresAt: number;
}

const specCache = new Map<string, CacheEntry>();

export function clearAcpAdapterVersionCache(): void {
  specCache.clear();
}

export interface ResolveAcpAdapterSpecOptions {
  dshRuntimeVersion?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  bypassCache?: boolean;
}

async function fetchRegistryJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<NpmRegistryDocument | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      headers: {
        accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as NpmRegistryDocument;
    if (!json || typeof json !== "object") return null;
    return json;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveRecommendedAcpAdapterSpec(
  options: ResolveAcpAdapterSpecOptions = {},
): Promise<string> {
  const dshVersion = detectDshRuntimeVersion(
    "dshRuntimeVersion" in options
      ? { dshRuntimeVersion: options.dshRuntimeVersion }
      : undefined,
  );
  if (!dshVersion) {
    return ACP_ADAPTER_PACKAGE;
  }

  if (!options.bypassCache && !options.fetchImpl) {
    const cached = specCache.get(dshVersion);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.spec;
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const doc =
    (await fetchRegistryJson(NPM_REGISTRY_ACP_URL, fetchImpl, timeoutMs)) ??
    (await fetchRegistryJson(NPMMIRROR_REGISTRY_ACP_URL, fetchImpl, timeoutMs));

  const bestVersion = doc
    ? selectMatchingAcpAdapterVersion(doc, dshVersion)
    : null;
  const spec = bestVersion
    ? `${ACP_ADAPTER_PACKAGE}@${bestVersion}`
    : ACP_ADAPTER_PACKAGE;

  if (!options.fetchImpl) {
    specCache.set(dshVersion, {
      spec,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
  }

  return spec;
}
