import { extractWsSessionToken, isValidRoomId } from '../protocol/index.ts';
import { concatUint8Arrays } from '../sim/bytes.ts';
import type { CatchupQueryOptions } from './hostPort.ts';
import {
  DEFAULT_IP_HASH_SALT_PREFIX,
  extractBearerToken,
  hashClientIp,
  hasWsSubprotocol,
  parseRoomRpcError,
} from './roomHelpers.ts';
import type { RoomRpcErrorCode } from './roomHelpers.ts';
import { secondsUntilNextUtcDay } from './roomTime.ts';

export { concatUint8Arrays };

export const NO_INDEX_ROBOTS_TAG = 'noindex, nofollow, noarchive' as const;
export const MAX_JOIN_JSON_BYTES = 16 * 1024;
export const MAX_BOUNDED_REQUEST_BYTES_LIMIT = 16 * 1024 * 1024;
export const EDGE_RATE_LIMIT_RETRY_AFTER_SEC = '60' as const;

export const ALLOWED_ROOM_HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'OPTIONS',
]);

export interface RoomHttpUrlLike {
  readonly origin: string;
  readonly pathname: string;
  readonly searchParams: HeaderGetterLike;
}

export type RoomHttpReadAction = 'catchup' | 'status' | 'bug-bundle';
export type RoomHttpAction = 'join' | RoomHttpReadAction | 'ws';

export interface RoomHttpRateLimitResult {
  readonly allowed: boolean;
  readonly status?: 429 | 503;
  readonly error?: string;
  readonly retryAfterSec?: string;
}

export type RoomHttpJoinParseResult<TJoinReq> =
  | { readonly ok: true; readonly value: TJoinReq }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string };

export type RoomWsUpgradeValidationResult =
  | { readonly ok: true; readonly sessionToken: string }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 405 | 426;
      readonly error: string;
    };

export interface RoomHttpRpcErrorInfo {
  readonly roomId: string;
  readonly action: string;
  readonly code: FormattedRoomRpcHttpError['code'];
  readonly status: number;
  readonly message: string;
  readonly error: unknown;
}

export interface DispatchRoomHttpRouteOptions<TJoinReq, TResponse> {
  readonly method: string;
  readonly url: RoomHttpUrlLike;
  readonly headers: HeaderGetterLike;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly ipHashSaltPrefix?: string | undefined;
  readonly requireAuthOnRead?: boolean | undefined;
  readonly sealUnmatchedApi?: boolean | undefined;
  readonly resolveClientIpKey: () => string;
  readonly readJoinBodyBytes: () => Promise<Uint8Array | 'too_large'>;
  readonly parseJoinRequest: (rawBody: unknown) => TJoinReq;
  readonly checkRateLimit?:
    | ((input: {
        readonly action: RoomHttpAction;
        readonly roomId: string;
        readonly clientIpKey: string;
        readonly method: string;
      }) => Promise<RoomHttpRateLimitResult>)
    | undefined;
  readonly handleWs?:
    | ((input: {
        readonly roomId: string;
        readonly clientIpKey: string;
        readonly sessionToken: string;
      }) => Promise<TResponse>)
    | undefined;
  readonly handleJoin: (input: {
    readonly roomId: string;
    readonly joinReq: TJoinReq;
    readonly clientIpKey: string;
    readonly getCreatorIpHash: () => Promise<string>;
  }) => Promise<TResponse>;
  readonly handleRead: (input: {
    readonly action: RoomHttpReadAction;
    readonly roomId: string;
    readonly readToken: string | null;
    readonly catchupOptions: CatchupQueryOptions | undefined;
  }) => Promise<TResponse>;
  readonly jsonResponse: (
    payload: unknown,
    status?: number,
    extraHeaders?: Record<string, string>,
  ) => TResponse;
  readonly onRpcError?: ((info: RoomHttpRpcErrorInfo) => void) | undefined;
}

export interface ParsedRoomApiRoute {
  readonly roomId: string;
  readonly action: string;
}

export interface HeaderGetterLike {
  get(name: string): string | null;
}

export interface HeaderSetterLike {
  set(name: string, value: string): void;
}

export interface ByteStreamReaderLike {
  read(): Promise<{
    readonly done: boolean;
    readonly value?: Uint8Array | undefined;
  }>;
  cancel(reason?: string): Promise<unknown>;
  releaseLock(): void;
}

export interface ByteReadableStreamLike {
  getReader(): ByteStreamReaderLike;
}

