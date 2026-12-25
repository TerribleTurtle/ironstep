import { extractWsSessionToken } from '../protocol/index.ts';
import type { BaseJoinRoomRequest } from '../protocol/index.ts';
import {
  DEFAULT_IP_HASH_SALT_PREFIX,
  extractBearerToken,
  hashClientIp,
  normalizeClientIpForRateLimit,
  parseRoomRpcError,
} from '../room/roomHelpers.ts';
import type { SocketAttachment } from '../room/roomHelpers.ts';
import {
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  MAX_JOIN_JSON_BYTES,
  NO_INDEX_ROBOTS_TAG,
  isAllowedSecFetchSite,
  isJsonContentType,
  parseCatchupQueryParams,
  parseRoomApiRoute,
} from '../room/roomHttpCore.ts';
import type { ParsedRoomApiRoute } from '../room/roomHttpCore.ts';
import { secondsUntilNextUtcDay } from '../room/roomTime.ts';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
} from './lockstepRoomDO.ts';

const MAX_BOUNDED_REQUEST_BYTES_LIMIT = 16 * 1024 * 1024;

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
  readonly extractWsToken?: (request: Request) => string | null;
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
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `readBoundedBytes maxBytes must be an integer >= 0, got ${String(maxBytes)}`,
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

  if (!url.pathname.startsWith('/api/rooms/')) {
    return null;
  }

  const parsed = parseRoomApiRoute(url.pathname);
  if (parsed === null) {
    return jsonNoStore(
      {
        error:
          'Invalid room route or roomId (expected 3..32 [A-Za-z0-9_-] chars)',
      },
      400,
    );
  }

  const clientIpKey = resolveClientIpKey(request);
  const retryAfterSec =
    options.rateLimitRetryAfterSec ?? EDGE_RATE_LIMIT_RETRY_AFTER_SEC;

  // Validate WebSocket upgrades at the Worker edge before waking a Durable Object
  if (parsed.action === 'ws') {
    if (request.method !== 'GET') {
      return jsonNoStore({ error: 'Method Not Allowed' }, 405);
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return jsonNoStore(
        { error: 'Expected Upgrade: websocket header' },
        426,
      );
    }
    if (request.headers.get('Origin') !== url.origin) {
      return jsonNoStore(
        { error: 'Cross-origin WebSocket upgrade rejected' },
        403,
      );
    }
    const sessionToken =
      options.extractWsToken !== undefined
        ? options.extractWsToken(request)
        : (extractWsSessionToken(
            request.headers.get('Sec-WebSocket-Protocol'),
          ) ?? extractBearerToken(request.headers.get('Authorization')));
    if (sessionToken === null) {
      return jsonNoStore(
        { error: 'Missing or malformed session token' },
        401,
      );
    }
    const wsAllowed = await checkEdgeRateLimit(
      options.roomApiRateLimiter,
      `room-api:${clientIpKey}`,
    );
    if (!wsAllowed) {
      return jsonNoStore(
        { error: 'Too many room requests; please try again shortly.' },
        429,
        { 'Retry-After': retryAfterSec },
      );
    }
    const stub = options.getRoomStub(parsed.roomId);
    return stub.fetch(request);
  }

  try {
    if (parsed.action === 'join' && request.method === 'POST') {
      const origin = request.headers.get('Origin');
      if (origin !== null && origin !== url.origin) {
        return jsonNoStore(
          { error: 'Cross-origin join request rejected' },
          403,
        );
      }
      if (!isAllowedSecFetchSite(request.headers.get('Sec-Fetch-Site'))) {
        return jsonNoStore(
          { error: 'Cross-site join request rejected' },
          403,
        );
      }
      if (!isJsonContentType(request.headers.get('Content-Type'))) {
        return jsonNoStore(
          { error: 'Expected Content-Type: application/json' },
          415,
        );
      }

      const joinAllowed = await checkEdgeRateLimit(
        options.joinRateLimiter,
        `join:${clientIpKey}`,
      );
      if (!joinAllowed) {
        return jsonNoStore(
          { error: 'Too many room join requests; please try again shortly.' },
          429,
          { 'Retry-After': retryAfterSec },
        );
      }

      let body: unknown = {};
      const joinBytes = await readBoundedBytes(request, maxJoinBytes);
      if (joinBytes === 'too_large') {
        return jsonNoStore(
          { error: 'Join request payload too large' },
          413,
        );
      }
      if (joinBytes.byteLength > 0) {
        const text = new TextDecoder().decode(joinBytes);
        if (text.trim().length > 0) {
          body = JSON.parse(text);
        }
      }
      const joinReq = options.parseJoinRequest(body);
      const ipHash = await hashClientIp(
        clientIpKey,
        options.ipHashSaltPrefix ?? DEFAULT_IP_HASH_SALT_PREFIX,
      );

      const stub = options.getRoomStub(parsed.roomId);
      const joined = await stub.createOrJoinRoom(parsed.roomId, joinReq, {
        creatorIpHash: ipHash,
      });
      return jsonNoStore(joined);
    }

    if (
      (parsed.action === 'catchup' ||
        parsed.action === 'status' ||
        parsed.action === 'bug-bundle') &&
      request.method === 'GET'
    ) {
      const apiAllowed = await checkEdgeRateLimit(
        options.roomApiRateLimiter,
        `room-api:${clientIpKey}`,
      );
      if (!apiAllowed) {
        return jsonNoStore(
          { error: 'Too many room requests; please try again shortly.' },
          429,
          { 'Retry-After': retryAfterSec },
        );
      }

      let readToken: string | null = null;
      if (options.requireAuthOnRead === true) {
        readToken = extractBearerToken(request.headers.get('Authorization'));
        if (readToken === null) {
          return jsonNoStore(
            { error: 'Missing or malformed session token' },
            401,
          );
        }
      }

      const stub = options.getRoomStub(parsed.roomId);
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

      if (parsed.action === 'catchup') {
        const catchupOptions: CatchupQueryOptions = parseCatchupQueryParams(
          url.searchParams.get('ignoreSnapshots'),
          url.searchParams.get('fromTick'),
        );
        const bytes = await stub.getCatchupBundleBytes(catchupOptions);
        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store',
          },
        });
      }

      if (parsed.action === 'status') {
        const summary = await stub.getRoomInspection();
        return jsonNoStore(summary);
      }

      const bugBundle = await stub.exportBugBundle(parsed.roomId);
      return jsonNoStore(bugBundle);
    }

    return jsonNoStore({ error: 'Not Found' }, 404);
  } catch (err: unknown) {
    const rpcErr = parseRoomRpcError(err);
    console.error({
      event: 'room_do_rpc_error',
      roomId: parsed.roomId,
      action: parsed.action,
      code: rpcErr.code,
      error: rpcErr.message,
    });
    const extraHeaders =
      rpcErr.status === 429 || rpcErr.status === 503
        ? { 'Retry-After': String(secondsUntilNextUtcDay()) }
        : undefined;
    return jsonNoStore({ error: rpcErr.message }, rpcErr.status, extraHeaders);
  }
}
