import {
  isValidRoomId,
  parseJoinRoomRequest,
} from '../src/game/net/protocol.ts';
import type { CatchupQueryOptions } from './roomDO.ts';
import { RoomDO } from './roomDO.ts';

export { RoomDO };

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

function getRoomStub(env: Env, roomId: string): DurableObjectStub<RoomDO> {
  return env.ROOM_DO.getByName(roomId);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/health' && request.method === 'GET') {
      return Response.json({ ok: true, service: 'pylonfall-relay' });
    }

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
          const contentLen = request.headers.get('content-length');
          if (contentLen !== '0') {
            const text = await request.text();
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