export interface BoundedBodyRequestLike {
  readonly headers: HeaderGetterLike;
  readonly body: ByteReadableStreamLike | null;
}

export interface RoomHttpRejection {
  readonly status: 403 | 415;
  readonly error: string;
}

export interface FormattedRoomRpcHttpError {
  readonly code: RoomRpcErrorCode | 'INTERNAL_ERROR';
  readonly status: number;
  readonly message: string;
  readonly extraHeaders: Record<string, string> | undefined;
}

/**
 * Stream a Fetch-like request body up to `maxBytes`, canceling early and returning
 * `'too_large'` if the declared `Content-Length` or streamed bytes exceed `maxBytes`.
 */
export async function readBoundedStreamBytes(
  request: BoundedBodyRequestLike,
  maxBytes: number,
  callerLabel = 'readBoundedStreamBytes',
): Promise<Uint8Array | 'too_large'> {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `${callerLabel} maxBytes must be an integer >= 0, got ${String(maxBytes)}`,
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

  return concatUint8Arrays(chunks, total);
}

/** Check whether an `Origin` header is permitted against `allowedOrigins` or `expectedOrigin`. */
export function isOriginAllowed(
  originHeader: string | null,
  expectedOrigin: string | null,
  requireOrigin: boolean,
  allowedOrigins?: readonly string[],
): boolean {
  if (originHeader === null) {
    return !requireOrigin;
  }
  if (allowedOrigins !== undefined && allowedOrigins.length > 0) {
    return allowedOrigins.includes(originHeader);
  }
  if (expectedOrigin === null) {
    return false;
  }
  return originHeader === expectedOrigin;
}

/** Check whether a `Content-Type` header specifies the `application/json` media type. */
export function isJsonContentType(contentTypeHeader: string | null): boolean {
  if (contentTypeHeader === null) {
    return false;
  }
  const mediaType = (contentTypeHeader.split(';', 1)[0] ?? '')
    .trim()
    .toLowerCase();
  return mediaType === 'application/json';
}

function isAllowedCrossOriginSecFetchSite(
  secFetchSiteHeader: string | null,
): boolean {
  if (isAllowedSecFetchSite(secFetchSiteHeader)) {
    return true;
  }
  const normalized = (secFetchSiteHeader ?? '').trim().toLowerCase();
  return normalized === 'same-site' || normalized === 'cross-site';
}

/** Validate `Origin`, `Sec-Fetch-Site`, and `Content-Type` headers on `POST /join`. */
export function validateJoinRequestHeaders(
  headers: HeaderGetterLike,
  expectedOrigin: string | null,
  allowedOrigins?: readonly string[],
): RoomHttpRejection | null {
  const originHeader = headers.get('Origin');
  if (
    !isOriginAllowed(
      originHeader,
      expectedOrigin,
      false,
      allowedOrigins,
    )
  ) {
    return { status: 403, error: 'Cross-origin join request rejected' };
  }
  const matchedAllowedOrigin =
    originHeader !== null &&
    allowedOrigins !== undefined &&
    allowedOrigins.length > 0 &&
    allowedOrigins.includes(originHeader);
  const secFetchSite = headers.get('Sec-Fetch-Site');
  const secFetchAllowed = matchedAllowedOrigin
    ? isAllowedCrossOriginSecFetchSite(secFetchSite)
    : isAllowedSecFetchSite(secFetchSite);
  if (!secFetchAllowed) {
    return { status: 403, error: 'Cross-site join request rejected' };
  }
  if (!isJsonContentType(headers.get('Content-Type'))) {
    return {
      status: 415,
      error: 'Expected Content-Type: application/json',
    };
  }
  return null;
}

/** Extract a WebSocket session token from `Sec-WebSocket-Protocol` or `Authorization: Bearer`. */
export function extractWsAuthToken(
  protocolHeader: string | null | undefined,
  authorizationHeader: string | null | undefined,
): string | null {
  return (
    extractWsSessionToken(protocolHeader ?? null) ??
    extractBearerToken(authorizationHeader ?? null)
  );
}

/** Return `expectedSubprotocol` when advertised in `Sec-WebSocket-Protocol`, else `null`. */
export function selectWsSubprotocol(
  protocolHeader: string | null | undefined,
  expectedSubprotocol: string,
): string | null {
  return hasWsSubprotocol(protocolHeader, expectedSubprotocol)
    ? expectedSubprotocol
    : null;
}

