import { type DshPluginContext } from "../src/shared/types.ts";
import { SSH_ENDPOINT, type PluginStream, type StreamHandler } from "../src/host/plugin-stream.ts";

// A rendezvous per direction: a write only completes when the peer reads it.
function pair(signal: AbortSignal): [PluginStream, PluginStream] {
  const controller = new AbortController();
  const close = () => controller.abort();
  signal.addEventListener("abort", close, { once: true });
  const channel = () => {
    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    const reader = pipe.readable.getReader();
    const writer = pipe.writable.getWriter();
    controller.signal.addEventListener("abort", () => void reader.cancel(), { once: true });
    return {
      read: async () => (await reader.read()).value ?? null,
      write: (data: Uint8Array) => writer.write(data.slice()),
    };
  };
  const up = channel();
  const down = channel();
  return [
    { signal: controller.signal, close, read: down.read, write: up.write },
    { signal: controller.signal, close, read: up.read, write: down.write },
  ];
}

export function mockRemote(deviceId: string) {
  let handler: StreamHandler | undefined;
  const active = new Set<PluginStream>();
  const requests: string[] = [];
  const revoke = () => { for (const stream of active) stream.close(); };
  const host = {
    hostStatus: () => ({ deviceId }),
    registerPluginStream(_ctx: DshPluginContext, endpoint: string, fn: StreamHandler) {
      if (endpoint !== SSH_ENDPOINT || handler) throw new Error("Wrong or duplicate endpoint");
      handler = fn;
      return () => { handler = undefined; revoke(); };
    },
  };
  const client = {
    async devices() {
      return [{ deviceId, name: "Lab GPU Host", online: true, platform: "linux" }];
    },
    async openPluginStream(_ctx: DshPluginContext, target: string, pkg: string, endpoint: string, signal: AbortSignal) {
      requests.push(target);
      signal.throwIfAborted();
      if (!handler || target !== deviceId || pkg !== "dsh-agent-share" || endpoint !== "dsh-agent-share/sshDevice") {
        throw new Error("Stream denied");
      }
      const [local, remote] = pair(signal);
      active.add(local);
      local.signal.addEventListener("abort", () => active.delete(local));
      void handler(remote, "peer").then(remote.close, remote.close);
      return local;
    },
  };
  return { client, host, requests, active, revoke };
}
