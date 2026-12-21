import {
  extractWsSessionToken,
  isValidRoomId,
} from '@terribleturtles/ironstep/protocol';
import { parseJoinRoomRequest } from '../src/game/net/protocol.ts';
import {
  isValidChallengeId,
  resolveChallengeDefinition,
} from '../src/game/sim/archiveEntry.ts';
import { LeaderboardDO } from './leaderboardDO.ts';
import { QuotaDO, secondsUntilNextUtcDay } from './quotaDO.ts';
import type { CatchupQueryOptions } from './roomDO.ts';
import { RoomDO } from './roomDO.ts';
import {
  extractBearerToken,
  hashClientIp,
  normalizeClientIpForRateLimit,
  parseRoomRpcError,
} from './roomHelpers.ts';
import {
  getActiveChallenges,
  parseSimArchivePathname,
  serveArchivedSimBundle,
} from './simArchive.ts';

export { LeaderboardDO, QuotaDO, RoomDO };

const MAX_REPLAY_UPLOAD_BYTES = 256 * 1024;
const MAX_JOIN_JSON_BYTES = 16 * 1024;
const NO_INDEX_ROBOTS_TAG = 'noindex, nofollow, noarchive';
const EDGE_RATE_LIMIT_RETRY_AFTER_SEC = '60';

