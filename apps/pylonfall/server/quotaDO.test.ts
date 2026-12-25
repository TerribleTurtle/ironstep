import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { env, exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DAILY_BILLED_REQUEST_CAP,
  DEFAULT_DAILY_ROOMS_PER_IP_CAP,
  ROOM_ERR_TAG_CAPACITY_LIMITED,
  ROOM_ERR_TAG_RATE_LIMITED,
  WS_MESSAGES_PER_BILLED_REQUEST,
  computeDailyBilledRequests,
  createRoomCapacityLimitedError,
  createRoomRateLimitedError,
  formatUtcDay,
  hashClientIp,
  normalizeClientIpForRateLimit,
  parseRoomRpcError,
  secondsUntilNextUtcDay,
} from '@terribleturtles/ironstep/cloudflare';
import { parseJoinRoomResponse } from '../src/game/net/protocol.ts';
import { QuotaDO } from './quotaDO.ts';
import { PYLON_IP_HASH_SALT_PREFIX } from './roomHelpers.ts';

const BASE_ORIGIN = 'http://relay.pylonfall.test';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasRoomMetaTable(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_meta' LIMIT 1",
      )
      .toArray().length > 0
  );
}

async function readErrorField(res: Response): Promise<string> {
  const raw: unknown = await res.json();
  if (isPlainRecord(raw) && typeof raw['error'] === 'string') {
    return raw['error'];
  }
  return '';
}

async function postJoin(
  roomId: string,
  clientIp: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return workerExports.default.fetch(`${BASE_ORIGIN}/api/rooms/${roomId}/join`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: BASE_ORIGIN,
      'CF-Connecting-IP': clientIp,
    },
    body: JSON.stringify(body),
  });
}

