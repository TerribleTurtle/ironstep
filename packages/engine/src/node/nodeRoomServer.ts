import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidRoomId } from '../protocol/index.ts';
import type {
  BaseJoinRoomRequest,
  DefaultDigestSlotLabel,
} from '../protocol/index.ts';
import type { RoomLockstepAdapter } from '../room/hostPort.ts';
import { createUninitializedRoomInspection } from '../room/lockstepRoomCore.ts';
import type { LockstepRoomCore } from '../room/lockstepRoomCore.ts';
import {
  DEFAULT_IP_HASH_SALT_PREFIX,
  createRoomNotInitializedError,
  extractBearerToken,
  hashClientIp,
  normalizeClientIpForRateLimit,
  parseRoomRpcError,
} from '../room/roomHelpers.ts';
import type { SocketAttachment } from '../room/roomHelpers.ts';
import {
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  MAX_BOUNDED_REQUEST_BYTES_LIMIT,
  MAX_JOIN_JSON_BYTES,
  extractWsAuthToken,
  formatRoomRpcHttpError,
  isOriginAllowed,
  parseCatchupQueryParams,
  parseRoomApiRoute,
  readBoundedStreamBytes,
  selectTrustedProxyHop,
  selectWsSubprotocol,
  validateJoinRequestHeaders,
} from '../room/roomHttpCore.ts';
import type { RoomSqlPort } from '../room/sqlPort.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  FETCH_ALLOWED_METHODS,
  extractValidatedIpLiteral,
  jsonNoStoreResponse,
  readCommaJoinedHeader,
  readNodeIncomingBody,
  resolveNodeRequestScheme,
  sanitizeHostHeader,
  withNodeSecurityHeaders,
} from './nodeHttpUtil.ts';
import { NodeRoomRegistry } from './nodeRoomRegistry.ts';
import type { ManagedRoomEntry } from './nodeRoomRegistry.ts';
import type { ManagedRoomSqlPort } from './sqlitePort.ts';
import {
  NODE_WS_READY_STATE_OPEN,
  wireNodeWebSocketEvents,
} from './wsBridge.ts';
import type { NodeWebSocketLike } from './wsBridge.ts';

const DEFAULT_MAX_ROOMS = 256 as const;
const DEFAULT_RETRY_AFTER_SECONDS = Number.parseInt(
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  10,
);
const PINNED_UPGRADE_ARMED = new WeakSet<object>();
const PINNED_AUTH_LEASES = new WeakMap<object, () => void>();

/**
 * Internal package-only hook arming a 1-shot `activeJoins` pin for the immediate next
 * `authenticateWsUpgrade()` call on a `NodeRoomServer` instance.
 */
export function armNextNodeWsUpgradePin(roomServer: object): void {
  PINNED_UPGRADE_ARMED.add(roomServer);
}

/**
 * Release any `activeJoins` pin attached to an authenticated `NodeWsUpgradeAuthResult`.
 */
export function releaseNodeWsUpgradePin(auth: object | null | undefined): void {
  if (auth === null || auth === undefined) {
    return;
  }
  const release = PINNED_AUTH_LEASES.get(auth);
  if (release !== undefined) {
    PINNED_AUTH_LEASES.delete(auth);
    release();
  }
}