function withEdgeSecurityHeaders(response: Response): Response {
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

function jsonNoStore(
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

function resolveClientIpKey(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp !== undefined && cfIp.length > 0) {
    return normalizeClientIpForRateLimit(cfIp);
  }
  return '127.0.0.1';
}

async function checkEdgeRateLimit(
  limiter: RateLimit | undefined,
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

function isJsonContentType(contentTypeHeader: string | null): boolean {
  if (contentTypeHeader === null) {
    return false;
  }
  const mediaType = (contentTypeHeader.split(';', 1)[0] ?? '')
    .trim()
    .toLowerCase();
  return mediaType === 'application/json';
}

function isChallengeOrLeaderboardPath(pathname: string): boolean {
  return (
    pathname === '/api/challenges' ||
    pathname.startsWith('/api/challenges/') ||
    pathname === '/api/leaderboards' ||
    pathname.startsWith('/api/leaderboards/')
  );
}

function parseRoomApiRoute(pathname: string): {
  readonly roomId: string;
  readonly action: string;
} | null {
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

function parseLeaderboardApiRoute(pathname: string): {
  readonly challengeId: string;
  readonly action: 'list' | 'submit';
} | null {
  const prefix = '/api/leaderboards/';
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length);
  if (rest.length === 0) {
    return null;
  }
  const slashIdx = rest.indexOf('/');
  if (slashIdx === -1) {
    return isValidChallengeId(rest)
      ? { challengeId: rest, action: 'list' }
      : null;
  }
  const challengeId = rest.slice(0, slashIdx);
  const action = rest.slice(slashIdx + 1);
  if (!isValidChallengeId(challengeId) || action !== 'submit') {
    return null;
  }
  return { challengeId, action: 'submit' };
}

async function readBoundedBytes(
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

function getRoomStub(env: Env, roomId: string): DurableObjectStub<RoomDO> {
  return env.ROOM_DO.getByName(roomId);
}

function getLeaderboardStub(
  env: Env,
  challengeId: string,
): DurableObjectStub<LeaderboardDO> {
  return env.LEADERBOARD_DO.getByName(challengeId);
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // 1. Immutable headless sim ES archive bundles (`/sim/v<semver>.js`)
  if (url.pathname.startsWith('/sim/')) {
    const simVersion = parseSimArchivePathname(url.pathname);
    if (simVersion === null) {
      return jsonNoStore(
        {
          error:
            'Invalid headless sim archive route (expected /sim/v<semver>.js)',
        },
        400,
      );
    }
    return serveArchivedSimBundle(request, env, simVersion);
  }

  if (url.pathname === '/api/health' && request.method === 'GET') {
    return jsonNoStore({ ok: true, service: 'pylonfall-relay' });
  }

  // Park `/api/challenges/*` and `/api/leaderboards/*` when disabled (default in production live-dev)
  if (!env.ENABLE_LEADERBOARDS && isChallengeOrLeaderboardPath(url.pathname)) {
    return jsonNoStore({ error: 'Not Found' }, 404);
  }

  // 2. Deterministic Daily & Weekly competitive challenge endpoints
  if (url.pathname === '/api/challenges/active' && request.method === 'GET') {
    return jsonNoStore(getActiveChallenges());
  }

  if (
    url.pathname.startsWith('/api/challenges/') &&
    request.method === 'GET'
  ) {
    const challengeId = url.pathname.slice('/api/challenges/'.length);
    if (!isValidChallengeId(challengeId)) {
      return jsonNoStore(
        {
          error:
            'Invalid challengeId (expected daily-YYYY-MM-DD or weekly-YYYY-Www)',
        },
        400,
      );
    }
    return Response.json(resolveChallengeDefinition(challengeId), {
      headers: { 'Cache-Control': 'public, max-age=3600' },
    });
  }

  // 3. Daily & Weekly competitive leaderboard verification & rankings
  if (url.pathname.startsWith('/api/leaderboards/')) {
    const lbRoute = parseLeaderboardApiRoute(url.pathname);
    if (lbRoute === null) {
      return jsonNoStore(
        {
          error:
            'Invalid leaderboard route or challengeId (expected /api/leaderboards/<daily-YYYY-MM-DD|weekly-YYYY-Www>[/submit])',
        },
        400,
      );
    }

    const lbStub = getLeaderboardStub(env, lbRoute.challengeId);

    try {
      if (lbRoute.action === 'list') {
        if (request.method !== 'GET') {
          return jsonNoStore({ error: 'Method Not Allowed' }, 405);
        }
        const rawLimit = url.searchParams.get('limit');
        const limit =
          rawLimit !== null && /^\d+$/.test(rawLimit)
            ? Number.parseInt(rawLimit, 10)
            : undefined;
        const board = await lbStub.getLeaderboard(lbRoute.challengeId, limit);
        return jsonNoStore(board);
      }

      if (request.method !== 'POST') {
        return jsonNoStore({ error: 'Method Not Allowed' }, 405);
      }

      const playerUid =
        request.headers.get('X-Player-Uid') ??
        url.searchParams.get('playerUid') ??
        '';
      const displayName =
        request.headers.get('X-Player-Name') ??
        url.searchParams.get('displayName') ??
        playerUid;
      const rawClaimedScore =
        request.headers.get('X-Claimed-Score') ??
        url.searchParams.get('claimedScore');
      const claimedScore =
        rawClaimedScore !== null && /^\d+$/.test(rawClaimedScore)
          ? Number.parseInt(rawClaimedScore, 10)
          : undefined;

      const replayBytes = await readBoundedBytes(
        request,
        MAX_REPLAY_UPLOAD_BYTES,
      );
      if (replayBytes === 'too_large') {
        return jsonNoStore(
          {
            verified: false,
            reason: 'invalid_replay',
            message: `Replay payload exceeds ${MAX_REPLAY_UPLOAD_BYTES} byte limit`,
          },
          413,
        );
      }
      if (replayBytes.byteLength === 0) {
        return jsonNoStore(
          {
            verified: false,
            reason: 'invalid_replay',
            message: 'Empty SWMR replay upload body',
          },
          400,
        );
      }

      const result = await lbStub.submitReplay(lbRoute.challengeId, {
        playerUid,
        displayName,
        replayBytes,
        ...(claimedScore !== undefined ? { claimedScore } : {}),
      });
      return jsonNoStore(result, result.verified ? 200 : 422);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error({
        event: 'leaderboard_do_rpc_error',
        challengeId: lbRoute.challengeId,
        action: lbRoute.action,
        error: message,
      });
      return jsonNoStore({ error: message }, 400);
    }
  }

  // 4. Co-op RoomDO relay routes
  if (url.pathname.startsWith('/api/rooms/')) {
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
        extractWsSessionToken(
          request.headers.get('Sec-WebSocket-Protocol'),
        ) ?? extractBearerToken(request.headers.get('Authorization'));
      if (sessionToken === null) {
        return jsonNoStore(
          { error: 'Missing or malformed session token' },
          401,
        );
      }
      const wsAllowed = await checkEdgeRateLimit(
        env.ROOM_API_RATE_LIMITER,
        `room-api:${clientIpKey}`,
      );
      if (!wsAllowed) {
        return jsonNoStore(
          { error: 'Too many room requests; please try again shortly.' },
          429,
          { 'Retry-After': EDGE_RATE_LIMIT_RETRY_AFTER_SEC },
        );
      }
      const stub = getRoomStub(env, parsed.roomId);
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
        const secFetchSite = request.headers
          .get('Sec-Fetch-Site')
          ?.trim()
          .toLowerCase();
        if (
          secFetchSite !== undefined &&
          secFetchSite !== 'same-origin' &&
          secFetchSite !== 'none'
        ) {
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
          env.JOIN_RATE_LIMITER,
          `join:${clientIpKey}`,
        );
        if (!joinAllowed) {
          return jsonNoStore(
            { error: 'Too many room join requests; please try again shortly.' },
            429,
            { 'Retry-After': EDGE_RATE_LIMIT_RETRY_AFTER_SEC },
          );
        }

        let body: unknown = {};
        const joinBytes = await readBoundedBytes(request, MAX_JOIN_JSON_BYTES);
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
        const joinReq = parseJoinRoomRequest(body);
        const ipHash = await hashClientIp(clientIpKey);

        const stub = getRoomStub(env, parsed.roomId);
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
          env.ROOM_API_RATE_LIMITER,
          `room-api:${clientIpKey}`,
        );
        if (!apiAllowed) {
          return jsonNoStore(
            { error: 'Too many room requests; please try again shortly.' },
            429,
            { 'Retry-After': EDGE_RATE_LIMIT_RETRY_AFTER_SEC },
          );
        }
      }

      if (parsed.action === 'catchup' && request.method === 'GET') {
        const ignoreSnapshots = url.searchParams.get('ignoreSnapshots') === '1';
        const rawFrom = url.searchParams.get('fromTick');
        const parsedFrom =
          rawFrom !== null && /^\d+$/.test(rawFrom)
            ? Number.parseInt(rawFrom, 10)
            : undefined;
        const options: CatchupQueryOptions = {
          ...(ignoreSnapshots ? { ignoreSnapshots: true } : {}),
          ...(parsedFrom !== undefined ? { fromTick: parsedFrom } : {}),
        };
        const stub = getRoomStub(env, parsed.roomId);
        const bytes = await stub.getCatchupBundleBytes(options);
        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store',
          },
        });
      }

      if (parsed.action === 'status' && request.method === 'GET') {
        const stub = getRoomStub(env, parsed.roomId);
        const summary = await stub.getRoomInspection();
        return jsonNoStore(summary);
      }

      if (parsed.action === 'bug-bundle' && request.method === 'GET') {
        const stub = getRoomStub(env, parsed.roomId);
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

  // Seal all unmatched `/api` and `/api/*` paths/methods before SPA static asset fallback
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    return jsonNoStore({ error: 'Not Found' }, 404);
  }

  if ('ASSETS' in env && env.ASSETS !== undefined) {
    return env.ASSETS.fetch(request);
  }
  return jsonNoStore({ error: 'Not Found' }, 404);
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    return withEdgeSecurityHeaders(await handleFetch(request, env));
  },
} satisfies ExportedHandler<Env>;
