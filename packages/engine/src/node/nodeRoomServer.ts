import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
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
  createRoomNotInitializedError,
  extractBearerToken,
  hasWsSubprotocol,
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
const MAX_JOIN_JSON_BYTES_HARD_LIMIT = 16 * 1024 * 1024;

function extractValidatedIpLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    return isIP(inner) === 6 ? inner : null;
  }
  return isIP(trimmed) !== 0 ? trimmed : null;
}

export interface NodeWsUpgradeHeaders {
  readonly protocolHeader?: string | null;
  readonly authorizationHeader?: string | null;
  readonly originHeader?: string | null;
  readonly expectedOrigin?: string | null;
  readonly remoteIp?: string | null;
  readonly forwardedForHeader?: string | null;
}

export interface NodeRoomSqlOpenContext {
  /**
   * `true` for room creation/join paths (`POST /join`, `getOrOpenRoom`);
   * `false` for read/upgrade lookups (`GET /status`, `/catchup`, `/bug-bundle`, WS upgrade).
   * Returning `null` when `createIfMissing === false` short-circuits with `404` without
   * creating an empty database file on disk.
   */
  readonly createIfMissing: boolean;
}

export type NodeRoomRateLimitAction =
  | 'join'
  | 'catchup'
  | 'status'
  | 'bug-bundle'
  | 'ws';

export interface NodeRoomRateLimitInput {
  readonly action: NodeRoomRateLimitAction;
  readonly roomId: string;
  readonly clientIp: string;
  readonly method: string;
}

