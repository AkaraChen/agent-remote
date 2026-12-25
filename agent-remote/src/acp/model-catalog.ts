import * as fs from "node:fs";
import * as path from "node:path";
import type {
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";
import {
  defaultRuntimes,
  type AvailableInstallation,
  type ModelEntry,
  type Runtime,
  type SessionOptions,
} from "@botiverse/oar";
import type { AgentPlacement } from "../contracts/index.ts";

export const MODEL_CONFIG_ID = "model";
export const REASONING_EFFORT_CONFIG_ID = "reasoning_effort";
export const WORKSPACE_TOOLS_CONFIG_ID = "workspace_tools";
export const DEFAULT_MODEL_CACHE_TTL_MS = 300_000;
const MAX_IN_MEMORY_CACHE_ENTRIES = 64;

const EFFORT_SCALE = ["low", "medium", "high", "xhigh", "max"] as const;

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

interface CachedModelEntry {
  models: readonly ModelEntry[];
  expiresAt: number;
}

interface DiskModelCachePayload {
  agentId: string;
  placement: AgentPlacement;
  version: string;
  cachedAt: number;
  models: readonly ModelEntry[];
}

// Keyed per Runtime instance so production singletons share the 60s cache across
// connections while isolated test runtimes never cross-contaminate.
let memoryCache = new WeakMap<Runtime, Map<string, CachedModelEntry>>();

export function clearModelCatalogCache(): void {
  memoryCache = new WeakMap<Runtime, Map<string, CachedModelEntry>>();
}

function buildCacheKey(
  agentId: string,
  placement: AgentPlacement,
  version: string | undefined,
): string {
  return `${agentId}:${placement}:${version ?? ""}`;
}

function getSafeCacheFilename(agentId: string): string {
  const safe = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${safe || "agent"}.json`;
}

function readMemoryCache(
  runtime: Runtime,
  key: string,
  now: number,
): readonly ModelEntry[] | undefined {
  const byKey = memoryCache.get(runtime);
  if (!byKey) return undefined;
  const hit = byKey.get(key);
  if (!hit) return undefined;
  if (now >= hit.expiresAt) {
    byKey.delete(key);
    return undefined;
  }
  return hit.models;
}

function writeMemoryCache(
  runtime: Runtime,
  key: string,
  models: readonly ModelEntry[],
  now: number,
  ttlMs: number,
): void {
  let byKey = memoryCache.get(runtime);
  if (!byKey) {
    byKey = new Map();
    memoryCache.set(runtime, byKey);
  }
  if (byKey.size >= MAX_IN_MEMORY_CACHE_ENTRIES && !byKey.has(key)) {
    const oldestKey = byKey.keys().next().value;
    if (oldestKey !== undefined) {
      byKey.delete(oldestKey);
    }
  }
  byKey.set(key, { models, expiresAt: now + ttlMs });
}

function readDiskCache(
  dataDir: string,
  agentId: string,
  placement: AgentPlacement,
  version: string | undefined,
  now: number,
  ttlMs: number,
): { models: readonly ModelEntry[]; cachedAt: number } | undefined {
  const filePath = path.join(dataDir, "model-cache", getSafeCacheFilename(agentId));
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DiskModelCachePayload>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.agentId !== agentId ||
      parsed.placement !== placement ||
      parsed.version !== (version ?? "") ||
      typeof parsed.cachedAt !== "number" ||
      !Array.isArray(parsed.models)
    ) {
      return undefined;
    }
    if (now - parsed.cachedAt >= ttlMs || now < parsed.cachedAt - 5_000) {
      return undefined;
    }
    return {
      models: parsed.models as readonly ModelEntry[],
      cachedAt: parsed.cachedAt,
    };
  } catch {
    return undefined;
  }
}

function writeDiskCache(
  dataDir: string,
  agentId: string,
  placement: AgentPlacement,
  version: string | undefined,
  models: readonly ModelEntry[],
  now: number,
): void {
  const dir = path.join(dataDir, "model-cache");
  const filePath = path.join(dir, getSafeCacheFilename(agentId));
  const payload: DiskModelCachePayload = {
    agentId,
    placement,
    version: version ?? "",
    cachedAt: now,
    models,
  };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      fs.chmodSync(dir, 0o700);
    }
    const tmpPath = `${filePath}.${process.pid}.${now}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Best-effort disk cache; never fail session creation on cache write errors
  }
}

