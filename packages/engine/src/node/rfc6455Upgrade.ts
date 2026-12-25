import { createHash } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
} from '../protocol/index.ts';
import { isSendableCloseCode } from '../room/roomHelpers.ts';
import { parseRoomApiRoute } from '../room/roomHttpCore.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import type { NodeRoomServer } from './nodeRoomServer.ts';
import {
  NODE_WS_READY_STATE_CLOSED,
  NODE_WS_READY_STATE_OPEN,
} from './wsBridge.ts';
import type { NodeWebSocketLike } from './wsBridge.ts';

const RFC6455_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11' as const;
const MAX_CONTROL_FRAME_BYTES = 125 as const;
const MAX_CLOSE_REASON_BYTES = 123 as const;
const MAX_FRAGMENT_COUNT = 1024 as const;
const CLOSE_DESTROY_FALLBACK_MS = 1000 as const;
const INVALID_HOST_RE = /[\s/\\@]/;
const BASE64_WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;

export const DEFAULT_RFC6455_MAX_PAYLOAD_BYTES = 1_048_576 as const;
export const DEFAULT_RFC6455_MAX_SEND_BUFFER_BYTES = 4_194_304 as const;
export const DEFAULT_RFC6455_MAX_PINGS_PER_WINDOW = 32 as const;
export const DEFAULT_RFC6455_PING_WINDOW_MS = 5_000 as const;

export interface Rfc6455AdapterOptions {
  /** Maximum accepted inbound message byte length (defaults to `1,048,576` = 1 MiB). */
  readonly maxPayloadBytes?: number;
  /** Maximum buffered outbound TCP byte length before closing a slow peer (defaults to `4,194,304` = 4 MiB). */
  readonly maxSendBufferBytes?: number;
  /** Maximum inbound RFC 6455 Ping (`0x09`) frames accepted per window (defaults to `32`). */
  readonly maxPingsPerWindow?: number;
  /** Sliding window duration in milliseconds for `maxPingsPerWindow` (defaults to `5,000`). */
  readonly pingWindowMs?: number;
}

export interface NodeHttpUpgradeOptions extends Rfc6455AdapterOptions {
  /**
   * Optional explicit expected origin for same-origin WS checks (defaults to the
   * incoming HTTP `Host` header + socket TLS scheme).
   */
  readonly expectedOrigin?: string;
  /** Trust `X-Forwarded-Proto` when deriving `expectedOrigin` behind TLS-terminating proxies (default `false`). */
  readonly trustProxyHeaders?: boolean;
  /** Number of trusted reverse-proxy hops from the right of `X-Forwarded-Proto` when `trustProxyHeaders === true` (default `1`). */
  readonly trustedProxyHops?: number;
  /**
   * When `true`, non-`/api/rooms/:id/ws` upgrade requests are left untouched so
   * another WebSocket handler can serve them. Defaults to `false` (responds `404`).
   */
  readonly ignoreUnknownPaths?: boolean;
  /** Optional hook invoked when an upgrade handler catches an unexpected error. */
  readonly onUpgradeError?: (error: unknown) => void;
}

function readSingleHeader(
  value: string | readonly string[] | undefined,
): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
    return value[0];
  }
  return null;
}

function readCommaJoinedHeader(
  value: string | readonly string[] | undefined,
): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    const parts = value.filter((item): item is string => typeof item === 'string');
    return parts.length > 0 ? parts.join(', ') : null;
  }
  return null;
}

function sanitizeHostHeader(rawHost: string | null): string | null {
  if (rawHost === null) return null;
  const trimmed = rawHost.trim();
  if (trimmed.length === 0 || INVALID_HOST_RE.test(trimmed)) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      return null;
    }
  }
  return trimmed;
}