describe('Cloudflare edge rate limits & QuotaDO circuit breaker', () => {
  it('parses and strips [ROOM_RATE_LIMITED] (429) and [ROOM_CAPACITY_LIMITED] (503) RPC tags', () => {
    const rl = parseRoomRpcError(createRoomRateLimitedError('Daily IP cap hit'));
    expect(rl).toEqual({
      code: 'ROOM_RATE_LIMITED',
      status: 429,
      message: 'Daily IP cap hit',
    });
    expect(rl.message.includes(ROOM_ERR_TAG_RATE_LIMITED)).toBe(false);

    const cap = parseRoomRpcError(
      createRoomCapacityLimitedError('Daily global cap hit'),
    );
    expect(cap).toEqual({
      code: 'ROOM_CAPACITY_LIMITED',
      status: 503,
      message: 'Daily global cap hit',
    });
    expect(cap.message.includes(ROOM_ERR_TAG_CAPACITY_LIMITED)).toBe(false);
  });

  it('enforces edge per-IP rate limiting on POST /join (12/60s) and GET /status (60/60s) without affecting other IPs', async () => {
    const spamJoinIp = '203.0.113.10';
    const cleanJoinIp = '203.0.113.11';

    for (let i = 0; i < 12; i++) {
      const res = await postJoin('rl-join-shared-room', spamJoinIp, {
        spectator: true,
      });
      // Uninitialized room spectator probe returns 404 (still counts against /join rate limit)
      expect(res.status).toBe(404);
    }

    const blockedJoin = await postJoin('rl-join-shared-room', spamJoinIp, {
      spectator: true,
    });
    expect(blockedJoin.status).toBe(429);
    expect(blockedJoin.headers.get('Retry-After')).toBe('60');
    expect(blockedJoin.headers.get('Cache-Control')).toBe('no-store');
    expect(blockedJoin.headers.get('X-Robots-Tag')).toBe(
      'noindex, nofollow, noarchive',
    );

    const otherIpJoin = await postJoin('rl-join-other-ok', cleanJoinIp, {
      playerCount: 2,
    });
    expect(otherIpJoin.status).toBe(200);

    const spamStatusIp = '203.0.113.12';
    const cleanStatusIp = '203.0.113.13';
    for (let i = 0; i < 60; i++) {
      const res = await workerExports.default.fetch(
        `${BASE_ORIGIN}/api/rooms/rl-status-probe/status`,
        {
          headers: { 'CF-Connecting-IP': spamStatusIp },
        },
      );
      expect(res.status).toBe(200);
    }

    const blockedStatus = await workerExports.default.fetch(
      `${BASE_ORIGIN}/api/rooms/rl-status-probe/status`,
      {
        headers: { 'CF-Connecting-IP': spamStatusIp },
      },
    );
    expect(blockedStatus.status).toBe(429);
    expect(blockedStatus.headers.get('Retry-After')).toBe('60');

    const otherIpStatus = await workerExports.default.fetch(
      `${BASE_ORIGIN}/api/rooms/rl-status-probe/status`,
      {
        headers: { 'CF-Connecting-IP': cleanStatusIp },
      },
    );
    expect(otherIpStatus.status).toBe(200);
  });

  it('enforces per-IP daily new-room cap (20/day) with 0 RoomDO tables on reject, blocks fake sessionToken bypass, and allows existing room joins/reconnects & other IPs', async () => {
    const ipDailyCap = env.DAILY_ROOMS_PER_IP_CAP ?? DEFAULT_DAILY_ROOMS_PER_IP_CAP;
    const cappedIp = '203.0.113.20';
    const otherIp = '203.0.113.21';
    const cappedIpHash = await hashClientIp(cappedIp, PYLON_IP_HASH_SALT_PREFIX);
    const quotaStub = env.QUOTA_DO.getByName('global');

    // Seed ipDailyCap - 1 prior room creations for cappedIp today
    for (let i = 0; i < ipDailyCap - 1; i++) {
      await quotaStub.recordRoomCreated(cappedIpHash);
    }

    // 20th room creation succeeds
    const twentiethRes = await postJoin('quota-ip-room-20', cappedIp, {
      playerCount: 2,
    });
    expect(twentiethRes.status).toBe(200);
    const twentiethJson = parseJoinRoomResponse(await twentiethRes.json());
    expect(twentiethJson.slot).toBe(1);

    // 21st brand-new room is rejected with 429 and creates 0 SQLite tables in RoomDO
    const blockedRes = await postJoin('quota-ip-room-21', cappedIp, {
      playerCount: 2,
    });
    expect(blockedRes.status).toBe(429);
    expect(Number(blockedRes.headers.get('Retry-After'))).toBeGreaterThanOrEqual(
      1,
    );
    const blockedError = await readErrorField(blockedRes);
    expect(blockedError.length).toBeGreaterThan(0);
    expect(blockedError.includes(ROOM_ERR_TAG_RATE_LIMITED)).toBe(false);

    const rejectedStub = env.ROOM_DO.getByName('quota-ip-room-21');
    const rejectedHasTables = await runInDurableObject(
      rejectedStub,
      (_instance, state) => hasRoomMetaTable(state.storage.sql),
    );
    expect(rejectedHasTables).toBe(false);

    // Fake sessionToken on a brand-new room cannot bypass the per-IP cap
    const bypassRes = await postJoin('quota-ip-room-22', cappedIp, {
      sessionToken: 'deadbeef'.repeat(8),
      playerCount: 2,
    });
    expect(bypassRes.status).toBe(429);

    // Reconnecting to own existing room with valid sessionToken still succeeds
    const reconnectRes = await postJoin('quota-ip-room-20', cappedIp, {
      sessionToken: twentiethJson.sessionToken,
    });
    expect(reconnectRes.status).toBe(200);

    // Another IP is completely unaffected and can create a room
    const otherCreateRes = await postJoin('quota-other-ip-room', otherIp, {
      playerCount: 2,
    });
    expect(otherCreateRes.status).toBe(200);

    // The capped IP can still join an EXISTING room created by another IP
    const joinExistingRes = await postJoin('quota-other-ip-room', cappedIp, {});
    expect(joinExistingRes.status).toBe(200);

    // Zero alarms scheduled on QuotaDO
    expect(await runDurableObjectAlarm(quotaStub)).toBe(false);
  });

  it('trips global daily circuit breaker (503) at configured daily billed cap (40k) while keeping active rooms & reconnects alive, and resets cleanly on UTC day rollover', async () => {
    const dailyBilledCap =
      env.DAILY_BILLED_REQUEST_CAP ?? DEFAULT_DAILY_BILLED_REQUEST_CAP;
    expect(dailyBilledCap).toBe(40_000);
    const hostIp = '203.0.113.30';
    const newPlayerIp = '203.0.113.31';
    const quotaStub = env.QUOTA_DO.getByName('global');

    // Create one active room before hitting global budget
    const existingRes = await postJoin('quota-global-existing', hostIp, {
      playerCount: 2,
    });
    expect(existingRes.status).toBe(200);
    const existingJson = parseJoinRoomResponse(await existingRes.json());

    // Simulate WS traffic pushing billed requests to the configured daily cap (20:1 WS ratio)
    const wsNeeded = dailyBilledCap * WS_MESSAGES_PER_BILLED_REQUEST;
    await quotaStub.recordRoomUsage(wsNeeded);

    const summary = await quotaStub.getQuotaSummary();
    expect(summary.globalBudgetExhausted).toBe(true);
    expect(summary.dailyBilledCap).toBe(dailyBilledCap);
    expect(summary.billedRequests).toBeGreaterThanOrEqual(dailyBilledCap);
    expect(summary.billedRequests).toBe(
      computeDailyBilledRequests(summary.directRequests, summary.wsMessages),
    );

    // Brand-new room from a fresh IP gets 503 Service Unavailable and creates 0 SQLite tables
    const blockedNewRoom = await postJoin('quota-global-blocked', newPlayerIp, {
      playerCount: 2,
    });
    expect(blockedNewRoom.status).toBe(503);
    expect(
      Number(blockedNewRoom.headers.get('Retry-After')),
    ).toBeGreaterThanOrEqual(1);
    const blockedError = await readErrorField(blockedNewRoom);
    expect(blockedError.length).toBeGreaterThan(0);
    expect(blockedError.includes(ROOM_ERR_TAG_CAPACITY_LIMITED)).toBe(false);

    const blockedStub = env.ROOM_DO.getByName('quota-global-blocked');
    const blockedHasTables = await runInDurableObject(
      blockedStub,
      (_instance, state) => hasRoomMetaTable(state.storage.sql),
    );
    expect(blockedHasTables).toBe(false);

    // Active room reconnect AND guest join into existing room still succeed
    const reconnectExisting = await postJoin('quota-global-existing', hostIp, {
      sessionToken: existingJson.sessionToken,
    });
    expect(reconnectExisting.status).toBe(200);

    const guestJoinExisting = await postJoin(
      'quota-global-existing',
      newPlayerIp,
      {},
    );
    expect(guestJoinExisting.status).toBe(200);

    // Survives DO eviction and resets cleanly on next UTC day rollover
    await evictDurableObject(quotaStub);
    const afterEvictSummary = await quotaStub.getQuotaSummary();
    expect(afterEvictSummary.globalBudgetExhausted).toBe(true);

    const tomorrowMs = Date.now() + 86_400_000;
    const tomorrowDay = formatUtcDay(tomorrowMs);
    expect(secondsUntilNextUtcDay(tomorrowMs)).toBeGreaterThanOrEqual(1);

    const freshIpHash = await hashClientIp(newPlayerIp, PYLON_IP_HASH_SALT_PREFIX);
    const tomorrowGate = await quotaStub.checkNewRoomAllowed(
      freshIpHash,
      tomorrowMs,
    );
    expect(tomorrowGate.allowed).toBe(true);
    expect(tomorrowGate.utcDay).toBe(tomorrowDay);
    expect(tomorrowGate.billedRequests).toBe(0);

    // Recording on tomorrow's UTC day prunes expired rows from SQLite
    await quotaStub.recordRoomCreated(freshIpHash, tomorrowMs);
    const remainingDays = await runInDurableObject(
      quotaStub,
      (_instance: QuotaDO, state) =>
        state.storage.sql
          .exec<{ utc_day: string }>('SELECT utc_day FROM quota_daily')
          .toArray()
          .map((r) => r.utc_day),
    );
    expect(remainingDays).toEqual([tomorrowDay]);
  });

  it('normalizes IPv6 /64 prefixes, enforces atomic tryConsumeNewRoom under concurrency, and ignores non-finite usage inputs', async () => {
    expect(normalizeClientIpForRateLimit('2001:db8:85a3:1::1')).toBe(
      '2001:0db8:85a3:0001::/64',
    );
    expect(normalizeClientIpForRateLimit('2001:0DB8:85a3:0001:abcd::ffff')).toBe(
      '2001:0db8:85a3:0001::/64',
    );
    expect(normalizeClientIpForRateLimit('::ffff:203.0.113.5')).toBe(
      '203.0.113.5',
    );
    expect(
      await hashClientIp('2001:db8:85a3:1::1', PYLON_IP_HASH_SALT_PREFIX),
    ).toBe(
      await hashClientIp('2001:db8:85a3:1::9999', PYLON_IP_HASH_SALT_PREFIX),
    );

    const ipDailyCap = env.DAILY_ROOMS_PER_IP_CAP ?? DEFAULT_DAILY_ROOMS_PER_IP_CAP;
    const quotaStub = env.QUOTA_DO.getByName('global');
    const burstIpHash = await hashClientIp(
      '2001:db8:85a3:42::1',
      PYLON_IP_HASH_SALT_PREFIX,
    );

    // Leave strictly 2 slots remaining in today's per-IP cap
    for (let i = 0; i < ipDailyCap - 2; i++) {
      await quotaStub.recordRoomCreated(burstIpHash);
    }

    // 5 concurrent tryConsumeNewRoom calls must allow strictly 2 and reject 3 (0 TOCTOU overshoot)
    const results = await Promise.all([
      quotaStub.tryConsumeNewRoom(burstIpHash),
      quotaStub.tryConsumeNewRoom(burstIpHash),
      quotaStub.tryConsumeNewRoom(burstIpHash),
      quotaStub.tryConsumeNewRoom(burstIpHash),
      quotaStub.tryConsumeNewRoom(burstIpHash),
    ]);
    const allowedCount = results.filter((r) => r.allowed).length;
    const rejectedCount = results.filter(
      (r) => !r.allowed && r.reason === 'ip_daily_limit',
    ).length;
    expect(allowedCount).toBe(2);
    expect(rejectedCount).toBe(3);

    // Non-finite usage values are safely ignored without SQLite constraint errors
    await quotaStub.recordRoomUsage(Number.NaN, Number.POSITIVE_INFINITY);
    const summary = await quotaStub.getQuotaSummary();
    expect(Number.isFinite(summary.billedRequests)).toBe(true);
  });
});
