import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  buildDirectShareUri,
  buildP2pShareUri,
  parseAgentRemoteShareUri,
} from "../shared/share-uri.ts";
import {
  PLUGIN_ID,
  readCtxService,
  type AgentRemoteRpcApi,
  type DshPluginContext,
  type DshSkillCandidate,
  type DshSkillDefinition,
  type DshSkillProvider,
  type DshSkillResourceBase,
  type DshSkillsService,
  type DshToolDefinition,
  type DshToolsService,
  type PluginStateSnapshot,
} from "../shared/types.ts";

export const AGENT_REMOTE_SKILL_NAME = "agent-remote";
export const AGENT_REMOTE_SKILL_RANK = 600;
export const AGENT_REMOTE_MANAGE_TOOL_NAME = "agent_remote_manage";

const SKILL_DESCRIPTION =
  "Manage agent-remote gateways, Tailscale/NIC addresses, share links, Remote streams, and session sandboxes.";

const SKILL_INVOCATION = {
  modelInvocable: true,
  userInvocable: true,
} as const;

const FALLBACK_SKILL_CONTENT = [
  "# DSH Agent Share (`/agent-remote`)",
  "",
  "Use `agent_remote_manage` to inspect status, list Tailscale/LAN interfaces, generate passwordless `agent-remote://` share URIs, probe local or remote nodes, toggle the local gateway, and import passwordless `agent-remote://` share URIs.",
].join("\n");

function resolveBuiltinSkillLocation(): {
  filePath: string | null;
  docsDir: string | null;
} {
  const candidates = [
    path.resolve(import.meta.dirname, "../../docs/SKILL.md"),
    path.resolve(import.meta.dirname, "../docs/SKILL.md"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return {
          filePath: candidate,
          docsDir: path.dirname(candidate),
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return { filePath: null, docsDir: null };
}

export function loadBuiltinSkillMarkdown(): string {
  const { filePath } = resolveBuiltinSkillLocation();
  if (filePath) {
    try {
      return fs
        .readFileSync(filePath, "utf8")
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, "");
    } catch {
      // Fall back below
    }
  }
  return FALLBACK_SKILL_CONTENT;
}

const ManageParamsSchema = z.object({
  action: z
    .enum([
      "status",
      "list_interfaces",
      "share_uri",
      "probe_local",
      "probe_remote",
      "toggle_gateway",
      "import_uri",
    ])
    .describe("Management or diagnostic action to perform"),
  serverId: z.string().optional().describe("Remote server card ID (for probe_remote)"),
  trustNewFingerprint: z
    .boolean()
    .optional()
    .describe("Explicitly trust a changed SSH host key fingerprint (for probe_remote)"),
  enabled: z.boolean().optional().describe("Enable or disable local gateway (for toggle_gateway)"),
  baseIp: z.string().optional().describe("Bind IP address (for toggle_gateway)"),
  sshPort: z.number().int().min(1).max(65535).optional().describe("SSH port (for toggle_gateway)"),
  webPort: z.number().int().min(1).max(65535).optional().describe("Web port (for toggle_gateway)"),
  host: z.string().optional().describe("Preferred host IP or MagicDNS name (for share_uri)"),
  transport: z
    .enum(["direct", "dsh-remote-p2p"])
    .optional()
    .describe("Share URI transport mode (for share_uri)"),
  deviceId: z.string().optional().describe("DSH Remote device ID (for P2P share_uri)"),
  username: z.string().optional().describe("Username to include in share URI (default admin)"),
  uri: z.string().optional().describe("Passwordless agent-remote:// share URI (for import_uri)"),
  name: z.string().optional().describe("Optional display name override (for import_uri)"),
  identityPath: z
    .string()
    .optional()
    .describe("Optional SSH private key path when importing with identity auth"),
});

/**
 * Pure JSON Schema strictly conforming to `@deepseek-ai/dsh-tools`'s allowed keyword whitelist
 * (`type`, `oneOf`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`,
 * `description`, `title`, `default`, `examples`). Zero `$schema`, `minLength`, `minimum`, `maximum`.
 */
const MANAGE_PARAMETERS_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [
        "status",
        "list_interfaces",
        "share_uri",
        "probe_local",
        "probe_remote",
        "toggle_gateway",
        "import_uri",
      ],
      description: "Management or diagnostic action to perform",
    },
    serverId: {
      type: "string",
      description: "Remote server card ID (for probe_remote)",
    },
    trustNewFingerprint: {
      type: "boolean",
      description:
        "Explicitly trust a changed SSH host key fingerprint (for probe_remote)",
    },
    enabled: {
      type: "boolean",
      description: "Enable or disable local gateway (for toggle_gateway)",
    },
    baseIp: {
      type: "string",
      description: "Bind IP address (for toggle_gateway)",
    },
    sshPort: {
      type: "integer",
      description: "SSH port 1-65535 (for toggle_gateway)",
    },
    webPort: {
      type: "integer",
      description: "Web port 1-65535 (for toggle_gateway)",
    },
    host: {
      type: "string",
      description: "Preferred host IP or MagicDNS name (for share_uri)",
    },
    transport: {
      type: "string",
      enum: ["direct", "dsh-remote-p2p"],
      description: "Share URI transport mode (for share_uri)",
    },
    deviceId: {
      type: "string",
      description: "DSH Remote device ID (for P2P share_uri)",
    },
    username: {
      type: "string",
      description: "Username to include in share URI (default admin)",
    },
    uri: {
      type: "string",
      description: "Passwordless agent-remote:// share URI (for import_uri)",
    },
    name: {
      type: "string",
      description: "Optional display name override (for import_uri)",
    },
    identityPath: {
      type: "string",
      description:
        "Optional SSH private key path when importing with identity auth",
    },
  },
};

