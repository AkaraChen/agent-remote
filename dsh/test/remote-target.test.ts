import { expect, it, mock } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
  AgentShareStreamHost, DshRemoteP2pBridgeManager, getDshRemoteClientStatus,
} from "../src/host/plugin-stream.ts";
import type { RemoteServerCard } from "../src/shared/types.ts";
import { mockRemote } from "./stream-fixture.ts";

const card: RemoteServerCard = {
  id: "test", name: "Test", enabled: true, transport: "dsh-remote-p2p",
  dshRemoteDeviceId: "B", host: "never-direct", username: "admin",
  authMode: "password", placement: "outside", tools: "client", agents: [],
};

function dial(manager: DshRemoteP2pBridgeManager, address: string) {
  const socket = connect(Number(address.split(":")[1]), "127.0.0.1");
  socket.write(Buffer.from(manager.getBridgeKey(card.id)!, "hex"));
  return socket;
}

it("does not substitute an active peer when Remote is old or the selected device is denied", async () => {
  const fallback = mock(() => { throw new Error("unsafe fallback"); });
  const old = { activeRemote: fallback, acquireBorrowRemote: fallback, withToolRemote: fallback };
  const remote = mockRemote("A");
  let service: unknown = old;
  const ctx = { get: () => service };
  expect(getDshRemoteClientStatus(ctx)).toEqual({ available: false, installed: true });
  const manager = new DshRemoteP2pBridgeManager(ctx);
  try {
    await expect(manager.ensureBridge({ ...card, dshRemoteDeviceId: "" })).rejects.toThrow();
    const address = await manager.ensureBridge(card);
    await once(dial(manager, address), "close");
    service = { ...old, ...remote.client };
    const unrelated = connect(Number(address.split(":")[1]), "127.0.0.1");
    unrelated.write(Buffer.alloc(32));
    await once(unrelated, "close");
    expect(remote.requests).toEqual([]);
    await once(dial(manager, address), "close");
    expect(remote.requests).toEqual(["B"]);
    expect(fallback).not.toHaveBeenCalled();
  } finally {
    await manager.dispose();
  }
});

it("cancels an in-flight open when the listener is disabled", async () => {
  const opening = Promise.withResolvers<AbortSignal>();
  const manager = new DshRemoteP2pBridgeManager({ get: () => ({
    openPluginStream(_ctx: unknown, _id: string, _pkg: string, _endpoint: string, signal: AbortSignal) {
      opening.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    },
  }) });
  const socket = dial(manager, await manager.ensureBridge(card));
  const signal = await opening.promise;
  await manager.syncCards([]);
  expect(signal.aborted).toBe(true);
  expect(manager.getBridgeAddress(card.id)).toBeUndefined();
  socket.destroy();
  await manager.dispose();
});

function collect(socket: Socket, size: number) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    socket.on("data", chunk => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= size) resolve(Buffer.concat(chunks));
    });
    socket.once("close", () => reject(new Error("early close")));
  });
}

