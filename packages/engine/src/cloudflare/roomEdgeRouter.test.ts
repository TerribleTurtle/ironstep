import { describe, expect, it, vi } from 'vitest';
import type { BaseJoinRoomRequest } from '../protocol/index.ts';
import type {
  CatchupQueryOptions,
  CreateOrJoinRoomOptions,
} from './lockstepRoomDO.ts';
import {
  EDGE_RATE_LIMIT_RETRY_AFTER_SEC,
  NO_INDEX_ROBOTS_TAG,
  checkEdgeRateLimit,
  handleRoomEdgeRoute,
  isJsonContentType,
  jsonNoStore,
  parseRoomApiRoute,
  readBoundedBytes,
  resolveClientIpKey,
  sealUnmatchedApiRoute,
  withEdgeSecurityHeaders,
} from './roomEdgeRouter.ts';
import type {
  EdgeRateLimiterLike,
  RoomEdgeStubLike,
} from './roomEdgeRouter.ts';
import {
  createRoomCapacityLimitedError,
  createRoomFullError,
  createRoomNotInitializedError,
  createRoomRateLimitedError,
  hashClientIp,
} from './index.ts';

const ORIGIN = 'https://game.example.test';
const VALID_HEX_TOKEN = 'a'.repeat(64);

function createStubHarness() {
  const calls: {
    wsFetch: number;
    joinArgs: Array<{
      roomId: string;
      req: BaseJoinRoomRequest;
      opts: CreateOrJoinRoomOptions | undefined;
    }>;
    catchupArgs: Array<CatchupQueryOptions | undefined>;
    statusCalls: number;
    bugBundleRoomIds: string[];
  } = {
    wsFetch: 0,
    joinArgs: [],
    catchupArgs: [],
    statusCalls: 0,
    bugBundleRoomIds: [],
  };

  let nextJoinError: Error | null = null;
  let nextCatchupError: Error | null = null;

  const stub: RoomEdgeStubLike<
    BaseJoinRoomRequest,
    { ok: true; roomId: string },
    { initialized: boolean },
    { roomId: string }
  > = {
    async fetch(_request: Request): Promise<Response> {
      calls.wsFetch++;
      return new Response('upgraded', { status: 200 });
    },
    async createOrJoinRoom(roomId, req, opts) {
      if (nextJoinError !== null) {
        const err = nextJoinError;
        nextJoinError = null;
        throw err;
      }
      calls.joinArgs.push({ roomId, req, opts });
      return { ok: true, roomId };
    },
    async getCatchupBundleBytes(opts) {
      if (nextCatchupError !== null) {
        const err = nextCatchupError;
        nextCatchupError = null;
        throw err;
      }
      calls.catchupArgs.push(opts);
      return new Uint8Array([1, 2, 3, 4]);
    },
    async getRoomInspection() {
      calls.statusCalls++;
      return { initialized: true };
    },
    async exportBugBundle(roomId) {
      calls.bugBundleRoomIds.push(roomId);
      return { roomId };
    },
  };

  return {
    calls,
    stub,
    setNextJoinError(err: Error) {
      nextJoinError = err;
    },
    setNextCatchupError(err: Error) {
      nextCatchupError = err;
    },
  };
}

