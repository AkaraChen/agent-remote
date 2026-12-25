import { Duplex } from "node:stream";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { SshGatewayServer } from "./server.ts";

export const WS_SSH_PATH = "/api/ws-ssh";
export const WS_SSH_MAX_FRAME_BYTES = 64 * 1024;
export const WS_SSH_BACKPRESSURE_HIGH_WATER_MARK = 512 * 1024;
export const WS_SSH_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface WsSshSocketData {
  remoteIp: string;
  duplex: BunWsDuplex | null;
}

export interface BunWsDuplexOptions {
  remoteIp?: string;
  maxChunkBytes?: number;
  highWaterMarkBytes?: number;
}

/**
 * Wraps a Bun `ServerWebSocket` as a Node `Duplex` stream suitable for
 * `sshServer.injectSocket(...)`, enforcing <= 64 KiB binary frames and
 * backpressure via `ws.sendBinary` / `getBufferedAmount()` + `drain`.
 */
export class BunWsDuplex extends Duplex {
  private readonly ws: ServerWebSocket<WsSshSocketData>;
  private readonly maxChunkBytes: number;
  private readonly highWaterMarkBytes: number;
  private pendingWrite: {
    buffer: Buffer;
    offset: number;
    callback: (error?: Error | null) => void;
  } | null = null;
  private socketClosed = false;

  remoteAddress?: string;
  remoteFamily?: string;
  remotePort?: number;

  constructor(
    ws: ServerWebSocket<WsSshSocketData>,
    options: BunWsDuplexOptions = {},
  ) {
    super();
    this.ws = ws;
    this.maxChunkBytes = Math.min(
      Math.max(1024, options.maxChunkBytes ?? WS_SSH_MAX_FRAME_BYTES),
      WS_SSH_MAX_FRAME_BYTES,
    );
    this.highWaterMarkBytes = Math.max(
      this.maxChunkBytes,
      options.highWaterMarkBytes ?? WS_SSH_BACKPRESSURE_HIGH_WATER_MARK,
    );
    if (options.remoteIp) {
      this.remoteAddress = options.remoteIp;
      this.remoteFamily = options.remoteIp.includes(":") ? "IPv6" : "IPv4";
    }
  }

  pushIncoming(message: string | Buffer | Uint8Array | ArrayBuffer): void {
    if (this.destroyed || this.socketClosed) return;
    let buf: Buffer;
    if (Buffer.isBuffer(message)) {
      buf = message;
    } else if (message instanceof Uint8Array) {
      buf = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
    } else if (message instanceof ArrayBuffer) {
      buf = Buffer.from(message);
    } else {
      buf = Buffer.from(message, "utf8");
    }
    if (buf.byteLength > 0) {
      this.push(buf);
    }
  }

  onDrain(): void {
    if (!this.pendingWrite || this.destroyed || this.socketClosed) return;
    this.flushPendingWrite();
  }

  onSocketClose(): void {
    if (this.socketClosed) return;
    this.socketClosed = true;
    const pending = this.pendingWrite;
    this.pendingWrite = null;
    if (pending) {
      pending.callback(new Error("WebSocket closed"));
    }
    if (!this.readableEnded) {
      this.push(null);
    }
    if (!this.destroyed) {
      this.destroy();
    }
  }

  private flushPendingWrite(): void {
    const pending = this.pendingWrite;
    if (!pending) return;

    if (this.socketClosed || this.ws.readyState !== 1) {
      this.pendingWrite = null;
      pending.callback(new Error("WebSocket is not open"));
      return;
    }

    while (pending.offset < pending.buffer.byteLength) {
      if (this.ws.getBufferedAmount() > this.highWaterMarkBytes) {
        // Wait for Bun's `drain(ws)` callback
        return;
      }

      const end = Math.min(
        pending.offset + this.maxChunkBytes,
        pending.buffer.byteLength,
      );
      const slice = pending.buffer.subarray(pending.offset, end);
      const sent = this.ws.sendBinary(slice);

      if (sent === 0) {
        this.pendingWrite = null;
        pending.callback(new Error("WebSocket send dropped (connection closed)"));
        return;
      }

      pending.offset = end;

      if (sent === -1 || this.ws.getBufferedAmount() > this.highWaterMarkBytes) {
        // Bun buffered this frame and will invoke `drain(ws)` when ready
        if (pending.offset < pending.buffer.byteLength) {
          return;
        }
        // All bytes of this write are queued; defer callback until drained
        return;
      }
    }

    this.pendingWrite = null;
    pending.callback(null);
  }

  override _read(_size: number): void {
    // Push-driven by WebSocket `message` events.
  }

