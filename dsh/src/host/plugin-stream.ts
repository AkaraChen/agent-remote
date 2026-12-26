import type { ConnectedClient, MemberDevices } from "./member-devices.ts";
import * as net from "node:net";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  PLUGIN_ID, readCtxService, type DshPluginContext, type DshRemoteClientStatus,
  type DshRemoteDeviceInfo, type DshRemoteHostStatus, type RemoteServerCard, type SharedMemberInfo,
} from "../shared/types.ts";

export const SSH_ENDPOINT = "dsh-agent-share/sshDevice";
export const STREAM_UPGRADE = "Install or upgrade ds-harness-remote on both devices for PluginStream and authorize stream dsh-agent-share/sshDevice on the Host.";

// Structural subset of Remote's optional public API. No runtime dependency.
export interface PluginStream {
  readonly signal: AbortSignal;
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  close(): void;
}

export type StreamHandler = (stream: PluginStream, peerDeviceId: string) => Promise<void>;
interface RemoteHost {
  createAgentShareInvite?(): Promise<{ code: string; expiresAt: number }>;
  registerPluginStream?(ctx: DshPluginContext, endpoint: string, handler: StreamHandler): () => void;
  hostStatus?(): { deviceId?: string; connectedClients?: ConnectedClient[] };
}

interface RemoteClient {
  acceptAgentShareInvite?(code: string): Promise<{ hostDeviceId: string; hostName: string }>;
  devices?(): Promise<DshRemoteDeviceInfoWithId[]>;
  openPluginStream?(ctx: DshPluginContext, deviceId: string, packageName: string,
    endpoint: string, signal: AbortSignal): Promise<PluginStream>;
}
type DshRemoteDeviceInfoWithId = Omit<DshRemoteDeviceInfo, "id"> & { deviceId: string };

function clientFor(ctx: DshPluginContext) {
  return readCtxService<RemoteClient>(ctx, "dsHarnessRemoteClient");
}

export function getDshRemoteClientStatus(ctx: DshPluginContext): DshRemoteClientStatus {
  const client = clientFor(ctx);
  return {
    available: typeof client?.openPluginStream === "function",
    installed: !!client,
    ...(typeof client?.acceptAgentShareInvite === "function" ? { canAcceptInvite: true } : {}),
  };
}

export async function createAgentShareInvite(ctx: DshPluginContext) {
  const host = readCtxService<RemoteHost>(ctx, "dsHarnessRemote");
  if (!host?.createAgentShareInvite) throw new Error(STREAM_UPGRADE);
  const { code, expiresAt } = await host.createAgentShareInvite();
  return { code, expiresAt };
}

export async function acceptAgentShareInvite(ctx: DshPluginContext, code: string) {
  const client = clientFor(ctx);
  if (!client?.acceptAgentShareInvite) throw new Error(STREAM_UPGRADE);
  const { hostDeviceId, hostName } = await client.acceptAgentShareInvite(code.trim());
  return { hostDeviceId, hostName };
}

export async function listDshRemoteDevices(ctx: DshPluginContext): Promise<DshRemoteDeviceInfo[]> {
  const client = clientFor(ctx);
  if (!client?.openPluginStream || !client.devices) return [];
  return (await client.devices()).flatMap(({ deviceId, name, online, platform, authorization }) =>
    deviceId && deviceId.trim() === deviceId
      ? [{ id: deviceId, name: name || deviceId, online, ...(authorization === "agent-share" ? { authorization } : {}), ...(platform ? { platform } : {}) }]
      : []);
}

// Independent pumps are essential: Remote acknowledges writes only as the peer reads.
async function pipeSsh(socket: net.Socket, stream: PluginStream): Promise<void> {
  const stop = () => {
    socket.destroy();
    stream.close();
  };
  socket.once("error", stop);
  socket.once("close", stop);
  stream.signal.addEventListener("abort", stop, { once: true });
  try {
    stream.signal.throwIfAborted();
    if (socket.destroyed) return;
    socket.setNoDelay(true);
    const upload = async () => {
      for await (const bytes of socket) await stream.write(bytes);
    };
    const download = async () => {
      for (;;) {
        const bytes = await stream.read();
        if (bytes === null) return;
        await new Promise<void>((resolve, reject) => {
          socket.write(bytes, err => err ? reject(err) : resolve());
        });
      }
    };
    await Promise.race([upload(), download()]);
  } finally {
    stream.signal.removeEventListener("abort", stop);
    stop();
  }
}

