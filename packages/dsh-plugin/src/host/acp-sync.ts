import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  ACP_ENTRY_PREFIX,
  PLUGIN_ID,
  type AcpAdapterAgentEntry,
  type DshCredentialsService,
  type DshPluginContext,
  type DshSubagentDescriptor,
  type LocalServerConfig,
  type LocalServerState,
  type RemoteServerCard,
} from "../shared/types.ts";
import {
  formatRemoteHostAddress,
  getRemotePasswordCredentialKey,
  resolveRemoteEffectivePlacement,
  sanitizeIdSlug,
} from "./remote-servers.ts";

export interface BuildManagedEntriesInput {
  binaryPath: string | null;
  localConfig: LocalServerConfig;
  localState: LocalServerState;
  localDataDir: string;
  remoteCards: RemoteServerCard[];
  clientConfigPath: string;
}

const ENV_PLACEHOLDER_RE = /^\$\{([A-Z0-9_]+)\}$/;

export function buildManagedAcpEntries(
  input: BuildManagedEntriesInput,
): Record<string, AcpAdapterAgentEntry> {
  const entries: Record<string, AcpAdapterAgentEntry> = {};
  const { binaryPath, localConfig, localState, localDataDir, remoteCards, clientConfigPath } =
    input;

  if (!binaryPath) {
    return entries;
  }

  // 1. Local sandboxed runtime entries: ar-local-<agentId>
  if (localConfig.exposeLocalRuntime) {
    for (const agent of localState.agents) {
      if (agent.installed === false) continue;
      const supportsInside =
        localState.sandboxAvailable && agent.agentPlacement.includes("inside");
      const placement =
        localConfig.preferSandboxPlacement && supportsInside ? "inside" : "outside";
      const entryId = `${ACP_ENTRY_PREFIX}local-${sanitizeIdSlug(agent.id)}`;
      entries[entryId] = {
        name: `${agent.name} (Local)`,
        command: binaryPath,
        args: [
          "local",
          "--agent",
          agent.id,
          "--tools",
          localConfig.localTools,
          "--placement",
          placement,
          "--data-dir",
          localDataDir,
        ],
        env: {},
        catalogId: `agent-remote:local:${agent.id}`,
      };
    }
  }

  // 2. Remote server entries: ar-<serverId>-<agentId>
  for (const card of remoteCards) {
    if (!card.enabled) continue;
    const hostAddr = formatRemoteHostAddress(card.host, card.port);
    const serverSlug = sanitizeIdSlug(card.id);
    for (const agent of card.agents) {
      const placement = resolveRemoteEffectivePlacement(card, agent);
      const entryId = `${ACP_ENTRY_PREFIX}${serverSlug}-${sanitizeIdSlug(agent.id)}`;
      const args = [
        "connect",
        "--host",
        hostAddr,
        "--user",
        card.username,
        "--agent",
        agent.id,
        "--tools",
        card.tools,
        "--placement",
        placement,
      ];

      const env: Record<string, string> = {
        AGENT_REMOTE_CONFIG: clientConfigPath,
      };

      if (card.authMode === "identity" && card.identityPath) {
        args.push("--identity", card.identityPath);
      } else if (card.authMode === "password") {
        // Store only credential placeholder in settings — NEVER plaintext password!
        env.AGENT_REMOTE_PASSWORD = `\${${getRemotePasswordCredentialKey(card.id)}}`;
      }

      entries[entryId] = {
        name: `${agent.name} (${card.name})`,
        command: binaryPath,
        args,
        env,
        catalogId: `agent-remote:remote:${card.id}:${agent.id}`,
      };
    }
  }

  return entries;
}

export async function resolveEntryEnv(
  entry: Pick<AcpAdapterAgentEntry, "env">,
  credentials?: DshCredentialsService,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const [k, rawVal] of Object.entries(entry.env)) {
    const match = ENV_PLACEHOLDER_RE.exec(rawVal);
    if (match && match[1] && credentials) {
      const secret = await credentials.get(match[1]);
      if (secret !== undefined && secret !== null) {
        resolved[k] = secret;
        continue;
      }
    }
    resolved[k] = rawVal;
  }
  return resolved;
}

