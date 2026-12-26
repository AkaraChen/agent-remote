import type { DshRoute } from "./dsh-mcp.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionUpdate, ToolKind } from "@agentclientprotocol/sdk";
import type { QuotaMeter, QuotaPool, Usage as AcpUsage } from "@agentclientprotocol/sdk/unstable";
import {
  installedSessionCapabilities,
  type AccountUsageSnapshot,
  type AvailableInstallation,
  type Event as OarEvent,
  type McpServer,
  type Runtime,
  type SessionOptions,
  type TokenTotals,
} from "@botiverse/oar";
import { toolResultText } from "@botiverse/oar/observe";
import { buildSelfCliInvocation } from "../runtime/self-cli.ts";
import { ACP_GATED_TOOLS } from "./mcp-bridge.ts";

export const CONFLICTING_BUILTIN_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "Bash",
  "NotebookEdit",
] as const;

export const WORKSPACE_MCP_SYSTEM_PROMPT_APPENDIX = [
  "You are connected to the user's remote workspace via the `workspace` MCP server.",
  "Your local working directory is an isolated empty stub on the server and does NOT contain the user's files.",
  "Always use the `workspace` MCP tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`) to inspect and modify files or run commands in the user's workspace.",
].join(" ");

function resolveMcpRemoteCommand(): { command: string; prefixArgs: string[] } {
  const invocation = buildSelfCliInvocation("__mcp-remote", []);
  return { command: invocation.command, prefixArgs: invocation.args };
}

/**
 * Builds an OAR `McpServer` entry for the workspace MCP endpoint, adapting to
 * the runtime's `installedSessionCapabilities(runtime, installation)`:
 * - Uses native Streamable HTTP MCP when HTTP transport and credentials are supported.
 * - Falls back to `mcp-remote` stdio→HTTP bridge when `mcpServerCredentials` is refused
 *   or `mcpTransports` omits `"http"`.
 */
export function buildOarMcpServerConfig(params: {
  name?: string;
  url: string;
  token: string;
  runtime: Runtime;
  installation: AvailableInstallation;
  /** Session-scoped 0700 directory for writing the 0600 `__mcp-remote --token-file`. */
  tokenFileDir?: string;
}): McpServer | null {
  const caps = installedSessionCapabilities(params.runtime, params.installation);
  if (caps.refusedSessionOptions?.mcpServers) {
    return null;
  }

  const name = params.name ?? "workspace";
  const refusesCredentials = Boolean(caps.refusedSessionOptions?.mcpServerCredentials);
  const supportsHttp =
    !caps.mcpTransports || caps.mcpTransports.includes("http");

  if (!refusesCredentials && supportsHttp) {
    return {
      name,
      type: "http",
      url: params.url,
      headers: {
        Authorization: `Bearer ${params.token}`,
      },
      origin: "serveMcpTools",
    };
  }

  // Fallback: stdio mcp-remote bridge (no env/headers on McpServer because OAR refuses
  // mcpServerCredentials; pass token via 0600 --token-file so it never appears in argv/cmdline).
  const supportsStdio = !caps.mcpTransports || caps.mcpTransports.includes("stdio");
  if (!supportsStdio) {
    return null;
  }

  const tokenDir =
    params.tokenFileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "agent-remote-mcp-token-"));
  fs.mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(tokenDir, 0o700);
  }
  const tokenFilePath = path.join(tokenDir, "mcp-remote-token");
  fs.writeFileSync(tokenFilePath, `${params.token}\n`, { mode: 0o600 });
  if (process.platform !== "win32") {
    fs.chmodSync(tokenFilePath, 0o600);
  }

  const { command, prefixArgs } = resolveMcpRemoteCommand();
  return {
    name,
    command,
    args: [
      ...prefixArgs,
      params.url,
      "--token-file",
      tokenFilePath,
      "--no-oauth",
    ],
  };
}

/**
 * Builds OAR `SessionOptions` respecting `installedSessionCapabilities` so
 * unsupported options are cleanly omitted instead of throwing `UnsupportedOptionError`.
 */