export interface NodeRoomRateLimitDecision {
  readonly allowed: boolean;
  readonly status?: 429 | 503;
  readonly message?: string;
  readonly retryAfterSeconds?: number;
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
      readonly status: 400 | 401 | 403 | 404 | 429 | 503;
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
      readonly status: 400 | 401 | 403 | 404 | 429 | 503;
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
   * Return `null` when `context.createIfMissing === false` and no persisted room exists.
   */
  readonly openRoomSql: (
    roomId: string,
    context: NodeRoomSqlOpenContext,
  ) =>
    | RoomSqlPort
    | ManagedRoomSqlPort
    | null
    | Promise<RoomSqlPort | ManagedRoomSqlPort | null>;
  /**
   * Optional fast existence probe invoked before `openRoomSql` on read/WS-upgrade paths
   * so unauthenticated 404 probes never open or create SQLite files on disk.
   */
  readonly roomExists?: (roomId: string) => boolean | Promise<boolean>;
  /**
   * Optional per-request rate-limiter hook invoked before opening room storage.
   */
  readonly checkRateLimit?: (
    input: NodeRoomRateLimitInput,
  ) => NodeRoomRateLimitDecision | Promise<NodeRoomRateLimitDecision>;
  /**
   * Require a valid room session `Authorization: Bearer <token>` on read endpoints
   * (`GET /catchup`, `/status`, `/bug-bundle`). Defaults to `false` (public-by-roomId).
   */
  readonly requireAuthOnRead?: boolean;
  readonly parseJoinRequest: (rawBody: unknown) => TJoinReq;
  readonly ipHashSaltPrefix?: string;
  readonly maxRooms?: number;
  readonly maxJoinJsonBytes?: number;
  /** Optional explicit Origin allow-list; defaults to same-origin when omitted. */
  readonly allowedOrigins?: readonly string[];
  /** Trust `X-Forwarded-For` header for client IP hashing (default `false`). */
  readonly trustProxyHeaders?: boolean;
  /** Number of trusted reverse-proxy hops from the right of `X-Forwarded-For` when `trustProxyHeaders === true` (default `1`). */
  readonly trustedProxyHops?: number;
  /** Maximum concurrent connected spectator sockets per room (overrides adapter default when set). */
  readonly maxConnectedSpectators?: number;
  /** Optional idle eviction threshold in milliseconds for `evictIdleRooms()`. */
  readonly idleEvictMs?: number;
  readonly nowMs?: () => number;
  /** Optional timer scheduler override forwarded to `LockstepRoomCore` for deterministic simulations. */
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  /** Optional timer cancellation companion to `setTimer`. */
  readonly clearTimer?: (handle: unknown) => void;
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
  readonly removeUninitializedSql: (() => void) | null;
  activeJoins: number;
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
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `readBoundedRequestBytes maxBytes must be an integer >= 0, got ${String(maxBytes)}`,
    );
  }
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
    return null;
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
  trustedProxyHops: number,
): 'http' | 'https' {
  if (trustProxyHeaders) {
    const xfProto = readHeaderSingle(req.headers['x-forwarded-proto']);
    if (xfProto !== null && xfProto.trim().length > 0) {
      const parts = xfProto.split(',');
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
  private readonly trustedProxyHops: number;
  private readonly maxConnectedSpectators: number | undefined;
  private readonly rooms = new Map<
    string,
    ManagedRoomEntry<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus, TCustomC2S>
  >();
  private readonly pendingOpens = new Map<
    string,
    Promise<
      ManagedRoomEntry<TConfig, TCmd, TJoinReq, TSlotLabel, TMatchStatus, TCustomC2S> | null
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
    const rawMaxRooms = options.maxRooms ?? DEFAULT_MAX_ROOMS;
    if (!Number.isInteger(rawMaxRooms) || rawMaxRooms < 1) {
      throw new RangeError(
        `NodeRoomServer maxRooms must be an integer >= 1, got ${options.maxRooms}`,
      );
    }
    const rawMaxJoinBytes = options.maxJoinJsonBytes ?? MAX_JOIN_JSON_BYTES;
    if (
      !Number.isInteger(rawMaxJoinBytes) ||
      rawMaxJoinBytes < 1 ||
      rawMaxJoinBytes > MAX_JOIN_JSON_BYTES_HARD_LIMIT
    ) {
      throw new RangeError(
        `NodeRoomServer maxJoinJsonBytes must be an integer in 1..${MAX_JOIN_JSON_BYTES_HARD_LIMIT}, got ${options.maxJoinJsonBytes}`,
      );
    }
    const rawTrustedHops = options.trustedProxyHops ?? 1;
    if (!Number.isInteger(rawTrustedHops) || rawTrustedHops < 1) {
      throw new RangeError(
        `NodeRoomServer trustedProxyHops must be an integer >= 1, got ${options.trustedProxyHops}`,
      );
    }
    if (
      options.maxConnectedSpectators !== undefined &&
      (!Number.isInteger(options.maxConnectedSpectators) ||
        options.maxConnectedSpectators < 0)
    ) {
      throw new RangeError(
        `NodeRoomServer maxConnectedSpectators must be an integer >= 0, got ${options.maxConnectedSpectators}`,
      );
    }
    this.maxRooms = rawMaxRooms;
    this.maxJoinJsonBytes = rawMaxJoinBytes;
    this.trustedProxyHops = rawTrustedHops;
    this.maxConnectedSpectators = options.maxConnectedSpectators;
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

    if (this.options.checkRateLimit !== undefined) {
      const clientIp = this.extractClientIp(
        headers.forwardedForHeader ?? null,
        headers.remoteIp ?? undefined,
      );
      const decision = await this.options.checkRateLimit({
        action: 'ws',
        roomId,
        clientIp,
        method: 'GET',
      });
      if (!decision.allowed) {
        return {
          ok: false,
          status: decision.status ?? 429,
          error: decision.message ?? 'Rate limit exceeded',
        };
      }
    }

    const entry = await this.getExistingEntry(roomId);
    if (entry === null) {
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
    if (
      !entry.core.canAcceptAuthenticatedPeer(
        identity,
        this.maxConnectedSpectators,
      )
    ) {
      return {
        ok: false,
        status: 503,
        error: 'Room spectator capacity reached',
      };
    }

    const expectedSubproto = this.options.adapter.protocol.wsSubprotocol;
    const selectedProtocol = hasWsSubprotocol(
      headers.protocolHeader,
      expectedSubproto,
    )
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

    return this.attachAuthenticatedWebSocket(socket, auth);
  }

  /**
   * Attach an upgraded WebSocket using a result already returned by
   * `authenticateWsUpgrade()`, avoiding duplicate token checks and duplicate
   * `checkRateLimit` accounting on HTTP `upgrade` -> `101` flows.
   */
  public attachAuthenticatedWebSocket(
    socket: NodeWebSocketLike,
    auth: Extract<
      NodeWsUpgradeAuthResult<
        TConfig,
        TCmd,
        TJoinReq,
        TSlotLabel,
        TMatchStatus,
        TCustomC2S
      >,
      { readonly ok: true }
    >,
  ): NodeWsAttachResult {
    const { roomId } = auth;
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

    if (
      !entry.core.canAcceptAuthenticatedPeer(
        auth.identity,
        this.maxConnectedSpectators,
        socket,
      )
    ) {
      try {
        socket.close(1008, 'Room spectator capacity reached');
      } catch {
        // Ignore already-closed socket
      }
      return {
        accepted: false,
        status: 503,
        error: 'Room spectator capacity reached',
      };
    }

    const isPlayerSocket = auth.identity.role !== 'spectator';
    if (isPlayerSocket) {
      entry.lastActivityAtMs = this.nowMs();
    }
    entry.sockets.add(socket);

    let closeHandled = false;
    const handleDisconnectOnce = (code: number, reason: string): void => {
      if (closeHandled) return;
      closeHandled = true;
      entry.sockets.delete(socket);
      if (entry.disposed) return;
      if (isPlayerSocket) {
        entry.lastActivityAtMs = this.nowMs();
      }
      entry.core.handlePeerClose(socket, code, reason);
    };

    wireNodeWebSocketEvents(socket, {
      onMessage: (data) => {
        if (entry.disposed || closeHandled) return;
        if (isPlayerSocket) {
          entry.lastActivityAtMs = this.nowMs();
        }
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
   * and `/api/*` `404` sealing). Returns `404` for non-`/api/` paths; use
   * `handleApiFetch()` when composing with static-asset or custom routes.
   */
  public async handleFetch(
    request: Request,
    remoteIp?: string,
  ): Promise<Response> {
    const response = await this.handleApiFetch(request, remoteIp);
    return response ?? jsonNoStoreResponse({ error: 'Not Found' }, 404);
  }

  /**
   * Handle `/api/rooms/:roomId/*` and seal unknown `/api/*` paths with `404`,
   * returning `null` for non-`/api/` paths so callers can fall through to static
   * asset or app handlers (matching Cloudflare `handleRoomEdgeRoute()`).
   */
  public async handleApiFetch(
    request: Request,
    remoteIp?: string,
  ): Promise<Response | null> {
    const url = new URL(request.url);
    return this.handleApiFetchInternal(
      request.method.toUpperCase(),
      url,
      request.headers,
      () => readBoundedRequestBytes(request, this.maxJoinJsonBytes),
      remoteIp,
    );
  }

  private async handleApiFetchInternal(
    method: string,
    url: URL,
    headers: Headers,
    readJoinBodyBytes: () => Promise<Uint8Array | 'too_large'>,
    remoteIp?: string,
  ): Promise<Response | null> {
    if (!url.pathname.startsWith('/api/rooms/')) {
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        return jsonNoStoreResponse({ error: 'Not Found' }, 404);
      }
      return null;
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
      if (method !== 'GET') {
        return jsonNoStoreResponse({ error: 'Method Not Allowed' }, 405);
      }
      return jsonNoStoreResponse(
        { error: 'Expected WebSocket Upgrade via attachWebSocket()' },
        426,
      );
    }

    const isMatchedJoin = parsed.action === 'join' && method === 'POST';
    const isMatchedRead =
      (parsed.action === 'catchup' ||
        parsed.action === 'status' ||
        parsed.action === 'bug-bundle') &&
      method === 'GET';
    if (!isMatchedJoin && !isMatchedRead) {
      return jsonNoStoreResponse({ error: 'Not Found' }, 404);
    }

    if (isMatchedJoin) {
      const origin = headers.get('Origin');
      if (!this.isOriginAllowed(origin, url.origin, false)) {
        return jsonNoStoreResponse(
          { error: 'Cross-origin join request rejected' },
          403,
        );
      }
      if (!isAllowedSecFetchSite(headers.get('Sec-Fetch-Site'))) {
        return jsonNoStoreResponse(
          { error: 'Cross-site join request rejected' },
          403,
        );
      }
      if (!isJsonContentType(headers.get('Content-Type'))) {
        return jsonNoStoreResponse(
          { error: 'Expected Content-Type: application/json' },
          415,
        );
      }
    }

    const clientIpKey = this.resolveClientIp(headers, remoteIp);

    if (this.options.checkRateLimit !== undefined) {
      const rateLimitAction: NodeRoomRateLimitAction =
        parsed.action === 'join'
          ? 'join'
          : parsed.action === 'catchup'
            ? 'catchup'
            : parsed.action === 'status'
              ? 'status'
              : 'bug-bundle';
      const decision = await this.options.checkRateLimit({
        action: rateLimitAction,
        roomId: parsed.roomId,
        clientIp: clientIpKey,
        method,
      });
      if (!decision.allowed) {
        const retryAfter =
          decision.retryAfterSeconds !== undefined
            ? String(Math.max(1, Math.trunc(decision.retryAfterSeconds)))
            : String(secondsUntilNextUtcDay());
        return jsonNoStoreResponse(
          { error: decision.message ?? 'Rate limit exceeded' },
          decision.status ?? 429,
          { 'Retry-After': retryAfter },
        );
      }
    }

    try {
      if (isMatchedJoin) {
        const joinBytes = await readJoinBodyBytes();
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
        if (joinReq.spectator === true) {
          const existingEntry = await this.getExistingEntry(parsed.roomId, true);
          if (existingEntry === null) {
            throw createRoomNotInitializedError(
              `Room "${parsed.roomId}" has not been initialized yet; a player must create it first`,
            );
          }
          try {
            const joinedSpec = await existingEntry.core.createOrJoinRoom(
              parsed.roomId,
              joinReq,
            );
            return jsonNoStoreResponse(joinedSpec);
          } finally {
            existingEntry.activeJoins = Math.max(0, existingEntry.activeJoins - 1);
          }
        }

        const ipHash = await hashClientIp(
          clientIpKey,
          this.options.ipHashSaltPrefix ?? DEFAULT_IP_HASH_SALT_PREFIX,
        );
        let entry = await this.openExistingOrProbeEntry(parsed.roomId, true);
        if (entry === null) {
          // Pre-validate brand-new room config before creating any SQLite file on disk
          const previewCfg = this.options.adapter.createRoomConfig(joinReq);
          const previewPlayers = this.options.adapter.getPlayerCount(previewCfg);
          const maxPlayers = this.options.adapter.protocol.maxPlayers;
          if (
            !Number.isInteger(previewPlayers) ||
            previewPlayers < 1 ||
            previewPlayers > maxPlayers
          ) {
            throw new RangeError(
              `Invalid room playerCount ${previewPlayers} (expected integer in 1..${maxPlayers})`,
            );
          }
          this.options.adapter.protocol.encodeConfig(previewCfg);
          entry = await this.getOrOpenEntry(parsed.roomId, true);
        }
        entry.lastActivityAtMs = this.nowMs();
        try {
          const joined = await entry.core.createOrJoinRoom(
            parsed.roomId,
            joinReq,
            { creatorIpHash: ipHash },
          );
          return jsonNoStoreResponse(joined);
        } finally {
          entry.activeJoins = Math.max(0, entry.activeJoins - 1);
          this.releaseIfUninitialized(parsed.roomId, entry);
        }
      }

      if (parsed.action === 'catchup' && method === 'GET') {
        const readToken = this.extractRequiredReadToken(headers);
        if (readToken === 'missing') {
          return jsonNoStoreResponse(
            { error: 'Missing or malformed session token' },
            401,
          );
        }
        const entry = await this.getExistingEntry(parsed.roomId, true);
        if (entry === null) {
          return readToken !== null
            ? jsonNoStoreResponse({ error: 'Invalid room session token' }, 401)
            : jsonNoStoreResponse(
                { error: 'Room has not been initialized yet; POST /join first' },
                404,
              );
        }
        try {
          const authErr = await this.verifyReadTokenIfRequired(readToken, entry);
          if (authErr !== null) {
            return authErr;
          }
          const catchupOptions = parseCatchupQueryParams(
            url.searchParams.get('ignoreSnapshots'),
            url.searchParams.get('fromTick'),
          );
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
          entry.activeJoins = Math.max(0, entry.activeJoins - 1);
        }
      }

      if (parsed.action === 'status' && method === 'GET') {
        const readToken = this.extractRequiredReadToken(headers);
        if (readToken === 'missing') {
          return jsonNoStoreResponse(
            { error: 'Missing or malformed session token' },
            401,
          );
        }
        const entry = await this.openExistingOrProbeEntry(parsed.roomId, true);
        if (entry === null) {
          return readToken !== null
            ? jsonNoStoreResponse({ error: 'Invalid room session token' }, 401)
            : jsonNoStoreResponse(
                { error: 'Room has not been initialized yet; POST /join first' },
                404,
              );
        }
        try {
          if (entry.core.isInitialized()) {
            const authErr = await this.verifyReadTokenIfRequired(
              readToken,
              entry,
            );
            if (authErr !== null) {
              return authErr;
            }
          } else if (readToken !== null) {
            return jsonNoStoreResponse(
              { error: 'Invalid room session token' },
              401,
            );
          }
          const summary = await entry.core.getRoomInspection();
          return jsonNoStoreResponse(summary);
        } finally {
          entry.activeJoins = Math.max(0, entry.activeJoins - 1);
          this.releaseIfUninitialized(parsed.roomId, entry);
        }
      }

      if (parsed.action === 'bug-bundle' && method === 'GET') {
        const readToken = this.extractRequiredReadToken(headers);
        if (readToken === 'missing') {
          return jsonNoStoreResponse(
            { error: 'Missing or malformed session token' },
            401,
          );
        }
        const entry = await this.getExistingEntry(parsed.roomId, true);
        if (entry === null) {
          return readToken !== null
            ? jsonNoStoreResponse({ error: 'Invalid room session token' }, 401)
            : jsonNoStoreResponse(
                { error: 'Room has not been initialized yet; POST /join first' },
                404,
              );
        }
        try {
          const authErr = await this.verifyReadTokenIfRequired(readToken, entry);
          if (authErr !== null) {
            return authErr;
          }
          const bugBundle = await entry.core.exportBugBundle(parsed.roomId);
          return jsonNoStoreResponse(bugBundle);
        } finally {
          entry.activeJoins = Math.max(0, entry.activeJoins - 1);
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
            this.trustedProxyHops,
          );
          const rawUrl = req.url ?? '/';
          const fullUrl = new URL(
            rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`,
            `${scheme}://${safeHost}`,
          );
          if (fullUrl.origin !== new URL(`${scheme}://${safeHost}`).origin) {
            forceCloseConnection = true;
            response = jsonNoStoreResponse({ error: 'Malformed HTTP request' }, 400);
          } else {
            const headers = new Headers();
            for (const [key, value] of Object.entries(req.headers)) {
              const single = readHeaderSingle(value);
              if (single !== null) {
                headers.set(key, single);
              }
            }

            let bodyConsumed = method === 'GET' || method === 'HEAD';
            const routed = await this.handleApiFetchInternal(
              method,
              fullUrl,
              headers,
              async () => {
                bodyConsumed = true;
                const bodyBytes = await readNodeIncomingBody(
                  req,
                  this.maxJoinJsonBytes,
                );
                if (bodyBytes === 'too_large') {
                  forceCloseConnection = true;
                }
                return bodyBytes;
              },
              req.socket.remoteAddress ?? undefined,
            );
            if (!bodyConsumed) {
              forceCloseConnection = true;
              req.resume();
            }
            response = routed ?? jsonNoStoreResponse({ error: 'Not Found' }, 404);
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
        entry.activeJoins === 0 &&
        entry.core.getConnectedPlayerCount() === 0 &&
        nowMs - entry.lastActivityAtMs >= threshold
      ) {
        for (const socket of [...entry.sockets]) {
          try {
            socket.close(1001, 'Idle room evicted');
          } catch {
            // Ignore closing socket errors
          }
        }
        entry.sockets.clear();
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
    requireOrigin: boolean,
  ): boolean {
    if (originHeader === null) {
      return !requireOrigin;
    }
    const allowList = this.options.allowedOrigins;
    if (allowList !== undefined && allowList.length > 0) {
      return allowList.includes(originHeader);
    }
    if (expectedOrigin === null) {
      return false;
    }
    return originHeader === expectedOrigin;
  }

  private resolveClientIp(headers: Headers, remoteIp?: string): string {
    return this.extractClientIp(headers.get('x-forwarded-for'), remoteIp);
  }

  private extractClientIp(
    forwardedForHeader: string | null | undefined,
    remoteIp?: string,
  ): string {
    if (
      this.options.trustProxyHeaders === true &&
      forwardedForHeader !== null &&
      forwardedForHeader !== undefined &&
      forwardedForHeader.trim().length > 0
    ) {
      const parts = forwardedForHeader.split(',');
      const targetIdx = Math.max(0, parts.length - this.trustedProxyHops);
      let chainValid = true;
      for (let i = targetIdx; i < parts.length; i++) {
        if (extractValidatedIpLiteral(parts[i] ?? '') === null) {
          chainValid = false;
          break;
        }
      }
      if (chainValid) {
        const chosen = extractValidatedIpLiteral(parts[targetIdx] ?? '');
        if (chosen !== null) {
          return normalizeClientIpForRateLimit(chosen);
        }
      }
    }
    if (remoteIp !== undefined && remoteIp.trim().length > 0) {
      const validRemote = extractValidatedIpLiteral(remoteIp);
      return normalizeClientIpForRateLimit(validRemote ?? remoteIp);
    }
    return '127.0.0.1';
  }

  private extractRequiredReadToken(headers: Headers): string | null | 'missing' {
    if (this.options.requireAuthOnRead !== true) {
      return null;
    }
    return extractBearerToken(headers.get('Authorization')) ?? 'missing';
  }

  private async verifyReadTokenIfRequired(
    token: string | null,
    entry: ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >,
  ): Promise<Response | null> {
    if (token === null) {
      return null;
    }
    const identity = await entry.core.authenticateSessionToken(token);
    if (identity === null) {
      return jsonNoStoreResponse({ error: 'Invalid room session token' }, 401);
    }
    return null;
  }

  private async openExistingOrProbeEntry(
    roomId: string,
    acquireJoinRef = false,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    > | null
  > {
    if (this.closed) {
      throw new Error('NodeRoomServer has been closed');
    }
    const existing = this.rooms.get(roomId);
    if (existing !== undefined) {
      if (acquireJoinRef) {
        existing.activeJoins += 1;
      }
      return existing;
    }
    if (this.options.roomExists !== undefined) {
      const exists = await this.options.roomExists(roomId);
      if (!exists) {
        return null;
      }
    }
    return this.openEntryInternal(roomId, false, acquireJoinRef);
  }

  private async getExistingEntry(
    roomId: string,
    acquireJoinRef = false,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    > | null
  > {
    const opened = await this.openExistingOrProbeEntry(roomId, acquireJoinRef);
    if (opened === null) {
      return null;
    }
    if (!opened.core.isInitialized()) {
      if (acquireJoinRef) {
        opened.activeJoins = Math.max(0, opened.activeJoins - 1);
      }
      this.releaseIfUninitialized(roomId, opened);
      return null;
    }
    return opened;
  }

  private async getOrOpenEntry(
    roomId: string,
    acquireJoinRef = false,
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
    const opened = await this.openEntryInternal(roomId, true, acquireJoinRef);
    if (opened === null) {
      throw new Error(
        `openRoomSql returned null for room "${roomId}" with createIfMissing=true`,
      );
    }
    return opened;
  }

  private async openEntryInternal(
    roomId: string,
    createIfMissing: boolean,
    acquireJoinRef = false,
  ): Promise<
    ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    > | null
  > {
    while (true) {
      if (this.closed) {
        throw new Error('NodeRoomServer has been closed');
      }
      const existing = this.rooms.get(roomId);
      if (existing !== undefined) {
        if (acquireJoinRef) {
          existing.activeJoins += 1;
        }
        return existing;
      }
      const inflight = this.pendingOpens.get(roomId);
      if (inflight !== undefined) {
        const resolved = await inflight;
        if (resolved !== null && !resolved.disposed) {
          if (acquireJoinRef) {
            resolved.activeJoins += 1;
          }
          return resolved;
        }
        if (!createIfMissing) {
          return null;
        }
        continue;
      }
      break;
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
      const openedSql = await this.options.openRoomSql(roomId, {
        createIfMissing,
      });
      if (openedSql === null) {
        return null;
      }
      const sqlPort = isManagedRoomSqlPort(openedSql)
        ? openedSql.port
        : openedSql;
      const closeSql = isManagedRoomSqlPort(openedSql)
        ? () => openedSql.close()
        : null;
      const removeUninitializedRef = isManagedRoomSqlPort(openedSql)
        ? openedSql.removeUninitialized
        : undefined;
      const removeUninitializedSql =
        removeUninitializedRef !== undefined
          ? () => removeUninitializedRef.call(openedSql)
          : null;

      if (this.closed) {
        if (removeUninitializedSql !== null) {
          removeUninitializedSql();
        } else {
          closeSql?.();
        }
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
        const serverSetTimer = this.options.setTimer;
        const serverClearTimer = this.options.clearTimer;
        if ((serverSetTimer === undefined) !== (serverClearTimer === undefined)) {
          throw new TypeError(
            'NodeRoomServerOptions must provide both setTimer and clearTimer together',
          );
        }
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
          ...(this.options.nowMs !== undefined
            ? { nowMs: this.options.nowMs }
            : {}),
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
            ...(serverSetTimer !== undefined && serverClearTimer !== undefined
              ? {
                  setTimer: serverSetTimer,
                  clearTimer: serverClearTimer,
                }
              : {}),
          },
        });
        core.rehydrateFromStorageSync();
      } catch (err: unknown) {
        try {
          if (createIfMissing && removeUninitializedSql !== null) {
            removeUninitializedSql();
          } else {
            closeSql?.();
          }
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
        removeUninitializedSql,
        activeJoins: acquireJoinRef ? 1 : 0,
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
      entry.activeJoins === 0 &&
      !entry.core.isInitialized() &&
      entry.sockets.size === 0 &&
      this.rooms.get(roomId) === entry
    ) {
      this.disposeEntry(roomId, entry, true);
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
    unlinkUninitialized = false,
  ): void {
    entry.disposed = true;
    this.rooms.delete(roomId);
    entry.core.dispose();
    try {
      if (
        unlinkUninitialized &&
        !entry.core.isInitialized() &&
        entry.removeUninitializedSql !== null
      ) {
        entry.removeUninitializedSql();
      } else {
        entry.closeSql?.();
      }
    } catch {
      // Continue cleanup of remaining rooms during shutdown/eviction
    }
  }
}