export interface DiscoverRuntimeModelsOptions {
  runtime: Runtime;
  installation: AvailableInstallation;
  agentId: string;
  placement: AgentPlacement;
  cwd?: string;
  env?: SessionOptions["env"];
  dataDir?: string;
  /** Persist/read `<dataDir>/model-cache/<agentId>.json` (0600) for short-lived `local` probes. */
  useDiskCache?: boolean;
  ttlMs?: number;
  timeoutMs?: number;
  now?: number;
}

/**
 * Non-blocking background pre-warmer for `agent-remote serve`: probes installed
 * runtimes and populates the in-memory model catalog cache so the first DSH
 * model-picker probe returns in <50ms. Silently ignores all errors.
 */
export async function warmModelCatalogsInBackground(options: {
  dataDir: string;
  runtimes?: readonly Runtime[];
  timeoutMs?: number;
}): Promise<void> {
  const runtimeList = options.runtimes ?? defaultRuntimes.list();
  await Promise.allSettled(
    runtimeList.map(async (runtime) => {
      if (typeof runtime.installation !== "function" || typeof runtime.listModels !== "function") {
        return;
      }
      try {
        const snap = await runtime.installation({ timeoutMs: 3_000 });
        if (snap.kind !== "available") return;
        await discoverRuntimeModels({
          runtime,
          installation: snap,
          agentId: runtime.id,
          placement: "outside",
          cwd: options.dataDir,
          dataDir: options.dataDir,
          useDiskCache: false,
          timeoutMs: options.timeoutMs ?? 15_000,
        });
      } catch {
        // Best-effort background warmup; never surface errors
      }
    }),
  );
}

/**
 * Queries `runtime.listModels` with a bounded 5-minute TTL cache (in-memory per
 * `${agentId}:${placement}:${version ?? ""}` plus optional 0600 disk cache for
 * short-lived `local` probes) and returns only usable (`!m.disabled`) models.
 * Never throws: absent/unsupported/unauthenticated/failing calls return `[]`.
 */
export async function discoverRuntimeModels(
  options: DiscoverRuntimeModelsOptions,
): Promise<readonly ModelEntry[]> {
  if (typeof options.runtime.listModels !== "function") {
    return [];
  }

  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_MODEL_CACHE_TTL_MS;
  const version =
    "version" in options.installation &&
    typeof options.installation.version === "string"
      ? options.installation.version
      : undefined;
  const cacheKey = buildCacheKey(options.agentId, options.placement, version);

  const memHit = readMemoryCache(options.runtime, cacheKey, now);
  if (memHit !== undefined) {
    return memHit;
  }

  if (options.useDiskCache && options.dataDir) {
    const diskHit = readDiskCache(
      options.dataDir,
      options.agentId,
      options.placement,
      version,
      now,
      ttlMs,
    );
    if (diskHit !== undefined) {
      const remainingTtl = Math.max(0, diskHit.cachedAt + ttlMs - now);
      writeMemoryCache(options.runtime, cacheKey, diskHit.models, now, remainingTtl);
      return diskHit.models;
    }
  }

  try {
    const result = await options.runtime.listModels(options.installation, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
      timeoutMs: options.timeoutMs ?? 15_000,
    });
    if (result.kind !== "ok") {
      return [];
    }
    const usable = result.models.filter((m) => !m.disabled);
    if (usable.length > 0) {
      writeMemoryCache(options.runtime, cacheKey, usable, now, ttlMs);
      if (options.useDiskCache && options.dataDir) {
        writeDiskCache(
          options.dataDir,
          options.agentId,
          options.placement,
          version,
          usable,
          now,
        );
      }
    }
    return usable;
  } catch {
    return [];
  }
}

export function formatModelLabel(
  model: ModelEntry,
  hasDistinctProviders: boolean,
): string {
  const baseLabel = model.displayName?.trim() || model.id;
  if (!hasDistinctProviders) {
    return baseLabel;
  }
  const providerDisplay = model.provider?.displayName?.trim();
  if (!providerDisplay) {
    return baseLabel;
  }
  if (baseLabel.toLowerCase().startsWith(providerDisplay.toLowerCase())) {
    return baseLabel;
  }
  return `${providerDisplay} / ${baseLabel}`;
}

