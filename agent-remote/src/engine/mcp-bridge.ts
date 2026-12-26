import * as net from "node:net";
import type { DshRoute } from "./dsh-mcp.ts";
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { Duplex } from "node:stream";
import type { AuthorizeToolCallFn } from "../tools/index.ts";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const ACP_GATED_TOOLS = ["Write", "Edit", "Bash"] as const;
const DESTRUCTIVE_TOOLS = new Set<string>(ACP_GATED_TOOLS);

export function isDestructiveWorkspaceTool(toolName: string): boolean {
  return DESTRUCTIVE_TOOLS.has(toolName);
}

export type OpenReverseTunnelStreamFn = (
  bindAddr: string,
  bindPort: number,
) => Promise<Duplex>;

export interface StartClientMcpBridgeOptions {
  /** Remote bind address registered by client's `tcpip-forward` (e.g. "127.0.0.1"). */
  localTargets?: boolean;
  forwardBindAddr: string;
  /** Remote port allocated by server for client's `tcpip-forward`. */
  forwardBindPort: number;
  /** Bearer token expected by the client's local `serveWorkspaceMcp`. */
  clientMcpToken: string;
  /** Opens a reverse-forwarded SSH channel (`sshConnection.forwardOut`). */
  openReverseStream: OpenReverseTunnelStreamFn;
  /** Called before forwarding destructive `tools/call` requests to the client. */
  authorizeToolCall?: AuthorizeToolCallFn;
}

export interface ClientMcpBridge {
  readonly dshRoutes: Map<string, DshRoute>;
  readonly port: number;
  readonly url: string;
  readonly token: string;
  /** Aborts any in-flight tool authorization or forwarded requests (e.g., on session/cancel). */
  abortInFlight(): void;
  /** Closes the local bridge HTTP server and destroys all active streams. */
  close(): Promise<void>;
}

interface JsonRpcToolCall {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: {
    name?: unknown;
    arguments?: unknown;
  };
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("MCP request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
}

function tryParseToolCall(body: Buffer): {
  id: string | number | null;
  toolName: string;
  args: Record<string, unknown>;
} | null {
  if (body.byteLength === 0) return null;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as JsonRpcToolCall;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.method === "tools/call" &&
      typeof parsed.params?.name === "string"
    ) {
      const rawArgs = parsed.params.arguments;
      const args =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      return {
        id: parsed.id ?? null,
        toolName: parsed.params.name,
        args,
      };
    }
  } catch {
    // Non-JSON body; forward as-is.
  }
  return null;
}

/**
 * Starts a session-scoped loopback HTTP MCP bridge on `127.0.0.1:0` that:
 * 1. Authenticates local agent requests with a fresh per-session bridge Bearer token.
 * 2. Intercepts JSON-RPC `tools/call` for destructive tools (`Write`, `Edit`, `Bash`)
 *    and asks `authorizeToolCall` (ACP `session/request_permission`) BEFORE touching
 *    the SSH reverse tunnel.
 * 3. Forwards authorized MCP HTTP traffic over `sshConnection.forwardOut(...)` to
 *    the client's local `serveWorkspaceMcp`.
 */