export class AgentShareStreamHost {
  private host?: RemoteHost;
  private unregister?: () => void;
  private streams = new Set<PluginStream>();
  private disposed = false;

  constructor(
    private ctx: DshPluginContext,
    private gateway: () => { port: number; key: string } | null,
    private devices?: MemberDevices,
  ) {
    // Keep the plugin's own context for Cordis owner verification, including late injection.
    ctx.inject?.(["dsHarnessRemote"], () => {
      this.refresh();
      return () => this.detach();
    });
    this.refresh();
  }

  private refresh() {
    const host = readCtxService<RemoteHost>(this.ctx, "dsHarnessRemote");
    if (this.disposed || (host === this.host && this.unregister)) return;
    this.detach();
    this.host = host;
    if (!host?.registerPluginStream) return;
    try {
      this.unregister = host.registerPluginStream(this.ctx, SSH_ENDPOINT, async (stream, peer) => {
        const bound = this.gateway();
        if (!peer || !bound || this.disposed || this.host !== host || stream.signal.aborted) {
          stream.close();
          return;
        }
        this.streams.add(stream);
        try {
          const digest = createHash("sha256").update(peer).digest();
          if (this.devices) {
            try {
              const client = host.hostStatus?.().connectedClients?.find(c => c.deviceId === peer);
              if (client) this.devices.remember("dsh-" + digest.toString("hex"), client);
            } catch {
              // Optional Remote status must not interrupt the SSH stream.
            }
          }
          const socket = net.connect(bound.port, "127.0.0.1");
          socket.write(Buffer.concat([
            Buffer.from(bound.key, "hex"),
            digest,
          ]));
          await pipeSsh(socket, stream);
        } finally {
          this.streams.delete(stream);
          stream.close();
        }
      });
    } catch {
      this.ctx.logger?.warn?.("Could not register Agent Share SSH stream with Remote");
    }
  }

  status(members: SharedMemberInfo[] = []): DshRemoteHostStatus {
    this.refresh();
    const status = this.unregister && this.host?.hostStatus?.();
    const deviceId = status?.deviceId;
    if (this.devices && status?.connectedClients?.length && members.length) {
      const known = new Set(members.filter(m => m.isDevice).map(m => m.id));
      for (const client of status.connectedClients) {
        if (!client.deviceId) continue;
        const id = "dsh-" + createHash("sha256").update(client.deviceId).digest("hex");
        if (known.has(id)) this.devices.remember(id, client);
      }
    }
    return {
      installed: !!this.host,
      registered: !!this.unregister,
      ...(typeof this.host?.createAgentShareInvite === "function" ? { canInvite: true } : {}),
      ...(deviceId ? { deviceId } : {}),
    };
  }

  disconnect() {
    for (const stream of this.streams) stream.close();
    this.streams.clear();
  }

  private detach() {
    this.disconnect();
    this.unregister?.();
    this.unregister = undefined;
    this.host = undefined;
  }

  dispose() {
    this.disposed = true;
    this.detach();
  }
}

interface ActiveBridgeEntry {
  key: Buffer;
  deviceId: string;
  address: string;
  server: net.Server;
  connections: Set<Promise<void>>;
  activeSockets: Set<net.Socket>;
  activeAbortControllers: Set<AbortController>;
}

export class DshRemoteP2pBridgeManager {
  private readonly ctx: DshPluginContext;
  private readonly bridges = new Map<string, ActiveBridgeEntry>();

  constructor(ctx: DshPluginContext) {
    this.ctx = ctx;
  }

  getBridgeKey(cardId: string): string | undefined {
    return this.bridges.get(cardId)?.key.toString("hex");
  }

  getBridgeAddress(cardId: string): string | undefined {
    return this.bridges.get(cardId)?.address;
  }

  // Serialize listener changes so a pending listen cannot outlive disable/dispose.
  private pending: Promise<void> = Promise.resolve();
  private disposed = false;

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  ensureBridge(card: RemoteServerCard): Promise<string> {
    return this.enqueue(() => this.open(card));
  }

