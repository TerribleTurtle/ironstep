import {
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { env, exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  hasRoomMetaTable,
  hashClientIp,
} from '@terribleturtles/ironstep/cloudflare';
import { hexToBytes } from '@terribleturtles/ironstep/protocol';
import {
  NULLSWARM_PROTOCOL_CODEC,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  coerceBinaryPayload,
  parseJoinRoomResponse,
} from '../src/game/net/protocol.ts';
import {
  ACTION_DASH,
  INPUT_RIGHT,
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  SIM_VERSION,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
  createInputDeltaCmd,
} from '../src/game/sim/config.ts';
import { createNullSwarmSim } from '../src/game/sim/nullSwarmSim.ts';
import { WS_MESSAGES_PER_BILLED_REQUEST } from './quotaDO.ts';
import { NULLSWARM_IP_HASH_SALT_PREFIX } from './roomDO.ts';

const BASE_ORIGIN = 'http://relay.nullswarm.test';

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label = 'condition',
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for [${label}]`);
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

async function openRoomSocket(
  roomId: string,
  sessionToken: string,
  clientIp: string,
  onMessage?: (evt: MessageEvent) => void,
): Promise<WebSocket> {
  const protocols = NULLSWARM_PROTOCOL_CODEC.buildClientWsProtocols(sessionToken);
  const res = await workerExports.default.fetch(
    `${BASE_ORIGIN}/api/rooms/${roomId}/ws`,
    {
      headers: {
        Upgrade: 'websocket',
        Origin: BASE_ORIGIN,
        'CF-Connecting-IP': clientIp,
        'Sec-WebSocket-Protocol': protocols.join(', '),
      },
    },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (ws === null) {
    throw new Error('Expected WebSocket upgrade response');
  }
  ws.binaryType = 'arraybuffer';
  if (onMessage !== undefined) {
    ws.addEventListener('message', onMessage);
  }
  ws.accept();
  return ws;
}

describe('Null Swarm Cloudflare Worker, RoomDO (30 Hz) & QuotaDO (40k cap)', () => {
  it('serves /api/health with security headers and seals unmatched /api/* routes', async () => {
    const health = await workerExports.default.fetch(`${BASE_ORIGIN}/api/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
    expect(health.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(health.headers.get('Cache-Control')).toBe('no-store');
    expect(await health.json()).toEqual({ ok: true, service: 'nullswarm-relay' });

    const sealed = await workerExports.default.fetch(`${BASE_ORIGIN}/api/unknown`);
    expect(sealed.status).toBe(404);
    expect(sealed.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
  });

  it('runs 2P 30 Hz lockstep room with 1 B input-delta commands, Snapshot v1 upload, Safe-Spot on disconnect, and catchup bundle', async () => {
    const roomId = 'ns-coop-30hz-room';
    const join1 = await postJoin(roomId, '203.0.113.50', {
      playerCount: 2,
      displayName: 'RunnerOne',
    });
    expect(join1.status).toBe(200);
    const p1 = parseJoinRoomResponse(await join1.json());
    expect(p1.slot).toBe(1);
    expect(p1.simVersion).toBe(SIM_VERSION);

    const join2 = await postJoin(roomId, '203.0.113.51', {
      displayName: 'RunnerTwo',
    });
    expect(join2.status).toBe(200);
    const p2 = parseJoinRoomResponse(await join2.json());
    expect(p2.slot).toBe(2);

    const p1Frames: ReturnType<typeof NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame>[] = [];
    const p1Texts: string[] = [];
    const ws1 = await openRoomSocket(roomId, p1.sessionToken, '203.0.113.50', (evt) => {
      if (typeof evt.data === 'string') {
        p1Texts.push(evt.data);
        return;
      }
      const bin = coerceBinaryPayload(evt.data);
      if (bin !== null) {
        p1Frames.push(NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame(bin));
      }
    });
    const ws2 = await openRoomSocket(roomId, p2.sessionToken, '203.0.113.51');

    // Keepalive text ping/pong
    ws1.send(WS_KEEPALIVE_PING);
    // Unpause room so 30 Hz tick loop advances
    ws1.send(NULLSWARM_PROTOCOL_CODEC.encodeClientPauseFrame(0, false));
    // Submit 1-byte input delta command
    ws1.send(
      NULLSWARM_PROTOCOL_CODEC.encodeClientCommandsFrame({
        branchId: 0,
        tick: 0,
        commands: [createInputDeltaCmd(0, 0, 1, INPUT_RIGHT | ACTION_DASH)],
      }),
    );

    const roomStub = env.ROOM_DO.getByName(roomId);
    await waitUntil(
      async () =>
        p1Texts.includes(WS_KEEPALIVE_PONG) &&
        p1Frames.some((f) => f.type === 'welcome') &&
        (await roomStub.getRoomInspection()).currentTick > 0,
      'welcome, keepalive pong, and 30 Hz tick advance',
    );

    expect(p1Texts).toContain(WS_KEEPALIVE_PONG);
    const welcome = p1Frames.find((f) => f.type === 'welcome');
    expect(welcome).toBeDefined();
    if (welcome !== undefined && welcome.type === 'welcome') {
      expect(welcome.config.tickHz).toBe(SIM_TICK_HZ);
      expect(welcome.config.playerCount).toBe(2);

      // Upload a verified Snapshot v1 from local NullSwarmSim at tick 0
      const sim = createNullSwarmSim();
      sim.init(welcome.seed, welcome.config);
      const snapBytes = sim.serialize();
      const digest = sim.hash();
      ws1.send(
        NULLSWARM_PROTOCOL_CODEC.encodeClientSnapshotUploadFrame({
          branchId: welcome.branchId,
          tick: 0,
          rootHash: digest.root,
          stateBlob: snapBytes,
        }),
      );
      ws1.send(
        NULLSWARM_PROTOCOL_CODEC.encodeClientHeartbeatFrame({
          branchId: welcome.branchId,
          tick: 0,
          matchStatus: MATCH_STATUS_ACTIVE,
          hashes: digest,
        }),
      );
    }

    const pongsBeforeFlush = p1Texts.filter((t) => t === WS_KEEPALIVE_PONG).length;
    ws1.send(WS_KEEPALIVE_PING);
    await waitUntil(
      () => p1Texts.filter((t) => t === WS_KEEPALIVE_PONG).length > pongsBeforeFlush,
      'snapshotUpload and heartbeat processed on ws1',
    );

    // Disconnect P2 mid-match to verify Safe-Spot creation
    ws2.close(1000, 'test disconnect');
    await waitUntil(
      async () => (await roomStub.getRoomInspection()).safeSpots.length >= 1,
      'P2 disconnect Safe-Spot creation',
    );

    const inspection = await roomStub.getRoomInspection();
    expect(inspection.initialized).toBe(true);
    expect(inspection.currentTick).toBeGreaterThan(0);
    expect(inspection.safeSpots.length).toBeGreaterThanOrEqual(1);
    expect(await runDurableObjectAlarm(roomStub)).toBe(false);

    // Fetch binary catch-up bundle via HTTP
    const catchupRes = await workerExports.default.fetch(
      `${BASE_ORIGIN}/api/rooms/${roomId}/catchup`,
      {
        headers: {
          Authorization: `Bearer ${p1.sessionToken}`,
          'CF-Connecting-IP': '203.0.113.50',
        },
      },
    );
    expect(catchupRes.status).toBe(200);
    const bundle = NULLSWARM_PROTOCOL_CODEC.decodeCatchupBundle(
      new Uint8Array(await catchupRes.arrayBuffer()),
    );
    expect(bundle.config.tickHz).toBe(SIM_TICK_HZ);
    expect(bundle.safeSpots.length).toBeGreaterThanOrEqual(1);

    ws1.close(1000, 'done');
  });

  it('creates rooms with host-chosen stageLayout (Vertical Shaft, Open Field, Random) and syncs guests', async () => {
    const cases = [
      {
        roomId: 'ns-stage-shaft',
        hostStage: STAGE_LAYOUT_CORRIDOR_V,
        guestRequestedStage: STAGE_LAYOUT_CORRIDOR_H,
      },
      {
        roomId: 'ns-stage-field',
        hostStage: STAGE_LAYOUT_OPEN_FIELD,
        guestRequestedStage: STAGE_LAYOUT_CORRIDOR_V,
      },
      {
        roomId: 'ns-stage-random',
        hostStage: STAGE_LAYOUT_RANDOM,
        guestRequestedStage: STAGE_LAYOUT_OPEN_FIELD,
      },
    ] as const;

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      if (c === undefined) continue;
      const hostIp = `203.0.113.${60 + i * 2}`;
      const guestIp = `203.0.113.${61 + i * 2}`;

      const hostJoin = await postJoin(c.roomId, hostIp, {
        playerCount: 2,
        stageLayout: c.hostStage,
      });
      expect(hostJoin.status).toBe(200);
      const hostRes = parseJoinRoomResponse(await hostJoin.json());
      const hostConfig = NULLSWARM_PROTOCOL_CODEC.decodeConfig(
        hexToBytes(hostRes.configHex),
      );
      expect(hostConfig.stageLayout).toBe(c.hostStage);

      // Guest joins existing room (even with a different stageLayout in payload) and inherits host config
      const guestJoin = await postJoin(c.roomId, guestIp, {
        stageLayout: c.guestRequestedStage,
      });
      expect(guestJoin.status).toBe(200);
      const guestRes = parseJoinRoomResponse(await guestJoin.json());
      expect(guestRes.slot).toBe(2);
      const guestConfig = NULLSWARM_PROTOCOL_CODEC.decodeConfig(
        hexToBytes(guestRes.configHex),
      );
      expect(guestConfig.stageLayout).toBe(c.hostStage);
      expect(guestRes.configHex).toBe(hostRes.configHex);

      // Verify WebSocket welcome frame delivers the same stageLayout to Guest
      const guestFrames: ReturnType<
        typeof NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame
      >[] = [];
      const guestWs = await openRoomSocket(
        c.roomId,
        guestRes.sessionToken,
        guestIp,
        (evt) => {
          const bin = coerceBinaryPayload(evt.data);
          if (bin !== null) {
            guestFrames.push(NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame(bin));
          }
        },
      );
      await waitUntil(
        () => guestFrames.some((f) => f.type === 'welcome'),
        `guest welcome for ${c.roomId}`,
      );
      const welcome = guestFrames.find((f) => f.type === 'welcome');
      expect(welcome).toBeDefined();
      if (welcome !== undefined && welcome.type === 'welcome') {
        expect(welcome.config.stageLayout).toBe(c.hostStage);
      }
      guestWs.close(1000, 'done');
    }

    // Omitting stageLayout defaults to Horizontal Corridor
    const defaultJoin = await postJoin('ns-stage-default', '203.0.113.70', {
      playerCount: 2,
    });
    expect(defaultJoin.status).toBe(200);
    const defaultRes = parseJoinRoomResponse(await defaultJoin.json());
    const defaultCfg = NULLSWARM_PROTOCOL_CODEC.decodeConfig(
      hexToBytes(defaultRes.configHex),
    );
    expect(defaultCfg.stageLayout).toBe(STAGE_LAYOUT_CORRIDOR_H);
  });

  it('rejects invalid stageLayout (99, non-integer, string) with HTTP 400 and 0 RoomDO SQLite tables', async () => {
    const invalidBodies: readonly Record<string, unknown>[] = [
      { playerCount: 2, stageLayout: 99 },
      { playerCount: 2, stageLayout: 1.5 },
      { playerCount: 2, stageLayout: '2' },
    ];

    for (let i = 0; i < invalidBodies.length; i++) {
      const roomId = `ns-bad-stage-${i}`;
      const res = await postJoin(roomId, '203.0.113.80', invalidBodies[i]);
      expect(res.status).toBe(400);
      const payload: unknown = await res.json();
      expect(payload).toMatchObject({
        error: expect.stringContaining('stageLayout'),
      });

      const stub = env.ROOM_DO.getByName(roomId);
      const hasTables = await runInDurableObject(stub, (_inst, state) =>
        hasRoomMetaTable(state.storage.sql),
      );
      expect(hasTables).toBe(false);
    }
  });

  it('enforces 40,000/day QuotaDO cap with 0 RoomDO SQLite tables on 503 reject and 0 setAlarm()', async () => {
    expect(env.DAILY_BILLED_REQUEST_CAP).toBe(40_000);
    const quotaStub = env.QUOTA_DO.getByName('global');

    const activeJoin = await postJoin('ns-quota-active', '198.51.100.10', {
      playerCount: 2,
    });
    expect(activeJoin.status).toBe(200);
    const activeData = parseJoinRoomResponse(await activeJoin.json());

    await quotaStub.recordRoomUsage(
      env.DAILY_BILLED_REQUEST_CAP * WS_MESSAGES_PER_BILLED_REQUEST,
    );

    const summary = await quotaStub.getQuotaSummary();
    expect(summary.dailyBilledCap).toBe(40_000);
    expect(summary.globalBudgetExhausted).toBe(true);

    const rejected = await postJoin('ns-quota-blocked', '198.51.100.11', {
      playerCount: 2,
    });
    expect(rejected.status).toBe(503);

    const blockedStub = env.ROOM_DO.getByName('ns-quota-blocked');
    const hasTables = await runInDurableObject(
      blockedStub,
      (_inst, state) => hasRoomMetaTable(state.storage.sql),
    );
    expect(hasTables).toBe(false);

    // Existing room reconnect still works
    const reconnect = await postJoin('ns-quota-active', '198.51.100.10', {
      sessionToken: activeData.sessionToken,
    });
    expect(reconnect.status).toBe(200);

    // Zero alarms scheduled on QuotaDO and RoomDO
    expect(await runDurableObjectAlarm(quotaStub)).toBe(false);
    expect(await runDurableObjectAlarm(blockedStub)).toBe(false);

    // Verify salted IP hash isolation from Pylon Fall
    const nsHash = await hashClientIp('198.51.100.10', NULLSWARM_IP_HASH_SALT_PREFIX);
    const pfHash = await hashClientIp('198.51.100.10', 'pylonfall-ip:');
    expect(nsHash).not.toBe(pfHash);
  });
});
