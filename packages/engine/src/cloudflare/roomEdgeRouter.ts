import type { BaseJoinRoomRequest } from '../protocol/index.ts';
import {
  DEFAULT_IP_HASH_SALT_PREFIX,
  normalizeClientIpForRateLimit,
} from '../room/roomHelpers.ts';
import type { SocketAttachment } from '../room/roomHelpers.ts';
import {
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  MAX_BOUNDED_REQUEST_BYTES_LIMIT,
  MAX_JOIN_JSON_BYTES,
  NO_INDEX_ROBOTS_TAG,
  applyRoomSecurityHeaders,
  dispatchRoomHttpRoute,
  isJsonContentType,
  isNullBodyHttpStatus,
  parseRoomApiRoute,
  readBoundedStreamBytes,
} from '../room/roomHttpCore.ts';
import type { ParsedRoomApiRoute } from '../room/roomHttpCore.ts';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
} from './lockstepRoomDO.ts';

export {
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  MAX_JOIN_JSON_BYTES,
  NO_INDEX_ROBOTS_TAG,
  isJsonContentType,
  parseRoomApiRoute,
};
export type { ParsedRoomApiRoute };

export interface EdgeRateLimiterLike {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

export interface RoomEdgeStubLike<
  TJoinReq = BaseJoinRoomRequest,
  TJoinRes = unknown,
  TInspection = unknown,
  TBugBundle = unknown,
> {
  fetch(request: Request): Promise<Response>;
  createOrJoinRoom(
    roomId: string,
    request: TJoinReq,
    options?: CreateOrJoinRoomOptions,
  ): Promise<TJoinRes>;
  getCatchupBundleBytes(options?: CatchupQueryOptions): Promise<Uint8Array>;
  getRoomInspection(): Promise<TInspection>;
  exportBugBundle(roomId: string): Promise<TBugBundle>;
  authenticateSessionToken?(
    sessionToken: string,
  ): Promise<SocketAttachment | null>;
}

export interface RoomEdgeRouteOptions<
  TJoinReq = BaseJoinRoomRequest,
  TJoinRes = unknown,
  TInspection = unknown,
  TBugBundle = unknown,
> {
  readonly getRoomStub: (
    roomId: string,
  ) => RoomEdgeStubLike<TJoinReq, TJoinRes, TInspection, TBugBundle>;
  readonly parseJoinRequest: (rawBody: unknown) => TJoinReq;
  readonly ipHashSaltPrefix?: string;
  readonly joinRateLimiter?: EdgeRateLimiterLike | undefined;
  readonly roomApiRateLimiter?: EdgeRateLimiterLike | undefined;
  readonly maxJoinJsonBytes?: number;
  readonly rateLimitRetryAfterSec?: string;
  /**
   * Require a valid room session `Authorization: Bearer <token>` on read endpoints
   * (`GET /catchup`, `/status`, `/bug-bundle`). Defaults to `false` (public-by-roomId).
   */
  readonly requireAuthOnRead?: boolean;
}

/**
 * Wrap any non-101 Worker HTTP response with `X-Robots-Tag: noindex, nofollow, noarchive`
 * and `X-Content-Type-Options: nosniff`, preserving `101 Switching Protocols` WebSocket upgrades
 * and null-body status codes (`204`, `205`, `304`).
 */
export function withEdgeSecurityHeaders(response: Response): Response {
  if (response.status === 101) {
    return response;
  }
  const headers = new Headers(response.headers);
  applyRoomSecurityHeaders(headers);
  const body = isNullBodyHttpStatus(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Return a JSON response with `Cache-Control: no-store` and optional extra headers. */
export function jsonNoStore(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(payload, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  });
}

/**
 * Seal any unmatched `/api` or `/api/*` pathname with a `404` `no-store` JSON response
 * so unmatched API requests never fall through to SPA static assets.
 */
export function sealUnmatchedApiRoute(pathname: string): Response | null {
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return jsonNoStore({ error: 'Not Found' }, 404);
  }
  return null;
}

/** Normalize the incoming client IP from `CF-Connecting-IP` (fallback `127.0.0.1`). */
export function resolveClientIpKey(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp !== undefined && cfIp.length > 0) {
    return normalizeClientIpForRateLimit(cfIp);
  }
  return '127.0.0.1';
}

