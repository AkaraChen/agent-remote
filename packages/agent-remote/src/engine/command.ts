import type { AgentPlacement } from "../contracts/index.ts";

export type ToolsLocation = "client" | "sandbox";

export interface ParsedAcpExecCommand {
  agentId: string;
  placement: AgentPlacement;
  tools: ToolsLocation;
  mcpPort?: number;
  mcpToken?: string;
  cwd?: string;
}

export const ACP_EXEC_COMMAND_NAME = "agent-remote-acp";
export const ACP_AGENTS_EXEC_COMMAND_NAME = "acp-agents";

/**
 * Splits a command string into argv tokens purely in memory (supporting single
 * and double quotes and backslash escapes). Never spawns a system shell.
 */
export function tokenizeCommandInMemory(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < command.length) {
        i += 1;
        current += command[i]!;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
    } else if (ch === '"') {
      inDouble = true;
      hasToken = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      current += command[i]!;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (inSingle || inDouble) {
    throw new Error("Unterminated quote in exec command");
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parses the virtual SSH exec command:
 * `agent-remote-acp --agent <id> [--placement outside|inside] [--tools client|sandbox] [--mcp-port <port>] [--mcp-token <token>] [--cwd <clientCwd>]`
 *
 * Returns `null` if the command is not `agent-remote-acp` (so the SSH server
 * rejects arbitrary exec commands). Throws on malformed flags.
 */
export function parseAcpExecCommand(command: string): ParsedAcpExecCommand | null {
  const tokens = tokenizeCommandInMemory(command.trim());
  if (tokens.length === 0 || tokens[0] !== ACP_EXEC_COMMAND_NAME) {
    return null;
  }

  let agentId: string | undefined;
  let placement: AgentPlacement = "outside";
  let tools: ToolsLocation = "client";
  let mcpPort: number | undefined;
  let mcpToken: string | undefined;
  let cwd: string | undefined;

  for (let i = 1; i < tokens.length; i++) {
    const flag = tokens[i]!;
    const readValue = (): string => {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing value for flag ${flag}`);
      }
      i += 1;
      return tokens[i]!;
    };

    switch (flag) {
      case "--agent": {
        agentId = readValue().trim();
        break;
      }
      case "--placement": {
        const val = readValue().trim();
        if (val !== "outside" && val !== "inside") {
          throw new Error(`Invalid --placement value "${val}". Expected "outside" or "inside".`);
        }
        placement = val;
        break;
      }
      case "--tools": {
        const val = readValue().trim();
        if (val !== "client" && val !== "sandbox") {
          throw new Error(`Invalid --tools value "${val}". Expected "client" or "sandbox".`);
        }
        tools = val;
        break;
      }
      case "--mcp-port": {
        const raw = readValue().trim();
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
          throw new Error(`Invalid --mcp-port value "${raw}".`);
        }
        mcpPort = parsed;
        break;
      }
      case "--mcp-token": {
        mcpToken = readValue();
        break;
      }
      case "--cwd": {
        cwd = readValue();
        break;
      }
      default: {
        throw new Error(`Unknown flag "${flag}" in ${ACP_EXEC_COMMAND_NAME} command.`);
      }
    }
  }

  if (!agentId) {
    throw new Error(`Missing required --agent flag in ${ACP_EXEC_COMMAND_NAME} command.`);
  }

  return {
    agentId,
    placement,
    tools,
    ...(mcpPort !== undefined ? { mcpPort } : {}),
    ...(mcpToken !== undefined ? { mcpToken } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

function quoteArg(value: string): string {
  if (/^[a-zA-Z0-9._:/@-]+$/.test(value)) {
    return value;
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function formatAcpExecCommand(params: ParsedAcpExecCommand): string {
  const parts = [ACP_EXEC_COMMAND_NAME, "--agent", quoteArg(params.agentId)];
  if (params.placement) {
    parts.push("--placement", params.placement);
  }
  if (params.tools) {
    parts.push("--tools", params.tools);
  }
  if (params.mcpPort !== undefined) {
    parts.push("--mcp-port", String(params.mcpPort));
  }
  if (params.mcpToken !== undefined) {
    parts.push("--mcp-token", quoteArg(params.mcpToken));
  }
  if (params.cwd !== undefined) {
    parts.push("--cwd", quoteArg(params.cwd));
  }
  return parts.join(" ");
}