export function buildOarSessionOptions(params: {
  cwd: string;
  runtime: Runtime;
  installation: AvailableInstallation;
  dshRoutes?: readonly DshRoute[];
  mcpEndpoint?: { url: string; token: string };
  tokenFileDir?: string;
  resumeNativeSessionId?: string;
  model?: string;
  effort?: string;
  env?: Record<string, string | null>;
}): SessionOptions {
  const caps = installedSessionCapabilities(params.runtime, params.installation);
  const refused = caps.refusedSessionOptions ?? {};
  const refusedAny = refused as Readonly<Record<string, string | undefined>>;

  let mcpServers: McpServer[] | undefined;
  if (params.mcpEndpoint) {
    const serverCfg = buildOarMcpServerConfig({
      name: "workspace",
      url: params.mcpEndpoint.url,
      token: params.mcpEndpoint.token,
      runtime: params.runtime,
      installation: params.installation,
      tokenFileDir: params.tokenFileDir,
    });
    if (serverCfg) {
      // The OAR patch suppresses Codex's duplicate MCP confirmation only for
      // tools already gated by session/request_permission at our endpoint.
      const server = params.runtime.id === "codex"
        ? { ...serverCfg, acpApprovedTools: ACP_GATED_TOOLS }
        : serverCfg;
      mcpServers = [server];
      for (const target of params.dshRoutes ?? []) {
        const config = buildOarMcpServerConfig({
          name: target.name,
          url: new URL(target.route, params.mcpEndpoint.url).href,
          token: params.mcpEndpoint.token,
          runtime: params.runtime,
          installation: params.installation,
          tokenFileDir: params.tokenFileDir,
        });
        if (config) mcpServers.push(config);
      }
    }
  }

  // Codex only accepts qualified MCP names in disallowedTools. Denying
  // mcp__workspace__* would disable the very tools that reach the client.
  const codexWorkspace = params.runtime.id === "codex" && !!mcpServers;
  const env = codexWorkspace
    ? { ...params.env, OAR_CODEX_SANDBOX: "read-only" }
    : params.env;
  const hasEffort = !refusedAny.effort && Boolean(params.effort);

  return {
    cwd: params.cwd,
    ...(params.resumeNativeSessionId ? { resume: params.resumeNativeSessionId } : {}),
    ...(!refusedAny.model && params.model ? { model: params.model } : {}),
    ...(hasEffort ? { effort: params.effort } : {}),
    ...(hasEffort && !refused.effortFallback ? { effortFallback: "any" as const } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(codexWorkspace
      ? { launchArgs: ["-c", "features.shell_tool=false", "-c", "features.unified_exec=false"] }
      : {}),
    ...(!codexWorkspace && !refused.disallowedTools && mcpServers
      ? { disallowedTools: [...CONFLICTING_BUILTIN_TOOLS] }
      : {}),
    ...(!refused.appendSystemPrompt && mcpServers
      ? { appendSystemPrompt: WORKSPACE_MCP_SYSTEM_PROMPT_APPENDIX }
      : {}),
    ...(!refused.approvals ? { approvals: "host" as const } : {}),
    ...(!refused.env && env && Object.keys(env).length > 0
      ? { env }
      : {}),
  };
}

function mapToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase();
  if (lower.includes("read") || lower.includes("view")) return "read";
  if (lower.includes("write") || lower.includes("edit") || lower.includes("patch")) return "edit";
  if (lower.includes("delete") || lower.includes("remove")) return "delete";
  if (lower.includes("glob") || lower.includes("grep") || lower.includes("search")) return "search";
  if (lower.includes("bash") || lower.includes("exec") || lower.includes("shell") || lower.includes("command")) {
    return "execute";
  }
  if (lower.includes("fetch") || lower.includes("http") || lower.includes("web")) return "fetch";
  return "other";
}