/** Fail-open check against an optional Cloudflare Worker rate limiter binding. */
export async function checkEdgeRateLimit(
  limiter: EdgeRateLimiterLike | undefined,
  key: string,
): Promise<boolean> {
  if (limiter === undefined) {
    return true;
  }
  try {
    const outcome = await limiter.limit({ key });
    return outcome.success;
  } catch (err: unknown) {
    console.error({
      event: 'edge_rate_limit_error',
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}

/** Stream a request body up to `maxBytes`, canceling early and returning `'too_large'` if exceeded. */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | 'too_large'> {
  return readBoundedStreamBytes(request, maxBytes, 'readBoundedBytes');
}

/**
 * Handle `/api/rooms/:roomId/{ws,join,catchup,status,bug-bundle}` at the Cloudflare Worker edge
 * with Origin/CSRF/Content-Type/token pre-gates, bounded JSON body reads, optional per-IP rate
 * limiters, salted IP hashing, and `[ROOM_*]` DO RPC error tag stripping (`0` ambient `Env`).
 *
 * Returns `null` when `url.pathname` does not start with `/api/rooms/`.
 */
export async function handleRoomEdgeRoute<
  TJoinReq = BaseJoinRoomRequest,
  TJoinRes = unknown,
  TInspection = unknown,
  TBugBundle = unknown,
>(
  request: Request,
  url: URL,
  options: RoomEdgeRouteOptions<TJoinReq, TJoinRes, TInspection, TBugBundle>,
): Promise<Response | null> {
  const maxJoinBytes = options.maxJoinJsonBytes ?? MAX_JOIN_JSON_BYTES;
  if (
    !Number.isInteger(maxJoinBytes) ||
    maxJoinBytes < 1 ||
    maxJoinBytes > MAX_BOUNDED_REQUEST_BYTES_LIMIT
  ) {
    throw new RangeError(
      `RoomEdgeRouteOptions maxJoinJsonBytes must be an integer in 1..${MAX_BOUNDED_REQUEST_BYTES_LIMIT}, got ${String(options.maxJoinJsonBytes)}`,
    );
  }

  const retryAfterSec =
    options.rateLimitRetryAfterSec ?? EDGE_RATE_LIMIT_RETRY_AFTER_SEC;

  return dispatchRoomHttpRoute<TJoinReq, Response>({
    method: request.method,
    url,
    headers: request.headers,
    ipHashSaltPrefix: options.ipHashSaltPrefix ?? DEFAULT_IP_HASH_SALT_PREFIX,
    requireAuthOnRead: options.requireAuthOnRead,
    resolveClientIpKey: () => resolveClientIpKey(request),
    readJoinBodyBytes: () => readBoundedBytes(request, maxJoinBytes),
    parseJoinRequest: options.parseJoinRequest,
    checkRateLimit: async ({ action, clientIpKey }) => {
      const isJoin = action === 'join';
      const allowed = await checkEdgeRateLimit(
        isJoin ? options.joinRateLimiter : options.roomApiRateLimiter,
        isJoin ? `join:${clientIpKey}` : `room-api:${clientIpKey}`,
      );
      if (allowed) {
        return { allowed: true };
      }
      return {
        allowed: false,
        status: 429,
        error: isJoin
          ? 'Too many room join requests; please try again shortly.'
          : 'Too many room requests; please try again shortly.',
        retryAfterSec,
      };
    },
    handleWs: async ({ roomId }) => {
      const stub = options.getRoomStub(roomId);
      return stub.fetch(request);
    },
    handleJoin: async ({ roomId, joinReq, getCreatorIpHash }) => {
      const ipHash = await getCreatorIpHash();
      const stub = options.getRoomStub(roomId);
      const joined = await stub.createOrJoinRoom(roomId, joinReq, {
        creatorIpHash: ipHash,
      });
      return jsonNoStore(joined);
    },
    handleRead: async ({ action, roomId, readToken, catchupOptions }) => {
      const stub = options.getRoomStub(roomId);
      if (readToken !== null) {
        if (stub.authenticateSessionToken === undefined) {
          return jsonNoStore(
            { error: 'Room stub does not support read authentication' },
            500,
          );
        }
        const identity = await stub.authenticateSessionToken(readToken);
        if (identity === null) {
          return jsonNoStore({ error: 'Invalid room session token' }, 401);
        }
      }

      if (action === 'catchup') {
        const bytes = await stub.getCatchupBundleBytes(catchupOptions);
        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store',
          },
        });
      }

      if (action === 'status') {
        const summary = await stub.getRoomInspection();
        return jsonNoStore(summary);
      }

      const bugBundle = await stub.exportBugBundle(roomId);
      return jsonNoStore(bugBundle);
    },
    jsonResponse: jsonNoStore,
    onRpcError: ({ roomId, action, code, error }) => {
      console.error({
        event: 'room_do_rpc_error',
        roomId,
        action,
        code,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
}
