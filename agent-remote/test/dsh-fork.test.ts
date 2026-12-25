import { expect, it } from "bun:test";
import { defaultRuntimes, installedSessionCapabilities, promptAndWait } from "@botiverse/oar";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = defaultRuntimes.require("dsh");
const installation = { kind: "available", via: "executable", command: "dsh", version: "0.3.0-rc.4" } as const;

it("advertises whole-session forks only on supported DSH versions", async () => {
  expect(installedSessionCapabilities(runtime, installation).refusedSessionOptions?.fork).toBeUndefined();
  const old = { ...installation, version: "0.2.1-rc.5" };
  expect(installedSessionCapabilities(runtime, old).refusedSessionOptions?.fork).toBeDefined();
  const options = { cwd: process.cwd(), resume: "source", fork: {} };
  await expect(runtime.session(old, options)).rejects.toThrow(/fork/i);
  await expect(runtime.session(installation, { ...options, fork: { through: "turn" } })).rejects.toThrow(/fork/i);
});

it.skipIf(!process.env.DSH_FORK_TEST_BIN)("forks real DSH history while the source stays open", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-fork-"));
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.text());
    const events = [
      { type: "message_start", message: { id: "msg", type: "message", role: "assistant", model: "deepseek-v4-flash",
        content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  } });
  const env = { HOME: home, DSH_HOME: join(home, ".dsh"), DEEPSEEK_API_KEY: "fake", DEEPSEEK_BASE_URL: server.url.origin };
  const exe = { kind: "available", via: "executable", command: process.env.DSH_FORK_TEST_BIN! } as const;
  const sessions = [];
  try {
    const parent = await runtime.session(exe, { cwd: home, env });
    sessions.push(parent);
    expect(await promptAndWait(parent, "shared-marker")).toMatchObject({ text: "done" });
    const child = await runtime.session(exe, { cwd: home, env, resume: parent.id, fork: {} });
    sessions.push(child);
    expect(child.id).not.toBe(parent.id);
    expect(await promptAndWait(child, "branch-marker")).toMatchObject({ text: "done" });
    expect(await promptAndWait(parent, "parent-marker")).toMatchObject({ text: "done" });
    expect(requests.find(r => r.includes("branch-marker"))).toContain("shared-marker");
    const continued = requests.find(r => r.includes("parent-marker"));
    expect(continued).toContain("shared-marker");
    expect(continued).not.toContain("branch-marker");
  } finally {
    for (const session of sessions.reverse()) await session.dispose();
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 45000);
