import { env, exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  coerceBinaryPayload,
} from '@terribleturtles/ironstep/protocol';
import type { CoreServerWsFrame } from '@terribleturtles/ironstep/protocol';
import { ROOM_STARTER_PROTOCOL } from '../src/protocol.ts';
import {
  DEFAULT_ROOM_STARTER_CONFIG,
  INPUT_LEFT,
  INPUT_RIGHT,
  RoomStarterSim,
  createMoveCmd,
} from '../src/sim/roomSim.ts';
import type { RoomStarterCmd, RoomStarterConfig } from '../src/sim/roomSim.ts';

const BASE_ORIGIN = 'http://starter.ironstep.test';

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function postJoin(
  roomId: string,
  clientIp: string,
  body: Record<string, unknown>,
  origin = BASE_ORIGIN,
): Promise<Response> {
  return workerExports.default.fetch(`${BASE_ORIGIN}/api/rooms/${roomId}/join`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      'CF-Connecting-IP': clientIp,
    },
    body: JSON.stringify(body),
  });
}

async function openRoomSocket(
  roomId: string,
  sessionToken: string,
  clientIp: string,
  frames: CoreServerWsFrame<RoomStarterConfig, RoomStarterCmd>[],
): Promise<WebSocket> {
  const protocols = ROOM_STARTER_PROTOCOL.buildClientWsProtocols(sessionToken);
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
  ws.addEventListener('message', (evt: MessageEvent) => {
    const bytes = coerceBinaryPayload(evt.data);
    if (bytes === null) return;
    frames.push(
      ROOM_STARTER_PROTOCOL.decodeServerWsFrame(bytes, DEFAULT_ROOM_STARTER_CONFIG),
    );
  });
  ws.accept();
  return ws;
}

describe('examples/cloudflare-room workerd smoke suite', () => {
  it('serves /api/health with edge security headers, seals unmatched /api/* routes, and enforces Origin CSRF', async () => {
    const health = await workerExports.default.fetch(`${BASE_ORIGIN}/api/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(health.headers.get('Cache-Control')).toBe('no-store');
    expect(health.headers.get('X-Robots-Tag')).toContain('noindex');
    expect(await health.json()).toEqual({
      ok: true,
      service: 'ironstep-cloudflare-room',
    });

    const sealed = await workerExports.default.fetch(`${BASE_ORIGIN}/api/unknown`);
    expect(sealed.status).toBe(404);

    const badOrigin = await postJoin(
      'csrf-check',
      '203.0.113.1',
      { playerCount: 2 },
      'https://evil.example',
    );
    expect(badOrigin.status).toBe(403);
  });

  it('runs a 2P RoomDO lockstep session with QuotaDO accounting and Catchup v3 verification', async () => {
    const roomId = 'starter-smoke-room';
    const seed = 0x1337c0de;

    const joinRes1 = await postJoin(roomId, '203.0.113.10', {
      seed,
      playerCount: 2,
      displayName: 'Alice',
    });
    expect(joinRes1.status).toBe(200);
    const join1 = ROOM_STARTER_PROTOCOL.parseJoinRoomResponse(await joinRes1.json());
    expect(join1.slot).toBe(1);
    expect(join1.role).toBe('host');

    const joinRes2 = await postJoin(roomId, '203.0.113.11', {
      displayName: 'Bob',
    });
    expect(joinRes2.status).toBe(200);
    const join2 = ROOM_STARTER_PROTOCOL.parseJoinRoomResponse(await joinRes2.json());
    expect(join2.slot).toBe(2);
    expect(join2.role).toBe('guest');

    const frames1: CoreServerWsFrame<RoomStarterConfig, RoomStarterCmd>[] = [];
    const frames2: CoreServerWsFrame<RoomStarterConfig, RoomStarterCmd>[] = [];

    const ws1 = await openRoomSocket(roomId, join1.sessionToken, '203.0.113.10', frames1);
    const ws2 = await openRoomSocket(roomId, join2.sessionToken, '203.0.113.11', frames2);

    try {
      await waitUntil(
        () =>
          frames1.some((f) => f.type === 'welcome') &&
          frames2.some((f) => f.type === 'welcome'),
        'welcome frames on both peers',
      );

      // Send authoritative move commands from both peers
      ws1.send(
        ROOM_STARTER_PROTOCOL.encodeClientCommandsFrame(
          {
            branchId: join1.branchId,
            tick: 0,
            commands: [createMoveCmd(1, INPUT_RIGHT)],
          },
          DEFAULT_ROOM_STARTER_CONFIG,
        ),
      );
      ws2.send(
        ROOM_STARTER_PROTOCOL.encodeClientCommandsFrame(
          {
            branchId: join2.branchId,
            tick: 0,
            commands: [createMoveCmd(2, INPUT_LEFT)],
          },
          DEFAULT_ROOM_STARTER_CONFIG,
        ),
      );

      await waitUntil(
        () =>
          frames1.filter((f) => f.type === 'tick').length >= 3 &&
          frames2.filter((f) => f.type === 'tick').length >= 3,
        'authoritative tick broadcasts',
      );

      // Replay received ticks locally to verify sim + heartbeat path
      const ticks1 = frames1.filter((f) => f.type === 'tick');
      const sim = new RoomStarterSim();
      sim.init(seed, DEFAULT_ROOM_STARTER_CONFIG);
      let maxTick = 0;
      for (const frame of ticks1) {
        for (let t = maxTick + 1; t < frame.tick; t += 1) {
          sim.step(t, []);
        }
        sim.step(frame.tick, frame.commands);
        maxTick = frame.tick;
      }

      const hbFrame = ROOM_STARTER_PROTOCOL.encodeClientHeartbeatFrame({
        branchId: join1.branchId,
        tick: maxTick,
        hashes: sim.hash(),
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
      });
      ws1.send(hbFrame);
      ws2.send(hbFrame);

      // Inspect Catchup v3 bundle and room status over HTTP
      const catchupRes = await workerExports.default.fetch(
        `${BASE_ORIGIN}/api/rooms/${roomId}/catchup`,
        {
          headers: { 'CF-Connecting-IP': '203.0.113.10' },
        },
      );
      expect(catchupRes.status).toBe(200);
      const bundle = ROOM_STARTER_PROTOCOL.decodeCatchupBundle(
        new Uint8Array(await catchupRes.arrayBuffer()),
      );
      expect(bundle.seed).toBe(seed);
      expect(bundle.currentTick).toBeGreaterThanOrEqual(maxTick);

      const statusRes = await workerExports.default.fetch(
        `${BASE_ORIGIN}/api/rooms/${roomId}/status`,
        {
          headers: { 'CF-Connecting-IP': '203.0.113.10' },
        },
      );
      expect(statusRes.status).toBe(200);

      // Verify QuotaDO recorded room creation under the configured 80k cap
      const quotaStub = env.QUOTA_DO.getByName('global');
      const summary = await quotaStub.getQuotaSummary();
      expect(summary.roomsCreated).toBeGreaterThanOrEqual(1);
      expect(summary.dailyBilledCap).toBe(80_000);
    } finally {
      ws1.close(1000, 'done');
      ws2.close(1000, 'done');
    }
  });
});