export function detectAcpAdapterInstalled(ctx: DshPluginContext): boolean {
  if (ctx.plugins?.has) {
    if (
      ctx.plugins.has(ACP_ADAPTER_PACKAGE) ||
      ctx.plugins.has(ACP_ADAPTER_NAMESPACE)
    ) {
      return true;
    }
  }
  if (ctx.plugins?.list) {
    const list = ctx.plugins.list();
    for (const item of list) {
      const name = typeof item === "string" ? item : item?.name;
      if (name === ACP_ADAPTER_PACKAGE || name === ACP_ADAPTER_NAMESPACE) {
        return true;
      }
    }
  }
  return false;
}

export interface AcpSyncResult {
  syncedEntryIds: string[];
  acpAdapterInstalled: boolean;
}

export class AcpAdapterSynchronizer {
  private readonly ctx: DshPluginContext;
  private currentEntries: Record<string, AcpAdapterAgentEntry> = {};
  private unregisterSubagents: (() => void) | null = null;

  constructor(ctx: DshPluginContext) {
    this.ctx = ctx;
  }

  getSyncedEntryIds(): string[] {
    return Object.keys(this.currentEntries);
  }

  getEntries(): Record<string, AcpAdapterAgentEntry> {
    return { ...this.currentEntries };
  }

  async sync(entries: Record<string, AcpAdapterAgentEntry>): Promise<AcpSyncResult> {
    this.currentEntries = { ...entries };

    // 1. Hot-sync into ctx.settings["dsh-acp-adapter"], managing ONLY ar-* keys
    if (this.ctx.settings) {
      const existingRaw = await this.ctx.settings.get<Record<string, unknown>>(
        ACP_ADAPTER_NAMESPACE,
      );
      const existing: Record<string, unknown> =
        existingRaw && typeof existingRaw === "object" ? { ...existingRaw } : {};
      const existingAgentsRaw = existing.agents;
      const existingAgents: Record<string, unknown> =
        existingAgentsRaw && typeof existingAgentsRaw === "object" && !Array.isArray(existingAgentsRaw)
          ? (existingAgentsRaw as Record<string, unknown>)
          : {};

      const nextAgents: Record<string, unknown> = {};
      // Preserve every non-"ar-" entry untouched
      for (const [key, value] of Object.entries(existingAgents)) {
        if (!key.startsWith(ACP_ENTRY_PREFIX)) {
          nextAgents[key] = value;
        }
      }
      // Write current ar-* entries (strictly { name, command, args, env, catalogId }, no `runtime`)
      for (const [key, entry] of Object.entries(entries)) {
        if (!key.startsWith(ACP_ENTRY_PREFIX)) continue;
        nextAgents[key] = {
          name: entry.name,
          command: entry.command,
          args: [...entry.args],
          env: { ...entry.env },
          catalogId: entry.catalogId,
        };
      }

      await this.ctx.settings.set(ACP_ADAPTER_NAMESPACE, {
        ...existing,
        agents: nextAgents,
      });
    }

    // 2. Fallback path B: register SubagentProvider when ctx.subagents is available
    this.syncSubagentProvider();

    return {
      syncedEntryIds: Object.keys(this.currentEntries),
      acpAdapterInstalled: detectAcpAdapterInstalled(this.ctx),
    };
  }

  private syncSubagentProvider(): void {
    if (!this.ctx.subagents) {
      return;
    }

    this.disposeSubagents();

    const entriesSnapshot = { ...this.currentEntries };
    const credentials = this.ctx.credentials;

    const disposer = this.ctx.subagents.registerProvider({
      id: PLUGIN_ID,
      listAgents(): DshSubagentDescriptor[] {
        return Object.entries(entriesSnapshot).map(([id, entry]) => ({
          id,
          name: entry.name,
          command: entry.command,
          args: [...entry.args],
          env: { ...entry.env },
          catalogId: entry.catalogId,
        }));
      },
      async resolveLaunch(agentId: string) {
        const entry = entriesSnapshot[agentId];
        if (!entry) return null;
        return {
          command: entry.command,
          args: [...entry.args],
          env: await resolveEntryEnv(entry, credentials),
        };
      },
    });

    if (typeof disposer === "function") {
      this.unregisterSubagents = disposer;
    } else if (typeof this.ctx.subagents.unregisterProvider === "function") {
      const subagents = this.ctx.subagents;
      this.unregisterSubagents = () => subagents.unregisterProvider?.(PLUGIN_ID);
    }
  }

  private disposeSubagents(): void {
    if (this.unregisterSubagents) {
      try {
        this.unregisterSubagents();
      } finally {
        this.unregisterSubagents = null;
      }
    }
  }

  dispose(): void {
    this.disposeSubagents();
  }
}
