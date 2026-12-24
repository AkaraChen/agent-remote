import * as net from "node:net";
import {
  DEFAULT_DSH_REMOTE_WEB_PORT,
  DSH_REMOTE_PACKAGE,
  readCtxService,
  type CordisEntryLike,
  type DshConfigEditorService,
  type DshPluginContext,
  type DshRemoteClientStatus,
  type DshRemoteDeviceInfo,
  type DshRemoteHostStatus,
  type DshSettingsService,
  type RemoteServerCard,
} from "../shared/types.ts";

export const P2P_WS_SSH_PATH = "/api/ws-ssh";
export const P2P_WS_CHUNK_BYTES = 64 * 1024;
const LOOPBACK_PORT_MIN = 1024;
const LOOPBACK_PORT_MAX = 65535;
const DEFAULT_DISCOVER_TIMEOUT_MS = 2_500;

export interface DshRemoteLoopbackClientLike {
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface DshRemoteHandleLike {
  deviceId?: string;
  id?: string;
  loopback?: DshRemoteLoopbackClientLike;
  call?: DshRemoteLoopbackClientLike["call"];
}

export interface DshRemoteBorrowLeaseLike {
  remote?: DshRemoteHandleLike;
  release?: () => Promise<void> | void;
}

export interface DshHarnessRemoteClientServiceLike {
  devices?(signal?: AbortSignal): Promise<Array<Record<string, unknown>>>;
  activeRemote?(): DshRemoteHandleLike | null | undefined;
  acquireBorrowRemote?(
    deviceId: string,
    options?: { signal?: AbortSignal },
  ): Promise<DshRemoteHandleLike | DshRemoteBorrowLeaseLike>;
  releaseBorrowRemote?(
    deviceIdOrHandle: string | DshRemoteHandleLike | DshRemoteBorrowLeaseLike,
  ): Promise<void> | void;
  withToolRemote?<T>(
    deviceId: string,
    fn: (remote: DshRemoteHandleLike) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  discoverToolWebServices?(
    deviceId: string,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

function isDshRemoteEntry(entry: CordisEntryLike): boolean {
  if (entry.options?.disabled) return false;
  const candidates = [entry.options?.name, entry.options?.id, entry.id].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  return candidates.some(
    (name) =>
      name === DSH_REMOTE_PACKAGE ||
      name.endsWith(`/${DSH_REMOTE_PACKAGE}`) ||
      name === "dsHarnessRemote",
  );
}

export function findDshRemoteConfigEntry(
  ctx: DshPluginContext,
): CordisEntryLike | undefined {
  const configEditor = readCtxService<DshConfigEditorService>(ctx, "configEditor");
  const fromConfigEditor = configEditor?.entries?.();
  if (fromConfigEditor) {
    for (const entry of fromConfigEditor) {
      if (isDshRemoteEntry(entry)) return entry;
    }
  }

  const loader = readCtxService<NonNullable<DshPluginContext["loader"]>>(ctx, "loader");
  const root = readCtxService<NonNullable<DshPluginContext["root"]>>(ctx, "root");
  const loaderEntries = loader?.entries?.() ?? root?.loader?.entries?.();
  if (loaderEntries) {
    for (const entry of loaderEntries) {
      if (isDshRemoteEntry(entry)) return entry;
    }
  }

  return undefined;
}

function readLoopbackPortsFromEntry(entry: CordisEntryLike | undefined): number[] {
  const cfg = entry?.options?.config;
  if (!cfg || typeof cfg !== "object") return [];
  const loopback = (cfg as Record<string, unknown>).loopback;
  if (!loopback || typeof loopback !== "object") return [];
  const ports = (loopback as Record<string, unknown>).ports;
  if (!Array.isArray(ports)) return [];
  return ports.filter(
    (p): p is number =>
      typeof p === "number" &&
      Number.isInteger(p) &&
      p >= LOOPBACK_PORT_MIN &&
      p <= LOOPBACK_PORT_MAX,
  );
}

export function getDshRemoteHostStatus(
  ctx: DshPluginContext,
  localWebPort: number,
): DshRemoteHostStatus {
  const entry = findDshRemoteConfigEntry(ctx);
  const hostSvc = readCtxService(ctx, "dsHarnessRemote");
  const installed = Boolean(entry) || hostSvc !== undefined;
  const ports = readLoopbackPortsFromEntry(entry);
  return {
    installed,
    loopbackPortAllowed: ports.includes(localWebPort),
  };
}

/**
 * Idempotently adds `localWebPort` (1024..65535) to `ds-harness-remote`'s
 * `loopback.ports` config via `ctx.configEditor.edit(...)` and triggers
 * `ctx.settings?.describe?.()`.
 */
export async function allowLocalPortInDshRemoteConfig(
  ctx: DshPluginContext,
  localWebPort: number,
): Promise<boolean> {
  if (
    !Number.isInteger(localWebPort) ||
    localWebPort < LOOPBACK_PORT_MIN ||
    localWebPort > LOOPBACK_PORT_MAX
  ) {
    throw new Error(
      `Loopback port must be an integer between ${LOOPBACK_PORT_MIN} and ${LOOPBACK_PORT_MAX} (got ${localWebPort})`,
    );
  }

  const configEditor = readCtxService<DshConfigEditorService>(ctx, "configEditor");
  const entry = findDshRemoteConfigEntry(ctx);
  if (!configEditor || !entry) {
    throw new Error(
      "ds-harness-remote plugin config entry was not found; install ds-harness-remote first.",
    );
  }

  await configEditor.edit<Record<string, unknown>>(entry, (current) => {
    const base = current && typeof current === "object" ? { ...current } : {};
    const existingLoopback =
      base.loopback && typeof base.loopback === "object"
        ? { ...(base.loopback as Record<string, unknown>) }
        : {};
    const existingPorts = Array.isArray(existingLoopback.ports)
      ? existingLoopback.ports.filter(
          (p): p is number =>
            typeof p === "number" &&
            Number.isInteger(p) &&
            p >= LOOPBACK_PORT_MIN &&
            p <= LOOPBACK_PORT_MAX,
        )
      : [];

    const nextPorts = existingPorts.includes(localWebPort)
      ? existingPorts
      : [...existingPorts, localWebPort];

    return {
      ...base,
      loopback: {
        ...existingLoopback,
        ports: nextPorts,
      },
    };
  });

  const settingsSvc = readCtxService<DshSettingsService>(ctx, "settings");
  try {
    settingsSvc?.describe?.();
  } catch {
    // Best effort live settings broadcast
  }

  return true;
}

export function getDshRemoteClientService(
  ctx: DshPluginContext,
): DshHarnessRemoteClientServiceLike | undefined {
  return readCtxService<DshHarnessRemoteClientServiceLike>(
    ctx,
    "dsHarnessRemoteClient",
  );
}

export function getDshRemoteClientStatus(
  ctx: DshPluginContext,
): DshRemoteClientStatus {
  return {
    available: getDshRemoteClientService(ctx) !== undefined,
  };
}

function extractPortsFromDiscovery(raw: unknown): number[] {
  const ports = new Set<number>();
  const addPort = (value: unknown) => {
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= LOOPBACK_PORT_MIN &&
      value <= LOOPBACK_PORT_MAX
    ) {
      ports.add(value);
    }
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "number") {
        addPort(item);
      } else if (item && typeof item === "object") {
        addPort((item as Record<string, unknown>).port);
      }
    }
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.ports)) {
      for (const p of obj.ports) addPort(p);
    }
    if (Array.isArray(obj.allowedPorts)) {
      for (const p of obj.allowedPorts) addPort(p);
    }
    if (Array.isArray(obj.services)) {
      for (const svc of obj.services) {
        if (svc && typeof svc === "object") {
          addPort((svc as Record<string, unknown>).port);
        }
      }
    }
  }

  return [...ports].sort((a, b) => a - b);
}

