import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import {
  ForbiddenUpstreamError,
  resolveSafeHostAddresses,
  type DnsLookupFn,
} from "./ip-guard.ts";

export interface AntiLanProxyOptions {
  host?: string;
  port?: number;
  lookup?: DnsLookupFn;
  connectTimeoutMs?: number;
}

export interface AntiLanProxyServer {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

function parseConnectAuthority(authority: string): { hostname: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket === -1) return null;
    const hostname = trimmed.slice(1, endBracket);
    const rest = trimmed.slice(endBracket + 1);
    if (!rest.startsWith(":")) return null;
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { hostname, port };
  }

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon === -1) return null;
  const hostname = trimmed.slice(0, lastColon);
  const port = Number(trimmed.slice(lastColon + 1));
  if (!hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { hostname, port };
}

function stripProxyHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === "proxy-connection" ||
      lower === "proxy-authorization" ||
      lower === "proxy-authenticate" ||
      lower === "keep-alive" ||
      lower === "te" ||
      lower === "trailers" ||
      lower === "upgrade"
    ) {
      continue;
    }
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Starts a minimal local HTTP forward proxy / HTTPS CONNECT tunnel that blocks
 * all private, loopback, link-local, CGNAT, IMDS, and host-interface destinations.
 *
 * Connects directly to the DNS-validated IP address to prevent DNS rebinding TOCTOU.
 */
export async function startAntiLanProxy(
  options: AntiLanProxyOptions = {},
): Promise<AntiLanProxyServer> {
  const listenHost = options.host ?? "127.0.0.1";
  const listenPort = options.port ?? 0;
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;

  const server = http.createServer((req, res) => {
    void (async () => {
      const rawUrl = req.url;
      if (!rawUrl) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("Missing request URL");
        return;
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(rawUrl);
      } catch {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("Absolute URL required for HTTP proxy requests");
        return;
      }

      if (targetUrl.protocol !== "http:") {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end(`Unsupported proxy protocol: ${targetUrl.protocol}`);
        return;
      }

      let resolved;
      try {
        resolved = await resolveSafeHostAddresses(targetUrl.hostname, {
          lookup: options.lookup,
        });
      } catch (err) {
        const status = err instanceof ForbiddenUpstreamError ? 403 : 502;
        res.writeHead(status, { "content-type": "text/plain" });
        res.end(err instanceof Error ? err.message : String(err));
        return;
      }

      const target = resolved[0];
      if (!target) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("No safe upstream address resolved");
        return;
      }

      const port = targetUrl.port ? Number(targetUrl.port) : 80;
      const forwardHeaders = stripProxyHeaders(req.headers);
      forwardHeaders.host = targetUrl.host;

      const upstreamReq = http.request(
        {
          host: target.address,
          family: target.family,
          port,
          method: req.method ?? "GET",
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: forwardHeaders,
          timeout: connectTimeoutMs,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );

      upstreamReq.on("timeout", () => {
        upstreamReq.destroy(new Error("Upstream connection timed out"));
      });

      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end(`Upstream error: ${err.message}`);
        } else {
          res.destroy(err);
        }
      });

      req.pipe(upstreamReq);
    })();
  });

  server.on("connect", (req, clientSocket: Duplex, head: Buffer) => {
    void (async () => {
      const authority = req.url ?? "";
      const parsed = parseConnectAuthority(authority);
      if (!parsed) {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }

      let resolved;
      try {
        resolved = await resolveSafeHostAddresses(parsed.hostname, {
          lookup: options.lookup,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : "Forbidden";
        clientSocket.end(
          `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${reason}`,
        );
        return;
      }

      const target = resolved[0];
      if (!target) {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }

      const upstreamSocket = net.connect({
        host: target.address,
        port: parsed.port,
        family: target.family,
      });

      upstreamSocket.setTimeout(connectTimeoutMs, () => {
        upstreamSocket.destroy(new Error("CONNECT upstream timed out"));
      });

      upstreamSocket.once("connect", () => {
        upstreamSocket.setTimeout(0);
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          upstreamSocket.write(head);
        }
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });

      upstreamSocket.on("error", () => {
        if (!clientSocket.destroyed) {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        }
      });

      clientSocket.on("error", () => {
        upstreamSocket.destroy();
      });

      clientSocket.on("close", () => {
        upstreamSocket.destroy();
      });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, listenHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to determine anti-LAN proxy listening port");
  }

  return {
    server,
    host: listenHost,
    port: addr.port,
    url: `http://${listenHost}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
