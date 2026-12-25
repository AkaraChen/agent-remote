import { expect, it } from "bun:test";
import { defaultRuntimes } from "@botiverse/oar";
import { buildOarSessionOptions, CONFLICTING_BUILTIN_TOOLS } from "../src/engine/oar-adapter.ts";

function options(id: string, workspace = true) {
  const runtime = defaultRuntimes.list().find((r) => r.id === id)!;
  return buildOarSessionOptions({
    cwd: "/tmp",
    runtime,
    installation: { kind: "available", via: "executable", command: id },
    env: { AGENT_REMOTE_PLACEMENT: "outside" },
    ...(workspace ? { mcpEndpoint: { url: "http://127.0.0.1:3000/mcp", token: "test" } } : {}),
  });
}

it("keeps Codex workspace MCP usable with native shell disabled and read-only sandbox", () => {
  const opts = options("codex");
  expect(opts.disallowedTools).toBeUndefined();
  expect(opts.mcpServers?.[0]?.name).toBe("workspace");
  expect(opts.appendSystemPrompt).toContain("workspace");
  expect(opts.approvals).toBe("host");
  expect(opts.launchArgs).toContain("features.shell_tool=false");
  expect(opts.launchArgs).toContain("features.unified_exec=false");
  expect(opts.env).toEqual({ AGENT_REMOTE_PLACEMENT: "outside", OAR_CODEX_SANDBOX: "read-only" });
});

it("preserves other runtimes' builtin denials and plain Codex settings", () => {
  expect(options("claude").disallowedTools).toEqual([...CONFLICTING_BUILTIN_TOOLS]);
  const plain = options("codex", false);
  expect(plain.launchArgs).toBeUndefined();
  expect(plain.env).toEqual({ AGENT_REMOTE_PLACEMENT: "outside" });
});

it("delegates only ACP-gated workspace tools to the bridge in Codex's wire config", async () => {
  // Exercise the installed OAR patch, including after a dependency upgrade.
  const modulePath = new URL("./runtimes/codex/open.js", import.meta.resolve("@botiverse/oar"));
  const { codexMcpServersConfig } = await import(modulePath.href);
  const server = options("codex").mcpServers![0]!;
  expect(codexMcpServersConfig([server]).workspace.tools).toEqual({
    Bash: { approval_mode: "approve" },
    Write: { approval_mode: "approve" },
    Edit: { approval_mode: "approve" },
  });
  expect(codexMcpServersConfig([{ ...server, name: "other" }]).other.tools).toBeUndefined();
  expect(codexMcpServersConfig([{ ...server, acpApprovedTools: undefined }]).workspace.tools).toBeUndefined();
});