const MANAGE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: {
    text: { type: "string" },
    data: {},
    isError: { type: "boolean" },
  },
};

type ManageInput = z.infer<typeof ManageParamsSchema>;

interface ManageOutput {
  text: string;
  data?: unknown;
  isError?: boolean;
}

function toLosslessJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function redactSnapshotForTool(snapshot: PluginStateSnapshot) {
  return {
    binary: snapshot.binary,
    acpAdapterInstalled: snapshot.acpAdapterInstalled,
    acpAdapterRecommendedSpec: snapshot.acpAdapterRecommendedSpec,
    syncedEntryIds: snapshot.syncedEntryIds,
    dshRemoteHost: snapshot.dshRemoteHost,
    dshRemoteClient: snapshot.dshRemoteClient,
    sandboxCapabilities: snapshot.sandboxCapabilities,
    networkInterfaces: snapshot.networkInterfaces,
    localServer: {
      status: snapshot.localServer.status,
      pid: snapshot.localServer.pid,
      webUrl: snapshot.localServer.webUrl,
      sshAddress: snapshot.localServer.sshAddress,
      sshFingerprint: snapshot.localServer.sshFingerprint,
      // Explicitly omit initialAdminPassword from model-visible tool output
      hasInitialAdminPassword: Boolean(snapshot.localServer.initialAdminPassword),
      error: snapshot.localServer.error,
      agents: snapshot.localServer.agents,
      sandboxAvailable: snapshot.localServer.sandboxAvailable,
    },
    sharedMembers: (snapshot.sharedMembers ?? []).map((member) => ({
      id: member.id,
      username: member.username,
      banned: member.banned,
      disabledAgents: member.disabledAgents,
      // Explicitly omit shareSecret from model-visible tool output
      hasShareSecret: Boolean(member.shareSecret),
    })),
    remoteServers: snapshot.settings.remoteServers.map((card) => ({
      id: card.id,
      name: card.name,
      enabled: card.enabled,
      transport: card.transport ?? "direct",
      host: card.host,
      dshRemoteDeviceId: card.dshRemoteDeviceId,
      username: card.username,
      authMode: card.authMode,
      fingerprint: card.fingerprint,
      tools: card.tools,
      placement: card.placement,
      agents: card.agents,
      lastProbedAt: card.lastProbedAt,
      lastError: card.lastError,
      fingerprintMismatch: card.fingerprintMismatch,
    })),
  };
}

