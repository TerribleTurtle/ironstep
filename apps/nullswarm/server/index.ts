import {
  handleRoomEdgeRoute,
  jsonNoStore,
  sealUnmatchedApiRoute,
  withEdgeSecurityHeaders,
} from '@terribleturtles/ironstep/cloudflare';
import { parseJoinRoomRequest } from '../src/game/net/protocol.ts';
import { QuotaDO } from './quotaDO.ts';
import { NULLSWARM_IP_HASH_SALT_PREFIX, RoomDO } from './roomDO.ts';

export { QuotaDO, RoomDO };

function getRoomStub(env: Env, roomId: string): DurableObjectStub<RoomDO> {
  return env.ROOM_DO.getByName(roomId);
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/api/health' && request.method === 'GET') {
    return jsonNoStore({ ok: true, service: 'nullswarm-relay' });
  }

  const roomResponse = await handleRoomEdgeRoute(request, url, {
    getRoomStub: (roomId) => getRoomStub(env, roomId),
    parseJoinRequest: parseJoinRoomRequest,
    ipHashSaltPrefix: NULLSWARM_IP_HASH_SALT_PREFIX,
    joinRateLimiter: env.JOIN_RATE_LIMITER,
    roomApiRateLimiter: env.ROOM_API_RATE_LIMITER,
  });
  if (roomResponse !== null) {
    return roomResponse;
  }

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