export async function listDshRemoteDevices(
  ctx: DshPluginContext,
  options: { discoverTimeoutMs?: number } = {},
): Promise<DshRemoteDeviceInfo[]> {
  const client = getDshRemoteClientService(ctx);
  if (!client || typeof client.devices !== "function") {
    return [];
  }

  const discoverTimeoutMs = options.discoverTimeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS;
  const rawDevices = await client.devices();
  if (!Array.isArray(rawDevices)) {
    return [];
  }

  const normalized = rawDevices
    .map((item): DshRemoteDeviceInfo | null => {
      if (!item || typeof item !== "object") return null;
      const id =
        typeof item.id === "string"
          ? item.id
          : typeof item.deviceId === "string"
            ? item.deviceId
            : "";
      if (!id) return null;
      const name =
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : typeof item.hostname === "string" && item.hostname.trim()
            ? item.hostname.trim()
            : id;
      const online =
        typeof item.online === "boolean"
          ? item.online
          : item.status === "online" || item.connected === true;
      const platform =
        typeof item.platform === "string"
          ? item.platform
          : typeof item.os === "string"
            ? item.os
            : undefined;
      const initialPorts = extractPortsFromDiscovery(item);

      return {
        id,
        name,
        online,
        ...(platform ? { platform } : {}),
        ...(initialPorts.length > 0 ? { allowedPorts: initialPorts } : {}),
      };
    })
    .filter((d): d is DshRemoteDeviceInfo => d !== null);

  if (typeof client.discoverToolWebServices !== "function") {
    return normalized;
  }

  await Promise.all(
    normalized.map(async (device) => {
      if (!device.online) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), discoverTimeoutMs);
      timer.unref?.();
      try {
        const discovered = await Promise.race([
          client.discoverToolWebServices!(device.id, {
            signal: controller.signal,
          }),
          new Promise<undefined>((_, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(new Error("discoverToolWebServices timed out")),
              { once: true },
            );
          }),
        ]);
        const discoveredPorts = extractPortsFromDiscovery(discovered);
        if (discoveredPorts.length > 0) {
          const merged = new Set([...(device.allowedPorts ?? []), ...discoveredPorts]);
          device.allowedPorts = [...merged].sort((a, b) => a - b);
        }
      } catch {
        // Optional discovery failure is non-fatal
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  return normalized;
}

function resolveLoopbackCaller(
  remote: DshRemoteHandleLike,
): DshRemoteLoopbackClientLike["call"] {
  if (remote.loopback && typeof remote.loopback.call === "function") {
    return remote.loopback.call.bind(remote.loopback);
  }
  if (typeof remote.call === "function") {
    return remote.call.bind(remote);
  }
  throw new Error("ds-harness-remote handle does not expose loopback.call");
}

function extractOpenHandleId(result: unknown): string {
  if (typeof result === "string" && result.length > 0) {
    return result;
  }
  if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>;
    for (const key of ["id", "handleId", "wsId", "streamId"]) {
      if (typeof obj[key] === "string" && obj[key].length > 0) {
        return obj[key] as string;
      }
    }
  }
  throw new Error("loopback.call('ws.open') did not return a WebSocket handle ID");
}