describe('roomEdgeRouter.ts reusable Cloudflare edge room routing & guards', () => {
  it('wraps HTTP responses with noindex/nosniff, handles 204/205/304 null bodies, and seals unmatched /api/*', async () => {
    const normal = withEdgeSecurityHeaders(jsonNoStore({ ok: true }));
    expect(normal.status).toBe(200);
    expect(normal.headers.get('X-Robots-Tag')).toBe(NO_INDEX_ROBOTS_TAG);
    expect(normal.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(normal.headers.get('Cache-Control')).toBe('no-store');
    expect(await normal.json()).toEqual({ ok: true });

    const noContent = withEdgeSecurityHeaders(new Response(null, { status: 204 }));
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();
    expect(noContent.headers.get('X-Robots-Tag')).toBe(NO_INDEX_ROBOTS_TAG);
    expect(noContent.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const sealedRoot = sealUnmatchedApiRoute('/api');
    expect(sealedRoot?.status).toBe(404);
    expect(await sealedRoot?.json()).toEqual({ error: 'Not Found' });

    const sealedSub = sealUnmatchedApiRoute('/api/unknown/path');
    expect(sealedSub?.status).toBe(404);
    expect(sealUnmatchedApiRoute('/index.html')).toBeNull();
  });

  it('validates content-type, room route parsing, client IP normalization, and bounded byte reads', async () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('Application/JSON; charset=utf-8')).toBe(true);
    expect(isJsonContentType('text/plain')).toBe(false);
    expect(isJsonContentType(null)).toBe(false);

    expect(parseRoomApiRoute('/api/rooms/room_01/join')).toEqual({
      roomId: 'room_01',
      action: 'join',
    });
    expect(parseRoomApiRoute('/api/rooms/ab/join')).toBeNull();
    expect(parseRoomApiRoute('/api/rooms/room_01/')).toBeNull();
    expect(parseRoomApiRoute('/api/other/room_01/join')).toBeNull();

    const ipv6Req = new Request(`${ORIGIN}/api/health`, {
      headers: { 'CF-Connecting-IP': '2001:db8:85a3:1::99' },
    });
    expect(resolveClientIpKey(ipv6Req)).toBe('2001:0db8:85a3:0001::/64');
    expect(resolveClientIpKey(new Request(`${ORIGIN}/api/health`))).toBe('127.0.0.1');

    const okBody = await readBoundedBytes(
      new Request(`${ORIGIN}/x`, { method: 'POST', body: 'hello' }),
      5,
    );
    expect(okBody).toBeInstanceOf(Uint8Array);
    expect(okBody instanceof Uint8Array ? okBody.byteLength : 0).toBe(5);

    const tooLargeBody = await readBoundedBytes(
      new Request(`${ORIGIN}/x`, { method: 'POST', body: '123456' }),
      5,
    );
    expect(tooLargeBody).toBe('too_large');
  });

  it('enforces /ws pre-checks, /join CSRF/Content-Type/size/salt/rate-limit, and strips [ROOM_*] RPC tags', async () => {
    const harness = createStubHarness();
    const parseJoin = (_raw: unknown): BaseJoinRoomRequest => ({ playerCount: 2 });
    const salt = 'custom-app-ip:';

    const dispatch = (req: Request, extra?: {
      joinRateLimiter?: EdgeRateLimiterLike;
      roomApiRateLimiter?: EdgeRateLimiterLike;
      maxJoinJsonBytes?: number;
    }) =>
      handleRoomEdgeRoute(req, new URL(req.url), {
        getRoomStub: () => harness.stub,
        parseJoinRequest: parseJoin,
        ipHashSaltPrefix: salt,
        ...(extra?.joinRateLimiter !== undefined
          ? { joinRateLimiter: extra.joinRateLimiter }
          : {}),
        ...(extra?.roomApiRateLimiter !== undefined
          ? { roomApiRateLimiter: extra.roomApiRateLimiter }
          : {}),
        ...(extra?.maxJoinJsonBytes !== undefined
          ? { maxJoinJsonBytes: extra.maxJoinJsonBytes }
          : {}),
      });

    // Non-room route returns null
    expect(await dispatch(new Request(`${ORIGIN}/api/health`))).toBeNull();

    // Invalid roomId returns 400
    const badRoom = await dispatch(new Request(`${ORIGIN}/api/rooms/x/status`));
    expect(badRoom?.status).toBe(400);

    // /ws guards: 405, 426, 403, 401, 429, then forwards to stub.fetch
    expect(
      (await dispatch(new Request(`${ORIGIN}/api/rooms/alpha1/ws`, { method: 'POST' })))?.status,
    ).toBe(405);
    expect(
      (await dispatch(new Request(`${ORIGIN}/api/rooms/alpha1/ws`)))?.status,
    ).toBe(426);
    expect(
      (
        await dispatch(
          new Request(`${ORIGIN}/api/rooms/alpha1/ws`, {
            headers: { Upgrade: 'websocket', Origin: 'https://evil.test' },
          }),
        )
      )?.status,
    ).toBe(403);
    expect(
      (
        await dispatch(
          new Request(`${ORIGIN}/api/rooms/alpha1/ws`, {
            headers: { Upgrade: 'websocket', Origin: ORIGIN },
          }),
        )
      )?.status,
    ).toBe(401);

    const denyLimiter: EdgeRateLimiterLike = {
      async limit() {
        return { success: false };
      },
    };
    const wsLimited = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/ws`, {
        headers: {
          Upgrade: 'websocket',
          Origin: ORIGIN,
          Authorization: `Bearer ${VALID_HEX_TOKEN}`,
        },
      }),
      { roomApiRateLimiter: denyLimiter },
    );
    expect(wsLimited?.status).toBe(429);
    expect(wsLimited?.headers.get('Retry-After')).toBe(EDGE_RATE_LIMIT_RETRY_AFTER_SEC);
    expect(harness.calls.wsFetch).toBe(0);

    // Throwing rate limiter fails open
    const throwingLimiter: EdgeRateLimiterLike = {
      async limit() {
        throw new Error('rate limiter outage');
      },
    };
    expect(await checkEdgeRateLimit(throwingLimiter, 'k')).toBe(true);

    const wsAllowed = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/ws`, {
        headers: {
          Upgrade: 'websocket',
          Origin: ORIGIN,
          Authorization: `Bearer ${VALID_HEX_TOKEN}`,
        },
      }),
      { roomApiRateLimiter: throwingLimiter },
    );
    expect(wsAllowed?.status).toBe(200);
    expect(harness.calls.wsFetch).toBe(1);

    // /join guards: 403 Origin, 403 Sec-Fetch-Site, 415 Content-Type, 429 rate-limit, 413 payload
    expect(
      (
        await dispatch(
          new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://evil.test',
            },
            body: '{}',
          }),
        )
      )?.status,
    ).toBe(403);
    expect(
      (
        await dispatch(
          new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Sec-Fetch-Site': 'cross-site',
            },
            body: '{}',
          }),
        )
      )?.status,
    ).toBe(403);
    expect(
      (
        await dispatch(
          new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: '{}',
          }),
        )
      )?.status,
    ).toBe(415);
    expect(
      (
        await dispatch(
          new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }),
          { joinRateLimiter: denyLimiter },
        )
      )?.status,
    ).toBe(429);
    expect(
      (
        await dispatch(
          new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pad: 'x'.repeat(64) }),
          }),
          { maxJoinJsonBytes: 16 },
        )
      )?.status,
    ).toBe(413);

    // Valid /join passes salted creatorIpHash
    const validJoin = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Origin: ORIGIN,
          'Sec-Fetch-Site': 'same-origin',
          'CF-Connecting-IP': '198.51.100.7',
        },
        body: '{}',
      }),
    );
    expect(validJoin?.status).toBe(200);
    expect(harness.calls.joinArgs).toHaveLength(1);
    expect(harness.calls.joinArgs[0]?.opts?.creatorIpHash).toBe(
      await hashClientIp('198.51.100.7', salt),
    );

    // /catchup, /status, /bug-bundle, unknown action
    const catchupRes = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/catchup?ignoreSnapshots=1&fromTick=42`),
    );
    expect(catchupRes?.status).toBe(200);
    expect(catchupRes?.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(harness.calls.catchupArgs[0]).toEqual({ ignoreSnapshots: true, fromTick: 42 });

    const lz4CatchupRes = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/catchup?snapshotCompression=lz4`),
    );
    expect(lz4CatchupRes?.status).toBe(200);
    expect(harness.calls.catchupArgs[1]).toEqual({ snapshotCompression: 'lz4' });

    const unknownCompRes = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/catchup?snapshotCompression=unknown`),
    );
    expect(unknownCompRes?.status).toBe(200);
    expect(harness.calls.catchupArgs[2]).toEqual({});

    const statusRes = await dispatch(new Request(`${ORIGIN}/api/rooms/alpha1/status`));
    expect(statusRes?.status).toBe(200);
    expect(harness.calls.statusCalls).toBe(1);

    const bugRes = await dispatch(new Request(`${ORIGIN}/api/rooms/alpha1/bug-bundle`));
    expect(bugRes?.status).toBe(200);
    expect(harness.calls.bugBundleRoomIds).toEqual(['alpha1']);

    const unknownRes = await dispatch(new Request(`${ORIGIN}/api/rooms/alpha1/nope`));
    expect(unknownRes?.status).toBe(404);

    // HEAD on any /api/rooms/:roomId/* action returns 405 Method Not Allowed (parity with /node),
    // while non-room HEAD requests still return null for static asset fallthrough
    for (const action of ['ws', 'join', 'status', 'catchup', 'bug-bundle'] as const) {
      const headRes = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/${action}`, { method: 'HEAD' }),
      );
      expect(headRes?.status).toBe(405);
    }
    expect(
      await dispatch(new Request(`${ORIGIN}/index.html`, { method: 'HEAD' })),
    ).toBeNull();

    // [ROOM_*] error tag stripping + Retry-After on 429/503
    harness.setNextJoinError(createRoomFullError('alpha1', 2));
    const fullRes = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    );
    expect(fullRes?.status).toBe(409);
    expect(await fullRes?.json()).toEqual({
      error: 'Room "alpha1" is full (2/2 player slots claimed)',
    });

    harness.setNextJoinError(createRoomRateLimitedError('IP capped'));
    const rlRes = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    );
    expect(rlRes?.status).toBe(429);
    expect(Number(rlRes?.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(await rlRes?.json()).toEqual({ error: 'IP capped' });

    harness.setNextJoinError(createRoomCapacityLimitedError('Daily cap'));
    const capRes = await dispatch(
      new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    );
    expect(capRes?.status).toBe(503);
    expect(Number(capRes?.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(await capRes?.json()).toEqual({ error: 'Daily cap' });

    harness.setNextCatchupError(createRoomNotInitializedError('Not created'));
    const uninitRes = await dispatch(new Request(`${ORIGIN}/api/rooms/alpha1/catchup`));
    expect(uninitRes?.status).toBe(404);
    expect(await uninitRes?.json()).toEqual({ error: 'Not created' });
  });

  it('rejects non-integer or negative maxBytes/maxJoinJsonBytes and enforces requireAuthOnRead without waking DOs on missing tokens', async () => {
    for (const badMax of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(
        readBoundedBytes(new Request(`${ORIGIN}/x`, { method: 'POST', body: '{}' }), badMax),
      ).rejects.toThrow(RangeError);
    }

    const harness = createStubHarness();
    let stubLookups = 0;
    const validToken = VALID_HEX_TOKEN;
    const authedStub: RoomEdgeStubLike = {
      ...harness.stub,
      async authenticateSessionToken(token: string) {
        if (token === validToken) {
          return { slot: 1, playerUid: 'u1', role: 'host' as const };
        }
        return null;
      },
    };

    const dispatchAuthed = (req: Request, maxJoinJsonBytes?: number) =>
      handleRoomEdgeRoute(req, new URL(req.url), {
        getRoomStub: () => {
          stubLookups += 1;
          return authedStub;
        },
        parseJoinRequest: () => ({}),
        requireAuthOnRead: true,
        ...(maxJoinJsonBytes !== undefined ? { maxJoinJsonBytes } : {}),
      });

    await expect(
      dispatchAuthed(
        new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
        Number.NaN,
      ),
    ).rejects.toThrow(RangeError);

    // Missing or malformed Bearer token on /catchup, /status, /bug-bundle returns 401 with ZERO getRoomStub wakeups
    for (const action of ['catchup', 'status', 'bug-bundle'] as const) {
      const missing = await dispatchAuthed(
        new Request(`${ORIGIN}/api/rooms/alpha1/${action}`),
      );
      expect(missing?.status).toBe(401);
      const malformed = await dispatchAuthed(
        new Request(`${ORIGIN}/api/rooms/alpha1/${action}`, {
          headers: { Authorization: 'Bearer not-a-hex-token' },
        }),
      );
      expect(malformed?.status).toBe(401);
    }
    expect(stubLookups).toBe(0);

    // Wrong 64-hex token returns 401
    const wrongHex = 'b'.repeat(64);
    for (const action of ['catchup', 'status', 'bug-bundle'] as const) {
      const wrongRes = await dispatchAuthed(
        new Request(`${ORIGIN}/api/rooms/alpha1/${action}`, {
          headers: { Authorization: `Bearer ${wrongHex}` },
        }),
      );
      expect(wrongRes?.status).toBe(401);
    }
    expect(harness.calls.catchupArgs).toHaveLength(0);
    expect(harness.calls.statusCalls).toBe(0);
    expect(harness.calls.bugBundleRoomIds).toHaveLength(0);

    // Valid Bearer token succeeds across all 3 read routes
    for (const action of ['catchup', 'status', 'bug-bundle'] as const) {
      const okRes = await dispatchAuthed(
        new Request(`${ORIGIN}/api/rooms/alpha1/${action}`, {
          headers: { Authorization: `Bearer ${VALID_HEX_TOKEN}` },
        }),
      );
      expect(okRes?.status).toBe(200);
    }
    expect(harness.calls.catchupArgs).toHaveLength(1);
    expect(harness.calls.statusCalls).toBe(1);
    expect(harness.calls.bugBundleRoomIds).toEqual(['alpha1']);
  });

  it('catches DO-wake throws on /ws upgrades, rejects malformed join JSON with 400 before waking DOs, and sanitizes unknown DO errors to 500', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let stubWakes = 0;
      let wsWakeError: unknown = Object.assign(new Error('DO code update reset'), {
        retryable: true,
      });
      let joinRpcError: unknown = new Error(
        'SQLITE_IOERR: disk I/O error at /var/do/secret-path.sqlite',
      );

      const stub: RoomEdgeStubLike = {
        async fetch() {
          throw wsWakeError;
        },
        async createOrJoinRoom() {
          throw joinRpcError;
        },
        async getCatchupBundleBytes() {
          throw new Error('unexpected internal buffer failure');
        },
        async getRoomInspection() {
          return { initialized: false };
        },
        async exportBugBundle() {
          return { ok: true };
        },
      };

      const dispatch = (req: Request) =>
        handleRoomEdgeRoute(req, new URL(req.url), {
          getRoomStub: () => {
            stubWakes += 1;
            return stub;
          },
          parseJoinRequest: (raw) => {
            if (
              typeof raw === 'object' &&
              raw !== null &&
              'badRange' in raw
            ) {
              throw new RangeError('badRange out of bounds');
            }
            return {};
          },
        });

      // 1. Malformed JSON and RangeError in parseJoinRequest return 400 with ZERO DO wakes
      const badJsonRes = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{not-valid-json',
        }),
      );
      expect(badJsonRes?.status).toBe(400);
      expect(stubWakes).toBe(0);

      const badRangeRes = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ badRange: true }),
        }),
      );
      expect(badRangeRes?.status).toBe(400);
      expect(await badRangeRes?.json()).toEqual({ error: 'badRange out of bounds' });
      expect(stubWakes).toBe(0);

      // 2. Retryable / overloaded DO-wake failure on /ws returns 503 + Retry-After: 60 without crashing Worker
      const wsRetryableRes = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/ws`, {
          headers: {
            Upgrade: 'websocket',
            Origin: ORIGIN,
            Authorization: `Bearer ${VALID_HEX_TOKEN}`,
          },
        }),
      );
      expect(wsRetryableRes?.status).toBe(503);
      expect(wsRetryableRes?.headers.get('Retry-After')).toBe('60');
      const wsRetryJson: { error: string } = await wsRetryableRes!.json();
      expect(wsRetryJson.error).not.toContain('DO code update reset');

      // 3. Non-retryable unexpected DO throw on /ws, /join, and /catchup returns sanitized 500 Internal Server Error
      wsWakeError = new Error('unhandled DO constructor panic /srv/internal');
      const ws500Res = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/ws`, {
          headers: {
            Upgrade: 'websocket',
            Origin: ORIGIN,
            Authorization: `Bearer ${VALID_HEX_TOKEN}`,
          },
        }),
      );
      expect(ws500Res?.status).toBe(500);
      expect(await ws500Res?.json()).toEqual({ error: 'Internal Server Error' });

      const join500Res = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      );
      expect(join500Res?.status).toBe(500);
      expect(await join500Res?.json()).toEqual({ error: 'Internal Server Error' });

      const catchup500Res = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/catchup`),
      );
      expect(catchup500Res?.status).toBe(500);
      expect(await catchup500Res?.json()).toEqual({ error: 'Internal Server Error' });

      // 4. RangeError thrown inside DO createRoomConfig still returns 400 with validation message
      joinRpcError = new RangeError('Invalid mapLayoutId: 99');
      const join400Res = await dispatch(
        new Request(`${ORIGIN}/api/rooms/alpha1/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      );
      expect(join400Res?.status).toBe(400);
      expect(await join400Res?.json()).toEqual({ error: 'Invalid mapLayoutId: 99' });
    } finally {
      errSpy.mockRestore();
    }
  });
});
