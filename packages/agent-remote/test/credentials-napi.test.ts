import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  extractHostApiKeys,
  resolveHostStaticApiKeyForAgent,
} from "../src/credentials/index.ts";
import { buildSandboxProxyEnv, createStaticApiKeyProxyApp, createSessionProxyTokenStore } from "../src/proxy/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Rust N-API upstream sandbox-agent-agent-credentials", () => {
  it("extracts static API keys from host agent configs, ignores OAuth subscriptions, and respects ignoreEnv", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ar-cred-napi-"));
    tempDirs.push(fakeHome);

    // 1. Write ONLY an OAuth subscription file (Claude Pro/Max login) — must be ignored!
    const claudeDir = path.join(fakeHome, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "oauth-subscription-token-should-never-be-extracted",
          expiresAt: "2099-01-01T00:00:00Z",
        },
      }),
    );

    const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-env-should-be-ignored-in-isolated-mode";
    process.env.OPENAI_API_KEY = "sk-openai-env-should-be-ignored-in-isolated-mode";

    try {
      // ignoreEnv: true MUST ignore host process.env AND ignore OAuth files
      const oauthOnly = extractHostApiKeys({ homeDir: fakeHome, ignoreEnv: true });
      expect(oauthOnly.anthropic).toBeUndefined();
      expect(oauthOnly.openai).toBeUndefined();
      expect(
        resolveHostStaticApiKeyForAgent("claude", { homeDir: fakeHome, ignoreEnv: true }),
      ).toBeNull();
      expect(
        resolveHostStaticApiKeyForAgent("codex", { homeDir: fakeHome, ignoreEnv: true }),
      ).toBeNull();

      // ignoreEnv: false (default) reads process.env static API keys
      const fromEnv = resolveHostStaticApiKeyForAgent("claude", { homeDir: fakeHome });
      expect(fromEnv?.apiKey).toBe("sk-ant-env-should-be-ignored-in-isolated-mode");
      expect(fromEnv?.source).toBe("environment");

      // 2. Write a static Claude API key into ~/.claude.json — must be extracted as api_key!
      fs.writeFileSync(
        path.join(fakeHome, ".claude.json"),
        JSON.stringify({
          primaryApiKey: "sk-ant-api03-test-napi-key-1234",
        }),
      );

      const resolvedClaude = resolveHostStaticApiKeyForAgent("claude", {
        homeDir: fakeHome,
        ignoreEnv: true,
      });
      expect(resolvedClaude).not.toBeNull();
      expect(resolvedClaude?.provider).toBe("anthropic");
      expect(resolvedClaude?.apiKey).toBe("sk-ant-api03-test-napi-key-1234");
      expect(resolvedClaude?.source).toBe("claude-code");
      expect(resolvedClaude?.upstreamBaseUrl).toBe("https://api.anthropic.com");

      const resolvedAmp = resolveHostStaticApiKeyForAgent("amp", {
        homeDir: fakeHome,
        ignoreEnv: true,
      });
      expect(resolvedAmp?.apiKey).toBe("sk-ant-api03-test-napi-key-1234");

      // 3. Write a static OpenAI API key into ~/.codex/auth.json — must be extracted for codex!
      const codexDir = path.join(fakeHome, ".codex");
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(
        path.join(codexDir, "auth.json"),
        JSON.stringify({
          OPENAI_API_KEY: "sk-proj-codex-test-napi-5678",
        }),
      );

      const resolvedCodex = resolveHostStaticApiKeyForAgent("codex", {
        homeDir: fakeHome,
        ignoreEnv: true,
      });
      expect(resolvedCodex).not.toBeNull();
      expect(resolvedCodex?.provider).toBe("openai");
      expect(resolvedCodex?.apiKey).toBe("sk-proj-codex-test-napi-5678");
      expect(resolvedCodex?.upstreamBaseUrl).toBe("https://api.openai.com");
    } finally {
      if (prevAnthropicKey !== undefined) {
        process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
      } else {
        delete process.env.ANTHROPIC_API_KEY;
      }
      if (prevOpenAiKey !== undefined) {
        process.env.OPENAI_API_KEY = prevOpenAiKey;
      } else {
        delete process.env.OPENAI_API_KEY;
      }
    }
  });

  it("maps opencode other providers (google/xai/moonshot/deepseek/dashscope/openrouter) and injects x-goog-api-key for gemini", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ar-cred-other-"));
    tempDirs.push(fakeHome);

    const opencodeDir = path.join(fakeHome, ".local", "share", "opencode");
    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(opencodeDir, "auth.json"),
      JSON.stringify({
        google: { type: "api", key: "AIza-test-gemini-key" },
        xai: { type: "api", key: "xai-test-grok-key" },
        moonshot: { type: "api", key: "sk-moonshot-kimi-key" },
        deepseek: { type: "api", key: "sk-deepseek-dsh-key" },
        dashscope: { type: "api", key: "sk-dashscope-qwen-key" },
        openrouter: { type: "api", key: "sk-or-openrouter-key" },
        oauthOnly: { type: "oauth", access: "oauth-should-never-appear" },
      }),
    );

    const gemini = resolveHostStaticApiKeyForAgent("gemini", { homeDir: fakeHome, ignoreEnv: true });
    expect(gemini?.provider).toBe("google");
    expect(gemini?.apiKey).toBe("AIza-test-gemini-key");
    expect(gemini?.upstreamBaseUrl).toBe("https://generativelanguage.googleapis.com");

    const grok = resolveHostStaticApiKeyForAgent("grok", { homeDir: fakeHome, ignoreEnv: true });
    expect(grok?.provider).toBe("xai");
    expect(grok?.apiKey).toBe("xai-test-grok-key");
    expect(grok?.upstreamBaseUrl).toBe("https://api.x.ai");

    const kimi = resolveHostStaticApiKeyForAgent("kimi", { homeDir: fakeHome, ignoreEnv: true });
    expect(kimi?.provider).toBe("moonshot");
    expect(kimi?.apiKey).toBe("sk-moonshot-kimi-key");
    expect(kimi?.upstreamBaseUrl).toBe("https://api.moonshot.ai");

    const dsh = resolveHostStaticApiKeyForAgent("dsh", { homeDir: fakeHome, ignoreEnv: true });
    expect(dsh?.provider).toBe("deepseek");
    expect(dsh?.apiKey).toBe("sk-deepseek-dsh-key");
    expect(dsh?.upstreamBaseUrl).toBe("https://api.deepseek.com");

    const qwen = resolveHostStaticApiKeyForAgent("qwen", { homeDir: fakeHome, ignoreEnv: true });
    expect(qwen?.provider).toBe("dashscope");
    expect(qwen?.apiKey).toBe("sk-dashscope-qwen-key");
    expect(qwen?.upstreamBaseUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode");

    const opencode = resolveHostStaticApiKeyForAgent("opencode", { homeDir: fakeHome, ignoreEnv: true });
    expect(opencode).not.toBeNull();
    expect(opencode?.apiKey.length).toBeGreaterThan(0);

    // OAuth entry in opencode/auth.json must never be extracted
    expect(
      resolveHostStaticApiKeyForAgent("oauthOnly", { homeDir: fakeHome, ignoreEnv: true }),
    ).toBeNull();

    // Verify Gemini sandbox proxy env & x-goog-api-key header injection
    const env = buildSandboxProxyEnv({
      agentId: "gemini",
      provider: "google",
      proxyBaseUrl: "http://127.0.0.1:4321",
      sessionToken: "ar_sess_gemini_test",
    });
    expect(env).toEqual({
      GEMINI_API_KEY: "ar_sess_gemini_test",
      GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:4321/api/proxy/ar_sess_gemini_test",
    });

    const receivedHeaders: Array<{ goog: string | null; auth: string | null }> = [];
    const mockUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        receivedHeaders.push({
          goog: req.headers.get("x-goog-api-key"),
          auth: req.headers.get("authorization"),
        });
        return Response.json({ ok: true });
      },
    });
    try {
      const store = createSessionProxyTokenStore();
      const issued = store.issue({
        agentId: "gemini",
        provider: "google",
        upstreamBaseUrl: `http://127.0.0.1:${mockUpstream.port}`,
        apiKey: "AIza-real-gemini-secret",
      });
      const proxyApp = createStaticApiKeyProxyApp({
        store,
        allowInternalUpstreamForTests: true,
      });
      const res = await proxyApp.request(
        `http://127.0.0.1/api/proxy/${issued.token}/v1beta/models`,
        {
          headers: { "x-goog-api-key": issued.token },
        },
      );
      expect(res.status).toBe(200);
      expect(receivedHeaders).toEqual([
        { goog: "AIza-real-gemini-secret", auth: null },
      ]);
    } finally {
      mockUpstream.stop();
    }
  });
});
