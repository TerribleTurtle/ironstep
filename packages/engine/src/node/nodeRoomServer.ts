import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  extractWsSessionToken,
  isValidRoomId,
} from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
} from '../protocol/index.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import type { RoomLockstepAdapter } from '../room/hostPort.ts';
import { LockstepRoomCore } from '../room/lockstepRoomCore.ts';
import {
  DEFAULT_IP_HASH_SALT_PREFIX,
  extractBearerToken,
  hashClientIp,
  isSendableCloseCode,
  normalizeClientIpForRateLimit,
  parseRoomRpcError,
} from '../room/roomHelpers.ts';
import type { SocketAttachment } from '../room/roomHelpers.ts';
import {
  MAX_JOIN_JSON_BYTES,
  NO_INDEX_ROBOTS_TAG,
  isAllowedSecFetchSite,
  isJsonContentType,
  parseCatchupQueryParams,
  parseRoomApiRoute,
} from '../room/roomHttpCore.ts';
import { secondsUntilNextUtcDay } from '../room/roomTime.ts';
import type { RoomSqlPort } from '../room/sqlPort.ts';
import { isManagedRoomSqlPort } from './sqlitePort.ts';
import type { ManagedRoomSqlPort } from './sqlitePort.ts';
import {
  NODE_WS_READY_STATE_OPEN,
  wireNodeWebSocketEvents,
} from './wsBridge.ts';
import type { NodeWebSocketLike } from './wsBridge.ts';

const DEFAULT_MAX_ROOMS = 256 as const;

export interface NodeWsUpgradeHeaders {
  readonly protocolHeader?: string | null;
  readonly authorizationHeader?: string | null;
  readonly originHeader?: string | null;
  readonly expectedOrigin?: string | null;
}

export type NodeWsUpgradeAuthResult<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> =
  | {
      readonly ok: true;
      readonly roomId: string;
      readonly core: LockstepRoomCore<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S,
        NodeWebSocketLike
      >;
      readonly identity: SocketAttachment;
      readonly selectedProtocol: string | null;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404;
      readonly error: string;
    };

export type NodeWsAttachResult =
  | {
      readonly accepted: true;
      readonly identity: SocketAttachment;
      readonly selectedProtocol: string | null;
    }
  | {
      readonly accepted: false;
      readonly status: 400 | 401 | 403 | 404;
      readonly error: string;
    };

export interface NodeRoomServerOptions<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> {
  readonly adapter: RoomLockstepAdapter<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    NodeWebSocketLike
  >;
  /**
   * Open or return the synchronous `RoomSqlPort` backing a given `roomId`.
   * Return `{ port, close }` (`ManagedRoomSqlPort`) if the server should close the
   * database handle on room eviction or `server.close()`.
   */
  readonly openRoomSql: (
    roomId: string,
  ) => RoomSqlPort | ManagedRoomSqlPort | Promise<RoomSqlPort | ManagedRoomSqlPort>;
  readonly parseJoinRequest: (rawBody: unknown) => TJoinReq;
  readonly ipHashSaltPrefix?: string;
  readonly maxRooms?: number;
  readonly maxJoinJsonBytes?: number;
  /** Optional explicit Origin allow-list; defaults to same-origin when omitted. */
  readonly allowedOrigins?: readonly string[];
  /** Trust `X-Forwarded-For` header for client IP hashing (default `false`). */
  readonly trustProxyHeaders?: boolean;
  /** Optional idle eviction threshold in milliseconds for `evictIdleRooms()`. */
  readonly idleEvictMs?: number;
  readonly nowMs?: () => number;
}

interface ManagedRoomEntry<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest,
  TSlotLabel extends string,
  TMatchStatus extends number,
  TCustomC2S,
> {
  readonly roomId: string;
  readonly core: LockstepRoomCore<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S,
    NodeWebSocketLike
  >;
  readonly sockets: Set<NodeWebSocketLike>;
  readonly attachments: WeakMap<NodeWebSocketLike, SocketAttachment>;
  readonly closeSql: (() => void) | null;
  lastActivityAtMs: number;
  disposed: boolean;
}

function withNodeSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Robots-Tag', NO_INDEX_ROBOTS_TAG);
  headers.set('X-Content-Type-Options', 'nosniff');
  const body =
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304
      ? null
      : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonNoStoreResponse(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return withNodeSecurityHeaders(
    Response.json(payload, {
      status,
      headers: {
        'Cache-Control': 'no-store',
        ...(extraHeaders ?? {}),
      },
    }),
  );
}

async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | 'too_large'> {
  const contentLenHeader = request.headers.get('content-length');
  if (contentLenHeader !== null && /^\d+$/.test(contentLenHeader)) {
    const declared = Number.parseInt(contentLenHeader, 10);
    if (declared > maxBytes) {
      return 'too_large';
    }
  }
  if (request.body === null) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel('Payload exceeds maximum allowed byte length');
          return 'too_large';
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1 && chunks[0] !== undefined) {
    return chunks[0];
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk !== undefined) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  return merged;
}

function readHeaderSingle(
  raw: string | string[] | undefined,
): string | null {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.join(', ');
  }
  return null;
}

const VALID_HOST_HEADER_RE = /^[A-Za-z0-9.\-:[\]]+$/;
const FETCH_ALLOWED_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'OPTIONS',
]);

function sanitizeHostHeader(rawHost: string | null): string | null {
  if (rawHost === null) {
    return 'localhost';
  }
  const trimmed = rawHost.trim();
  if (trimmed.length === 0 || !VALID_HOST_HEADER_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function resolveNodeRequestScheme(
  req: IncomingMessage,
  trustProxyHeaders: boolean,
): 'http' | 'https' {
  if (trustProxyHeaders) {
    const xfProto = readHeaderSingle(req.headers['x-forwarded-proto']);
    if (xfProto !== null) {
      const first = xfProto.split(',', 1)[0]?.trim().toLowerCase();
      if (first === 'https') return 'https';
      if (first === 'http') return 'http';
    }
  }
  const sock = req.socket;
  if ('encrypted' in sock && Boolean(sock.encrypted)) {
    return 'https';
  }
  return 'http';
}

async function readNodeIncomingBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Uint8Array | 'too_large'> {
  const declaredRaw = readHeaderSingle(req.headers['content-length']);
  if (declaredRaw !== null && /^\d+$/.test(declaredRaw)) {
    if (Number.parseInt(declaredRaw, 10) > maxBytes) {
      return 'too_large';
    }
  }

  return new Promise<Uint8Array | 'too_large'>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;

    const finish = (value: Uint8Array | 'too_large'): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const bytes =
        typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      total += bytes.byteLength;
      if (total > maxBytes) {
        req.resume();
        finish('too_large');
        return;
      }
      chunks.push(bytes);
    });
    req.on('end', () => {
      const merged = new Uint8Array(total);
      let offset = 0;
      for (let i = 0; i < chunks.length; i++) {
        const part = chunks[i];
        if (part !== undefined) {
          merged.set(part, offset);
          offset += part.byteLength;
        }
      }
      finish(merged);
    });
    req.on('aborted', () => {
      fail(new Error('Request stream aborted by client'));
    });
    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(new Error('Request stream closed prematurely'));
      }
    });
    req.on('error', (err: Error) => {
      fail(err);
    });
  });
}

/**
 * Multi-room Node.js / Bun / self-hosted HTTP & WebSocket coordinator over
 * `LockstepRoomCore`.
 *
 * Exposes identical `/api/rooms/:roomId/{join,catchup,status,bug-bundle}` REST
 * endpoints and binary `/protocol` WebSocket frames as `@terribleturtles/ironstep/cloudflare`.
 */
export class NodeRoomServer<
  TConfig extends BaseSimConfig,
  TCmd extends BaseSimCommand,
  TJoinReq extends BaseJoinRoomRequest = BaseJoinRoomRequest,
  TSlotLabel extends string = DefaultDigestSlotLabel,
  TMatchStatus extends number = number,
  TCustomC2S = never,
