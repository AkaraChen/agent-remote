import type { DshRoute } from "./dsh-mcp.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionUpdate, ToolKind } from "@agentclientprotocol/sdk";
import {
  installedSessionCapabilities,
  type AvailableInstallation,
  type Event as OarEvent,
  type McpServer,
  type Runtime,
  type SessionOptions,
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

    default:
      return [];
  }
}