function resolveUpgradeScheme(
  req: IncomingMessage,
  trustProxyHeaders: boolean,
  trustedProxyHops: number,
): 'http' | 'https' {
  if (trustProxyHeaders) {
    const forwarded = readCommaJoinedHeader(req.headers['x-forwarded-proto']);
    if (forwarded !== null && forwarded.trim().length > 0) {
      const parts = forwarded.split(',');
      const targetIdx = Math.max(0, parts.length - trustedProxyHops);
      let chainValid = true;
      for (let i = targetIdx; i < parts.length; i++) {
        const hop = (parts[i] ?? '').trim().toLowerCase();
        if (hop !== 'http' && hop !== 'https') {
          chainValid = false;
          break;
        }
      }
      if (chainValid) {
        const chosen = (parts[targetIdx] ?? '').trim().toLowerCase();
        if (chosen === 'https') return 'https';
        if (chosen === 'http') return 'http';
      }
    }
  }
  const sock: object = req.socket;
  if ('encrypted' in sock && sock.encrypted === true) {
    return 'https';
  }
  return 'http';
}

function headerHasToken(rawHeader: string | null, tokenLower: string): boolean {
  if (rawHeader === null) return false;
  const parts = rawHeader.split(',');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]?.trim().toLowerCase() === tokenLower) {
      return true;
    }
  }
  return false;
}