function readOptionalRetryAfterSeconds(err: unknown): number | null {
  if (typeof err !== 'object' || err === null || !('retryAfterSeconds' in err)) {
    return null;
  }
  const raw = err.retryAfterSeconds;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.max(1, Math.trunc(raw));
  }
  return null;
}

function isRetryableHostWakeError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  if ('retryable' in err && err.retryable === true) {
    return true;
  }
  if ('overloaded' in err && err.overloaded === true) {
    return true;
  }
  return false;
}

function isRangeValidationError(err: unknown): boolean {
  if (err instanceof RangeError) {
    return true;
  }
  return err instanceof Error && err.name === 'RangeError';
}

/** Parse a room RPC error into HTTP status, sanitized message, and optional `Retry-After` header. */
export function formatRoomRpcHttpError(err: unknown): FormattedRoomRpcHttpError {
  const rpcErr = parseRoomRpcError(err);
  if (rpcErr.code !== 'BAD_REQUEST') {
    const explicitRetry = readOptionalRetryAfterSeconds(err);
    const extraHeaders =
      rpcErr.status === 429 || rpcErr.status === 503
        ? {
            'Retry-After': String(
              explicitRetry ?? secondsUntilNextUtcDay(),
            ),
          }
        : undefined;
    return {
      code: rpcErr.code,
      status: rpcErr.status,
      message: rpcErr.message,
      extraHeaders,
    };
  }

  if (isRetryableHostWakeError(err)) {
    return {
      code: 'ROOM_CAPACITY_LIMITED',
      status: 503,
      message: 'Room temporarily unavailable; please retry shortly.',
      extraHeaders: { 'Retry-After': EDGE_RATE_LIMIT_RETRY_AFTER_SEC },
    };
  }

  if (isRangeValidationError(err)) {
    return {
      code: 'BAD_REQUEST',
      status: 400,
      message: rpcErr.message,
      extraHeaders: undefined,
    };
  }

  return {
    code: 'INTERNAL_ERROR',
    status: 500,
    message: 'Internal Server Error',
    extraHeaders: undefined,
  };
}

/** Set standard `X-Robots-Tag` and `X-Content-Type-Options: nosniff` headers. */
export function applyRoomSecurityHeaders(headers: HeaderSetterLike): void {
  headers.set('X-Robots-Tag', NO_INDEX_ROBOTS_TAG);
  headers.set('X-Content-Type-Options', 'nosniff');
}

/** Return `true` for HTTP status codes that forbid a response body (`204`, `205`, `304`). */
export function isNullBodyHttpStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

/**
 * Select the trusted hop at `max(0, parts.length - trustedProxyHops)` from a
 * comma-separated proxy header (`X-Forwarded-Proto`, `X-Forwarded-For`), requiring
 * every entry from `targetIdx` through the rightmost hop to pass `parseHop`.
 */
export function selectTrustedProxyHop<T>(
  headerValue: string | null | undefined,
  trustedProxyHops: number,
  parseHop: (rawHop: string) => T | null,
): T | null {
  if (headerValue === null || headerValue === undefined) {
    return null;
  }
  if (headerValue.trim().length === 0) {
    return null;
  }
  const parts = headerValue.split(',');
  const targetIdx = Math.max(0, parts.length - trustedProxyHops);
  let chosen: T | null = null;
  for (let i = targetIdx; i < parts.length; i++) {
    const parsed = parseHop(parts[i] ?? '');
    if (parsed === null) {
      return null;
    }
    if (i === targetIdx) {
      chosen = parsed;
    }
  }
  return chosen;
}

/** Parse `/api/rooms/:roomId/:action` when `roomId` passes `isValidRoomId()`. */
export function parseRoomApiRoute(pathname: string): ParsedRoomApiRoute | null {
  const prefix = '/api/rooms/';
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) {
    return null;
  }
  const roomId = rest.slice(0, slashIdx);
  const action = rest.slice(slashIdx + 1);
  if (!isValidRoomId(roomId) || action.length === 0) {
    return null;
  }
  return { roomId, action };
}

/** Parse `ignoreSnapshots=1`, `fromTick=<u32>`, and opt-in `snapshotCompression=lz4` query parameters for `/catchup`. */
export function parseCatchupQueryParams(
  ignoreSnapshotsParam: string | null,
  fromTickParam: string | null,
  snapshotCompressionParam?: string | null,
): CatchupQueryOptions {
  const ignoreSnapshots = ignoreSnapshotsParam === '1';
  const parsedFrom =
    fromTickParam !== null && /^\d+$/.test(fromTickParam)
      ? Number.parseInt(fromTickParam, 10)
      : undefined;
  const snapshotCompression =
    snapshotCompressionParam === 'lz4' ? 'lz4' : undefined;
  return {
    ...(ignoreSnapshots ? { ignoreSnapshots: true } : {}),
    ...(parsedFrom !== undefined ? { fromTick: parsedFrom } : {}),
    ...(snapshotCompression !== undefined ? { snapshotCompression } : {}),
  };
}

