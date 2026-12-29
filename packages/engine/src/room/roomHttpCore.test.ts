import { describe, expect, it } from 'vitest';
import {
  createRoomCapacityLimitedError,
  createRoomFullError,
  hashClientIp,
} from './roomHelpers.ts';
import {
  ALLOWED_ROOM_HTTP_METHODS,
  dispatchRoomHttpRoute,
  parseJoinRequestBytes,
  validateWsUpgradeRequestHeaders,
} from './roomHttpCore.ts';

const ORIGIN = 'https://game.example.test';
const VALID_TOKEN = 'a'.repeat(64);

interface TestResponse {
  readonly kind: 'json' | 'binary' | 'ws';
  readonly status: number;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

function makeJson(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): TestResponse {
  return {
    kind: 'json',
    status,
    body: payload,
    headers: { 'Cache-Control': 'no-store', ...(extraHeaders ?? {}) },
  };
}

describe('roomHttpCore unified Fetch room router', () => {
  it('parses bounded join payloads with exact 413/400 error semantics', () => {
    expect(parseJoinRequestBytes('too_large', () => ({}))).toEqual({
      ok: false,
      status: 413,
      error: 'Join request payload too large',
    });

    expect(parseJoinRequestBytes(new Uint8Array(0), (raw) => raw)).toEqual({
      ok: true,
      value: {},
    });

    expect(
      parseJoinRequestBytes(new TextEncoder().encode('{bad'), (raw) => raw),
    ).toEqual({
      ok: false,
      status: 400,
      error: 'Invalid JSON in join request body',
    });

    expect(
      parseJoinRequestBytes(new TextEncoder().encode('{"x":1}'), () => {
        throw new RangeError('x out of range');
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: 'x out of range',
    });

    expect(
      parseJoinRequestBytes(new TextEncoder().encode('{"x":1}'), () => {
        throw new Error('internal detail');
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: 'Invalid join request payload',
    });
  });

  it('validates WS upgrade headers uniformly (405/426/403/401/ok)', () => {
    expect(
      validateWsUpgradeRequestHeaders('POST', new Headers(), ORIGIN),
    ).toEqual({ ok: false, status: 405, error: 'Method Not Allowed' });

    expect(
      validateWsUpgradeRequestHeaders('GET', new Headers(), ORIGIN),
    ).toEqual({
      ok: false,
      status: 426,
      error: 'Expected Upgrade: websocket header',
    });

    expect(
      validateWsUpgradeRequestHeaders(
        'GET',
        new Headers({ Upgrade: 'websocket', Origin: 'https://evil.test' }),
        ORIGIN,
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: 'Cross-origin WebSocket upgrade rejected',
    });

    expect(
      validateWsUpgradeRequestHeaders(
        'GET',
        new Headers({ Upgrade: 'websocket', Origin: ORIGIN }),
        ORIGIN,
      ),
    ).toEqual({
      ok: false,
      status: 401,
      error: 'Missing or malformed session token',
    });

    expect(
      validateWsUpgradeRequestHeaders(
        'GET',
        new Headers({
          Upgrade: 'websocket',
          Origin: ORIGIN,
          Authorization: `Bearer ${VALID_TOKEN}`,
        }),
        ORIGIN,
      ),
    ).toEqual({ ok: true, sessionToken: VALID_TOKEN });
  });

  it('routes /api/rooms/:roomId/{ws,join,catchup,status,bug-bundle}, seals /api/* when enabled, and maps RPC errors', async () => {
    expect(ALLOWED_ROOM_HTTP_METHODS.has('GET')).toBe(true);
    expect(ALLOWED_ROOM_HTTP_METHODS.has('HEAD')).toBe(false);

    const seenErrors: string[] = [];
    const dispatch = (
      method: string,
      path: string,
      opts?: {
        headers?: Record<string, string>;
        body?: Uint8Array | 'too_large';
        sealUnmatchedApi?: boolean;
        requireAuthOnRead?: boolean;
        rateLimitAllow?: boolean;
        withWsHandler?: boolean;
        joinThrow?: Error;
      },
    ) =>
      dispatchRoomHttpRoute<{ readonly seed?: number }, TestResponse>({
        method,
        url: new URL(`${ORIGIN}${path}`),
        headers: new Headers(opts?.headers),
        sealUnmatchedApi: opts?.sealUnmatchedApi,
        requireAuthOnRead: opts?.requireAuthOnRead,
        ipHashSaltPrefix: 'test-salt:',
        resolveClientIpKey: () => '198.51.100.7',
        readJoinBodyBytes: async () => opts?.body ?? new Uint8Array(0),
        parseJoinRequest: (raw) =>
          typeof raw === 'object' && raw !== null && 'seed' in raw
            ? { seed: Number(raw.seed) }
            : {},
        checkRateLimit:
          opts?.rateLimitAllow === false
            ? async () => ({
                allowed: false,
                status: 429,
                error: 'Too many requests',
                retryAfterSec: '45',
              })
            : undefined,
        handleWs: opts?.withWsHandler
          ? async ({ roomId, sessionToken }) => ({
              kind: 'ws',
              status: 101,
              body: { roomId, sessionToken },
              headers: {},
            })
          : undefined,
        handleJoin: async ({ roomId, joinReq, getCreatorIpHash }) => {
          if (opts?.joinThrow !== undefined) {
            throw opts.joinThrow;
          }
          return makeJson({
            roomId,
            joinReq,
            ipHash: await getCreatorIpHash(),
          });
        },
        handleRead: async ({ action, roomId, readToken, catchupOptions }) =>
          makeJson({ action, roomId, readToken, catchupOptions }),
        jsonResponse: makeJson,
        onRpcError: ({ code, roomId }) => {
          seenErrors.push(`${roomId}:${code}`);
        },
      });

    // Non-room /api sealing toggle
    expect(await dispatch('GET', '/index.html', { sealUnmatchedApi: true })).toBeNull();
    expect(await dispatch('GET', '/api/other', { sealUnmatchedApi: false })).toBeNull();
    expect(await dispatch('GET', '/api/other', { sealUnmatchedApi: true })).toMatchObject({
      status: 404,
      body: { error: 'Not Found' },
    });

    // Invalid roomId & disallowed HEAD method
    expect(await dispatch('GET', '/api/rooms/x/status')).toMatchObject({ status: 400 });
    expect(await dispatch('HEAD', '/api/rooms/room01/status')).toMatchObject({ status: 405 });

    // WS without handler returns 426; with handler validates headers and runs
    expect(await dispatch('GET', '/api/rooms/room01/ws')).toMatchObject({ status: 426 });
    expect(
      await dispatch('GET', '/api/rooms/room01/ws', {
        withWsHandler: true,
        headers: {
          Upgrade: 'websocket',
          Origin: ORIGIN,
          Authorization: `Bearer ${VALID_TOKEN}`,
        },
      }),
    ).toMatchObject({
      kind: 'ws',
      status: 101,
      body: { roomId: 'room01', sessionToken: VALID_TOKEN },
    });

    // POST /join with salted IP hash
    const joined = await dispatch('POST', '/api/rooms/room01/join', {
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: new TextEncoder().encode(JSON.stringify({ seed: 42 })),
    });
    expect(joined).toMatchObject({
      status: 200,
      body: {
        roomId: 'room01',
        joinReq: { seed: 42 },
        ipHash: await hashClientIp('198.51.100.7', 'test-salt:'),
      },
    });

    // Rate limit 429 + Retry-After
    expect(
      await dispatch('GET', '/api/rooms/room01/status', { rateLimitAllow: false }),
    ).toMatchObject({
      status: 429,
      headers: { 'Retry-After': '45' },
    });

    // Read auth + catchup query options
    expect(
      await dispatch('GET', '/api/rooms/room01/catchup', { requireAuthOnRead: true }),
    ).toMatchObject({ status: 401 });
    expect(
      await dispatch(
        'GET',
        '/api/rooms/room01/catchup?ignoreSnapshots=1&fromTick=12&snapshotCompression=lz4',
        {
          requireAuthOnRead: true,
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        },
      ),
    ).toMatchObject({
      status: 200,
      body: {
        action: 'catchup',
        roomId: 'room01',
        readToken: VALID_TOKEN,
        catchupOptions: {
          ignoreSnapshots: true,
          fromTick: 12,
          snapshotCompression: 'lz4',
        },
      },
    });

    // RPC error mapping & callback
    expect(
      await dispatch('POST', '/api/rooms/room01/join', {
        headers: { 'Content-Type': 'application/json' },
        joinThrow: createRoomFullError('room01', 2),
      }),
    ).toMatchObject({ status: 409 });
    expect(
      await dispatch('POST', '/api/rooms/room01/join', {
        headers: { 'Content-Type': 'application/json' },
        joinThrow: createRoomCapacityLimitedError('Over cap'),
      }),
    ).toMatchObject({ status: 503 });
    expect(seenErrors).toEqual(['room01:ROOM_FULL', 'room01:ROOM_CAPACITY_LIMITED']);
  });
});
