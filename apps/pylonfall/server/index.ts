import {
  handleRoomEdgeRoute,
  jsonNoStore,
  readBoundedBytes,
  sealUnmatchedApiRoute,
  withEdgeSecurityHeaders,
} from '@terribleturtles/ironstep/cloudflare';
import { parseJoinRoomRequest } from '../src/game/net/protocol.ts';
import {
  isValidChallengeId,
  resolveChallengeDefinition,
} from '../src/game/sim/archiveEntry.ts';
import { LeaderboardDO } from './leaderboardDO.ts';
import { QuotaDO } from './quotaDO.ts';
import { RoomDO } from './roomDO.ts';
import { PYLON_IP_HASH_SALT_PREFIX } from './roomHelpers.ts';
import {
  getActiveChallenges,
  parseSimArchivePathname,
  serveArchivedSimBundle,
} from './simArchive.ts';

export { LeaderboardDO, QuotaDO, RoomDO };

const MAX_REPLAY_UPLOAD_BYTES = 256 * 1024;

function isChallengeOrLeaderboardPath(pathname: string): boolean {
  return (
    pathname === '/api/challenges' ||
    pathname.startsWith('/api/challenges/') ||
    pathname === '/api/leaderboards' ||
    pathname.startsWith('/api/leaderboards/')
  );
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

  // 4. Co-op RoomDO relay routes (delegated to @terribleturtles/ironstep/cloudflare)
  const roomResponse = await handleRoomEdgeRoute(request, url, {
    getRoomStub: (roomId) => getRoomStub(env, roomId),
    parseJoinRequest: parseJoinRoomRequest,
    ipHashSaltPrefix: PYLON_IP_HASH_SALT_PREFIX,
    joinRateLimiter: env.JOIN_RATE_LIMITER,
    roomApiRateLimiter: env.ROOM_API_RATE_LIMITER,
  });
  if (roomResponse !== null) {
    return roomResponse;
  }

  // Seal all unmatched `/api` and `/api/*` paths/methods before SPA static asset fallback
  const sealedApi = sealUnmatchedApiRoute(url.pathname);
  if (sealedApi !== null) {
    return sealedApi;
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
