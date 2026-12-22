import { isValidRoomId } from '../protocol/index.ts';
import type { CatchupQueryOptions } from './hostPort.ts';

export const NO_INDEX_ROBOTS_TAG = 'noindex, nofollow, noarchive' as const;
export const MAX_JOIN_JSON_BYTES = 16 * 1024;
export const EDGE_RATE_LIMIT_RETRY_AFTER_SEC = '60' as const;

export interface ParsedRoomApiRoute {
  readonly roomId: string;
  readonly action: string;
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

/** Parse `ignoreSnapshots=1` and `fromTick=<u32>` query parameters for `/catchup`. */
export function parseCatchupQueryParams(
  ignoreSnapshotsParam: string | null,
  fromTickParam: string | null,
): CatchupQueryOptions {
  const ignoreSnapshots = ignoreSnapshotsParam === '1';
  const parsedFrom =
    fromTickParam !== null && /^\d+$/.test(fromTickParam)
      ? Number.parseInt(fromTickParam, 10)
      : undefined;
  return {
    ...(ignoreSnapshots ? { ignoreSnapshots: true } : {}),
    ...(parsedFrom !== undefined ? { fromTick: parsedFrom } : {}),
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