/** Validate `Sec-Fetch-Site` header against cross-site POST join CSRF attempts. */
export function isAllowedSecFetchSite(secFetchSiteHeader: string | null): boolean {
  if (secFetchSiteHeader === null) {
    return true;
  }
  const normalized = secFetchSiteHeader.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === 'same-origin' ||
    normalized === 'none'
  );
}

/** Decode and validate a bounded `POST /join` request body with uniform 413/400 status mapping. */
export function parseJoinRequestBytes<TJoinReq>(
  joinBytes: Uint8Array | 'too_large',
  parseJoinRequest: (rawBody: unknown) => TJoinReq,
): RoomHttpJoinParseResult<TJoinReq> {
  if (joinBytes === 'too_large') {
    return { ok: false, status: 413, error: 'Join request payload too large' };
  }
  let body: unknown = {};
  if (joinBytes.byteLength > 0) {
    const text = new TextDecoder().decode(joinBytes);
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        return {
          ok: false,
          status: 400,
          error: 'Invalid JSON in join request body',
        };
      }
    }
  }
  try {
    return { ok: true, value: parseJoinRequest(body) };
  } catch (err: unknown) {
    const msg =
      err instanceof RangeError ||
      err instanceof TypeError ||
      err instanceof SyntaxError
        ? err.message
        : 'Invalid join request payload';
    return { ok: false, status: 400, error: msg };
  }
}

/** Validate `GET`, `Upgrade: websocket`, `Origin`, and session token headers for `/ws` upgrades. */
export function validateWsUpgradeRequestHeaders(
  method: string,
  headers: HeaderGetterLike,
  expectedOrigin: string | null,
  allowedOrigins?: readonly string[],
): RoomWsUpgradeValidationResult {
  if (method.toUpperCase() !== 'GET') {
    return { ok: false, status: 405, error: 'Method Not Allowed' };
  }
  if (headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return { ok: false, status: 426, error: 'Expected Upgrade: websocket header' };
  }
  if (
    !isOriginAllowed(
      headers.get('Origin'),
      expectedOrigin,
      true,
      allowedOrigins,
    )
  ) {
    return {
      ok: false,
      status: 403,
      error: 'Cross-origin WebSocket upgrade rejected',
    };
  }
  const sessionToken = extractWsAuthToken(
    headers.get('Sec-WebSocket-Protocol'),
    headers.get('Authorization'),
  );
  if (sessionToken === null) {
    return {
      ok: false,
      status: 401,
      error: 'Missing or malformed session token',
    };
  }
  return { ok: true, sessionToken };
}

/**
 * Host-agnostic Fetch room HTTP router shared by `@terribleturtles/ironstep/cloudflare`
 * and `@terribleturtles/ironstep/node` for `/api/rooms/:roomId/{ws,join,catchup,status,bug-bundle}`.
 */