> {
  private readonly options: NodeRoomServerOptions<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >;
  private readonly maxRooms: number;
  private readonly maxJoinJsonBytes: number;
  private readonly rooms = new Map<
    string,
    ManagedRoomEntry<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus, TCustomC2S>
  >();
  private readonly pendingOpens = new Map<
    string,
    Promise<
      ManagedRoomEntry<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus, TCustomC2S>
    >
  >();
  private closed = false;

  public constructor(
    options: NodeRoomServerOptions<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ) {
    this.options = options;
    this.maxRooms = Math.max(1, Math.trunc(options.maxRooms ?? DEFAULT_MAX_ROOMS));
    this.maxJoinJsonBytes = Math.max(
      256,
      Math.trunc(options.maxJoinJsonBytes ?? MAX_JOIN_JSON_BYTES),
    );
  }

  public get activeRoomCount(): number {
    return this.rooms.size;
  }

  public getRoomCore(
    roomId: string,
  ):
    | LockstepRoomCore<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S,
        NodeWebSocketLike
      >
    | undefined {
    return this.rooms.get(roomId)?.core;
  }

  public async getOrOpenRoom(
    roomId: string,
  ): Promise<
    LockstepRoomCore<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S,
      NodeWebSocketLike
    >
  > {
    const entry = await this.getOrOpenEntry(roomId);
    return entry.core;
  }

  public async authenticateWsUpgrade(
    roomId: string,
    headers: NodeWsUpgradeHeaders,
  ): Promise<
    NodeWsUpgradeAuthResult<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >
  > {
    if (!isValidRoomId(roomId)) {
      return {
        ok: false,
        status: 400,
        error: 'Invalid roomId (expected 3..32 [A-Za-z0-9_-] chars)',
      };
    }

    if (
      !this.isOriginAllowed(
        headers.originHeader ?? null,
        headers.expectedOrigin ?? null,
        true,
      )
    ) {
      return {
        ok: false,
        status: 403,
        error: 'Cross-origin WebSocket upgrade rejected',
      };
    }

    const token =
      extractWsSessionToken(headers.protocolHeader ?? null) ??
      extractBearerToken(headers.authorizationHeader ?? null);
    if (token === null) {
      return {
        ok: false,
        status: 401,
        error: 'Missing or malformed session token',
      };
    }

    const entry = await this.getOrOpenEntry(roomId);
    if (!entry.core.isInitialized()) {
      this.releaseIfUninitialized(roomId, entry);
      return {
        ok: false,
        status: 404,
        error: 'Room has not been initialized yet; POST /join first',
      };
    }

    const identity = await entry.core.authenticateSessionToken(token);
    if (identity === null) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid room session token',
      };
    }

    const expectedSubproto = this.options.adapter.protocol.wsSubprotocol;
    const selectedProtocol =
      headers.protocolHeader !== null &&
      headers.protocolHeader !== undefined &&
      headers.protocolHeader.includes(expectedSubproto)
        ? expectedSubproto
        : null;

    return {
      ok: true,
      roomId,
      core: entry.core,
      identity,
      selectedProtocol,
    };
  }

  /**
   * Authenticate and attach an upgraded WebSocket (`ws` or WHATWG-compatible) to a room.
   * Rejects unauthenticated or uninitialized rooms by closing the socket with code `1008`.
   */
  public async attachWebSocket(
    roomId: string,
    socket: NodeWebSocketLike,
    headers: NodeWsUpgradeHeaders,
  ): Promise<NodeWsAttachResult> {
    let auth: NodeWsUpgradeAuthResult<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >;
    try {
      auth = await this.authenticateWsUpgrade(roomId, headers);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        socket.close(1011, msg.slice(0, 120));
      } catch {
        // Ignore already-closed socket
      }
      return {
        accepted: false,
        status: 404,
        error: msg,
      };
    }

    if (!auth.ok) {
      try {
        socket.close(1008, auth.error.slice(0, 120));
      } catch {
        // Ignore already-closed socket
      }
      return {
        accepted: false,
        status: auth.status,
        error: auth.error,
      };
    }

    if (socket.readyState !== NODE_WS_READY_STATE_OPEN) {
      return {
        accepted: false,
        status: 400,
        error: 'WebSocket closed before authentication completed',
      };
    }

    const entry = this.rooms.get(roomId);
    if (entry === undefined || entry.disposed || entry.core !== auth.core) {
      try {
        socket.close(1011, 'Room unavailable');
      } catch {
        // Ignore already-closed socket
      }
      return {
        accepted: false,
        status: 404,
        error: 'Room unavailable',
      };
    }

    entry.lastActivityAtMs = this.nowMs();
    entry.sockets.add(socket);

    let closeHandled = false;
    const handleDisconnectOnce = (code: number, reason: string): void => {
      if (closeHandled) return;
      closeHandled = true;
      entry.sockets.delete(socket);
      if (entry.disposed) return;
      entry.lastActivityAtMs = this.nowMs();
      entry.core.handlePeerClose(socket, code, reason);
    };

    wireNodeWebSocketEvents(socket, {
      onMessage: (data) => {
        if (entry.disposed || closeHandled) return;
        entry.lastActivityAtMs = this.nowMs();
        entry.core.handlePeerMessage(socket, data);
      },
      onClose: (code, reason) => {
        handleDisconnectOnce(code, reason);
      },
      onError: () => {
        handleDisconnectOnce(1011, 'WebSocket transport error');
      },
    });

    entry.core.attachAuthenticatedPeer(socket, auth.identity);
    return {
      accepted: true,
      identity: auth.identity,
      selectedProtocol: auth.selectedProtocol,
    };
  }

  /**
   * Handle standard Fetch `Request` -> `Response` for `/api/rooms/:roomId/*`
   * (matching Cloudflare `roomEdgeRouter` routes, security headers, CSRF checks,
   * and `/api/*` `404` sealing).
   */
  public async handleFetch(
    request: Request,
    remoteIp?: string,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/rooms/')) {
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        return jsonNoStoreResponse({ error: 'Not Found' }, 404);
      }
      return jsonNoStoreResponse({ error: 'Not Found' }, 404);
    }

    const parsed = parseRoomApiRoute(url.pathname);
    if (parsed === null) {
      return jsonNoStoreResponse(
        {
          error:
            'Invalid room route or roomId (expected 3..32 [A-Za-z0-9_-] chars)',
        },
        400,
      );
    }

    if (parsed.action === 'ws') {
      if (request.method !== 'GET') {
        return jsonNoStoreResponse({ error: 'Method Not Allowed' }, 405);
      }
      return jsonNoStoreResponse(
        { error: 'Expected WebSocket Upgrade via attachWebSocket()' },
        426,
      );
    }

    const clientIpKey = this.resolveClientIp(request.headers, remoteIp);

    try {
      if (parsed.action === 'join' && request.method === 'POST') {
        const origin = request.headers.get('Origin');
        if (!this.isOriginAllowed(origin, url.origin, false)) {
          return jsonNoStoreResponse(
            { error: 'Cross-origin join request rejected' },
            403,
          );
        }
        if (!isAllowedSecFetchSite(request.headers.get('Sec-Fetch-Site'))) {
          return jsonNoStoreResponse(
            { error: 'Cross-site join request rejected' },
            403,
          );
        }
        if (!isJsonContentType(request.headers.get('Content-Type'))) {
          return jsonNoStoreResponse(
            { error: 'Expected Content-Type: application/json' },
            415,
          );
        }

        const joinBytes = await readBoundedRequestBytes(
          request,
          this.maxJoinJsonBytes,
        );
        if (joinBytes === 'too_large') {
          return jsonNoStoreResponse(
            { error: 'Join request payload too large' },
            413,
          );
        }

        let body: unknown = {};
        if (joinBytes.byteLength > 0) {
          const text = new TextDecoder().decode(joinBytes);
          if (text.trim().length > 0) {
            body = JSON.parse(text);
          }
        }
        const joinReq = this.options.parseJoinRequest(body);
        const ipHash = await hashClientIp(
          clientIpKey,
          this.options.ipHashSaltPrefix ?? DEFAULT_IP_HASH_SALT_PREFIX,
        );
        const entry = await this.getOrOpenEntry(parsed.roomId);
        entry.lastActivityAtMs = this.nowMs();
        try {
          const joined = await entry.core.createOrJoinRoom(
            parsed.roomId,
            joinReq,
            { creatorIpHash: ipHash },
          );
          return jsonNoStoreResponse(joined);
        } catch (err: unknown) {
          this.releaseIfUninitialized(parsed.roomId, entry);
          throw err;
        }
      }

      if (parsed.action === 'catchup' && request.method === 'GET') {
        const catchupOptions = parseCatchupQueryParams(
          url.searchParams.get('ignoreSnapshots'),
          url.searchParams.get('fromTick'),
        );
        const entry = await this.getOrOpenEntry(parsed.roomId);
        entry.lastActivityAtMs = this.nowMs();
        try {
          const bytes = await entry.core.getCatchupBundleBytes(catchupOptions);
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          return withNodeSecurityHeaders(
            new Response(copy, {
              status: 200,
              headers: {
                'Content-Type': 'application/octet-stream',
                'Cache-Control': 'no-store',
              },
            }),
          );
        } finally {
          this.releaseIfUninitialized(parsed.roomId, entry);
        }
      }

      if (parsed.action === 'status' && request.method === 'GET') {
        const entry = await this.getOrOpenEntry(parsed.roomId);
        entry.lastActivityAtMs = this.nowMs();
        try {
          const summary = await entry.core.getRoomInspection();
          return jsonNoStoreResponse(summary);
        } finally {
          this.releaseIfUninitialized(parsed.roomId, entry);
        }
      }

      if (parsed.action === 'bug-bundle' && request.method === 'GET') {
        const entry = await this.getOrOpenEntry(parsed.roomId);
        entry.lastActivityAtMs = this.nowMs();
        try {
          const bugBundle = await entry.core.exportBugBundle(parsed.roomId);
          return jsonNoStoreResponse(bugBundle);
        } finally {
          this.releaseIfUninitialized(parsed.roomId, entry);
        }
      }

      return jsonNoStoreResponse({ error: 'Not Found' }, 404);
    } catch (err: unknown) {
      const rpcErr = parseRoomRpcError(err);
      const extraHeaders =
        rpcErr.status === 429 || rpcErr.status === 503
          ? { 'Retry-After': String(secondsUntilNextUtcDay()) }
          : undefined;
      return jsonNoStoreResponse(
        { error: rpcErr.message },
        rpcErr.status,
        extraHeaders,
      );
    }
  }

  /**
   * Handle a Node.js `node:http` `IncomingMessage` / `ServerResponse` directly,
   * streaming request bodies with strict byte limits and writing security headers.
   */
  public async handleNodeRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    let response: Response;
    let forceCloseConnection = false;

    try {
      if (!FETCH_ALLOWED_METHODS.has(method)) {
        response = jsonNoStoreResponse({ error: 'Method Not Allowed' }, 405);
      } else {
        const safeHost = sanitizeHostHeader(readHeaderSingle(req.headers.host));
        if (safeHost === null) {
          response = jsonNoStoreResponse({ error: 'Invalid Host header' }, 400);
        } else {
          const scheme = resolveNodeRequestScheme(
            req,
            this.options.trustProxyHeaders === true,
          );
          const rawUrl = req.url ?? '/';
          const fullUrl = `${scheme}://${safeHost}${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`;

          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            const single = readHeaderSingle(value);
            if (single !== null) {
              headers.set(key, single);
            }
          }

          if (method === 'GET' || method === 'HEAD') {
            const fetchReq = new Request(fullUrl, { method, headers });
            response = await this.handleFetch(
              fetchReq,
              req.socket.remoteAddress ?? undefined,
            );
          } else {
            const bodyBytes = await readNodeIncomingBody(
              req,
              this.maxJoinJsonBytes,
            );
            if (bodyBytes === 'too_large') {
              forceCloseConnection = true;
              response = jsonNoStoreResponse(
                { error: 'Join request payload too large' },
                413,
              );
            } else {
              const bodyCopy = new Uint8Array(bodyBytes.byteLength);
              bodyCopy.set(bodyBytes);
              const fetchReq = new Request(fullUrl, {
                method,
                headers,
                body: bodyCopy,
              });
              response = await this.handleFetch(
                fetchReq,
                req.socket.remoteAddress ?? undefined,
              );
            }
          }
        }
      }
    } catch (err: unknown) {
      if (res.destroyed || res.writableEnded) {
        return;
      }
      const isBadUrl = err instanceof TypeError;
      response = jsonNoStoreResponse(
        {
          error: isBadUrl ? 'Malformed HTTP request' : 'Internal Server Error',
        },
        isBadUrl ? 400 : 500,
      );
      forceCloseConnection = true;
    }

    if (res.destroyed || res.writableEnded) {
      return;
    }
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    if (forceCloseConnection) {
      res.setHeader('Connection', 'close');
    }
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const outBytes = new Uint8Array(await response.arrayBuffer());
    res.end(outBytes);
  }

  /**
   * Evict loaded rooms with zero open peer connections that have been idle for at
   * least `idleEvictMs` (closing their timers and managed SQLite handles cleanly).
   */
  public evictIdleRooms(nowMs: number = this.nowMs()): number {
    const threshold = this.options.idleEvictMs;
    if (threshold === undefined || threshold <= 0) {
      return 0;
    }
    let evicted = 0;
    for (const [roomId, entry] of this.rooms.entries()) {
      if (
        entry.core.getOpenPeerCount() === 0 &&
        nowMs - entry.lastActivityAtMs >= threshold
      ) {
        this.disposeEntry(roomId, entry);
        evicted++;
      }
    }
    return evicted;
  }

  /**
   * Gracefully shut down every active room, closing connected peers (`1001`),
   * clearing metronome/lobby timers, and closing managed SQLite handles.
   */
  public async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.pendingOpens.values()];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
      for (const [roomId, entry] of [...this.rooms.entries()]) {
      entry.disposed = true;
      for (const socket of [...entry.sockets]) {
        try {
          socket.close(1001, 'Server shutting down');
        } catch {
          // Ignore closing socket errors
        }
      }
      entry.sockets.clear();
      this.disposeEntry(roomId, entry);
    }
  }

  private nowMs(): number {
    return this.options.nowMs !== undefined ? this.options.nowMs() : Date.now();
  }

  private isOriginAllowed(
    originHeader: string | null,
    expectedOrigin: string | null,
    requireOriginWhenAllowListed: boolean,
  ): boolean {
    const allowList = this.options.allowedOrigins;
    if (allowList !== undefined && allowList.length > 0) {
      if (originHeader === null) {
        return !requireOriginWhenAllowListed;
      }
      return allowList.includes(originHeader);
    }
    if (originHeader === null) {
      return true;
    }
    if (expectedOrigin === null) {
      return false;
    }
    return originHeader === expectedOrigin;
  }

  private resolveClientIp(headers: Headers, remoteIp?: string): string {
    if (this.options.trustProxyHeaders === true) {
      const xff = headers.get('x-forwarded-for');
      if (xff !== null) {
        const first = xff.split(',', 1)[0]?.trim();
        if (first !== undefined && first.length > 0) {
          return normalizeClientIpForRateLimit(first);
        }
      }
    }
    if (remoteIp !== undefined && remoteIp.trim().length > 0) {
      return normalizeClientIpForRateLimit(remoteIp);
    }
    return '127.0.0.1';
  }

  private async getOrOpenEntry(
    roomId: string,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >
  > {
    if (this.closed) {
      throw new Error('NodeRoomServer has been closed');
    }
    const existing = this.rooms.get(roomId);
    if (existing !== undefined) {
      return existing;
    }
    const inflight = this.pendingOpens.get(roomId);
    if (inflight !== undefined) {
      return inflight;
    }

    if (this.rooms.size + this.pendingOpens.size >= this.maxRooms) {
      this.evictIdleRooms();
      if (this.rooms.size + this.pendingOpens.size >= this.maxRooms) {
        throw new Error(
          `[ROOM_CAPACITY_LIMITED] Server reached max active rooms (${this.maxRooms})`,
        );
      }
    }

    const openPromise = (async () => {
      const openedSql = await this.options.openRoomSql(roomId);
      const sqlPort = isManagedRoomSqlPort(openedSql)
        ? openedSql.port
        : openedSql;
      const closeSql = isManagedRoomSqlPort(openedSql)
        ? () => openedSql.close()
        : null;

      if (this.closed) {
        closeSql?.();
        throw new Error('NodeRoomServer has been closed');
      }

      const sockets = new Set<NodeWebSocketLike>();
      const attachments = new WeakMap<NodeWebSocketLike, SocketAttachment>();

      let core: LockstepRoomCore<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S,
        NodeWebSocketLike
      >;
      try {
        core = new LockstepRoomCore<
          TConfig,
          TCmd,
          TJoinReq,
          TSlotLabel,
          TMatchStatus,
          TCustomC2S,
          NodeWebSocketLike
        >({
          adapter: this.options.adapter,
          sql: sqlPort,
          roomIdLabel: roomId,
          host: {
            getOpenPeers: () => {
              const open: NodeWebSocketLike[] = [];
              for (const ws of sockets) {
                if (ws.readyState === NODE_WS_READY_STATE_OPEN) {
                  open.push(ws);
                }
              }
              return open;
            },
            readPeerAttachment: (ws) => attachments.get(ws) ?? null,
            writePeerAttachment: (ws, attachment) => {
              if (attachment === null) {
                attachments.delete(ws);
              } else {
                attachments.set(ws, attachment);
              }
            },
            sendBinary: (ws, bytes) => {
              if (ws.readyState !== NODE_WS_READY_STATE_OPEN) return;
              try {
                ws.send(bytes);
              } catch {
                // Ignore closed-socket send errors
              }
            },
            sendText: (ws, text) => {
              if (ws.readyState !== NODE_WS_READY_STATE_OPEN) return;
              try {
                ws.send(text);
              } catch {
                // Ignore closed-socket send errors
              }
            },
            closePeer: (ws, code, reason) => {
              sockets.delete(ws);
              try {
                if (isSendableCloseCode(code)) {
                  ws.close(code, reason);
                } else {
                  ws.close();
                }
              } catch {
                // Ignore already-closed sockets
              }
            },
          },
        });
        core.rehydrateFromStorageSync();
      } catch (err: unknown) {
        try {
          closeSql?.();
        } catch {
          // Preserve rehydrate error
        }
        throw err;
      }

      const entry: ManagedRoomEntry<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S
      > = {
        roomId,
        core,
        sockets,
        attachments,
        closeSql,
        lastActivityAtMs: this.nowMs(),
        disposed: false,
      };
      this.rooms.set(roomId, entry);
      return entry;
    })();

    this.pendingOpens.set(roomId, openPromise);
    try {
      return await openPromise;
    } finally {
      if (this.pendingOpens.get(roomId) === openPromise) {
        this.pendingOpens.delete(roomId);
      }
    }
  }

  private releaseIfUninitialized(
    roomId: string,
    entry: ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ): void {
    if (
      !entry.disposed &&
      !entry.core.isInitialized() &&
      entry.sockets.size === 0 &&
      this.rooms.get(roomId) === entry
    ) {
      this.disposeEntry(roomId, entry);
    }
  }

  private disposeEntry(
    roomId: string,
    entry: ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ): void {
    entry.disposed = true;
    this.rooms.delete(roomId);
    entry.core.dispose();
    try {
      entry.closeSql?.();
    } catch {
      // Continue cleanup of remaining rooms during shutdown/eviction
    }
  }
}