function formatEffortLabel(effortId: string): string {
  return EFFORT_LABELS[effortId] ?? effortId;
}

export function computeUnionEffortOptions(
  usableModels: readonly ModelEntry[],
): SessionConfigSelectOption[] {
  const detailById = new Map<string, { displayName?: string; description?: string }>();
  const seenOrder: string[] = [];

  for (const model of usableModels) {
    if (!model.effortLevels?.length) continue;
    const details = new Map(
      (model.effortDetails ?? []).map((d) => [d.id, d] as const),
    );
    for (const level of model.effortLevels) {
      if (!detailById.has(level)) {
        seenOrder.push(level);
        const detail = details.get(level);
        detailById.set(level, {
          displayName: detail?.displayName?.trim() || undefined,
          description: detail?.description?.trim() || undefined,
        });
      } else {
        const existing = detailById.get(level)!;
        const detail = details.get(level);
        if (!existing.displayName && detail?.displayName?.trim()) {
          existing.displayName = detail.displayName.trim();
        }
        if (!existing.description && detail?.description?.trim()) {
          existing.description = detail.description.trim();
        }
      }
    }
  }

  if (seenOrder.length === 0) {
    return [];
  }

  const orderedIds: string[] = [];
  for (const canonical of EFFORT_SCALE) {
    if (detailById.has(canonical)) {
      orderedIds.push(canonical);
    }
  }
  for (const id of seenOrder) {
    if (!orderedIds.includes(id)) {
      orderedIds.push(id);
    }
  }

  return orderedIds.map((id) => {
    const meta = detailById.get(id);
    return {
      value: id,
      name: meta?.displayName ?? formatEffortLabel(id),
      ...(meta?.description ? { description: meta.description } : {}),
    };
  });
}

export interface BuiltSessionConfigOptions {
  configOptions?: SessionConfigOption[];
  selectedModel?: string;
  selectedEffort?: string;
}

export interface WorkspaceToolsConfigInput {
  supported: boolean;
  currentTools: "client" | "sandbox";
}

function buildWorkspaceToolsConfigOption(
  currentTools: "client" | "sandbox",
): SessionConfigOption {
  return {
    type: "select",
    id: WORKSPACE_TOOLS_CONFIG_ID,
    name: "工作位置",
    currentValue: currentTools,
    options: [
      {
        value: "client",
        name: "本机目录",
        description: "读写当前会话所在的本机工作区目录",
      },
      {
        value: "sandbox",
        name: "远端沙盒",
        description: "在隔离沙盒目录中执行文件与命令",
      },
    ],
  };
}

/**
 * Builds ACP v1 `configOptions` (`category: "model"`, `category: "thought_level"`,
 * and optional `workspace_tools`) from usable OAR `ModelEntry` items.
 *
 * Keeps the runtime's canonical union of `effortLevels` in `reasoning_effort.options`
 * regardless of the currently selected model so DSH `ModelSelect` / `convergeConfig`
 * never triggers rollback when switching to a model with fewer or no effort levels.
 */
