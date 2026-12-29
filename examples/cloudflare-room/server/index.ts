import {
  handleRoomEdgeRoute,
  jsonNoStore,
  sealUnmatchedApiRoute,
  withEdgeSecurityHeaders,
} from '@terribleturtles/ironstep/cloudflare';
import { parseBaseJoinRoomRequest } from '@terribleturtles/ironstep/protocol';
import type { StarterEnv } from './env.ts';
import { QuotaDO } from './quotaDO.ts';
import { RoomDO, STARTER_IP_HASH_SALT_PREFIX } from './roomDO.ts';

export { QuotaDO, RoomDO };

async function handleFetch(request: Request, env: StarterEnv): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/api/health' && request.method === 'GET') {
    return jsonNoStore({ ok: true, service: 'ironstep-cloudflare-room' });
  }

  const roomResponse = await handleRoomEdgeRoute(request, url, {
    getRoomStub: (roomId) => env.ROOM_DO.getByName(roomId),
    parseJoinRequest: parseBaseJoinRoomRequest,
    ipHashSaltPrefix: STARTER_IP_HASH_SALT_PREFIX,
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

  return jsonNoStore({ error: 'Not Found' }, 404);
}

export default {
  async fetch(
    request: Request,
    env: StarterEnv,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    return withEdgeSecurityHeaders(await handleFetch(request, env));
  },
} satisfies ExportedHandler<StarterEnv>;
