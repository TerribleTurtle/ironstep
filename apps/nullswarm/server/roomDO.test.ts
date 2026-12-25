import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { env, exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { hashClientIp } from '@terribleturtles/ironstep/cloudflare';
import { hexToBytes } from '@terribleturtles/ironstep/protocol';

function hasRoomMetaTable(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_meta' LIMIT 1",
      )
      .toArray().length > 0
  );
}
import {
  NULLSWARM_PROTOCOL_CODEC,
  WS_ERR_BAD_FRAME,
  WS_ERR_DISALLOWED_CMD,
  WS_ERR_INVALID_LOBBY,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  coerceBinaryPayload,
  parseJoinRoomResponse,
} from '../src/game/net/protocol.ts';
import {
  ACTION_DASH,
  CMD_LAG_SHIELD,
  DEFAULT_STARTING_HP,
  INPUT_RIGHT,
  MATCH_STATUS_ACTIVE,
  SIM_TICK_HZ,
  SIM_VERSION,
  STAGE_LAYOUT_CORRIDOR_H,
  STAGE_LAYOUT_CORRIDOR_V,
  STAGE_LAYOUT_OPEN_FIELD,
  STAGE_LAYOUT_RANDOM,
  createDefaultNullSwarmConfig,
  createInputDeltaCmd,
  createLagShieldCmd,
} from '../src/game/sim/config.ts';
import { createNullSwarmSim } from '../src/game/sim/nullSwarmSim.ts';
import { WS_MESSAGES_PER_BILLED_REQUEST } from './quotaDO.ts';
import { NULLSWARM_IP_HASH_SALT_PREFIX } from './roomDO.ts';