  override _write(
    chunk: Buffer | Uint8Array | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.socketClosed || this.ws.readyState !== 1) {
      callback(new Error("WebSocket is not open"));
      return;
    }
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : Buffer.from(chunk, encoding);

    if (buffer.byteLength === 0) {
      callback(null);
      return;
    }

    this.pendingWrite = { buffer, offset: 0, callback };
    this.flushPendingWrite();
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.socketClosed && this.ws.readyState === 1) {
      try {
        this.ws.close(1000, "EOF");
      } catch {
        // Ignore close errors
      }
    }
    callback(null);
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    const pending = this.pendingWrite;
    this.pendingWrite = null;
    if (pending) {
      pending.callback(error ?? new Error("WebSocket stream destroyed"));
    }
    if (!this.socketClosed && (this.ws.readyState === 0 || this.ws.readyState === 1)) {
      this.socketClosed = true;
      try {
        this.ws.close(error ? 1011 : 1000);
      } catch {
        // Ignore close errors
      }
    }
    callback(error);
  }
}

export function resolveWsClientIp(
  req: Request,
  server: { requestIP?: (req: Request) => { address: string } | null } | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      const first = forwarded.split(",")[0]?.trim();
      if (first) return first;
    }
    const realIp = req.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  }
  const directIp = server?.requestIP?.(req)?.address?.trim();
  if (directIp) return directIp;
  return "unknown";
}

export interface CreateBunWsSshBridgeOptions {
  sshServer?: SshGatewayServer;
  getSshServer?: () => SshGatewayServer | undefined;
  path?: string;
  trustProxy?: boolean;
  maxChunkBytes?: number;
  highWaterMarkBytes?: number;
}

export interface BunWsSshBridge {
  readonly path: string;
  tryUpgrade(
    req: Request,
    server: Bun.Server<WsSshSocketData>,
  ): Response | undefined | false;
  readonly websocket: WebSocketHandler<WsSshSocketData>;
}

/**
 * Creates a reusable Bun `Bun.serve` WebSocket-to-SSH bridge mounted at
 * `GET /api/ws-ssh`.
 *
 * Returns `tryUpgrade(req, server)`:
 * - `false` when the request is NOT for the WS-SSH endpoint (caller should pass to Hono/webApp)
 * - `undefined` when WebSocket upgrade succeeded (Bun convention)
 * - `Response` (426 / 503) when the endpoint matched but upgrade could not proceed
 */
export function createBunWsSshBridge(
  options: CreateBunWsSshBridgeOptions,
): BunWsSshBridge {
  const bridgePath = options.path ?? WS_SSH_PATH;
  const trustProxy = Boolean(options.trustProxy);

  const resolveSshServer = (): SshGatewayServer | undefined =>
    options.sshServer ?? options.getSshServer?.();

  const tryUpgrade = (
    req: Request,
    server: Bun.Server<WsSshSocketData>,
  ): Response | undefined | false => {
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return false;
    }

    if (pathname !== bridgePath) {
      return false;
    }

    if (req.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (!resolveSshServer()) {
      return new Response("SSH gateway is not ready", { status: 503 });
    }

    const remoteIp = resolveWsClientIp(req, server, trustProxy);
    const upgraded = server.upgrade(req, {
      data: {
        remoteIp,
        duplex: null,
      },
    });

    if (upgraded) {
      return undefined;
    }

    return new Response("Expected WebSocket upgrade", { status: 426 });
  };

  const websocket: WebSocketHandler<WsSshSocketData> = {
    perMessageDeflate: false,
    maxPayloadLength: WS_SSH_MAX_PAYLOAD_BYTES,
    idleTimeout: 120,
    open(ws) {
      const sshServer = resolveSshServer();
      if (!sshServer) {
        ws.close(1011, "SSH gateway unavailable");
        return;
      }
      const duplex = new BunWsDuplex(ws, {
        remoteIp: ws.data?.remoteIp,
        maxChunkBytes: options.maxChunkBytes,
        highWaterMarkBytes: options.highWaterMarkBytes,
      });
      if (ws.data) {
        ws.data.duplex = duplex;
      }
      sshServer.injectSocket(duplex, ws.data?.remoteIp);
    },
    message(ws, message) {
      ws.data?.duplex?.pushIncoming(message);
    },
    drain(ws) {
      ws.data?.duplex?.onDrain();
    },
    close(ws) {
      ws.data?.duplex?.onSocketClose();
      if (ws.data) {
        ws.data.duplex = null;
      }
    },
  };

  return {
    path: bridgePath,
    tryUpgrade,
    websocket,
  };
}
