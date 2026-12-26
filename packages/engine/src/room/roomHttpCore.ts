import { extractWsSessionToken, isValidRoomId } from '../protocol/index.ts';
import type { CatchupQueryOptions } from './hostPort.ts';
import {
  extractBearerToken,
  hasWsSubprotocol,
  parseRoomRpcError,
} from './roomHelpers.ts';
import type { RoomRpcErrorCode } from './roomHelpers.ts';
import { secondsUntilNextUtcDay } from './roomTime.ts';

export const NO_INDEX_ROBOTS_TAG = 'noindex, nofollow, noarchive' as const;
export const MAX_JOIN_JSON_BYTES = 16 * 1024;
export const MAX_BOUNDED_REQUEST_BYTES_LIMIT = 16 * 1024 * 1024;
export const EDGE_RATE_LIMIT_RETRY_AFTER_SEC = '60' as const;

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

/** Concatenate byte chunks into a single `Uint8Array` (avoiding copies on 0–1 chunks). */
export function concatUint8Arrays(
  chunks: readonly Uint8Array[],
  totalLength?: number,
): Uint8Array {
  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1 && chunks[0] !== undefined) {
    return chunks[0];
  }
  let total = totalLength;
  if (total === undefined) {
    total = 0;
    for (let i = 0; i < chunks.length; i++) {
      total += chunks[i]?.byteLength ?? 0;
    }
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