  private async open(card: RemoteServerCard): Promise<string> {
    if (this.disposed) throw new Error("P2P bridge disposed");
    if (card.dshRemoteWebPort !== undefined) throw new Error("Migrate the legacy Remote card first");
    const deviceId = card.dshRemoteDeviceId;
    if (!deviceId || deviceId.trim() !== deviceId) {
      throw new Error(
        `Remote server "${card.name}" is configured for dsh-remote-p2p without a device ID`,
      );
    }
    const existing = this.bridges.get(card.id);
    if (existing?.deviceId === deviceId) {
      return existing.address;
    }

    if (existing) {
      await this.close(card.id);
    }

    const server = net.createServer();
    server.maxConnections = 128;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Failed to determine local P2P bridge port");
    }

    const address = `127.0.0.1:${addr.port}`;
    const entry: ActiveBridgeEntry = {
      key: randomBytes(32),
      deviceId,
      address,
      server,
      connections: new Set(),
      activeSockets: new Set(),
      activeAbortControllers: new Set(),
    };

    server.on("connection", (socket: net.Socket) => {
      socket.setNoDelay(true);
      entry.activeSockets.add(socket);
      const connection = this.handleLocalConnection(entry, socket);
      entry.connections.add(connection);
      void connection.finally(() => entry.connections.delete(connection));
    });

    this.bridges.set(card.id, entry);
    return address;
  }

  private async handleLocalConnection(
    entry: ActiveBridgeEntry,
    socket: net.Socket,
  ): Promise<void> {
    const abortController = new AbortController();
    entry.activeAbortControllers.add(abortController);

    const abort = () => abortController.abort();
    const timeout = setTimeout(abort, 65_000);
    socket.setTimeout(5000, abort);
    timeout.unref();
    socket.once("error", abort);
    socket.once("close", abort);
    socket.once("end", abort);
    try {
      // The ephemeral port alone must not grant local processes access to a paired Host.
      await new Promise<void>((resolve, reject) => {
        const fail = () => {
          socket.off("readable", read);
          reject(new Error("Bridge closed"));
        };
        const read = () => {
          const proof: Buffer | null = socket.read(32);
          if (!proof) return;
          socket.off("readable", read);
          abortController.signal.removeEventListener("abort", fail);
          if (proof.length !== 32 || !timingSafeEqual(entry.key, proof)) return fail();
          resolve();
        };
        abortController.signal.addEventListener("abort", fail, { once: true });
        socket.on("readable", read);
      });
      socket.setTimeout(0);
      const client = clientFor(this.ctx);
      if (!client?.openPluginStream) throw new Error(STREAM_UPGRADE);
      const stream = await client.openPluginStream(
        this.ctx, entry.deviceId, PLUGIN_ID, SSH_ENDPOINT, abortController.signal,
      );
      clearTimeout(timeout);
      if (abortController.signal.aborted) stream.close();
      else await pipeSsh(socket, stream);
    } catch {
      // A denied, revoked or unsupported stream ends this SSH connection.
    } finally {
      clearTimeout(timeout);
      abort();
      socket.destroy();
      entry.activeSockets.delete(socket);
      entry.activeAbortControllers.delete(abortController);
    }
  }

  syncCards(cards: readonly RemoteServerCard[]): Promise<void> {
    return this.enqueue(() => this.reconcile(cards));
  }

  private async reconcile(cards: readonly RemoteServerCard[]): Promise<void> {
    const desiredIds = new Set<string>();
    for (const card of cards) {
      if (card.enabled && card.transport === "dsh-remote-p2p" &&
          card.dshRemoteWebPort === undefined && card.dshRemoteDeviceId?.trim() &&
          card.dshRemoteDeviceId === card.dshRemoteDeviceId.trim() &&
          getDshRemoteClientStatus(this.ctx).available) {
        desiredIds.add(card.id);
        await this.open(card);
      }
    }

    for (const existingId of Array.from(this.bridges.keys())) {
      if (!desiredIds.has(existingId)) {
        await this.close(existingId);
      }
    }
  }

  closeBridge(cardId: string): Promise<void> {
    return this.enqueue(() => this.close(cardId));
  }

  private async close(cardId: string): Promise<void> {
    const entry = this.bridges.get(cardId);
    if (!entry) return;
    this.bridges.delete(cardId);

    for (const ac of Array.from(entry.activeAbortControllers)) {
      ac.abort();
    }
    entry.activeAbortControllers.clear();

    for (const sock of Array.from(entry.activeSockets)) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
    entry.activeSockets.clear();

    await new Promise<void>((resolve) => {
      entry.server.close(() => resolve());
    });
    await Promise.allSettled(entry.connections);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.enqueue(() => Promise.all([...this.bridges.keys()].map(id => this.close(id))));
  }
}