export async function dispatchRoomHttpRoute<TJoinReq, TResponse>(
  options: DispatchRoomHttpRouteOptions<TJoinReq, TResponse>,
): Promise<TResponse | null> {
  const { url, headers, jsonResponse } = options;

  if (!url.pathname.startsWith('/api/rooms/')) {
    if (
      options.sealUnmatchedApi === true &&
      (url.pathname === '/api' || url.pathname.startsWith('/api/'))
    ) {
      return jsonResponse({ error: 'Not Found' }, 404);
    }
    return null;
  }

  const parsed = parseRoomApiRoute(url.pathname);
  if (parsed === null) {
    return jsonResponse(
      {
        error:
          'Invalid room route or roomId (expected 3..32 [A-Za-z0-9_-] chars)',
      },
      400,
    );
  }

  const method = options.method.toUpperCase();
  if (!ALLOWED_ROOM_HTTP_METHODS.has(method)) {
    return jsonResponse({ error: 'Method Not Allowed' }, 405);
  }

  const formatCaughtError = (err: unknown): TResponse => {
    const rpcErr = formatRoomRpcHttpError(err);
    options.onRpcError?.({
      roomId: parsed.roomId,
      action: parsed.action,
      code: rpcErr.code,
      status: rpcErr.status,
      message: rpcErr.message,
      error: err,
    });
    return jsonResponse(
      { error: rpcErr.message },
      rpcErr.status,
      rpcErr.extraHeaders,
    );
  };

  if (parsed.action === 'ws') {
    if (method !== 'GET') {
      return jsonResponse({ error: 'Method Not Allowed' }, 405);
    }
    if (options.handleWs === undefined) {
      return jsonResponse(
        { error: 'Expected WebSocket Upgrade via attachWebSocket()' },
        426,
      );
    }
    const wsCheck = validateWsUpgradeRequestHeaders(
      method,
      headers,
      url.origin,
      options.allowedOrigins,
    );
    if (!wsCheck.ok) {
      return jsonResponse({ error: wsCheck.error }, wsCheck.status);
    }
    const clientIpKey = options.resolveClientIpKey();
    if (options.checkRateLimit !== undefined) {
      const decision = await options.checkRateLimit({
        action: 'ws',
        roomId: parsed.roomId,
        clientIpKey,
        method,
      });
      if (!decision.allowed) {
        return jsonResponse(
          { error: decision.error ?? 'Rate limit exceeded' },
          decision.status ?? 429,
          {
            'Retry-After':
              decision.retryAfterSec ?? EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
          },
        );
      }
    }
    try {
      return await options.handleWs({
        roomId: parsed.roomId,
        clientIpKey,
        sessionToken: wsCheck.sessionToken,
      });
    } catch (err: unknown) {
      return formatCaughtError(err);
    }
  }

  const isMatchedJoin = parsed.action === 'join' && method === 'POST';
  const isMatchedRead =
    (parsed.action === 'catchup' ||
      parsed.action === 'status' ||
      parsed.action === 'bug-bundle') &&
    method === 'GET';
  if (!isMatchedJoin && !isMatchedRead) {
    return jsonResponse({ error: 'Not Found' }, 404);
  }

  if (isMatchedJoin) {
    const headerErr = validateJoinRequestHeaders(
      headers,
      url.origin,
      options.allowedOrigins,
    );
    if (headerErr !== null) {
      return jsonResponse({ error: headerErr.error }, headerErr.status);
    }
  }

  const clientIpKey = options.resolveClientIpKey();
  if (options.checkRateLimit !== undefined) {
    const action: RoomHttpAction = isMatchedJoin
      ? 'join'
      : parsed.action === 'catchup'
        ? 'catchup'
        : parsed.action === 'status'
          ? 'status'
          : 'bug-bundle';
    const decision = await options.checkRateLimit({
      action,
      roomId: parsed.roomId,
      clientIpKey,
      method,
    });
    if (!decision.allowed) {
      return jsonResponse(
        { error: decision.error ?? 'Rate limit exceeded' },
        decision.status ?? 429,
        {
          'Retry-After':
            decision.retryAfterSec ?? EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
        },
      );
    }
  }

  try {
    if (isMatchedJoin) {
      const parsedJoin = parseJoinRequestBytes(
        await options.readJoinBodyBytes(),
        options.parseJoinRequest,
      );
      if (!parsedJoin.ok) {
        return jsonResponse({ error: parsedJoin.error }, parsedJoin.status);
      }
      const saltPrefix = options.ipHashSaltPrefix ?? DEFAULT_IP_HASH_SALT_PREFIX;
      return await options.handleJoin({
        roomId: parsed.roomId,
        joinReq: parsedJoin.value,
        clientIpKey,
        getCreatorIpHash: () => hashClientIp(clientIpKey, saltPrefix),
      });
    }

    let readToken: string | null = null;
    if (options.requireAuthOnRead === true) {
      readToken = extractBearerToken(headers.get('Authorization'));
      if (readToken === null) {
        return jsonResponse(
          { error: 'Missing or malformed session token' },
          401,
        );
      }
    }

    const readAction: RoomHttpReadAction =
      parsed.action === 'catchup'
        ? 'catchup'
        : parsed.action === 'status'
          ? 'status'
          : 'bug-bundle';
    const catchupOptions =
      readAction === 'catchup'
        ? parseCatchupQueryParams(
            url.searchParams.get('ignoreSnapshots'),
            url.searchParams.get('fromTick'),
            url.searchParams.get('snapshotCompression'),
          )
        : undefined;
    return await options.handleRead({
      action: readAction,
      roomId: parsed.roomId,
      readToken,
      catchupOptions,
    });
  } catch (err: unknown) {
    return formatCaughtError(err);
  }
}