function tryParseJson(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Translates an OAR stream `Event` into zero or more ACP v1 `SessionUpdate` objects.
 */
export function translateOarEventToAcpUpdates(event: OarEvent): SessionUpdate[] {
  switch (event.kind) {
    case "text_delta": {
      return [
        {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: event.text,
          },
          ...(event.messageId ? { messageId: event.messageId } : {}),
        },
      ];
    }

    case "reasoning": {
      if (event.content.kind !== "text" || !event.content.text) {
        return [];
      }
      return [
        {
          sessionUpdate: "agent_thought_chunk",
          content: {
            type: "text",
            text: event.content.text,
          },
          ...(event.messageId ? { messageId: event.messageId } : {}),
        },
      ];
    }

    case "tool_call_started": {
      const displayName = event.toolName ?? event.tool;
      return [
        {
          sessionUpdate: "tool_call",
          toolCallId: event.callId,
          title: event.server ? `${event.server}/${displayName}` : displayName,
          name: displayName,
          kind: mapToolKind(displayName),
          status: "in_progress",
          ...(event.input !== undefined ? { rawInput: tryParseJson(event.input) } : {}),
        },
      ];
    }

    case "tool_call_input": {
      return [
        {
          sessionUpdate: "tool_call_update",
          toolCallId: event.callId,
          rawInput: tryParseJson(event.input),
        },
      ];
    }

    case "tool_call_ended": {
      const outputText = event.content ? toolResultText(event.content) : "";
      const status = event.result === "failed" ? "failed" : "completed";
      return [
        {
          sessionUpdate: "tool_call_update",
          toolCallId: event.callId,
          status,
          ...(outputText
            ? {
                content: [
                  {
                    type: "content",
                    content: {
                      type: "text",
                      text: outputText,
                    },
                  },
                ],
                rawOutput: outputText,
              }
            : {}),
        },
      ];
    }

    case "usage": {
      const ctx = event.usage.context;
      if (
        ctx &&
        typeof ctx.tokens === "number" &&
        Number.isFinite(ctx.tokens) &&
        typeof ctx.contextWindow === "number" &&
        Number.isFinite(ctx.contextWindow) &&
        ctx.contextWindow > 0
      ) {
        return [
          {
            sessionUpdate: "usage_update",
            used: Math.max(0, Math.round(ctx.tokens)),
            size: Math.max(1, Math.round(ctx.contextWindow)),
          },
        ];
      }
      return [];
    }

    default:
      return [];
  }
}

export function formatIsoDuration(durationMs: number): string | undefined {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return undefined;
  }
  if (durationMs % 86_400_000 === 0) {
    return `P${durationMs / 86_400_000}D`;
  }
  if (durationMs % 3_600_000 === 0) {
    return `PT${durationMs / 3_600_000}H`;
  }
  if (durationMs % 60_000 === 0) {
    return `PT${durationMs / 60_000}M`;
  }
  return `PT${Math.max(1, Math.round(durationMs / 1000))}S`;
}

export function translateOarTokenTotalsToAcpUsage(totals: TokenTotals): AcpUsage {
  const inputTokens = Math.max(0, Math.round(totals.input));
  const outputTokens = Math.max(0, Math.round(totals.output));
  // OAR's input already includes cache tokens and output already includes reasoning.
  const totalTokens = inputTokens + outputTokens;
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    ...(typeof totals.reasoning === "number" && Number.isFinite(totals.reasoning)
      ? { thoughtTokens: Math.max(0, Math.round(totals.reasoning)) }
      : {}),
    ...(typeof totals.cacheRead === "number" && Number.isFinite(totals.cacheRead)
      ? { cachedReadTokens: Math.max(0, Math.round(totals.cacheRead)) }
      : {}),
    ...(typeof totals.cacheWrite === "number" && Number.isFinite(totals.cacheWrite)
      ? { cachedWriteTokens: Math.max(0, Math.round(totals.cacheWrite)) }
      : {}),
  };
}

export function translateAccountUsageToQuotaPools(
  agentId: string,
  snapshot: AccountUsageSnapshot,
): QuotaPool[] {
  if (snapshot.kind !== "available") {
    const reason = "reason" in snapshot ? snapshot.reason : undefined;
    return [
      {
        poolId: agentId,
        label: agentId,
        state: "unavailable",
        meters: [],
        _meta: {
          kind: snapshot.kind,
          ...(reason ? { reason } : {}),
        },
      },
    ];
  }

  const meters: QuotaMeter[] = snapshot.windows.map((w, idx) => {
    const window = w.durationMs !== undefined ? formatIsoDuration(w.durationMs) : undefined;
    return {
      meterId: w.id ?? `window_${idx}`,
      label: w.label,
      usedPercent: Math.round(Math.min(1, Math.max(0, w.usedRatio)) * 1000) / 10,
      status: w.usedRatio >= 1 ? "exceeded" : w.usedRatio >= 0.8 ? "warning" : "ok",
      ...(window !== undefined ? { window } : {}),
      ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      ...(w.scope ? { _meta: { scope: w.scope } } : {}),
    };
  });

  if (snapshot.credits?.available) {
    meters.push({
      meterId: "credits",
      label: "Credits",
      status: "ok",
      _meta: {
        unlimited: Boolean(snapshot.credits.unlimited),
        ...(snapshot.credits.balance !== undefined ? { balance: snapshot.credits.balance } : {}),
      },
    });
  }

  return [
    {
      poolId: agentId,
      label: snapshot.plan ? `${agentId} (${snapshot.plan})` : agentId,
      state: snapshot.rateLimited ? "exhausted" : "available",
      meters,
    },
  ];
}