export async function startClientMcpBridge(
  options: StartClientMcpBridgeOptions,
): Promise<ClientMcpBridge> {
  const dshRoutes = new Map<string, DshRoute>();
  const bridgeToken = `ar_mcp_${crypto.randomBytes(24).toString("hex")}`;
  let activeAbortController = new AbortController();
  const activeStreams = new Set<Duplex>();
  const activeRequests = new Set<http.ClientRequest>();
  let closed = false;

  const server = http.createServer((req, res) => {
    void (async () => {
      if (closed) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "MCP bridge closed" }));
        return;
      }

      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${bridgeToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized MCP bridge request" }));
        return;
      }

      const dsh = dshRoutes.get(req.url ?? "");
      if (!dsh && req.url !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      let body: Buffer;
      try {
        body = await readRequestBody(req);
      } catch (err) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : "Failed to read request body",
          }),
        );
        return;
      }

      const signal = activeAbortController.signal;

      // Intercept destructive tools/call before touching the SSH tunnel.
      if (!dsh && req.method === "POST" && options.authorizeToolCall) {
        const toolCall = tryParseToolCall(body);
        if (toolCall) {
          const readOnly = !isDestructiveWorkspaceTool(toolCall.toolName);
          if (!readOnly) {
            let decision: { allowed: true } | { allowed: false; reason?: string };
            try {
              decision = await options.authorizeToolCall({
                toolName: toolCall.toolName,
                input: toolCall.args,
                readOnly: false,
                signal,
              });
            } catch (err) {
              decision = {
                allowed: false,
                reason: err instanceof Error ? err.message : "Permission request failed",
              };
            }

            if (!decision.allowed) {
              const denialText =
                decision.reason || `Tool "${toolCall.toolName}" was rejected by the user.`;
              const rpcPayload = JSON.stringify({
                jsonrpc: "2.0",
                id: toolCall.id,
                result: {
                  isError: true,
                  content: [{ type: "text", text: denialText }],
                },
              });
              res.writeHead(200, {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(rpcPayload, "utf8")),
              });
              res.end(rpcPayload);
              return;
            }
          }
        }
      }

      if (signal.aborted || closed) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "MCP request aborted" }));
        return;
      }

      // Forward over SSH reverse tunnel (`forwardOut`) to client's `serveWorkspaceMcp`.
      let tunnelStream: Duplex;
      try {
        tunnelStream = await options.openReverseStream(
          options.forwardBindAddr,
          dsh && options.localTargets ? dsh.port : options.forwardBindPort,
        );
      } catch (err) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: `Failed to open reverse MCP tunnel: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
        return;
      }

      activeStreams.add(tunnelStream);
      tunnelStream.once("close", () => {
        activeStreams.delete(tunnelStream);
      });

      const forwardHeaders: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (lower === "host" || lower === "authorization" || lower === "connection" || lower === "transfer-encoding") {
          continue;
        }
        if (value !== undefined) {
          forwardHeaders[key] = value;
        }
      }
      forwardHeaders.host = "127.0.0.1";
      if (dsh && options.localTargets) forwardHeaders.host = `127.0.0.1:${dsh.port}`;
      else forwardHeaders.authorization = `Bearer ${options.clientMcpToken}`;
      forwardHeaders.connection = "close";
      if (body.byteLength > 0) {
        forwardHeaders["content-length"] = String(body.byteLength);
      }

      const upstreamReq = http.request(
        {
          method: req.method ?? "POST",
          path: dsh && options.localTargets ? dsh.path : req.url ?? "/mcp",
          headers: forwardHeaders,
          createConnection: () => tunnelStream as unknown as import("node:net").Socket,
        },
        (upstreamRes) => {
          const responseHeaders = { ...upstreamRes.headers };
          delete responseHeaders["transfer-encoding"];
          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
          upstreamRes.pipe(res);
        },
      );

      activeRequests.add(upstreamReq);
      const cleanupReq = () => {
        activeRequests.delete(upstreamReq);
      };
      upstreamReq.once("close", cleanupReq);

      const onAbort = () => {
        upstreamReq.destroy(new Error("Aborted"));
        tunnelStream.destroy();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      upstreamReq.once("close", () => {
        signal.removeEventListener("abort", onAbort);
      });

      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `MCP tunnel error: ${err.message}` }));
        } else {
          res.destroy(err);
        }
      });

      if (body.byteLength > 0) {
        upstreamReq.write(body);
      }
      upstreamReq.end();
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to determine local MCP bridge port");
  }

  return {
    dshRoutes,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/mcp`,
    token: bridgeToken,
    abortInFlight() {
      activeAbortController.abort();
      for (const req of activeRequests) {
        req.destroy(new Error("Cancelled"));
      }
      activeRequests.clear();
      for (const stream of activeStreams) {
        stream.destroy();
      }
      activeStreams.clear();
      activeAbortController = new AbortController();
    },
    async close() {
      if (closed) return;
      closed = true;
      activeAbortController.abort();
      for (const req of activeRequests) {
        req.destroy();
      }
      activeRequests.clear();
      for (const stream of activeStreams) {
        stream.destroy();
      }
      activeStreams.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

// Only the client-side listener resolves registered routes to local ports.
// The gateway forwards the opaque route over its existing workspace tunnel.
export function startLocalMcpRouter(port: number, token: string) {
  return startClientMcpBridge({
    localTargets: true,
    forwardBindAddr: "127.0.0.1",
    forwardBindPort: port,
    clientMcpToken: token,
    openReverseStream: (host, target) => new Promise((resolve, reject) => {
      const socket = net.connect({ host, port: target }, () => resolve(socket));
      socket.once("error", reject);
    }),
  });
}