function decodeLoopbackReadResult(
  result: unknown,
): { chunks: Buffer[]; closed: boolean } {
  if (result === null || result === undefined) {
    return { chunks: [], closed: true };
  }
  if (Buffer.isBuffer(result)) {
    return { chunks: result.byteLength > 0 ? [result] : [], closed: false };
  }
  if (result instanceof Uint8Array) {
    const buf = Buffer.from(result.buffer, result.byteOffset, result.byteLength);
    return { chunks: buf.byteLength > 0 ? [buf] : [], closed: false };
  }
  if (result instanceof ArrayBuffer) {
    const buf = Buffer.from(result);
    return { chunks: buf.byteLength > 0 ? [buf] : [], closed: false };
  }
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    const closed = Boolean(obj.eof || obj.closed || obj.done);
    const chunks: Buffer[] = [];
    const pushData = (val: unknown) => {
      if (Buffer.isBuffer(val)) {
        if (val.byteLength > 0) chunks.push(val);
      } else if (val instanceof Uint8Array) {
        if (val.byteLength > 0) {
          chunks.push(Buffer.from(val.buffer, val.byteOffset, val.byteLength));
        }
      } else if (val instanceof ArrayBuffer) {
        if (val.byteLength > 0) chunks.push(Buffer.from(val));
      } else if (typeof val === "string" && val.length > 0) {
        chunks.push(Buffer.from(val, obj.encoding === "base64" ? "base64" : "utf8"));
      }
    };

    if (obj.data !== undefined) {
      pushData(obj.data);
    }
    if (Array.isArray(obj.chunks)) {
      for (const c of obj.chunks) pushData(c);
    }
    if (Array.isArray(obj.frames)) {
      for (const f of obj.frames) {
        if (f && typeof f === "object" && "data" in f) {
          pushData((f as Record<string, unknown>).data);
        } else {
          pushData(f);
        }
      }
    }
    return { chunks, closed };
  }
  return { chunks: [], closed: false };
}

