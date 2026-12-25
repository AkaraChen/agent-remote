import { expect, it, mock } from "bun:test";
import { connect } from "node:net";
import {
  DshRemoteP2pBridgeManager, getDshRemoteClientStatus, withTargetRemote,
  type DshHarnessRemoteClientServiceLike, type DshRemoteHandleLike,
} from "../src/host/p2p-loopback-bridge.ts";
import type { RemoteServerCard } from "../src/shared/types.ts";

const card: RemoteServerCard = {
  id: "test", name: "Test", enabled: true, transport: "dsh-remote-p2p",
  dshRemoteDeviceId: "B", host: "never-direct", username: "admin",
  authMode: "password", placement: "outside", tools: "client", agents: [],
};

for (const id of ["A", undefined, ""]) {
  it(`rejects scoped device ${String(id)} for B before any RPC`, async () => {
    const run = mock(async () => {});
    const client: DshHarnessRemoteClientServiceLike = {
      async withToolRemote(target, signal, query) {
        expect(target).toBe("B");
        return query({ target: { deviceId: id } } as DshRemoteHandleLike, signal);
      },
    };
    await expect(withTargetRemote(client, "B", new AbortController().signal, run))
      .rejects.toThrow("mismatch");
    expect(run).not.toHaveBeenCalled();
  });
}

it("never substitutes the active peer or a raw borrow after denial or missing capabilities", async () => {
  const fallback = mock(() => { throw new Error("unsafe fallback"); });
  const legacy = { activeRemote: fallback, acquireBorrowRemote: fallback, releaseBorrowRemote: fallback };
  expect(getDshRemoteClientStatus({ get: () => legacy }).available).toBe(false);
  const run = mock(async () => {});
  for (const withToolRemote of [undefined, async () => { throw new Error("denied"); }]) {
    await expect(withTargetRemote({ ...legacy, withToolRemote }, "B", new AbortController().signal, run))
      .rejects.toThrow(withToolRemote ? "denied" : "compatible");
  }
  expect(fallback).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

for (const reason of ["disable", "session", "disconnect"]) {
  it(`closes the handle and releases the scoped lease on ${reason}`, async () => {
    const session = new AbortController();
    const reading = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const ops: string[] = [];
    const client: DshHarnessRemoteClientServiceLike = {
      async withToolRemote(deviceId, _signal, query) {
        try {
          return await query({
            target: { deviceId },
            client: {
              async rpc<T>(_method: string, payload: unknown, signal?: AbortSignal): Promise<T> {
                const { op } = payload as { op: string };
                ops.push(op);
                if (op === "ws.read") {
                  reading.resolve();
                  return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
                }
                return {} as T;
              },
            },
          }, session.signal);
        } finally {
          released.resolve();
        }
      },
    };
    const manager = new DshRemoteP2pBridgeManager({ get: () => client });
    const address = await manager.ensureBridge(card);
    const socket = connect(Number(address.split(":")[1]), "127.0.0.1");
    try {
      await reading.promise;
      if (reason === "disable") await manager.syncCards([]);
      else if (reason === "disconnect") socket.destroy();
      else session.abort();
      await released.promise;
      expect(ops).toEqual(["ws.open", "ws.read", "close"]);
    } finally {
      socket.destroy();
      await manager.dispose();
    }
  });
}
