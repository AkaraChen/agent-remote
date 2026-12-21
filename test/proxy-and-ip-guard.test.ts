import { afterEach, describe, expect, test } from "bun:test";
import * as http from "node:http";
import * as net from "node:net";
import { startAntiLanProxy, type AntiLanProxyServer } from "../src/network/anti-lan-proxy.ts";
import {
  assertSafeUpstreamUrl,
  ForbiddenUpstreamError,
  getHostInterfaceIps,
  isForbiddenInternalIp,
} from "../src/network/ip-guard.ts";
import {
  buildSandboxProxyEnv,
  createSessionProxyTokenStore,
  createStaticApiKeyProxyApp,
} from "../src/proxy/index.ts";

let activeProxy: AntiLanProxyServer | null = null;
let activeUpstream: ReturnType<typeof Bun.serve> | null = null;

afterEach(async () => {
  if (activeProxy) {
    await activeProxy.close();
    activeProxy = null;
  }
  if (activeUpstream) {
    activeUpstream.stop(true);
    activeUpstream = null;
  }
});

describe("ip-guard (node:net BlockList)", () => {
  test("blocks all private, loopback, CGNAT, IMDS, IPv4-mapped IPv6, and host interface IPs", () => {
    const blocked = [
      "0.0.0.1",
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "169.254.169.254",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "fc00::1",
      "fe80::1",
      "fe80::1%eth0",
      "[::1]",
      ...getHostInterfaceIps(),
    ];

    for (const ip of blocked) {
      expect(isForbiddenInternalIp(ip)).toBe(true);
    }
  });

  test("allows public IPv4 and IPv6 addresses", () => {
    const allowed = ["1.1.1.1", "8.8.8.8", "9.9.9.9", "2606:4700:4700::1111"];
    for (const ip of allowed) {
      expect(isForbiddenInternalIp(ip)).toBe(false);
    }
  });

  test("assertSafeUpstreamUrl rejects DNS records pointing to internal IPs and allows public ones", async () => {
    await expect(
      assertSafeUpstreamUrl("https://evil-rebind.example/v1/messages", {
        lookup: async () => [
          { address: "1.1.1.1", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      }),
    ).rejects.toBeInstanceOf(ForbiddenUpstreamError);

    const safe = await assertSafeUpstreamUrl("https://api.example.com/v1/messages", {
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    });
    expect(safe.addresses).toEqual([{ address: "1.1.1.1", family: 4 }]);
  });
});

describe("static API key hono/proxy", () => {
  test("rejects missing, unknown, and revoked tokens with 401 and blocks internal upstream with 403", async () => {
    const store = createSessionProxyTokenStore();
    const app = createStaticApiKeyProxyApp({ store });

    // Missing token
    const missing = await app.request("http://localhost/api/proxy/v1/messages", {
      method: "POST",
    });
    expect(missing.status).toBe(401);

    // Unknown token
    const unknown = await app.request("http://localhost/api/proxy/ar_sess_nonexistent/v1/messages", {
      method: "POST",
    });
    expect(unknown.status).toBe(401);

    // Internal upstream blocked with 403 when allowInternalUpstreamForTests is false (default)
    const entry = store.issue({
      agentId: "claude",
      provider: "anthropic",
      upstreamBaseUrl: "http://127.0.0.1:9999",
      apiKey: "sk-real-secret-key",
    });

    const blocked = await app.request(
      `http://localhost/api/proxy/${entry.token}/v1/messages`,
      {
        method: "POST",
        headers: { "x-api-key": entry.token },
      },
    );
    expect(blocked.status).toBe(403);

    // Revoked token returns 401
    expect(store.revoke(entry.token)).toBe(true);
    const revoked = await app.request(
      `http://localhost/api/proxy/${entry.token}/v1/messages`,
      { method: "POST" },
    );
    expect(revoked.status).toBe(401);
  });

  test("replaces ar_sess_* with real x-api-key / Bearer key and streams SSE transparently", async () => {
    const observedHeaders: Array<{
      path: string;
      xApiKey: string | null;
      authorization: string | null;
    }> = [];

    activeUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        observedHeaders.push({
          path: `${url.pathname}${url.search}`,
          xApiKey: req.headers.get("x-api-key"),
          authorization: req.headers.get("authorization"),
        });

        if (url.pathname.endsWith("/sse")) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("event: delta\ndata: {\"chunk\":1}\n\n"));
              controller.enqueue(encoder.encode("event: delta\ndata: {\"chunk\":2}\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream" },
          });
        }

        return Response.json({ ok: true, path: url.pathname });
      },
    });

    const upstreamBase = `http://127.0.0.1:${activeUpstream.port}`;
    const store = createSessionProxyTokenStore();
    const app = createStaticApiKeyProxyApp({
      store,
      allowInternalUpstreamForTests: true,
    });

    // Anthropic: injects x-api-key, strips ar_sess_*
    const anthropicEntry = store.issue({
      agentId: "claude",
      provider: "anthropic",
      upstreamBaseUrl: upstreamBase,
      apiKey: "sk-ant-real-1234",
    });

    const anthRes = await app.request(
      `http://localhost/api/proxy/${anthropicEntry.token}/v1/messages?beta=1`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": anthropicEntry.token,
          authorization: `Bearer ${anthropicEntry.token}`,
        },
        body: JSON.stringify({ model: "claude-test" }),
      },
    );
    expect(anthRes.status).toBe(200);
    expect(observedHeaders[0]).toEqual({
      path: "/v1/messages?beta=1",
      xApiKey: "sk-ant-real-1234",
      authorization: null,
    });

    // OpenAI-compatible with header-based token extraction + SSE streaming
    const openaiEntry = store.issue({
      agentId: "codex",
      provider: "openai",
      upstreamBaseUrl: upstreamBase,
      apiKey: "sk-openai-real-5678",
    });

    const sseRes = await app.request("http://localhost/api/proxy/v1/responses/sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${openaiEntry.token}`,
      },
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await sseRes.text();
    expect(sseBody).toContain('data: {"chunk":1}');
    expect(sseBody).toContain('data: {"chunk":2}');
    expect(observedHeaders[1]).toEqual({
      path: "/v1/responses/sse",
      xApiKey: null,
      authorization: "Bearer sk-openai-real-5678",
    });

    // buildSandboxProxyEnv never exposes real API key
    const claudeEnv = buildSandboxProxyEnv({
      agentId: "claude",
      provider: "anthropic",
      proxyBaseUrl: "http://127.0.0.1:3000",
      sessionToken: anthropicEntry.token,
    });
    expect(claudeEnv.ANTHROPIC_API_KEY).toBe(anthropicEntry.token);
    expect(claudeEnv.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:3000/api/proxy/${anthropicEntry.token}`);
    expect(JSON.stringify(claudeEnv)).not.toContain("sk-ant-real-1234");
  });

  test("does NOT follow upstream 302 redirects to internal/IMDS targets (redirect: manual)", async () => {
    let internalHits = 0;
    const internalTarget = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        internalHits += 1;
        return new Response("SECRET_IMDS_CREDENTIALS", { status: 200 });
      },
    });

    activeUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, {
          status: 302,
          headers: {
            location: `http://127.0.0.1:${internalTarget.port}/latest/meta-data/`,
          },
        });
      },
    });

    try {
      const store = createSessionProxyTokenStore();
      const app = createStaticApiKeyProxyApp({
        store,
        allowInternalUpstreamForTests: true,
      });

      const entry = store.issue({
        agentId: "claude",
        provider: "anthropic",
        upstreamBaseUrl: `http://127.0.0.1:${activeUpstream.port}`,
        apiKey: "sk-real-redirect-test",
      });

      const res = await app.request(
        `http://localhost/api/proxy/${entry.token}/v1/messages`,
        {
          method: "POST",
          headers: { "x-api-key": entry.token },
        },
      );

      expect(res.status).toBe(302);
      const body = await res.text();
      expect(body).not.toContain("SECRET_IMDS_CREDENTIALS");
      expect(internalHits).toBe(0);
    } finally {
      internalTarget.stop(true);
    }
  });
});

describe("anti-lan-proxy", () => {
  test("rejects HTTP forward requests and CONNECT tunnels to loopback/private destinations", async () => {
    activeProxy = await startAntiLanProxy();

    // 1. HTTP forward request to loopback
    const httpStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: activeProxy!.host,
          port: activeProxy!.port,
          method: "GET",
          path: "http://127.0.0.1:80/secret",
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(httpStatus).toBe(403);

    // 2. HTTP forward request to IMDS
    const imdsStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: activeProxy!.host,
          port: activeProxy!.port,
          method: "GET",
          path: "http://169.254.169.254/latest/meta-data/",
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(imdsStatus).toBe(403);

    // 3. CONNECT tunnel to loopback IPv4 and IPv6
    for (const target of ["127.0.0.1:443", "[::1]:443", "10.0.0.1:80"]) {
      const responseLine = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(activeProxy!.port, activeProxy!.host, () => {
          socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
        });
        let data = "";
        socket.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (data.includes("\r\n")) {
            socket.destroy();
            resolve(data.split("\r\n")[0] ?? "");
          }
        });
        socket.on("error", reject);
      });
      expect(responseLine).toContain("403 Forbidden");
    }
  });
});