function writeSocketWithBackpressure(
  socket: net.Socket,
  chunk: Buffer,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Error("Local P2P bridge TCP socket destroyed"));
      return;
    }
    const ok = socket.write(chunk, (err) => {
      if (err) reject(err);
    });
    if (ok) {
      resolve();
      return;
    }
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Local P2P bridge TCP socket closed during drain"));
    };
    const cleanup = () => {
      socket.off("drain", onDrain);
      socket.off("close", onClose);
      socket.off("error", onClose);
    };
    socket.once("drain", onDrain);
    socket.once("close", onClose);
    socket.once("error", onClose);
  });
}

interface ActiveBridgeEntry {
  cardId: string;
  deviceId: string;
  webPort: number;
  port: number;
  address: string;
  server: net.Server;
  activeSockets: Set<net.Socket>;
  activeAbortControllers: Set<AbortController>;
}

/**
 * Manages lightweight loopback-only (`127.0.0.1:0`) raw TCP bridge listeners
 * via Node built-in `node:net.createServer()` for each enabled
 * `transport === "dsh-remote-p2p"` RemoteServerCard.
 *
 * When `agent-remote connect` or `agent-remote remote-agents` connects to
 * `127.0.0.1:<localBridgePort>`, the bridge lazily acquires a background
 * borrow lease via `dsHarnessRemoteClient` (reusing `activeRemote()` if it
 * already targets the same device, otherwise `acquireBorrowRemote` /
 * `releaseBorrowRemote` with fallback to `withToolRemote` / `activeRemote`) and
 * proxies raw SSH bytes over `loopback.call("ws.open" | "ws.send" | "ws.read" | "ws.close")`
 * strictly chunked to <= 64 KiB — avoiding redundant local WS framing and
 * requiring zero external `ws` dependencies.
 */
export class DshRemoteP2pBridgeManager {
  private readonly ctx: DshPluginContext;
  private readonly bridges = new Map<string, ActiveBridgeEntry>();

  constructor(ctx: DshPluginContext) {
    this.ctx = ctx;
  }

  getBridgeAddress(cardId: string): string | undefined {
    return this.bridges.get(cardId)?.address;
  }

  async ensureBridge(card: RemoteServerCard): Promise<string> {
    const deviceId = card.dshRemoteDeviceId?.trim();
    if (!deviceId) {
      throw new Error(
        `Remote server "${card.name}" is configured for dsh-remote-p2p without a device ID`,
      );
    }
    const webPort = card.dshRemoteWebPort ?? DEFAULT_DSH_REMOTE_WEB_PORT;

    const existing = this.bridges.get(card.id);
    if (
      existing &&
      existing.deviceId === deviceId &&
      existing.webPort === webPort
    ) {
      return existing.address;
    }

    if (existing) {
      await this.closeBridge(card.id);
    }

    const server = net.createServer();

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
      cardId: card.id,
      deviceId,
      webPort,
      port: addr.port,
      address,
      server,
      activeSockets: new Set(),
      activeAbortControllers: new Set(),
    };