const BASE_ORIGIN = 'http://relay.nullswarm.test';

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label = 'condition',
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / 40));
  for (let attempt = 0; attempt < maxAttempts && Date.now() < deadline; attempt++) {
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

  it('supports pre-match Waiting Room, live lobbyConfig sync & validation, 60s->5s countdown, hibernation eviction, pre-match disconnect without Safe-Spots, Host launch, and post-match returnToLobby', async () => {
    const roomId = 'ns-waiting-room-e2e';
    const hostIp = '203.0.113.90';
    const guestIp = '203.0.113.91';

    const join1 = await postJoin(roomId, hostIp, {
      playerCount: 2,
      stageLayout: STAGE_LAYOUT_CORRIDOR_H,
      waitingRoom: true,
      displayName: 'AlphaHost',
    });
    expect(join1.status).toBe(200);
    const p1 = parseJoinRoomResponse(await join1.json());
    expect(p1.slot).toBe(1);
    expect(p1.inLobby).toBe(true);
    expect(p1.paused).toBe(true);

    const roomStub = env.ROOM_DO.getByName(roomId);
    const initInspect = await roomStub.getRoomInspection();
    expect(initInspect.inLobby).toBe(true);
    expect(initInspect.paused).toBe(true);
    expect(initInspect.activeTimer).toBe(false);
    expect(await runDurableObjectAlarm(roomStub)).toBe(false);

    const join2 = await postJoin(roomId, guestIp, {
      displayName: 'BetaGuest',
    });
    expect(join2.status).toBe(200);
    const p2 = parseJoinRoomResponse(await join2.json());
    expect(p2.slot).toBe(2);
    expect(p2.inLobby).toBe(true);

    const p1Frames: ReturnType<typeof NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame>[] = [];
    const p2Frames: ReturnType<typeof NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame>[] = [];

    const ws1 = await openRoomSocket(roomId, p1.sessionToken, hostIp, (evt) => {
      const bin = coerceBinaryPayload(evt.data);
      if (bin !== null) {
        p1Frames.push(NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame(bin));
      }
    });
    const ws2 = await openRoomSocket(roomId, p2.sessionToken, guestIp, (evt) => {
      const bin = coerceBinaryPayload(evt.data);
      if (bin !== null) {
        p2Frames.push(NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame(bin));
      }
    });

    await waitUntil(
      () =>
        p1Frames.some((f) => f.type === 'lobbyState' && f.inLobby) &&
        p2Frames.some((f) => f.type === 'lobbyState' && f.inLobby),
      'initial lobbyState on Host + Guest',
    );

    // Host sends live lobbyConfig with smuggled tickHz=60 & startingHp=999 -> server canonicalizes to 30 Hz / 100 HP
    ws1.send(
      NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyConfigFrame({
        branchId: 0,
        seed: 98765,
        config: createDefaultNullSwarmConfig({
          playerCount: 3,
          stageLayout: STAGE_LAYOUT_OPEN_FIELD,
          tickHz: 60,
          startingHp: 999,
        }),
      }),
    );

    await waitUntil(
      () =>
        p1Frames.some((f) => f.type === 'lobbyConfig' && f.seed === 98765) &&
        p2Frames.some((f) => f.type === 'lobbyConfig' && f.seed === 98765),
      'live lobbyConfig broadcast to Host + Guest',
    );

    const guestCfgFrame = p2Frames.find(
      (f) => f.type === 'lobbyConfig' && f.seed === 98765,
    );
    expect(guestCfgFrame).toBeDefined();
    if (guestCfgFrame !== undefined && guestCfgFrame.type === 'lobbyConfig') {
      expect(guestCfgFrame.config.stageLayout).toBe(STAGE_LAYOUT_OPEN_FIELD);
      expect(guestCfgFrame.config.playerCount).toBe(3);
      expect(guestCfgFrame.config.tickHz).toBe(SIM_TICK_HZ);
      expect(guestCfgFrame.config.startingHp).toBe(DEFAULT_STARTING_HP);
    }

    // Reject invalid stageLayout (corrupted wire byte -> stageLayout=99) without mutating room config
    const badStageFrame = NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyConfigFrame({
      branchId: 0,
      seed: 11111,
      config: createDefaultNullSwarmConfig({
        playerCount: 3,
        stageLayout: STAGE_LAYOUT_CORRIDOR_V,
      }),
    });
    const badView = new DataView(
      badStageFrame.buffer,
      badStageFrame.byteOffset,
      badStageFrame.byteLength,
    );
    badView.setInt32(badStageFrame.byteLength - 4, 99, true);
    const errCountBeforeBadStage = p1Frames.filter((f) => f.type === 'error').length;
    ws1.send(badStageFrame);
    await waitUntil(
      () => p1Frames.filter((f) => f.type === 'error').length > errCountBeforeBadStage,
      'invalid stageLayout lobbyConfig error',
    );
    const badStageErr = p1Frames.filter((f) => f.type === 'error').at(-1);
    expect(badStageErr?.type).toBe('error');
    if (badStageErr !== undefined && badStageErr.type === 'error') {
      expect([WS_ERR_BAD_FRAME, WS_ERR_INVALID_LOBBY]).toContain(badStageErr.errorCode);
    }

    // Reject shrinking playerCount below claimed slot #2 with WS_ERR_INVALID_LOBBY
    const errCountBeforeShrink = p1Frames.filter((f) => f.type === 'error').length;
    ws1.send(
      NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyConfigFrame({
        branchId: 0,
        seed: 22222,
        config: createDefaultNullSwarmConfig({
          playerCount: 1,
          stageLayout: STAGE_LAYOUT_OPEN_FIELD,
        }),
      }),
    );
    await waitUntil(
      () => p1Frames.filter((f) => f.type === 'error').length > errCountBeforeShrink,
      'shrink playerCount below claimed slot error',
    );
    const shrinkErr = p1Frames.filter((f) => f.type === 'error').at(-1);
    expect(shrinkErr?.type).toBe('error');
    if (shrinkErr !== undefined && shrinkErr.type === 'error') {
      expect(shrinkErr.errorCode).toBe(WS_ERR_INVALID_LOBBY);
    }

    // Guest readies first -> 60s countdown starts; Host readies second -> countdown snaps to <=5s
    ws2.send(NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyReadyFrame(0, true));
    await waitUntil(
      () =>
        p1Frames.some(
          (f) =>
            f.type === 'lobbyState' &&
            f.inLobby &&
            f.readyMask === 0b10 &&
            f.countdownMs > 50_000 &&
            f.countdownMs <= 60_000,
        ),
      '60s countdown after first Ready',
    );

    ws1.send(NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyReadyFrame(0, true));
    await waitUntil(
      () =>
        p1Frames.some(
          (f) =>
            f.type === 'lobbyState' &&
            f.inLobby &&
            f.readyMask === 0b11 &&
            f.countdownMs > 0 &&
            f.countdownMs <= 5_000,
        ) &&
        p2Frames.some(
          (f) =>
            f.type === 'lobbyState' &&
            f.inLobby &&
            f.readyMask === 0b11 &&
            f.countdownMs > 0 &&
            f.countdownMs <= 5_000,
        ),
      '5s fast countdown after all connected Ready',
    );

    // Verify live SQLite persistence of in_lobby / lobby_ready_mask / lobby_launch_at_ms
    await runInDurableObject(roomStub, (_inst, state) => {
      const metaRow = state.storage.sql
        .exec<{
          in_lobby: number;
          lobby_ready_mask: number;
          lobby_launch_at_ms: number;
        }>(
          'SELECT in_lobby, lobby_ready_mask, lobby_launch_at_ms FROM room_meta WHERE id = 1',
        )
        .one();
      expect(metaRow.in_lobby).toBe(1);
      expect(metaRow.lobby_ready_mask).toBe(0b11);
      expect(metaRow.lobby_launch_at_ms).toBeGreaterThan(Date.now());
      expect(metaRow.lobby_launch_at_ms).toBeLessThanOrEqual(Date.now() + 5_500);
    });

    // Quiesce in-memory countdown timer so workerd evictDurableObject evicts cleanly,
    // then restore persisted ready+deadline row to prove cold constructor rehydration (0 alarms)
    ws1.send(NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyReadyFrame(0, false));
    ws2.send(NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyReadyFrame(0, false));
    await waitUntil(
      async () => {
        const info = await roomStub.getRoomInspection();
        return info.lobbyReadyMask === 0 && !info.activeTimer;
      },
      'lobby timers quiesced for DO eviction',
    );
    const persistedDeadlineMs = Date.now() + 45_000;
    await runInDurableObject(roomStub, (_inst, state) => {
      state.storage.sql.exec(
        'UPDATE room_meta SET lobby_ready_mask = ?, lobby_launch_at_ms = ? WHERE id = 1',
        0b11,
        persistedDeadlineMs,
      );
    });
    await evictDurableObject(roomStub);
    const afterEvict = await roomStub.getRoomInspection();
    expect(afterEvict.inLobby).toBe(true);
    expect(afterEvict.lobbyReadyMask).toBe(0b11);
    expect(afterEvict.lobbyCountdownMs).toBeGreaterThan(30_000);
    expect(afterEvict.lobbyCountdownMs).toBeLessThanOrEqual(45_000);
    expect(afterEvict.activeTimer).toBe(true);
    expect(await runDurableObjectAlarm(roomStub)).toBe(false);

    // Pre-match disconnect skips Safe-Spots and clears disconnected seat's ready bit
    ws2.close(1000, 'pre-match disconnect');
    await waitUntil(
      async () => (await roomStub.getRoomInspection()).connectedSockets === 1,
      'pre-match guest disconnect processed',
    );
    const afterPreMatchDc = await roomStub.getRoomInspection();
    expect(afterPreMatchDc.inLobby).toBe(true);
    expect(afterPreMatchDc.safeSpots.length).toBe(0);
    expect(afterPreMatchDc.lobbyReadyMask).toBe(0b01);

    // Guest reconnects before launch
    const ws2Re = await openRoomSocket(roomId, p2.sessionToken, guestIp, (evt) => {
      const bin = coerceBinaryPayload(evt.data);
      if (bin !== null) {
        p2Frames.push(NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame(bin));
      }
    });
    await waitUntil(
      async () => (await roomStub.getRoomInspection()).connectedSockets === 2,
      'guest reconnected in waiting room',
    );

    // Host instant-start launches 30 Hz ticking
    ws1.send(NULLSWARM_PROTOCOL_CODEC.encodeClientLobbyStartFrame(0));
    await waitUntil(
      async () => {
        const info = await roomStub.getRoomInspection();
        return !info.inLobby && !info.paused && info.activeTimer && info.currentTick > 0;
      },
      'Host lobbyStart launches 30 Hz ticking',
    );

    // Host returnToLobby resets to tick 0, branchId + 1, inLobby: true while preserving both players
    ws1.send(NULLSWARM_PROTOCOL_CODEC.encodeClientReturnToLobbyFrame(0));
    await waitUntil(
      async () => {
        const info = await roomStub.getRoomInspection();
        return (
          info.inLobby &&
          info.branchId === 1 &&
          info.currentTick === 0 &&
          info.paused &&
          !info.activeTimer
        );
      },
      'Host returnToLobby resets to branch 1 tick 0 in lobby',
    );
    await waitUntil(
      () =>
        p1Frames.some((f) => f.type === 'roomReset' && f.branchId === 1) &&
        p2Frames.some((f) => f.type === 'roomReset' && f.branchId === 1) &&
        p2Frames.some((f) => f.type === 'lobbyState' && f.branchId === 1 && f.inLobby),
      'Host + Guest received roomReset + lobbyState for branch 1',
    );

    const postReturn = await roomStub.getRoomInspection();
    expect(postReturn.connectedSockets).toBe(2);
    expect(postReturn.connectedPlayerMask).toBe(0b11);
    expect(postReturn.seed).toBe(98765);
    expect(await runDurableObjectAlarm(roomStub)).toBe(false);

    ws1.close(1000, 'done');
    ws2Re.close(1000, 'done');
  });

  it('emits server-authoritative CMD_LAG_SHIELD on peer disconnect/reconnect and rejects client-spoofed Lag-Shield commands', async () => {
    const roomId = 'ns-lag-shield-room';
    const join1 = await postJoin(roomId, '203.0.113.80', {
      playerCount: 2,
      displayName: 'ShieldHost',
    });
    const join2 = await postJoin(roomId, '203.0.113.81', {
      displayName: 'ShieldGuest',
    });
    const p1 = parseJoinRoomResponse(await join1.json());
    const p2 = parseJoinRoomResponse(await join2.json());

    const p1Frames: ReturnType<typeof NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame>[] = [];
    const ws1 = await openRoomSocket(roomId, p1.sessionToken, '203.0.113.80', (evt) => {
      const bin = coerceBinaryPayload(evt.data);
      if (bin !== null) {
        p1Frames.push(NULLSWARM_PROTOCOL_CODEC.decodeServerWsFrame(bin));
      }
    });
    const ws2 = await openRoomSocket(roomId, p2.sessionToken, '203.0.113.81');

    // Start live 30 Hz match
    ws1.send(NULLSWARM_PROTOCOL_CODEC.encodeClientPauseFrame(0, false));
    await waitUntil(
      () => p1Frames.some((f) => f.type === 'tick' && f.tick >= 1),
      'match ticking before Lag-Shield test',
    );

    // 1. Client trying to spoof CMD_LAG_SHIELD over WS MUST be rejected with WS_ERR_DISALLOWED_CMD
    ws1.send(
      NULLSWARM_PROTOCOL_CODEC.encodeClientCommandsFrame({
        branchId: 0,
        tick: 0,
        commands: [createLagShieldCmd(0, 0, 1, true)],
      }),
    );
    await waitUntil(
      () =>
        p1Frames.some(
          (f) => f.type === 'error' && f.errorCode === WS_ERR_DISALLOWED_CMD,
        ),
      'client-spoofed CMD_LAG_SHIELD rejected',
    );

    // 2. Disconnecting P2 triggers onPeerLinkTransition -> authoritative CMD_LAG_SHIELD(active=true) for slot 2
    ws2.close(1000, 'simulate stall/disconnect');
    await waitUntil(
      () =>
        p1Frames.some(
          (f) =>
            f.type === 'tick' &&
            f.commands.some(
              (c) =>
                c.kind === CMD_LAG_SHIELD &&
                c.playerId === 2 &&
                c.active === true,
            ),
        ),
      'server emitted authoritative CMD_LAG_SHIELD(active=true) on P2 disconnect',
    );

    // 3. Reconnecting P2 triggers onPeerLinkTransition -> authoritative CMD_LAG_SHIELD(active=false) for slot 2
    const ws2Re = await openRoomSocket(roomId, p2.sessionToken, '203.0.113.81');
    await waitUntil(
      () =>
        p1Frames.some(
          (f) =>
            f.type === 'tick' &&
            f.commands.some(
              (c) =>
                c.kind === CMD_LAG_SHIELD &&
                c.playerId === 2 &&
                c.active === false,
            ),
        ),
      'server emitted authoritative CMD_LAG_SHIELD(active=false) on P2 reconnect',
    );

    ws1.close(1000, 'done');
    ws2Re.close(1000, 'done');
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