export function buildSessionConfigOptions(params: {
  usableModels: readonly ModelEntry[];
  preferredModel?: string | null;
  preferredEffort?: string | null;
  toolsConfig?: WorkspaceToolsConfigInput;
}): BuiltSessionConfigOptions {
  const { usableModels, preferredModel, preferredEffort, toolsConfig } = params;
  const toolsOption = toolsConfig?.supported
    ? buildWorkspaceToolsConfigOption(toolsConfig.currentTools)
    : undefined;

  if (usableModels.length === 0) {
    return toolsOption ? { configOptions: [toolsOption] } : {};
  }

  const distinctProviders = new Set<string>();
  for (const m of usableModels) {
    const key = m.provider?.id?.trim() || m.provider?.displayName?.trim();
    if (key) distinctProviders.add(key);
  }
  const hasDistinctProviders = distinctProviders.size > 1;

  const validModelIds = new Set(usableModels.map((m) => m.id));
  const selectedModel =
    (preferredModel && validModelIds.has(preferredModel) ? preferredModel : undefined) ??
    usableModels.find((m) => m.default)?.id ??
    usableModels[0]!.id;

  const selectedModelEntry = usableModels.find((m) => m.id === selectedModel);

  const modelOption: SessionConfigOption = {
    type: "select",
    id: MODEL_CONFIG_ID,
    name: "Model",
    category: "model",
    currentValue: selectedModel,
    options: usableModels.map((m) => ({
      value: m.id,
      name: formatModelLabel(m, hasDistinctProviders),
      ...(m.resolvedId && m.resolvedId !== m.id ? { description: m.resolvedId } : {}),
    })),
  };

  const unionEfforts = computeUnionEffortOptions(usableModels);
  if (unionEfforts.length === 0) {
    return {
      configOptions: toolsOption ? [modelOption, toolsOption] : [modelOption],
      selectedModel,
    };
  }

  const validEffortIds = new Set(unionEfforts.map((o) => o.value));
  const selectedEffort =
    (preferredEffort && validEffortIds.has(preferredEffort)
      ? preferredEffort
      : undefined) ??
    (selectedModelEntry?.defaultEffort &&
    validEffortIds.has(selectedModelEntry.defaultEffort)
      ? selectedModelEntry.defaultEffort
      : undefined) ??
    (validEffortIds.has("high") ? "high" : undefined) ??
    unionEfforts[0]!.value;

  const effortOption: SessionConfigOption = {
    type: "select",
    id: REASONING_EFFORT_CONFIG_ID,
    name: "Thinking Effort",
    category: "thought_level",
    currentValue: selectedEffort,
    options: unionEfforts,
  };

  return {
    configOptions: toolsOption
      ? [modelOption, effortOption, toolsOption]
      : [modelOption, effortOption],
    selectedModel,
    selectedEffort,
  };
}

/**
 * Resolves the effective OAR `{ model, effort }` to pass to `SessionOptions` or
 * `oarSession.configure()`:
 * - If the selected `ModelEntry` has no `effortLevels`, omits `effort`.
 * - If `selectedEffort` is in `effortLevels`, passes it through verbatim.
 * - Otherwise clamps to the closest supported level on `low < medium < high < xhigh < max`
 *   (or `m.defaultEffort ?? m.effortLevels[m.effortLevels.length - 1]` when off-scale).
 */
export function resolveEffectiveOarModelAndEffort(params: {
  usableModels: readonly ModelEntry[];
  selectedModel?: string;
  selectedEffort?: string;
}): { model?: string; effort?: string } {
  const { usableModels, selectedModel, selectedEffort } = params;
  if (!selectedModel) {
    return {};
  }

  const entry = usableModels.find((m) => m.id === selectedModel);
  if (!entry) {
    return { model: selectedModel };
  }

  const supported = entry.effortLevels;
  if (!supported || supported.length === 0) {
    return { model: entry.id };
  }

  if (!selectedEffort) {
    return { model: entry.id };
  }

  if (supported.includes(selectedEffort)) {
    return { model: entry.id, effort: selectedEffort };
  }

  const requestedIdx = EFFORT_SCALE.indexOf(
    selectedEffort as (typeof EFFORT_SCALE)[number],
  );
  if (requestedIdx !== -1) {
    let bestLevel: string | undefined;
    let bestDist = Number.POSITIVE_INFINITY;
    let bestIdx = Number.POSITIVE_INFINITY;

    for (const candidate of supported) {
      const idx = EFFORT_SCALE.indexOf(
        candidate as (typeof EFFORT_SCALE)[number],
      );
      if (idx === -1) continue;
      const dist = Math.abs(idx - requestedIdx);
      if (
        dist < bestDist ||
        (dist === bestDist &&
          (candidate === entry.defaultEffort ||
            (bestLevel !== entry.defaultEffort && idx < bestIdx)))
      ) {
        bestLevel = candidate;
        bestDist = dist;
        bestIdx = idx;
      }
    }

    if (bestLevel !== undefined) {
      return { model: entry.id, effort: bestLevel };
    }
  }

  const fallback =
    entry.defaultEffort && supported.includes(entry.defaultEffort)
      ? entry.defaultEffort
      : supported[supported.length - 1];
  return {
    model: entry.id,
    ...(fallback ? { effort: fallback } : {}),
  };
}