function isValidWsKey(rawKey: string): boolean {
  if (!BASE64_WS_KEY_RE.test(rawKey)) {
    return false;
  }
  return Buffer.from(rawKey, 'base64').byteLength === 16;
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` without splitting a multi-byte
 * codepoint or UTF-16 surrogate pair.
 */
function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const full = Buffer.from(text, 'utf8');
  if (full.byteLength <= maxBytes) {
    return full;
  }
  let end = maxBytes;
  // Back up past UTF-8 continuation bytes (10xxxxxx) to the leading byte
  while (end > 0 && ((full[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  // If the leading byte at `end` starts a multi-byte sequence that overflows maxBytes, drop it too
  return full.subarray(0, end);
}

function concatBytes(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk !== undefined) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  return out;
}

/**
 * O(N) chunked byte queue avoiding quadratic `Buffer.concat` reallocations when
 * a peer trickles small TCP segments for a large WebSocket frame.
 */
class ChunkByteQueue {
  private chunks: Buffer[] = [];
  private headIdx = 0;
  private headOff = 0;
  private totalBytes = 0;

  public get length(): number {
    return this.totalBytes;
  }

  public push(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.byteLength;
  }

  public clear(): void {
    this.chunks = [];
    this.headIdx = 0;
    this.headOff = 0;
    this.totalBytes = 0;
  }

  public peekByte(offset: number): number {
    let remaining = offset;
    let idx = this.headIdx;
    let off = this.headOff;
    while (idx < this.chunks.length) {
      const chunk = this.chunks[idx];
      if (chunk === undefined) break;
      const avail = chunk.byteLength - off;
      if (remaining < avail) {
        return chunk[off + remaining] ?? 0;
      }
      remaining -= avail;
      idx += 1;
      off = 0;
    }
    return 0;
  }

  public peekU16BE(offset: number): number {
    return ((this.peekByte(offset) << 8) | this.peekByte(offset + 1)) >>> 0;
  }

  public peekBigU64BE(offset: number): bigint {
    let val = 0n;
    for (let i = 0; i < 8; i++) {
      val = (val << 8n) | BigInt(this.peekByte(offset + i));
    }
    return val;
  }

  public skip(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.headIdx < this.chunks.length) {
      const chunk = this.chunks[this.headIdx];
      if (chunk === undefined) break;
      const avail = chunk.byteLength - this.headOff;
      if (remaining < avail) {
        this.headOff += remaining;
        this.totalBytes -= remaining;
        remaining = 0;
      } else {
        remaining -= avail;
        this.totalBytes -= avail;
        this.headIdx += 1;
        this.headOff = 0;
      }
    }
    if (this.headIdx >= this.chunks.length) {
      this.chunks = [];
      this.headIdx = 0;
      this.headOff = 0;
    } else if (this.headIdx >= 32) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  public readUnmasked(length: number, mask: readonly [number, number, number, number]): Uint8Array {
    const out = new Uint8Array(length);
    let written = 0;
    while (written < length && this.headIdx < this.chunks.length) {
      const chunk = this.chunks[this.headIdx];
      if (chunk === undefined) break;
      const avail = chunk.byteLength - this.headOff;
      const take = Math.min(length - written, avail);
      const start = this.headOff;
      for (let i = 0; i < take; i++) {
        out[written] = (chunk[start + i] ?? 0) ^ (mask[written & 3] ?? 0);
        written += 1;
      }
      this.headOff += take;
      this.totalBytes -= take;
      if (this.headOff >= chunk.byteLength) {
        this.headIdx += 1;
        this.headOff = 0;
      }
    }
    if (this.headIdx >= this.chunks.length) {
      this.chunks = [];
      this.headIdx = 0;
      this.headOff = 0;
    } else if (this.headIdx >= 32) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
    return out;
  }
}

/**
 * Wraps an upgraded Node.js `Duplex` TCP socket in a zero-dependency RFC 6455
 * server-side `NodeWebSocketLike` adapter supporting binary/text frames,
 * fragmented continuation frames, Ping/Pong, strict UTF-8 & Close validation,
 * client mask validation, O(N) chunked buffering, and bounded payload limits.
 */
export function createRfc6455WebSocketAdapter(
  tcpSocket: Duplex,
  initialHead?: Uint8Array,
  options: Rfc6455AdapterOptions = {},
): NodeWebSocketLike {
  const rawMax = options.maxPayloadBytes;
  const maxPayloadBytes =
    typeof rawMax === 'number' && Number.isFinite(rawMax)
      ? Math.max(1024, Math.trunc(rawMax))
      : DEFAULT_RFC6455_MAX_PAYLOAD_BYTES;
  const rawMaxSendBuf = options.maxSendBufferBytes;
  const maxSendBufferBytes =
    typeof rawMaxSendBuf === 'number' && Number.isFinite(rawMaxSendBuf)
      ? Math.max(1024, Math.trunc(rawMaxSendBuf))
      : DEFAULT_RFC6455_MAX_SEND_BUFFER_BYTES;
  const rawMaxPings = options.maxPingsPerWindow;
  const maxPingsPerWindow =
    typeof rawMaxPings === 'number' && Number.isFinite(rawMaxPings)
      ? Math.max(1, Math.trunc(rawMaxPings))
      : DEFAULT_RFC6455_MAX_PINGS_PER_WINDOW;
  const rawPingWindow = options.pingWindowMs;
  const pingWindowMs =
    typeof rawPingWindow === 'number' && Number.isFinite(rawPingWindow)
      ? Math.max(100, Math.trunc(rawPingWindow))
      : DEFAULT_RFC6455_PING_WINDOW_MS;
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

  let readyState: number =
    tcpSocket.destroyed || tcpSocket.writableEnded
      ? NODE_WS_READY_STATE_CLOSED
      : NODE_WS_READY_STATE_OPEN;
  const listeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();
  const rxQueue = new ChunkByteQueue();
  if (
    readyState === NODE_WS_READY_STATE_OPEN &&
    initialHead !== undefined &&
    initialHead.byteLength > 0
  ) {
    rxQueue.push(
      Buffer.from(
        initialHead.buffer,
        initialHead.byteOffset,
        initialHead.byteLength,
      ),
    );
  }

  let fragOpcode: 1 | 2 | null = null;
  let fragChunks: Uint8Array[] = [];
  let fragBytes = 0;
  let fragCount = 0;
  let destroyTimer: ReturnType<typeof setTimeout> | null = null;
  const pingTimestamps: number[] = [];

  const clearDestroyTimer = (): void => {
    if (destroyTimer !== null) {
      clearTimeout(destroyTimer);
      destroyTimer = null;
    }
  };

  const emit = (event: string, ...args: readonly unknown[]): void => {
    const set = listeners.get(event);
    if (set === undefined) return;
    for (const fn of set) {
      fn(...args);
    }
  };

  const abortOnBackpressure = (deferCloseEmit: boolean): void => {
    if (readyState === NODE_WS_READY_STATE_CLOSED) {
      return;
    }
    clearDestroyTimer();
    readyState = NODE_WS_READY_STATE_CLOSED;
    rxQueue.clear();
    fragOpcode = null;
    fragChunks = [];
    fragBytes = 0;
    fragCount = 0;
    pingTimestamps.length = 0;
    if (!tcpSocket.destroyed) {
      tcpSocket.destroy();
    }
    if (deferCloseEmit) {
      queueMicrotask(() => {
        emit('close', 1008, 'Outbound send buffer exceeded');
      });
    } else {
      emit('close', 1008, 'Outbound send buffer exceeded');
    }
  };

  const writeFrame = (
    opcode: number,
    payload: Uint8Array,
    fromInboundData = false,
  ): void => {
    if (readyState !== NODE_WS_READY_STATE_OPEN || tcpSocket.destroyed) {
      return;
    }
    const len = payload.byteLength;
    if (
      opcode !== 0x08 &&
      tcpSocket.writableLength + len > maxSendBufferBytes
    ) {
      abortOnBackpressure(!fromInboundData);
      return;
    }
    let header: Buffer;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = len;
    } else if (len < 65_536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const body = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
    tcpSocket.write(Buffer.concat([header, body]));
    if (opcode !== 0x08 && tcpSocket.writableLength > maxSendBufferBytes) {
      abortOnBackpressure(!fromInboundData);
    }
  };

  const closeWithCode = (
    code: number,
    reason: string,
    hardDestroyAfterFlush = false,
    deferCloseEmit = false,
  ): void => {
    if (readyState === NODE_WS_READY_STATE_CLOSED) {
      return;
    }
    const wireCode = isSendableCloseCode(code) ? code : 1000;
    const reasonBuf = truncateUtf8Bytes(reason, MAX_CLOSE_REASON_BYTES);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength);
    payload.writeUInt16BE(wireCode, 0);
    reasonBuf.copy(payload, 2);
    writeFrame(0x08, payload, !deferCloseEmit);

    readyState = NODE_WS_READY_STATE_CLOSED;
    rxQueue.clear();
    fragOpcode = null;
    fragChunks = [];
    fragBytes = 0;
    fragCount = 0;
    pingTimestamps.length = 0;

    if (!tcpSocket.destroyed) {
      tcpSocket.end(() => {
        if (hardDestroyAfterFlush && !tcpSocket.destroyed) {
          tcpSocket.destroy();
        }
      });
      destroyTimer = setTimeout(() => {
        destroyTimer = null;
        if (!tcpSocket.destroyed) {
          tcpSocket.destroy();
        }
      }, CLOSE_DESTROY_FALLBACK_MS);
      destroyTimer.unref?.();
    }
    const reasonStr = reasonBuf.toString('utf8');
    if (deferCloseEmit) {
      queueMicrotask(() => {
        emit('close', wireCode, reasonStr);
      });
    } else {
      emit('close', wireCode, reasonStr);
    }
  };

  const deliverDataMessage = (opcode: 1 | 2, bytes: Uint8Array): void => {
    if (opcode === 1) {
      let decoded: string;
      try {
        decoded = utf8Decoder.decode(bytes);
      } catch {
        closeWithCode(1007, 'Invalid UTF-8 text frame', true);
        return;
      }
      emit('message', decoded, false);
    } else {
      emit('message', bytes, true);
    }
  };

  const parseFrames = (): void => {
    while (readyState === NODE_WS_READY_STATE_OPEN && rxQueue.length >= 2) {
      const b0 = rxQueue.peekByte(0);
      const b1 = rxQueue.peekByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;

      if (rsv !== 0) {
        closeWithCode(1002, 'Unexpected RSV bits', true);
        return;
      }
      if (!masked) {
        closeWithCode(1002, 'Client frames must be masked', true);
        return;
      }

      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (rxQueue.length < 4) return;
        payloadLen = rxQueue.peekU16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxQueue.length < 10) return;
        const bigLen = rxQueue.peekBigU64BE(2);
        if (bigLen > BigInt(maxPayloadBytes)) {
          closeWithCode(1009, 'Payload exceeds limit', true);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (!fin || payloadLen > MAX_CONTROL_FRAME_BYTES) {
          closeWithCode(1002, 'Invalid control frame', true);
          return;
        }
      } else {
        if (payloadLen > maxPayloadBytes) {
          closeWithCode(1009, 'Payload exceeds limit', true);
          return;
        }
        if (opcode === 0x00 && fragOpcode !== null && fragBytes + payloadLen > maxPayloadBytes) {
          closeWithCode(1009, 'Fragmented payload exceeds limit', true);
          return;
        }
      }

      const frameTotalLen = offset + 4 + payloadLen;
      if (rxQueue.length < frameTotalLen) {
        return;
      }

      const mask: readonly [number, number, number, number] = [
        rxQueue.peekByte(offset),
        rxQueue.peekByte(offset + 1),
        rxQueue.peekByte(offset + 2),
        rxQueue.peekByte(offset + 3),
      ];
      rxQueue.skip(offset + 4);
      const unmasked = rxQueue.readUnmasked(payloadLen, mask);

      if (opcode === 0x08) {
        if (unmasked.byteLength === 1) {
          closeWithCode(1002, 'Invalid 1-byte close payload', true);
          return;
        }
        let closeCode = 1000;
        let closeReason = '';
        if (unmasked.byteLength >= 2) {
          closeCode = (((unmasked[0] ?? 0) << 8) | (unmasked[1] ?? 0)) >>> 0;
          if (!isSendableCloseCode(closeCode)) {
            closeWithCode(1002, 'Invalid close status code', true);
            return;
          }
          if (unmasked.byteLength > 2) {
            try {
              closeReason = utf8Decoder.decode(unmasked.subarray(2));
            } catch {
              closeWithCode(1007, 'Invalid UTF-8 close reason', true);
              return;
            }
          }
        }
        closeWithCode(closeCode, closeReason, true);
        return;
      }
      if (opcode === 0x09) {
        const now = Date.now();
        const cutoff = now - pingWindowMs;
        let dropCount = 0;
        while (
          dropCount < pingTimestamps.length &&
          (pingTimestamps[dropCount] ?? 0) <= cutoff
        ) {
          dropCount += 1;
        }
        if (dropCount > 0) {
          pingTimestamps.splice(0, dropCount);
        }
        if (pingTimestamps.length >= maxPingsPerWindow) {
          closeWithCode(1008, 'Ping rate limit exceeded', true);
          return;
        }
        pingTimestamps.push(now);
        writeFrame(0x0a, unmasked, true);
        continue;
      }
      if (opcode === 0x0a) {
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (fragOpcode !== null) {
          closeWithCode(1002, 'Interleaved data frame during fragmentation', true);
          return;
        }
        if (fin) {
          deliverDataMessage(opcode, unmasked);
        } else {
          fragOpcode = opcode;
          fragChunks = unmasked.byteLength > 0 ? [unmasked] : [];
          fragBytes = unmasked.byteLength;
          fragCount = 1;
        }
        continue;
      }

      if (opcode === 0x00) {
        if (fragOpcode === null) {
          closeWithCode(1002, 'Unexpected continuation frame', true);
          return;
        }
        fragCount += 1;
        if (fragCount > MAX_FRAGMENT_COUNT) {
          closeWithCode(1009, 'Too many fragmented frames', true);
          return;
        }
        fragBytes += unmasked.byteLength;
        if (fragBytes > maxPayloadBytes) {
          closeWithCode(1009, 'Fragmented payload exceeds limit', true);
          return;
        }
        if (unmasked.byteLength > 0) {
          fragChunks.push(unmasked);
        }
        if (fin) {
          const full = concatBytes(fragChunks, fragBytes);
          const completedOpcode = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragBytes = 0;
          fragCount = 0;
          deliverDataMessage(completedOpcode, full);
        }
        continue;
      }

      closeWithCode(1002, `Unsupported opcode 0x${opcode.toString(16)}`, true);
      return;
    }
  };

  tcpSocket.on('data', (chunk: Buffer) => {
    if (readyState !== NODE_WS_READY_STATE_OPEN) {
      return;
    }
    rxQueue.push(chunk);
    parseFrames();
  });

  tcpSocket.on('close', () => {
    clearDestroyTimer();
    if (readyState !== NODE_WS_READY_STATE_CLOSED) {
      readyState = NODE_WS_READY_STATE_CLOSED;
      rxQueue.clear();
      fragOpcode = null;
      fragChunks = [];
      fragBytes = 0;
      fragCount = 0;
      emit('close', 1006, '');
    }
  });

  tcpSocket.on('error', (err: Error) => {
    emit('error', err);
  });

  if (rxQueue.length > 0) {
    queueMicrotask(() => {
      parseFrames();
    });
  }

  return {
    get readyState(): number {
      return readyState;
    },
    send(data: Uint8Array | string): void {
      if (typeof data === 'string') {
        writeFrame(0x01, Buffer.from(data, 'utf8'));
      } else {
        writeFrame(0x02, data);
      }
    },
    close(code = 1000, reason = ''): void {
      closeWithCode(code, reason, false, true);
    },
    on(event: string, listener: (...args: readonly unknown[]) => void): void {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
  };
}

/**
 * Attaches a zero-dependency RFC 6455 HTTP `upgrade` handler to a `node:http`
 * server, routing `/api/rooms/:roomId/ws` through `roomServer.authenticateWsUpgrade()`
 * and `roomServer.attachAuthenticatedWebSocket()`. Returns a `detach()` cleanup fn.
 */
export function attachNodeHttpUpgrade<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
>(
  httpServer: Pick<HttpServer, 'on' | 'off'>,
  roomServer: Pick<
    NodeRoomServer<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
    'authenticateWsUpgrade' | 'attachAuthenticatedWebSocket'
  >,
  options: NodeHttpUpgradeOptions = {},
): () => void {
  const ignoreUnknownPaths = options.ignoreUnknownPaths === true;
  const trustProxyHeaders = options.trustProxyHeaders === true;
  const trustedProxyHops =
    options.trustedProxyHops !== undefined &&
    Number.isInteger(options.trustedProxyHops) &&
    options.trustedProxyHops >= 1
      ? options.trustedProxyHops
      : 1;

  const onUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void => {
    let socketClosed = socket.destroyed || socket.writableEnded;
    const onEarlyError = (err: Error): void => {
      options.onUpgradeError?.(err);
    };
    const onEarlyClose = (): void => {
      socketClosed = true;
    };
    socket.on('error', onEarlyError);
    socket.once('close', onEarlyClose);

    const rejectHttp = (statusLine: string, extraHeaders = ''): void => {
      if (!socket.destroyed && !socket.writableEnded) {
        socket.end(`HTTP/1.1 ${statusLine}\r\n${extraHeaders}\r\n`);
      }
      socket.destroy();
    };

    const rawUrl = req.url ?? '/';
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      rejectHttp('400 Bad Request');
      return;
    }

    const safeHost = sanitizeHostHeader(readSingleHeader(req.headers.host));
    if (safeHost === null) {
      rejectHttp('400 Bad Request');
      return;
    }
    const scheme = resolveUpgradeScheme(req, trustProxyHeaders, trustedProxyHops);
    const derivedOrigin = `${scheme}://${safeHost}`;

    let baseOrigin: string;
    let url: URL;
    try {
      baseOrigin = new URL(derivedOrigin).origin;
      url = new URL(rawUrl, derivedOrigin);
    } catch {
      rejectHttp('400 Bad Request');
      return;
    }
    if (baseOrigin === 'null' || url.origin !== baseOrigin) {
      rejectHttp('400 Bad Request');
      return;
    }

    const parsed = parseRoomApiRoute(url.pathname);
    if (parsed === null || parsed.action !== 'ws') {
      if (!ignoreUnknownPaths) {
        rejectHttp('404 Not Found');
      } else {
        socket.off('error', onEarlyError);
        socket.off('close', onEarlyClose);
      }
      return;
    }

    if (req.method !== 'GET') {
      rejectHttp('405 Method Not Allowed');
      return;
    }

    const upgradeHeader = readSingleHeader(req.headers.upgrade);
    const connectionHeader = readCommaJoinedHeader(req.headers.connection);
    const wsVersion = readSingleHeader(req.headers['sec-websocket-version']);
    const wsKey = readSingleHeader(req.headers['sec-websocket-key']);

    if (wsVersion !== null && wsVersion.trim() !== '13') {
      rejectHttp('426 Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
      return;
    }
    if (
      upgradeHeader === null ||
      upgradeHeader.trim().toLowerCase() !== 'websocket' ||
      !headerHasToken(connectionHeader, 'upgrade') ||
      wsVersion === null ||
      wsKey === null ||
      !isValidWsKey(wsKey.trim())
    ) {
      rejectHttp('400 Bad Request');
      return;
    }

    const protocolHeader = readCommaJoinedHeader(req.headers['sec-websocket-protocol']);
    const authorizationHeader = readSingleHeader(req.headers.authorization);
    const originHeader = readSingleHeader(req.headers.origin);
    const forwardedForHeader = readCommaJoinedHeader(req.headers['x-forwarded-for']);

    void (async () => {
      try {
        const auth = await roomServer.authenticateWsUpgrade(parsed.roomId, {
          protocolHeader,
          authorizationHeader,
          originHeader,
          expectedOrigin: options.expectedOrigin ?? baseOrigin,
          remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
          forwardedForHeader,
        });
        if (socketClosed || socket.destroyed || socket.writableEnded) {
          return;
        }
        if (!auth.ok) {
          rejectHttp(`${auth.status} Rejected`);
          return;
        }
        const acceptKey = createHash('sha1')
          .update(`${wsKey.trim()}${RFC6455_GUID}`)
          .digest('base64');
        const responseHeaders = [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${acceptKey}`,
        ];
        if (auth.selectedProtocol !== null) {
          responseHeaders.push(`Sec-WebSocket-Protocol: ${auth.selectedProtocol}`);
        }
        socket.write(`${responseHeaders.join('\r\n')}\r\n\r\n`);

        const wsAdapter = createRfc6455WebSocketAdapter(socket, head, {
          ...(options.maxPayloadBytes !== undefined
            ? { maxPayloadBytes: options.maxPayloadBytes }
            : {}),
          ...(options.maxSendBufferBytes !== undefined
            ? { maxSendBufferBytes: options.maxSendBufferBytes }
            : {}),
          ...(options.maxPingsPerWindow !== undefined
            ? { maxPingsPerWindow: options.maxPingsPerWindow }
            : {}),
          ...(options.pingWindowMs !== undefined
            ? { pingWindowMs: options.pingWindowMs }
            : {}),
        });
        socket.off('error', onEarlyError);
        socket.off('close', onEarlyClose);
        roomServer.attachAuthenticatedWebSocket(wsAdapter, auth);
      } catch (err) {
        options.onUpgradeError?.(err);
        rejectHttp('500 Internal Server Error');
      }
    })();
  };

  httpServer.on('upgrade', onUpgrade);
  return () => {
    httpServer.off('upgrade', onUpgrade);
  };
}
