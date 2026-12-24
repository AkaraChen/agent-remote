import { randomUUID } from "node:crypto";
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

export interface LoopbackDescribeResponse {
  ports: number[];
}

export interface LoopbackWsOpenResponse {
  protocol: string;
}

export interface LoopbackWsMessage {
  data: string;
  binary: boolean;
}

export interface LoopbackWsReadResponse {
  messages: LoopbackWsMessage[];
  closed: boolean;
}

export interface DshRemoteRpcClientLike {
  rpc<T = unknown>(
    method: string,
    payload?: unknown,
    signal?: AbortSignal,
  ): Promise<T>;
}

export interface DshRemoteHandleLike {
  target?: {
    deviceId?: string;
    name?: string;
  };
  client: DshRemoteRpcClientLike;
}

export interface DshHarnessRemoteHostServiceLike {
  setLoopbackPorts?(ports: readonly number[]): void;
  getLoopbackPorts?(): readonly number[];
  loopbackPorts?: readonly number[];
}

export interface DshHarnessRemoteClientServiceLike {
  devices?(signal?: AbortSignal): Promise<Array<Record<string, unknown>>>;
  activeRemote?(): DshRemoteHandleLike | undefined;
  acquireBorrowRemote?(
    hostId: string,
    signal: AbortSignal,
  ): Promise<DshRemoteHandleLike>;
  releaseBorrowRemote?(remote: DshRemoteHandleLike): void;
  withToolRemote?<T>(
    targetDeviceId: string,
    signal: AbortSignal,
    query: (
      remote: DshRemoteHandleLike,
      activeSignal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T>;
  discoverToolWebServices?(
    targetDeviceId: string,
    signal: AbortSignal,
  ): Promise<{ ports: number[] }>;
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

function filterValidLoopbackPorts(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (p): p is number =>
      typeof p === "number" &&
      Number.isInteger(p) &&
      p >= LOOPBACK_PORT_MIN &&
      p <= LOOPBACK_PORT_MAX,
  );
}

function readLoopbackPortsFromEntry(entry: CordisEntryLike | undefined): number[] {
  const cfg = entry?.options?.config;
  if (!cfg || typeof cfg !== "object") return [];
  const loopback = (cfg as Record<string, unknown>).loopback;
  if (!loopback || typeof loopback !== "object") return [];
  return filterValidLoopbackPorts((loopback as Record<string, unknown>).ports);
}

export function getDshRemoteHostStatus(
  ctx: DshPluginContext,
  localWebPort: number,
): DshRemoteHostStatus {
  const entry = findDshRemoteConfigEntry(ctx);
  const hostSvc = readCtxService<DshHarnessRemoteHostServiceLike>(
    ctx,
    "dsHarnessRemote",
  );
  const installed = Boolean(entry) || hostSvc !== undefined;
  const entryPorts = readLoopbackPortsFromEntry(entry);
  const runtimePorts = filterValidLoopbackPorts(
    hostSvc?.getLoopbackPorts?.() ?? hostSvc?.loopbackPorts,
  );
  return {
    installed,
    loopbackPortAllowed:
      entryPorts.includes(localWebPort) || runtimePorts.includes(localWebPort),
  };
}

/**
 * Idempotently adds `localWebPort` (1024..65535) to `ds-harness-remote`'s
 * `loopback.ports` config via `ctx.configEditor.edit(...)`, hot-updates the
 * in-memory `HostPluginRuntime` via `dsHarnessRemote.setLoopbackPorts(nextPorts)`,
 * and triggers `ctx.settings?.describe?.()`.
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

  let updatedPorts: number[] = [localWebPort];

  await configEditor.edit<Record<string, unknown>>(entry, (current) => {
    const base = current && typeof current === "object" ? { ...current } : {};
    const existingLoopback =
      base.loopback && typeof base.loopback === "object"
        ? { ...(base.loopback as Record<string, unknown>) }
        : {};
    const existingPorts = filterValidLoopbackPorts(existingLoopback.ports);

    const nextPorts = existingPorts.includes(localWebPort)
      ? existingPorts
      : [...existingPorts, localWebPort];
    updatedPorts = nextPorts;

    return {
      ...base,
      loopback: {
        ...existingLoopback,
        ports: nextPorts,
      },
    };
  });

  // Immediately hot-update in-memory HostPluginRuntime & active LoopbackHost instances
  const hostSvc = readCtxService<DshHarnessRemoteHostServiceLike>(
    ctx,
    "dsHarnessRemote",
  );
  try {
    hostSvc?.setLoopbackPorts?.(updatedPorts);
  } catch {
    // Best effort live runtime update
  }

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

  const canDescribeWithToolRemote = typeof client.withToolRemote === "function";
  const canDiscoverServices = typeof client.discoverToolWebServices === "function";
  if (!canDescribeWithToolRemote && !canDiscoverServices) {
    return normalized;
  }

  await Promise.all(
    normalized.map(async (device) => {
      if (!device.online) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), discoverTimeoutMs);
      timer.unref?.();
      try {
        const probePromise = canDescribeWithToolRemote
          ? client.withToolRemote!(
              device.id,
              controller.signal,
              (remote, activeSignal) =>
                remote.client.rpc<LoopbackDescribeResponse>(
                  "loopback.call",
                  { op: "describe" },
                  activeSignal,
                ),
            )
          : client.discoverToolWebServices!(device.id, controller.signal);

        const discovered = await Promise.race([
          probePromise,
          new Promise<undefined>((_, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(new Error("Loopback port discovery timed out")),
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
 * borrow lease via `dsHarnessRemoteClient` (reusing `activeRemote()` if
 * `active.target?.deviceId === deviceId`, otherwise `acquireBorrowRemote(hostId, signal)` /
 * `releaseBorrowRemote(remote)` with fallback to `withToolRemote(deviceId, signal, query)`)
 * and proxies raw SSH bytes over `remote.client.rpc("loopback.call", payload, signal)`
 * strictly conforming to `ds-harness-remote`'s `.strict()` loopback schema:
 * - `{ op: "ws.open", id, port, path, headers: [], protocols: [] }`
 * - `{ op: "ws.send", id, data: base64(<=64KiB), binary: true }`
 * - `{ op: "ws.read", id }` -> `{ messages: [{ data: base64, binary }], closed }`
 * - `{ op: "close", id }`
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

    const runWithRemote = async (
      remote: DshRemoteHandleLike,
      activeSignal: AbortSignal = abortController.signal,
    ): Promise<void> => {
      if (localClosed || activeSignal.aborted) return;
      const rpc = remote.client?.rpc?.bind(remote.client);
      if (!rpc) {
        throw new Error("ds-harness-remote ConnectedRemote does not expose client.rpc");
      }

      const handleId = randomUUID();
      await rpc<LoopbackWsOpenResponse>(
        "loopback.call",
        {
          op: "ws.open",
          id: handleId,
          port: entry.webPort,
          path: P2P_WS_SSH_PATH,
          headers: [],
          protocols: [],
        },
        activeSignal,
      );

      let sendChain: Promise<void> = Promise.resolve();
      let pendingSends = 0;
      let remoteClosed = false;

      const onData = (chunk: Buffer) => {
        if (remoteClosed || localClosed || activeSignal.aborted) return;
        pendingSends += 1;
        if (pendingSends >= 4) {
          socket.pause();
        }
        sendChain = sendChain
          .then(async () => {
            if (remoteClosed || localClosed || activeSignal.aborted) return;
            for (let offset = 0; offset < chunk.byteLength; offset += P2P_WS_CHUNK_BYTES) {
              if (remoteClosed || localClosed || activeSignal.aborted) return;
              const slice = chunk.subarray(
                offset,
                Math.min(offset + P2P_WS_CHUNK_BYTES, chunk.byteLength),
              );
              await rpc(
                "loopback.call",
                {
                  op: "ws.send",
                  id: handleId,
                  data: slice.toString("base64"),
                  binary: true,
                },
                activeSignal,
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
        while (!localClosed && !remoteClosed && !activeSignal.aborted) {
          const readRes = await rpc<LoopbackWsReadResponse>(
            "loopback.call",
            {
              op: "ws.read",
              id: handleId,
            },
            activeSignal,
          );
          const messages = Array.isArray(readRes?.messages) ? readRes.messages : [];
          for (const msg of messages) {
            if (socket.destroyed) {
              localClosed = true;
              break;
            }
            if (typeof msg?.data === "string" && msg.data.length > 0) {
              const decoded = Buffer.from(msg.data, "base64");
              if (decoded.byteLength > 0) {
                await writeSocketWithBackpressure(socket, decoded);
              }
            }
          }
          if (readRes?.closed) {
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
        await rpc("loopback.call", { op: "close", id: handleId }).catch(() => {});
      }
    };

    try {
      const client = getDshRemoteClientService(this.ctx);
      if (!client) {
        throw new Error("dsHarnessRemoteClient service is not available");
      }

      const active = client.activeRemote?.();
      const activeDeviceId = active?.target?.deviceId;
      if (active && (!activeDeviceId || activeDeviceId === entry.deviceId)) {
        await runWithRemote(active, abortController.signal);
      } else if (typeof client.acquireBorrowRemote === "function") {
        const remote = await client.acquireBorrowRemote(
          entry.deviceId,
          abortController.signal,
        );
        try {
          await runWithRemote(remote, abortController.signal);
        } finally {
          try {
            client.releaseBorrowRemote?.(remote);
          } catch {
            // Ignore release errors
          }
        }
      } else if (typeof client.withToolRemote === "function") {
        await client.withToolRemote(
          entry.deviceId,
          abortController.signal,
          (remote, activeSignal) => runWithRemote(remote, activeSignal),
        );
      } else if (active) {
        await runWithRemote(active, abortController.signal);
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