export function createAgentRemoteManageTool(
  rpc: AgentRemoteRpcApi,
): DshToolDefinition<ManageInput, ManageOutput> {
  return {
    name: AGENT_REMOTE_MANAGE_TOOL_NAME,
    description:
      "Passwordless diagnostic and management tool for agent-remote: query status and Tailscale/NIC IPs, build share URIs, probe local or remote nodes, toggle the local gateway, and import passwordless agent-remote:// URIs.",
    host: "independent",
    parameters: MANAGE_PARAMETERS_JSON_SCHEMA,
    output: {
      schema: MANAGE_OUTPUT_JSON_SCHEMA,
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    async execute(rawInput: ManageInput): Promise<ManageOutput> {
      try {
        const input = ManageParamsSchema.parse(rawInput);
        switch (input.action) {
          case "status": {
            const snap = await rpc.getState();
            const redacted = redactSnapshotForTool(snap);
            return toLosslessJson({
              text: JSON.stringify(redacted, null, 2),
              data: redacted,
            });
          }

          case "list_interfaces": {
            const snap = await rpc.getState();
            return toLosslessJson({
              text: JSON.stringify(snap.networkInterfaces, null, 2),
              data: snap.networkInterfaces,
            });
          }

          case "share_uri": {
            const snap = await rpc.getState();
            const cfg = snap.settings.localServer;
            const username = input.username?.trim() || "admin";
            if (input.transport === "dsh-remote-p2p") {
              const deviceId = snap.dshRemoteHost.deviceId;
              if (!deviceId || (input.deviceId && input.deviceId !== deviceId)) {
                return {
                  text: "Select the local Remote Host ID and enable PluginStream before sharing.",
                  isError: true,
                };
              }
              const uri = buildP2pShareUri({
                deviceId,
                fingerprint: snap.localServer.sshFingerprint,
              });
              return toLosslessJson({ text: uri, data: { uri } });
            }

            let targetHost = input.host?.trim();
            if (!targetHost) {
              if (cfg.baseIp && cfg.baseIp !== "0.0.0.0") {
                targetHost = cfg.baseIp;
              } else {
                const preferred =
                  snap.networkInterfaces.find((n) => n.kind === "tailscale") ??
                  snap.networkInterfaces.find((n) => n.kind === "lan") ??
                  snap.networkInterfaces.find((n) => n.kind === "wan") ??
                  snap.networkInterfaces.find((n) => n.kind === "loopback");
                targetHost = preferred?.address ?? "127.0.0.1";
              }
            }

            const uri = buildDirectShareUri({
              host: targetHost,
              sshPort: cfg.sshPort,
              username,
              fingerprint: snap.localServer.sshFingerprint,
            });
            return toLosslessJson({
              text: uri,
              data: { uri, host: targetHost, sshPort: cfg.sshPort },
            });
          }

          case "probe_local": {
            const snap = await rpc.probeLocalAgents();
            const redacted = redactSnapshotForTool(snap);
            return toLosslessJson({
              text: JSON.stringify(
                {
                  agents: redacted.localServer.agents,
                  sandboxCapabilities: redacted.sandboxCapabilities,
                },
                null,
                2,
              ),
              data: redacted,
            });
          }

          case "probe_remote": {
            if (!input.serverId?.trim()) {
              return { text: "serverId is required for probe_remote.", isError: true };
            }
            const snap = await rpc.probeRemoteServer(input.serverId.trim(), {
              trustNewFingerprint: input.trustNewFingerprint,
            });
            const card = snap.settings.remoteServers.find(
              (c) => c.id === input.serverId?.trim(),
            );
            return toLosslessJson({
              text: JSON.stringify(card ?? null, null, 2),
              data: card ?? null,
            });
          }

          case "toggle_gateway": {
            const patch: Partial<PluginStateSnapshot["settings"]["localServer"]> = {};
            if (input.enabled !== undefined) patch.enabled = input.enabled;
            if (input.baseIp !== undefined) patch.baseIp = input.baseIp;
            if (input.sshPort !== undefined) patch.sshPort = input.sshPort;
            if (input.webPort !== undefined) patch.webPort = input.webPort;
            const snap = await rpc.updateLocalServer(patch);
            const redacted = redactSnapshotForTool(snap);
            return toLosslessJson({
              text: JSON.stringify(redacted.localServer, null, 2),
              data: redacted.localServer,
            });
          }

          case "import_uri": {
            if (!input.uri?.trim()) {
              return { text: "uri is required for import_uri.", isError: true };
            }
            const parsed = parseAgentRemoteShareUri(input.uri);
            if (!parsed) {
              return {
                text: "Invalid agent-remote:// URI. Expected agent-remote://user@host:port?fp=... or agent-remote://p2p/<deviceId>",
                isError: true,
              };
            }
            if (parsed.legacyP2p) {
              return { text: "Legacy Remote link. Request a new PluginStream link or migrate in DSH Agent Share settings.", isError: true };
            }
            const authMode =
              parsed.transport === "dsh-remote-p2p"
                ? "device"
                : input.identityPath?.trim()
                  ? "identity"
                  : "password";
            const snap = await rpc.saveRemoteServer({
              name:
                input.name?.trim() ||
                parsed.name ||
                parsed.dshRemoteDeviceId ||
                parsed.host,
              enabled: true,
              transport: parsed.transport,
              host: parsed.host,
              ...(parsed.port !== undefined ? { port: parsed.port } : {}),
              ...(parsed.dshRemoteDeviceId
                ? { dshRemoteDeviceId: parsed.dshRemoteDeviceId }
                : {}),
              username: parsed.username,
              authMode,
              ...(authMode === "identity" && input.identityPath?.trim()
                ? { identityPath: input.identityPath.trim() }
                : {}),
              ...(parsed.fingerprint ? { fingerprint: parsed.fingerprint } : {}),
              tools: parsed.tools ?? "client",
              placement: parsed.placement ?? "outside",
            });
            const created = snap.settings.remoteServers.at(-1);
            return toLosslessJson({
              text: JSON.stringify(
                {
                  imported: created ?? null,
                  note:
                    authMode === "device"
                      ? "Uses the authorized Remote device identity."
                      : authMode === "password"
                        ? "Imported without password. Enter the password in DSH Settings -> DSH Agent Share -> Edit server."
                        : "Imported with SSH identity path.",
                },
                null,
                2,
              ),
              data: created ?? null,
            });
          }
        }
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}

export function createBuiltinSkillProvider(): DshSkillProvider {
  const { filePath, docsDir } = resolveBuiltinSkillLocation();
  const resourceBase: DshSkillResourceBase | undefined = docsDir
    ? { kind: "directory", path: docsDir }
    : undefined;
  const locator = filePath
    ? pathToFileURL(filePath).href
    : `bundled:${PLUGIN_ID}/SKILL.md`;

  const candidate: DshSkillCandidate = {
    name: AGENT_REMOTE_SKILL_NAME,
    description: SKILL_DESCRIPTION,
    invocation: SKILL_INVOCATION,
    provider: PLUGIN_ID,
    source: "bundled",
    rank: AGENT_REMOTE_SKILL_RANK,
    locator,
    ...(resourceBase ? { resourceBase } : {}),
  };

  return {
    name: PLUGIN_ID,
    list: () => Promise.resolve([candidate]),
    async get(_candidate: DshSkillCandidate): Promise<DshSkillDefinition> {
      return {
        name: candidate.name,
        description: candidate.description,
        invocation: SKILL_INVOCATION,
        provider: PLUGIN_ID,
        source: "bundled",
        ...(resourceBase ? { resourceBase } : {}),
        content: loadBuiltinSkillMarkdown(),
      };
    },
  };
}

export function registerAgentRemoteSkillAndTool(
  ctx: DshPluginContext,
  rpc: AgentRemoteRpcApi,
): () => void {
  const disposers: Array<() => void> = [];

  // 1. Register built-in `/agent-remote` skill via factory function (real `@deepseek-ai/dsh-skill` contract)
  const skillsSvc = readCtxService<DshSkillsService>(ctx, "skills");
  if (skillsSvc?.registerProvider) {
    const offSkill = skillsSvc.registerProvider(() => createBuiltinSkillProvider());
    if (typeof offSkill === "function") {
      disposers.push(offSkill);
    }
  }

  // 2. Register passwordless `agent_remote_manage` tool
  const toolsSvc = readCtxService<DshToolsService>(ctx, "tools");
  if (toolsSvc?.register) {
    const offTool = toolsSvc.register(createAgentRemoteManageTool(rpc));
    if (typeof offTool === "function") {
      disposers.push(offTool);
    }
  }

  return () => {
    while (disposers.length > 0) {
      const fn = disposers.pop()!;
      try {
        fn();
      } catch {
        // Ignore
      }
    }
  };
}