function resolveRateLimitRetryAfterSeconds(
  retryAfterSeconds: number | undefined,
): number {
  if (
    retryAfterSeconds !== undefined &&
    Number.isFinite(retryAfterSeconds)
  ) {
    return Math.max(1, Math.trunc(retryAfterSeconds));
  }
  return DEFAULT_RETRY_AFTER_SECONDS;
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
      readonly retryAfterSeconds?: number;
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
  /** Maximum raw snapshot size accepted by rooms (`1,024..NET_TUNING.maxChunkedSnapshotBytes`, defaults to `4 MiB`). */
  readonly maxSnapshotBytes?: number;
  /** Optional idle eviction threshold in milliseconds for `evictIdleRooms()`. */
  readonly idleEvictMs?: number;
  readonly nowMs?: () => number;
  /** Optional timer scheduler override forwarded to `LockstepRoomCore` for deterministic simulations. */
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  /** Optional timer cancellation companion to `setTimer`. */
  readonly clearTimer?: (handle: unknown) => void;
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
  private readonly maxJoinJsonBytes: number;
  private readonly trustedProxyHops: number;
  private readonly maxConnectedSpectators: number | undefined;
  private readonly registry: NodeRoomRegistry<
    TConfig,
    TCmd,
    TJoinReq,
    TSlotLabel,
    TMatchStatus,
    TCustomC2S
  >;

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
      rawMaxJoinBytes > MAX_BOUNDED_REQUEST_BYTES_LIMIT
    ) {
      throw new RangeError(
        `NodeRoomServer maxJoinJsonBytes must be an integer in 1..${MAX_BOUNDED_REQUEST_BYTES_LIMIT}, got ${options.maxJoinJsonBytes}`,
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
    this.maxJoinJsonBytes = rawMaxJoinBytes;
    this.trustedProxyHops = rawTrustedHops;
    this.maxConnectedSpectators = options.maxConnectedSpectators;
    this.registry = new NodeRoomRegistry({
      adapter: options.adapter,
      openRoomSql: options.openRoomSql,
      roomExists: options.roomExists,
      maxRooms: rawMaxRooms,
      maxConnectedSpectators: options.maxConnectedSpectators,
      maxSnapshotBytes: options.maxSnapshotBytes,
      idleEvictMs: options.idleEvictMs,
      nowMs: options.nowMs,
      setTimer: options.setTimer,
      clearTimer: options.clearTimer,
    });
  }

  public get activeRoomCount(): number {
    return this.registry.activeRoomCount;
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
    return this.registry.getRoomCore(roomId);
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
    const entry = await this.registry.getOrOpenEntry(roomId);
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
    const holdPinOnSuccess = PINNED_UPGRADE_ARMED.delete(this);
    const { auth, releasePin } = await this.authenticateWsUpgradeInternal(
      roomId,
      headers,
      holdPinOnSuccess,
    );
    if (holdPinOnSuccess && auth.ok) {
      PINNED_AUTH_LEASES.set(auth, releasePin);
    }
    return auth;
  }

  private async authenticateWsUpgradeInternal(
    roomId: string,
    headers: NodeWsUpgradeHeaders,
    holdPinOnSuccess: boolean,
  ): Promise<{
    readonly auth: NodeWsUpgradeAuthResult<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    >;
    readonly releasePin: () => void;
  }> {
    const noopRelease = (): void => {};
    if (!isValidRoomId(roomId)) {
      return {
        auth: {
          ok: false,
          status: 400,
          error: 'Invalid roomId (expected 3..32 [A-Za-z0-9_-] chars)',
        },
        releasePin: noopRelease,
      };
    }

    if (
      !isOriginAllowed(
        headers.originHeader ?? null,
        headers.expectedOrigin ?? null,
        true,
        this.options.allowedOrigins,
      )
    ) {
      return {
        auth: {
          ok: false,
          status: 403,
          error: 'Cross-origin WebSocket upgrade rejected',
        },
        releasePin: noopRelease,
      };
    }

    const token = extractWsAuthToken(
      headers.protocolHeader,
      headers.authorizationHeader,
    );
    if (token === null) {
      return {
        auth: {
          ok: false,
          status: 401,
          error: 'Missing or malformed session token',
        },
        releasePin: noopRelease,
      };
    }

    if (this.options.checkRateLimit !== undefined) {
      const clientIp = this.extractClientIp(
        headers.forwardedForHeader ?? null,
        headers.remoteIp ?? undefined,
      );
      const decision = await this.evaluateRateLimit({
        action: 'ws',
        roomId,
        clientIp,
        method: 'GET',
      });
      if (!decision.allowed) {
        return {
          auth: {
            ok: false,
            status: decision.status ?? 429,
            error: decision.message ?? 'Rate limit exceeded',
            retryAfterSeconds: resolveRateLimitRetryAfterSeconds(
              decision.retryAfterSeconds,
            ),
          },
          releasePin: noopRelease,
        };
      }
    }

    let entry: ManagedRoomEntry<
      TConfig,
      TCmd,
      TJoinReq,
      TSlotLabel,
      TMatchStatus,
      TCustomC2S
    > | null;
    try {
      entry = await this.registry.getExistingEntry(roomId, true);
    } catch (err: unknown) {
      const rpcErr = parseRoomRpcError(err);
      if (
        rpcErr.code === 'ROOM_CAPACITY_LIMITED' ||
        rpcErr.code === 'ROOM_RATE_LIMITED'
      ) {
        return {
          auth: {
            ok: false,
            status: rpcErr.status === 429 ? 429 : 503,
            error: rpcErr.message,
            retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
          },
          releasePin: noopRelease,
        };
      }
      if (rpcErr.code === 'ROOM_NOT_INITIALIZED') {
        return {
          auth: {
            ok: false,
            status: 404,
            error: rpcErr.message,
          },
          releasePin: noopRelease,
        };
      }
      throw err;
    }
    if (entry === null) {
      return {
        auth: {
          ok: false,
          status: 404,
          error: 'Room has not been initialized yet; POST /join first',
        },
        releasePin: noopRelease,
      };
    }

    const pinnedEntry = entry;
    let transferredPin = false;
    try {
      const identity = await pinnedEntry.core.authenticateSessionToken(token);
      if (pinnedEntry.disposed) {
        return {
          auth: {
            ok: false,
            status: 503,
            error: 'Room unavailable',
            retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
          },
          releasePin: noopRelease,
        };
      }
      if (identity === null) {
        return {
          auth: {
            ok: false,
            status: 401,
            error: 'Invalid room session token',
          },
          releasePin: noopRelease,
        };
      }
      if (
        !pinnedEntry.core.canAcceptAuthenticatedPeer(
          identity,
          this.maxConnectedSpectators,
        )
      ) {
        return {
          auth: {
            ok: false,
            status: 503,
            error: 'Room spectator capacity reached',
            retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
          },
          releasePin: noopRelease,
        };
      }

      const selectedProtocol = selectWsSubprotocol(
        headers.protocolHeader,
        this.options.adapter.protocol.wsSubprotocol,
      );

      if (!holdPinOnSuccess) {
        return {
          auth: {
            ok: true,
            roomId,
            core: pinnedEntry.core,
            identity,
            selectedProtocol,
          },
          releasePin: noopRelease,
        };
      }

      transferredPin = true;
      let released = false;
      const releasePin = (): void => {
        if (released) return;
        released = true;
        pinnedEntry.activeJoins = Math.max(0, pinnedEntry.activeJoins - 1);
      };
      return {
        auth: {
          ok: true,
          roomId,
          core: pinnedEntry.core,
          identity,
          selectedProtocol,
        },
        releasePin,
      };
    } finally {
      if (!transferredPin) {
        pinnedEntry.activeJoins = Math.max(0, pinnedEntry.activeJoins - 1);
      }
    }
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
    let releasePin: () => void;
    try {
      const lease = await this.authenticateWsUpgradeInternal(
        roomId,
        headers,
        true,
      );
      auth = lease.auth;
      releasePin = lease.releasePin;
    } catch (err: unknown) {
      try {
        socket.close(1011, 'Internal Server Error');
      } catch {
        // Ignore already-closed socket
      }
      throw err;
    }

    try {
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
    } finally {
      releasePin();
    }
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

    const entry = this.registry.getEntry(roomId);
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
      entry.lastActivityAtMs = this.registry.nowMs();
    }
    entry.sockets.add(socket);

    let closeHandled = false;
    const handleDisconnectOnce = (code: number, reason: string): void => {
      if (closeHandled) return;
      closeHandled = true;
      entry.sockets.delete(socket);
      if (entry.disposed) return;
      if (isPlayerSocket) {
        entry.lastActivityAtMs = this.registry.nowMs();
      }
      entry.core.handlePeerClose(socket, code, reason);
    };

    wireNodeWebSocketEvents(socket, {
      onMessage: (data) => {
        if (entry.disposed || closeHandled) return;
        if (isPlayerSocket) {
          entry.lastActivityAtMs = this.registry.nowMs();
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
    releaseNodeWsUpgradePin(auth);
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
      () =>
        readBoundedStreamBytes(
          request,
          this.maxJoinJsonBytes,
          'readBoundedRequestBytes',
        ),
      remoteIp,
    );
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
        const safeHost = sanitizeHostHeader(
          readCommaJoinedHeader(req.headers.host),
        );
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
              const single = readCommaJoinedHeader(value);
              if (single !== null) {
                headers.set(key, single);
              }
            }

            let bodyConsumed = method === 'GET';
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
  public evictIdleRooms(nowMs: number = this.registry.nowMs()): number {
    return this.registry.evictIdleRooms(nowMs);
  }

  /**
   * Gracefully shut down every active room, closing connected peers (`1001`),
   * clearing metronome/lobby timers, and closing managed SQLite handles.
   */
  public async close(): Promise<void> {
    await this.registry.close();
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

    if (!FETCH_ALLOWED_METHODS.has(method)) {
      return jsonNoStoreResponse({ error: 'Method Not Allowed' }, 405);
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
      const headerErr = validateJoinRequestHeaders(
        headers,
        url.origin,
        this.options.allowedOrigins,
      );
      if (headerErr !== null) {
        return jsonNoStoreResponse({ error: headerErr.error }, headerErr.status);
      }
    }

    const clientIpKey = this.extractClientIp(
      headers.get('x-forwarded-for'),
      remoteIp,
    );

    if (this.options.checkRateLimit !== undefined) {
      const rateLimitAction: NodeRoomRateLimitAction =
        parsed.action === 'join'
          ? 'join'
          : parsed.action === 'catchup'
            ? 'catchup'
            : parsed.action === 'status'
              ? 'status'
              : 'bug-bundle';
      const decision = await this.evaluateRateLimit({
        action: rateLimitAction,
        roomId: parsed.roomId,
        clientIp: clientIpKey,
        method,
      });
      if (!decision.allowed) {
        const retryAfter = String(
          resolveRateLimitRetryAfterSeconds(decision.retryAfterSeconds),
        );
        return jsonNoStoreResponse(
          { error: decision.message ?? 'Rate limit exceeded' },
          decision.status ?? 429,
          { 'Retry-After': retryAfter },
        );
      }
    }

    try {
      if (isMatchedJoin) {
        return await this.handleJoinAction(
          parsed.roomId,
          clientIpKey,
          readJoinBodyBytes,
        );
      }

      if (
        parsed.action === 'catchup' ||
        parsed.action === 'status' ||
        parsed.action === 'bug-bundle'
      ) {
        return await this.handleReadAction(
          parsed.action,
          parsed.roomId,
          url,
          headers,
        );
      }

      return jsonNoStoreResponse({ error: 'Not Found' }, 404);
    } catch (err: unknown) {
      const rpcErr = formatRoomRpcHttpError(err);
      if (rpcErr.status >= 500) {
        console.error({
          event: 'node_room_rpc_error',
          roomId: parsed.roomId,
          action: parsed.action,
          code: rpcErr.code,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return jsonNoStoreResponse(
        { error: rpcErr.message },
        rpcErr.status,
        rpcErr.extraHeaders,
      );
    }
  }

  private async handleJoinAction(
    roomId: string,
    clientIpKey: string,
    readJoinBodyBytes: () => Promise<Uint8Array | 'too_large'>,
  ): Promise<Response> {
    const joinBytes = await readJoinBodyBytes();
    if (joinBytes === 'too_large') {
      return jsonNoStoreResponse({ error: 'Join request payload too large' }, 413);
    }

    let body: unknown = {};
    if (joinBytes.byteLength > 0) {
      const text = new TextDecoder().decode(joinBytes);
      if (text.trim().length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          return jsonNoStoreResponse(
            { error: 'Invalid JSON in join request body' },
            400,
          );
        }
      }
    }
    let joinReq: TJoinReq;
    try {
      joinReq = this.options.parseJoinRequest(body);
    } catch (err: unknown) {
      const msg =
        err instanceof RangeError ||
        err instanceof TypeError ||
        err instanceof SyntaxError
          ? err.message
          : 'Invalid join request payload';
      return jsonNoStoreResponse({ error: msg }, 400);
    }
    if (joinReq.spectator === true) {
      const existingEntry = await this.registry.getExistingEntry(roomId, true);
      if (existingEntry === null) {
        throw createRoomNotInitializedError(
          `Room "${roomId}" has not been initialized yet; a player must create it first`,
        );
      }
      try {
        const joinedSpec = await existingEntry.core.createOrJoinRoom(
          roomId,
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
    let entry = await this.registry.openExistingOrProbeEntry(roomId, true);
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
      entry = await this.registry.getOrOpenEntry(roomId, true);
    }
    entry.lastActivityAtMs = this.registry.nowMs();
    try {
      const joined = await entry.core.createOrJoinRoom(roomId, joinReq, {
        creatorIpHash: ipHash,
      });
      return jsonNoStoreResponse(joined);
    } finally {
      entry.activeJoins = Math.max(0, entry.activeJoins - 1);
      this.registry.releaseIfUninitialized(roomId, entry);
    }
  }

  private async handleReadAction(
    action: 'catchup' | 'status' | 'bug-bundle',
    roomId: string,
    url: URL,
    headers: Headers,
  ): Promise<Response> {
    const readToken = this.extractRequiredReadToken(headers);
    if (readToken === 'missing') {
      return jsonNoStoreResponse(
        { error: 'Missing or malformed session token' },
        401,
      );
    }
    const allowUninitialized = action === 'status';
    const entry = allowUninitialized
      ? await this.registry.openExistingOrProbeEntry(roomId, true)
      : await this.registry.getExistingEntry(roomId, true);
    if (entry === null) {
      if (readToken !== null) {
        return jsonNoStoreResponse({ error: 'Invalid room session token' }, 401);
      }
      if (action === 'status') {
        return jsonNoStoreResponse(
          createUninitializedRoomInspection({
            simVersion: this.options.adapter.simVersion,
            matchStatus: this.options.adapter.activeMatchStatus,
          }),
        );
      }
      return jsonNoStoreResponse(
        { error: 'Room has not been initialized yet; POST /join first' },
        404,
      );
    }
    try {
      if (allowUninitialized && !entry.core.isInitialized()) {
        if (readToken !== null) {
          return jsonNoStoreResponse({ error: 'Invalid room session token' }, 401);
        }
      } else {
        const authErr = await this.verifyReadTokenIfRequired(readToken, entry);
        if (authErr !== null) {
          return authErr;
        }
      }

      if (action === 'catchup') {
        const catchupOptions = parseCatchupQueryParams(
          url.searchParams.get('ignoreSnapshots'),
          url.searchParams.get('fromTick'),
          url.searchParams.get('snapshotCompression'),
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
      }

      if (action === 'status') {
        const summary = await entry.core.getRoomInspection();
        return jsonNoStoreResponse(summary);
      }

      const bugBundle = await entry.core.exportBugBundle(roomId);
      return jsonNoStoreResponse(bugBundle);
    } finally {
      entry.activeJoins = Math.max(0, entry.activeJoins - 1);
      if (allowUninitialized) {
        this.registry.releaseIfUninitialized(roomId, entry);
      }
    }
  }

  private async evaluateRateLimit(
    input: NodeRoomRateLimitInput,
  ): Promise<NodeRoomRateLimitDecision> {
    if (this.options.checkRateLimit === undefined) {
      return { allowed: true };
    }
    try {
      return await this.options.checkRateLimit(input);
    } catch (err: unknown) {
      console.error({
        event: 'node_rate_limit_error',
        action: input.action,
        roomId: input.roomId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { allowed: true };
    }
  }

  private extractClientIp(
    forwardedForHeader: string | null | undefined,
    remoteIp?: string,
  ): string {
    if (this.options.trustProxyHeaders === true) {
      const chosen = selectTrustedProxyHop(
        forwardedForHeader,
        this.trustedProxyHops,
        extractValidatedIpLiteral,
      );
      if (chosen !== null) {
        return normalizeClientIpForRateLimit(chosen);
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
}
