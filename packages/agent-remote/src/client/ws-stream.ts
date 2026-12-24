import { Duplex } from "node:stream";

export const WS_CLIENT_CHUNK_BYTES = 64 * 1024;
export const WS_CLIENT_HIGH_WATER_MARK = 512 * 1024;

export function isLocalhostHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  return normalized === "localhost" || normalized.endsWith(".localhost");
}

function incomingDataToBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === "string") {
    return Buffer.from(data, "utf8");
  }
  return Buffer.alloc(0);
}

export interface WsClientDuplexOptions {
  maxChunkBytes?: number;
  highWaterMarkBytes?: number;
}

/**
 * Node `Duplex` adapter over Bun's native global `WebSocket`, slicing outgoing
 * binary writes to <= 64 KiB `Uint8Array` frames and applying backpressure when
 * `ws.bufferedAmount > 512 KiB`.
 */
export class WsClientDuplex extends Duplex {
  private readonly ws: WebSocket;
  private readonly maxChunkBytes: number;
  private readonly highWaterMarkBytes: number;
  private socketClosed = false;

  constructor(ws: WebSocket, options: WsClientDuplexOptions = {}) {
    super();
    this.ws = ws;
    this.maxChunkBytes = Math.min(
      Math.max(1024, options.maxChunkBytes ?? WS_CLIENT_CHUNK_BYTES),
      WS_CLIENT_CHUNK_BYTES,
    );
    this.highWaterMarkBytes = Math.max(
      this.maxChunkBytes,
      options.highWaterMarkBytes ?? WS_CLIENT_HIGH_WATER_MARK,
    );

    ws.binaryType = "arraybuffer";

    ws.addEventListener("message", (event) => {
      if (this.destroyed || this.socketClosed) return;
      const buf = incomingDataToBuffer(event.data);
      if (buf.byteLength > 0) {
        this.push(buf);
      }
    });

    ws.addEventListener("close", () => {
      if (this.socketClosed) return;
      this.socketClosed = true;
      if (!this.readableEnded) {
        this.push(null);
      }
      if (!this.destroyed) {
        this.destroy();
      }
    });

    ws.addEventListener("error", () => {
      if (!this.destroyed) {
        this.destroy(new Error("WebSocket transport error"));
      }
    });
  }

  private waitForDrain(): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.socketClosed || this.destroyed || this.ws.readyState !== WebSocket.OPEN) {
          reject(new Error("WebSocket closed during backpressure drain"));
          return;
        }
        if (this.ws.bufferedAmount <= this.highWaterMarkBytes) {
          resolve();
          return;
        }
        const timer = setTimeout(check, 5);
        timer.unref?.();
      };
      check();
    });
  }

  override _read(_size: number): void {
    // Push-driven by WebSocket `message` events.
  }

  override _write(
    chunk: Buffer | Uint8Array | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : Buffer.from(chunk, encoding);

    if (buffer.byteLength === 0) {
      callback(null);
      return;
    }

    void (async () => {
      try {
        for (let offset = 0; offset < buffer.byteLength; offset += this.maxChunkBytes) {
          if (this.socketClosed || this.destroyed || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error("WebSocket is not open");
          }
          if (this.ws.bufferedAmount > this.highWaterMarkBytes) {
            await this.waitForDrain();
          }
          const slice = buffer.subarray(
            offset,
            Math.min(offset + this.maxChunkBytes, buffer.byteLength),
          );
          const frame = new Uint8Array(slice.byteLength);
          frame.set(slice);
          this.ws.send(frame);
        }
        if (this.ws.bufferedAmount > this.highWaterMarkBytes) {
          await this.waitForDrain();
        }
        callback(null);
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.socketClosed && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.close(1000, "EOF");
      } catch {
        // Ignore
      }
    }
    callback(null);
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    this.socketClosed = true;
    if (
      this.ws.readyState === WebSocket.CONNECTING ||
      this.ws.readyState === WebSocket.OPEN
    ) {
      try {
        this.ws.close(error ? 1011 : 1000);
      } catch {
        // Ignore
      }
    }
    callback(error);
  }
}

export interface OpenWsSshStreamOptions extends WsClientDuplexOptions {
  handshakeTimeoutMs?: number;
  headers?: Record<string, string>;
}

/**
 * Opens a WebSocket connection to an `agent-remote` `/api/ws-ssh` endpoint
 * (or a `ds-harness-remote` LoopbackPreview `ws://dsh-<48hex>.localhost:<port>/api/ws-ssh`)
 * using Bun's native global `WebSocket` and returns a `WsClientDuplex` ready to
 * pass as `sock` to `ssh2.Client.connect`.
 *
 * - For `localhost` / `*.localhost`, rewrites the dial hostname to `127.0.0.1`
 *   so minimal Linux/Docker containers without `*.localhost` DNS still connect,
 *   while passing `{ headers: { Host: parsed.host } }` to preserve the original
 *   `Host` header and sending NO `Origin` header.
 */
export async function openWsSshStream(
  url: string,
  options: OpenWsSshStreamOptions = {},
): Promise<WsClientDuplex> {
  const parsed = new URL(url);
  const dialUrl = new URL(url);
  const headers: Record<string, string> = {};

  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      if (key.toLowerCase() !== "origin") {
        headers[key] = value;
      }
    }
  }

  if (isLocalhostHostname(parsed.hostname)) {
    dialUrl.hostname = "127.0.0.1";
    headers.Host = parsed.host;
  }

  const wsInit = Object.keys(headers).length > 0 ? { headers } : undefined;
  const ws = wsInit
    ? new WebSocket(dialUrl.toString(), wsInit as unknown as string[])
    : new WebSocket(dialUrl.toString());
  ws.binaryType = "arraybuffer";

  const timeoutMs = options.handshakeTimeoutMs ?? 15_000;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {
        // Ignore
      }
      reject(new Error(`WebSocket handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to open WebSocket connection to ${url}`));
    };
    const onClose = (event: CloseEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `WebSocket closed before opening (code=${event.code}${event.reason ? `, reason=${event.reason}` : ""})`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });

  return new WsClientDuplex(ws, {
    maxChunkBytes: options.maxChunkBytes,
    highWaterMarkBytes: options.highWaterMarkBytes,
  });
}