    server.on("connection", (socket: net.Socket) => {
      socket.setNoDelay(true);
      entry.activeSockets.add(socket);
      void this.handleLocalConnection(entry, socket);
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

    // Pause socket until `ws.open` completes so zero SSH handshake bytes are lost.
    socket.pause();
    let localClosed = false;

    const onLocalClose = () => {
      localClosed = true;
      abortController.abort();
    };

    socket.once("close", onLocalClose);
    socket.once("error", onLocalClose);

    const runWithRemote = async (remote: DshRemoteHandleLike): Promise<void> => {
      if (localClosed || abortController.signal.aborted) return;
      const callLoopback = resolveLoopbackCaller(remote);
      const openResult = await callLoopback(
        "ws.open",
        {
          port: entry.webPort,
          path: P2P_WS_SSH_PATH,
        },
        { signal: abortController.signal },
      );
      const handleId = extractOpenHandleId(openResult);

      let sendChain: Promise<void> = Promise.resolve();
      let pendingSends = 0;
      let remoteClosed = false;

      const onData = (chunk: Buffer) => {
        if (remoteClosed || localClosed || abortController.signal.aborted) return;
        pendingSends += 1;
        if (pendingSends >= 4) {
          socket.pause();
        }
        sendChain = sendChain
          .then(async () => {
            if (remoteClosed || localClosed || abortController.signal.aborted) return;
            for (let offset = 0; offset < chunk.byteLength; offset += P2P_WS_CHUNK_BYTES) {
              if (remoteClosed || localClosed || abortController.signal.aborted) return;
              const slice = chunk.subarray(
                offset,
                Math.min(offset + P2P_WS_CHUNK_BYTES, chunk.byteLength),
              );
              await callLoopback(
                "ws.send",
                {
                  id: handleId,
                  data: new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength),
                  binary: true,
                },
                { signal: abortController.signal },
              );
            }
          })
          .catch(() => {
            remoteClosed = true;
            abortController.abort();
            if (!socket.destroyed) {
              socket.destroy();
            }
          })
          .finally(() => {
            pendingSends = Math.max(0, pendingSends - 1);
            if (pendingSends < 2 && !socket.destroyed && !remoteClosed && !localClosed) {
              socket.resume();
            }
          });
      };

      const onEnd = () => {
        localClosed = true;
        abortController.abort();
      };

      socket.on("data", onData);
      socket.once("end", onEnd);
      socket.resume();

      try {
        while (!localClosed && !remoteClosed && !abortController.signal.aborted) {
          const readRes = await callLoopback(
            "ws.read",
            {
              id: handleId,
              maxBytes: P2P_WS_CHUNK_BYTES,
            },
            { signal: abortController.signal },
          );
          const { chunks, closed } = decodeLoopbackReadResult(readRes);
          for (const chunk of chunks) {
            if (socket.destroyed) {
              localClosed = true;
              break;
            }
            await writeSocketWithBackpressure(socket, chunk);
          }
          if (closed) {
            remoteClosed = true;
            break;
          }
        }
      } catch {
        // Closed or aborted
      } finally {
        remoteClosed = true;
        socket.off("data", onData);
        socket.off("end", onEnd);
        await sendChain.catch(() => {});
        await callLoopback("ws.close", { id: handleId }).catch(() => {});
      }
    };

    try {
      const client = getDshRemoteClientService(this.ctx);
      if (!client) {
        throw new Error("dsHarnessRemoteClient service is not available");
      }

      const active = client.activeRemote?.();
      const activeId = active?.deviceId ?? active?.id;
      if (active && (!activeId || activeId === entry.deviceId)) {
        await runWithRemote(active);
      } else if (typeof client.acquireBorrowRemote === "function") {
        const acquired = await client.acquireBorrowRemote(entry.deviceId, {
          signal: abortController.signal,
        });
        const leaseObj =
          acquired && typeof acquired === "object" && "remote" in acquired
            ? (acquired as DshRemoteBorrowLeaseLike)
            : null;
        const remote = leaseObj?.remote ?? (acquired as DshRemoteHandleLike);
        try {
          await runWithRemote(remote);
        } finally {
          if (typeof leaseObj?.release === "function") {
            await Promise.resolve(leaseObj.release()).catch(() => {});
          } else if (typeof client.releaseBorrowRemote === "function") {
            await Promise.resolve(
              client.releaseBorrowRemote(entry.deviceId),
            ).catch(() => {});
          }
        }
      } else if (typeof client.withToolRemote === "function") {
        await client.withToolRemote(entry.deviceId, runWithRemote, {
          signal: abortController.signal,
        });
      } else if (active) {
        await runWithRemote(active);
      } else {
        throw new Error(
          `No active or borrowable ds-harness-remote connection for device "${entry.deviceId}"`,
        );
      }
    } catch {
      if (!socket.destroyed) {
        socket.destroy();
      }
    } finally {
      socket.off("close", onLocalClose);
      socket.off("error", onLocalClose);
      entry.activeSockets.delete(socket);
      entry.activeAbortControllers.delete(abortController);
      if (!socket.destroyed) {
        socket.end();
        socket.destroy();
      }
    }
  }

  async syncCards(cards: readonly RemoteServerCard[]): Promise<void> {
    const desiredIds = new Set<string>();
    for (const card of cards) {
      if (card.enabled && card.transport === "dsh-remote-p2p" && card.dshRemoteDeviceId) {
        desiredIds.add(card.id);
        await this.ensureBridge(card);
      }
    }

    for (const existingId of Array.from(this.bridges.keys())) {
      if (!desiredIds.has(existingId)) {
        await this.closeBridge(existingId);
      }
    }
  }

  async closeBridge(cardId: string): Promise<void> {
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
  }

  async dispose(): Promise<void> {
    const ids = Array.from(this.bridges.keys());
    await Promise.all(ids.map((id) => this.closeBridge(id)));
  }
}
