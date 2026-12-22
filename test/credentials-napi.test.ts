import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  extractHostApiKeys,
  resolveHostStaticApiKeyForAgent,
} from "../src/credentials/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Rust N-API upstream sandbox-agent-agent-credentials", () => {
  it("extracts static API keys from host agent configs and ignores OAuth subscriptions", () => {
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
    const prevClaudeKey = process.env.CLAUDE_API_KEY;
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    const prevCodexKey = process.env.CODEX_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.CODEX_API_KEY;

    try {
      const oauthOnly = extractHostApiKeys(fakeHome);
      expect(oauthOnly.anthropic).toBeUndefined();
      expect(resolveHostStaticApiKeyForAgent("claude", { homeDir: fakeHome })).toBeNull();

      // 2. Write a static Claude API key into ~/.claude.json — must be extracted as api_key!
      fs.writeFileSync(
        path.join(fakeHome, ".claude.json"),
        JSON.stringify({
          primaryApiKey: "sk-ant-api03-test-napi-key-1234",
        }),
      );

      const resolvedClaude = resolveHostStaticApiKeyForAgent("claude", { homeDir: fakeHome });
      expect(resolvedClaude).not.toBeNull();
      expect(resolvedClaude?.provider).toBe("anthropic");
      expect(resolvedClaude?.apiKey).toBe("sk-ant-api03-test-napi-key-1234");
      expect(resolvedClaude?.source).toBe("claude-code");

      // 3. Write a static OpenAI API key into ~/.codex/auth.json — must be extracted for codex!
      const codexDir = path.join(fakeHome, ".codex");
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(
        path.join(codexDir, "auth.json"),
        JSON.stringify({
          OPENAI_API_KEY: "sk-proj-codex-test-napi-5678",
        }),
      );

      const resolvedCodex = resolveHostStaticApiKeyForAgent("codex", { homeDir: fakeHome });
      expect(resolvedCodex).not.toBeNull();
      expect(resolvedCodex?.provider).toBe("openai");
      expect(resolvedCodex?.apiKey).toBe("sk-proj-codex-test-napi-5678");
    } finally {
      if (prevAnthropicKey !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
      if (prevClaudeKey !== undefined) process.env.CLAUDE_API_KEY = prevClaudeKey;
      if (prevOpenAiKey !== undefined) process.env.OPENAI_API_KEY = prevOpenAiKey;
      if (prevCodexKey !== undefined) process.env.CODEX_API_KEY = prevCodexKey;
    }
  });
});