it("runs concurrent full-duplex streams and closes sockets on revoke, disconnect, disable and unload", async () => {
  const remote = mockRemote("B");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("no port");
  const host = new AgentShareStreamHost({ get: () => remote.host }, () => ({
    port: bound.port, key: "01".repeat(32),
  }));
  const manager = new DshRemoteP2pBridgeManager({ get: () => remote.client });
  const sockets: Socket[] = [];
  const open = async () => {
    const incoming = once(server, "connection");
    const local = dial(manager, await manager.ensureBridge(card));
    const [peer] = await incoming as [Socket];
    expect((await collect(peer, 64)).subarray(0, 32)).toEqual(Buffer.alloc(32, 1));
    sockets.push(local, peer);
    return { local, peer };
  };
  try {
    expect(host.status()).toEqual({ installed: true, registered: true, deviceId: "B" });
    const pairs = [await open(), await open()];
    await Promise.all(pairs.map(async ({ local, peer }) => {
      const a = randomBytes(1024 * 1024 + 3);
      const b = randomBytes(1024 * 1024 + 7);
      const up = collect(peer, a.length);
      const down = collect(local, b.length);
      local.write(a);
      peer.write(b);
      expect((await up).equals(a)).toBe(true);
      expect((await down).equals(b)).toBe(true);
    }));
    expect(remote.active.size).toBe(2);
    const closed = sockets.map(s => once(s, "close"));
    remote.revoke();
    await Promise.all(closed);
    for (const action of ["disconnect", "disable", "unload"]) {
      const { local, peer } = await open();
      const ended = Promise.all([once(local, "close"), once(peer, "close")]);
      if (action === "disconnect") local.destroy();
      if (action === "disable") await manager.syncCards([]);
      if (action === "unload") host.dispose();
      await ended;
      expect(remote.active.size).toBe(0);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    host.dispose();
    await manager.dispose();
    server.close();
  }
}, 15_000);

it("only uses legacy settings when both the adapter and namespace API exist", async () => {
  const { AcpAdapterSynchronizer } = await import("../src/host/acp-sync.ts");
  const writes: unknown[] = [];
  const settings = {
    get<T>() { return { agents: { manual: { command: "keep" } } } as T; },
    set(_key: string, value: unknown) { writes.push(value); },
  };
  const plugins = { has: () => true };
  const providers: string[] = [];
  const withoutAdapter = new AcpAdapterSynchronizer({
    settings,
    subagents: { registerProvider(provider) { providers.push(provider.name); return () => {}; } },
  });
  const result = await withoutAdapter.sync({
    "ar-local-demo": { name: "Demo", command: "agent-remote", args: ["local"], env: {} },
  });
  expect(result.acpAdapterInstalled).toBe(false);
  expect(providers).toEqual(["ar-local-demo"]);
  withoutAdapter.dispose();
  await new AcpAdapterSynchronizer({ plugins, settings: { set: settings.set } }).sync({});
  expect(writes).toHaveLength(0);
  await new AcpAdapterSynchronizer({ plugins, settings }).sync({});
  expect(writes).toEqual([{ agents: { manual: { command: "keep" } } }]);
});

it("keeps probe results on the correct device when another row is removed", async () => {
  const { RemoteServersManager } = await import("../src/host/remote-servers.ts");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(tmpdir(), "agent-share-probe-" + randomBytes(8).toString("hex"));
  const gate = Promise.withResolvers<string>();
  const manager = new RemoteServersManager({
    dshHome: path,
    initialCards: [{ ...card, id: "before" }, card, { ...card, id: "after" }],
    ensureBinary: () => gate.promise,
    resolveCardHost: () => "127.0.0.1:1",
  });
  const probe = manager.probeCard(card.id);
  await manager.deleteCard("before");
  gate.resolve(join(path, "missing"));
  await expect(probe).rejects.toThrow("Local agent-remote");
  expect(manager.listCards().map(c => c.id)).toEqual([card.id, "after"]);
  expect(manager.getCard(card.id)?.lastError).toContain("ENOENT");
  expect(manager.getCard("after")?.lastError).toBeFalsy();
});

it("reports a missing local device CLI before requesting a bridge key", async () => {
  const { RemoteServersManager } = await import("../src/host/remote-servers.ts");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const missing = join(tmpdir(), "missing-agent-remote-" + randomBytes(8).toString("hex"));
  const bridgeKey = mock(() => "unused");
  const manager = new RemoteServersManager({
    dshHome: tmpdir(),
    initialCards: [{ ...card, enabled: true }],
    ensureBinary: async () => missing,
    resolveCardHost: () => "127.0.0.1:1",
    bridgeKey,
  });
  await expect(manager.probeCard(card.id)).rejects.toThrow("Local agent-remote");
  expect(manager.getCard(card.id)?.lastError).toContain(missing);
  expect(manager.getCard(card.id)?.lastError).toContain("ENOENT");
  expect(bridgeKey).not.toHaveBeenCalled();
});

it("clears local and remote ACP entries on disable even during an edit", async () => {
  const { AcpAdapterSynchronizer } = await import("../src/host/acp-sync.ts");
  const manual = { manual: { command: "keep" }, "ar-custom": { command: "other" } };
  let config: Record<string, unknown> = { agents: manual, other: true };
  const sync = new AcpAdapterSynchronizer({
    configEditor: {
      entries: () => [{ id: "dsh-acp-adapter", options: {} }],
      async edit<T>(_entry: unknown, update: (current: T) => T) {
        await Promise.resolve();
        config = update(config as T) as Record<string, unknown>;
      },
    },
  });
  const entries = {
    "ar-local-pi": { name: "Pi", command: "/bin/agent-remote", args: ["local"], env: {} },
    "ar-haru-codex": { name: "Codex", command: "agent-remote", args: ["connect"], env: {} },
  };
  const writing = sync.sync(entries);
  const stopping = sync.dispose();
  await writing;
  await stopping;
  await sync.sync(entries);
  expect(config).toEqual({ agents: manual, other: true });
  expect(sync.getSyncedEntryIds()).toEqual([]);
});

it("syncs local entries when explicitly enabled and cleans up removed entries including local-prefixed remote IDs", async () => {
  const { AcpAdapterSynchronizer } = await import("../src/host/acp-sync.ts");
  const local = { name: "Pi", command: "/bin/agent-remote", args: ["local"], env: {} };
  const remote = { ...local, args: ["connect"] };
  const manual = { command: "codex" };
  let agents: Record<string, unknown> = { "ar-local-pi": local, codex: manual };
  const sync = new AcpAdapterSynchronizer({
    plugins: { has: () => true },
    settings: {
      get<T>() { return { agents } as T; },
      set(_key, value) { agents = (value as { agents: typeof agents }).agents; },
    },
  });
  const other = { ...remote, name: "Pi (laptop)" };
  // When exposeLocalRuntime=true, ar-local-* is included in entries and synced
  await sync.sync({ "ar-local-pi": local, "ar-local-office-pi": remote, "ar-laptop-pi": other });
  expect(agents).toEqual({ codex: manual, "ar-local-pi": local, "ar-local-office-pi": remote, "ar-laptop-pi": other });
  // When exposeLocalRuntime=false (default), ar-local-* is omitted from entries and removed on sync
  await sync.sync({ "ar-local-office-pi": remote });
  expect(agents).toEqual({ codex: manual, "ar-local-office-pi": remote });
  await sync.dispose();
  expect(agents).toEqual({ codex: manual });
});

it("delegates subagent tool approval to the DSH parent turn and fails closed", async () => {
  const { requestSubagentApproval } = await import("../src/host/acp-sync.ts");
  const parent = { session: { header: { cwd: "/tmp" } } };
  const params = {
    toolCall: { name: "Bash", title: "Allow Bash?", rawInput: { command: "pwd" } },
    options: [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }],
  };
  const controller = new AbortController();
  let decision = "allowed-once";
  const request = mock(async (_input: unknown) => decision);
  const ctx = { get: (name: string) => name === "approval" ? { request } : undefined };
  const ask = () => requestSubagentApproval(ctx, parent, params, controller.signal);
  expect(await ask()).toEqual({ outcome: "selected", optionId: "yes" });
  expect(request.mock.calls[0]?.[0]).toMatchObject({ agent: parent, commandLine: "pwd", toolName: "Bash" });
  decision = "rejected";
  expect(await ask()).toEqual({ outcome: "selected", optionId: "no" });
  decision = "unavailable";
  expect(await ask()).toEqual({ outcome: "cancelled" });
  expect(await requestSubagentApproval({}, parent, params, controller.signal)).toEqual({ outcome: "cancelled" });
  controller.abort();
  expect(await ask()).toEqual({ outcome: "cancelled" });
  expect(request).toHaveBeenCalledTimes(3);
});

