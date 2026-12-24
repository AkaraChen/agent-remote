import { defaultRuntimes, type Runtime } from "@botiverse/oar";
import type {
  AcpcConnectSnippetsDto,
  AgentPlacement,
  EffectiveAgentDto,
  ProbedAgentDto,
} from "../contracts/index.ts";
import {
  resolveHostStaticApiKeyForAgent,
  type HostApiKeyResolverFn,
} from "../credentials/index.ts";
import type { ParsedServerSettings } from "../db/settings.ts";

export const ACPC_INSTALL_UNIX =
  "curl -fsSL https://raw.githubusercontent.com/AkaraChen/acpc/main/install.sh | sh";
export const ACPC_INSTALL_WINDOWS =
  "irm https://raw.githubusercontent.com/AkaraChen/acpc/main/install.ps1 | iex";

export interface RawAgentProbeResult {
  id: string;
  name: string;
  installed: boolean;
  installationKind: "available" | "unsupported" | "not_found";
  via: "executable" | "bundled" | null;
  command: string | null;
  version: string | null;
  reason: string | null;
}

export type AgentProbeFn = () => Promise<RawAgentProbeResult[]>;

/**
 * Computes allowed placement modes for an agent.
 * Hard security invariant:
 * - Only agents with a configured static API Key may run `"inside"` the sandbox.
 * - Subscription-authenticated agents are ALWAYS restricted to `["outside"]`.
 */
export function computeAgentPlacement(hasStaticApiKey: boolean): AgentPlacement[] {
  return hasStaticApiKey ? ["outside", "inside"] : ["outside"];
}

async function probeSingleRuntime(
  runtime: Runtime,
  timeoutMs: number,
): Promise<RawAgentProbeResult> {
  const name = runtime.brand?.name || runtime.id;
  if (!runtime.installation) {
    return {
      id: runtime.id,
      name,
      installed: false,
      installationKind: "not_found",
      via: null,
      command: null,
      version: null,
      reason: null,
    };
  }

  try {
    const snap = await runtime.installation({ timeoutMs });
    if (snap.kind === "available") {
      return {
        id: runtime.id,
        name,
        installed: true,
        installationKind: "available",
        via: snap.via,
        command: snap.via === "executable" ? snap.command : null,
        version: snap.via === "executable" ? (snap.version ?? null) : null,
        reason: null,
      };
    }

    if (snap.kind === "unsupported") {
      return {
        id: runtime.id,
        name,
        installed: false,
        installationKind: "unsupported",
        via: "via" in snap ? snap.via : null,
        command: "command" in snap ? snap.command : null,
        version: "installedVersion" in snap ? (snap.installedVersion ?? null) : null,
        reason: snap.reason,
      };
    }

    return {
      id: runtime.id,
      name,
      installed: false,
      installationKind: "not_found",
      via: null,
      command: null,
      version: null,
      reason: null,
    };
  } catch (err) {
    return {
      id: runtime.id,
      name,
      installed: false,
      installationKind: "not_found",
      via: null,
      command: null,
      version: null,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probes all runtimes registered in `@botiverse/oar`'s `defaultRuntimes`
 * (or a custom runtime list) in parallel.
 */
export async function probeHostAgents(
  options: { runtimes?: readonly Runtime[]; timeoutMs?: number } = {},
): Promise<RawAgentProbeResult[]> {
  const runtimes = options.runtimes ?? defaultRuntimes.list();
  const timeoutMs = options.timeoutMs ?? 5000;
  return Promise.all(runtimes.map((rt) => probeSingleRuntime(rt, timeoutMs)));
}

/**
 * Enriches raw host probes with server settings (global disable state,
 * static API key presence, and allowed placement modes).
 */
export function buildAdminAgentList(
  probed: readonly RawAgentProbeResult[],
  settings: ParsedServerSettings,
  resolveHostApiKey: HostApiKeyResolverFn = resolveHostStaticApiKeyForAgent,
): ProbedAgentDto[] {
  const globalDisabled = new Set(settings.globalDisabledAgents);
  return probed.map((agent) => {
    const hasStaticApiKey = resolveHostApiKey(agent.id) !== null;
    return {
      ...agent,
      globallyDisabled: globalDisabled.has(agent.id),
      hasStaticApiKey,
      agentPlacement: computeAgentPlacement(hasStaticApiKey),
    };
  });
}

/**
 * Computes effective available agents for a given user:
 * `installed - globalDisabledAgents - userDisabledAgents`
 * with each agent's allowed `agentPlacement`.
 */
export function computeEffectiveAgents(
  probed: readonly RawAgentProbeResult[],
  settings: ParsedServerSettings,
  userDisabledAgents: readonly string[],
  resolveHostApiKey: HostApiKeyResolverFn = resolveHostStaticApiKeyForAgent,
): EffectiveAgentDto[] {
  const globalDisabled = new Set(settings.globalDisabledAgents);
  const userDisabled = new Set(userDisabledAgents);

  return probed
    .filter(
      (agent) =>
        agent.installed && !globalDisabled.has(agent.id) && !userDisabled.has(agent.id),
    )
    .map((agent) => {
      const hasStaticApiKey = resolveHostApiKey(agent.id) !== null;
      return {
        id: agent.id,
        name: agent.name,
        via: agent.via,
        version: agent.version,
        agentPlacement: computeAgentPlacement(hasStaticApiKey),
      };
    });
}

function shellQuoteIfNeeded(value: string): string {
  if (/^[a-zA-Z0-9._:/@-]+$/.test(value)) {
    return value;
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function normalizePublicSshHost(raw: string): string {
  const trimmed = raw.trim();
  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return trimmed;
}

/**
 * Generates `AkaraChen/acpc` install and agent registration/launch snippets
 * for macOS/Linux and Windows.
 */
export function buildAcpcConnectSnippets(params: {
  publicSshHost: string;
  username: string;
  effectiveAgents: readonly EffectiveAgentDto[];
}): AcpcConnectSnippetsDto {
  const publicSshHost = normalizePublicSshHost(params.publicSshHost);
  const hostArg = shellQuoteIfNeeded(publicSshHost);
  const userArg = shellQuoteIfNeeded(params.username);

  return {
    publicSshHost,
    username: params.username,
    install: {
      unix: ACPC_INSTALL_UNIX,
      windows: ACPC_INSTALL_WINDOWS,
    },
    agents: params.effectiveAgents.map((agent) => {
      const slug = `remote-${agent.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
      const displayName = `${agent.name} (Remote)`;
      const addCommand = `acpc add --slug ${slug} --name ${shellQuoteIfNeeded(displayName)} agent-remote --host ${hostArg} --user ${userArg} --agent ${shellQuoteIfNeeded(agent.id)}`;
      const runCommand = `acpc -a ${slug}`;
      return {
        agentId: agent.id,
        name: agent.name,
        slug,
        agentPlacement: agent.agentPlacement,
        addCommand,
        runCommand,
      };
    }),
  };
}
