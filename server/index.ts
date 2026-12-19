import {
  isValidRoomId,
  parseJoinRoomRequest,
} from '../src/game/net/protocol.ts';
import {
  isValidChallengeId,
  resolveChallengeDefinition,
} from '../src/game/sim/archiveEntry.ts';
import { LeaderboardDO } from './leaderboardDO.ts';
import type { CatchupQueryOptions } from './roomDO.ts';
import { RoomDO } from './roomDO.ts';
import {
  getActiveChallenges,
  parseSimArchivePathname,
  serveArchivedSimBundle,
} from './simArchive.ts';

export { LeaderboardDO, RoomDO };

const MAX_REPLAY_UPLOAD_BYTES = 256 * 1024;
const MAX_JOIN_JSON_BYTES = 16 * 1024;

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

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 1. Immutable headless sim ES archive bundles (`/sim/v<semver>.js`)
    if (url.pathname.startsWith('/sim/')) {
      const simVersion = parseSimArchivePathname(url.pathname);
      if (simVersion === null) {
        return Response.json(
          { error: 'Invalid headless sim archive route (expected /sim/v<semver>.js)' },
          { status: 400 },
        );
      }
      return serveArchivedSimBundle(request, env, simVersion);
    }

    if (url.pathname === '/api/health' && request.method === 'GET') {
      return Response.json({ ok: true, service: 'pylonfall-relay' });
    }

    // 2. Deterministic Daily & Weekly competitive challenge endpoints
    if (url.pathname === '/api/challenges/active' && request.method === 'GET') {
      return Response.json(getActiveChallenges(), {
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    if (url.pathname.startsWith('/api/challenges/') && request.method === 'GET') {
      const challengeId = url.pathname.slice('/api/challenges/'.length);
      if (!isValidChallengeId(challengeId)) {
        return Response.json(
          {
            error:
              'Invalid challengeId (expected daily-YYYY-MM-DD or weekly-YYYY-Www)',
          },
          { status: 400 },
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
        return Response.json(
          {
            error:
              'Invalid leaderboard route or challengeId (expected /api/leaderboards/<daily-YYYY-MM-DD|weekly-YYYY-Www>[/submit])',
          },
          { status: 400 },
        );
      }

      const lbStub = getLeaderboardStub(env, lbRoute.challengeId);

      try {
        if (lbRoute.action === 'list') {
          if (request.method !== 'GET') {
            return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
          }
          const rawLimit = url.searchParams.get('limit');
          const limit =
            rawLimit !== null && /^\d+$/.test(rawLimit)
              ? Number.parseInt(rawLimit, 10)
              : undefined;
          const board = await lbStub.getLeaderboard(lbRoute.challengeId, limit);
          return Response.json(board, {
            headers: { 'Cache-Control': 'no-store' },
          });
        }

        if (request.method !== 'POST') {
          return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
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

        const replayBytes = await readBoundedBytes(request, MAX_REPLAY_UPLOAD_BYTES);
        if (replayBytes === 'too_large') {
          return Response.json(
            {
              verified: false,
              reason: 'invalid_replay',
              message: `Replay payload exceeds ${MAX_REPLAY_UPLOAD_BYTES} byte limit`,
            },
            { status: 413 },
          );
        }
        if (replayBytes.byteLength === 0) {
          return Response.json(
            {
              verified: false,
              reason: 'invalid_replay',
              message: 'Empty SWMR replay upload body',
            },
            { status: 400 },
          );
        }

        const result = await lbStub.submitReplay(lbRoute.challengeId, {
          playerUid,
          displayName,
          replayBytes,
          ...(claimedScore !== undefined ? { claimedScore } : {}),
        });
        return Response.json(result, {
          status: result.verified ? 200 : 422,
          headers: { 'Cache-Control': 'no-store' },
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error({
          event: 'leaderboard_do_rpc_error',
          challengeId: lbRoute.challengeId,
          action: lbRoute.action,
          error: message,
        });
        return Response.json({ error: message }, { status: 400 });
      }
    }

    // 4. Co-op RoomDO relay routes
    if (url.pathname.startsWith('/api/rooms/')) {
      const parsed = parseRoomApiRoute(url.pathname);
      if (parsed === null) {
        return Response.json(
          { error: 'Invalid room route or roomId (expected 3..32 [A-Za-z0-9_-] chars)' },
          { status: 400 },
        );
      }

      // Validate WebSocket upgrades at the Worker edge before waking a Durable Object
      if (parsed.action === 'ws') {
        if (request.method !== 'GET') {
          return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
        }
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return Response.json(
            { error: 'Expected Upgrade: websocket header' },
            { status: 426 },
          );
        }
        const stub = getRoomStub(env, parsed.roomId);
        return stub.fetch(request);
      }

      const stub = getRoomStub(env, parsed.roomId);

      try {
        if (parsed.action === 'join' && request.method === 'POST') {
          let body: unknown = {};
          const joinBytes = await readBoundedBytes(request, MAX_JOIN_JSON_BYTES);
          if (joinBytes === 'too_large') {
            return Response.json(
              { error: 'Join request payload too large' },
              { status: 413 },
            );
          }
          if (joinBytes.byteLength > 0) {
            const text = new TextDecoder().decode(joinBytes);
            if (text.trim().length > 0) {
              body = JSON.parse(text);
            }
          }
          const joinReq = parseJoinRoomRequest(body);
          const joined = await stub.createOrJoinRoom(parsed.roomId, joinReq);
          return Response.json(joined);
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
          const summary = await stub.getRoomInspection();
          return Response.json(summary);
        }

        if (parsed.action === 'bug-bundle' && request.method === 'GET') {
          const bugBundle = await stub.exportBugBundle(parsed.roomId);
          return Response.json(bugBundle, {
            headers: {
              'Cache-Control': 'no-store',
            },
          });
        }

        return Response.json({ error: 'Not Found' }, { status: 404 });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const isFull = message.includes('is full');
        const isNotInit = message.includes('not been initialized');
        const status = isFull ? 409 : isNotInit ? 404 : 400;
        console.error({
          event: 'room_do_rpc_error',
          roomId: parsed.roomId,
          action: parsed.action,
          error: message,
        });
        return Response.json({ error: message }, { status });
      }
    }

    if ('ASSETS' in env && env.ASSETS !== undefined) {
      return env.ASSETS.fetch(request);
    }
    return Response.json({ error: 'Not Found' }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