it("follows the live Full Access preset only for managed workspace calls", async () => {
  const { AcpAdapterSynchronizer, requestSubagentApproval } = await import("../src/host/acp-sync.ts");
  let rule!: (...args: unknown[]) => unknown;
  const off = mock(() => {});
  const session = { header: { cwd: "/tmp" } };
  let preset = "danger-full-access";
  let provider = "acp-ar-office-codex";
  const agent = { session, model: { current: () => ({ provider }) } };
  const approval = mock(async () => "rejected");
  const ctx = {
    on(event: string, fn: typeof rule) {
      expect(event).toBe("dsh-acp/binary-permission-policy");
      rule = fn;
      return off;
    },
    get(key: string) {
      if (key === "permissionPresets") return { current: (s: unknown) => s === session ? preset : "custom" };
      if (key === "approval") return { request: approval };
    },
  };
  const sync = new AcpAdapterSynchronizer(ctx);
  await sync.sync({ "ar-office-codex": { name: "Codex", command: "agent-remote", args: ["connect"], env: {} } });
  const params = {
    toolCall: { toolCallId: "perm_123", name: "Bash" },
    options: ["allow_once", "reject_once"].map(kind => ({ kind, optionId: kind })),
  };
  const controller = new AbortController();
  const signal = controller.signal;
  const ask = () => rule({ agent, params, signal }, async () => "next");
  const child = () => requestSubagentApproval(ctx, agent, params, signal);
  for (const name of ["Write", "Edit", "Bash"]) {
    params.toolCall.name = name;
    expect(await ask()).toBe("allow-once");
    expect(await child()).toEqual({ outcome: "selected", optionId: "allow_once" });
  }
  expect(approval).not.toHaveBeenCalled();
  for (preset of ["auto", "workspace-write", "custom"]) {
    expect(await ask()).toBe("next");
    expect(await child()).toEqual({ outcome: "selected", optionId: "reject_once" });
  }
  preset = "danger-full-access";
  provider = "acp-ar-other-codex";
  expect(await ask()).toBe("next");
  provider = "acp-ar-office-codex";
  params.toolCall.toolCallId = "native";
  expect(await ask()).toBe("next");
  params.toolCall.toolCallId = "perm_123";
  expect(await ask()).toBe("allow-once");
  controller.abort();
  expect(await ask()).toBe("cancelled");
  expect(await child()).toEqual({ outcome: "cancelled" });
  await sync.dispose();
  expect(off).toHaveBeenCalledTimes(1);
});
