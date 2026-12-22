import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LockstepClient } from '../net/index.ts';
import type { LockstepClientAdapter } from '../net/index.ts';
import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
  isPlainRecord,
  parseBaseJoinRoomRequest,
} from '../protocol/index.ts';
import type { BaseJoinRoomRequest } from '../protocol/index.ts';
import { DirectSimHost } from '../runtime/index.ts';
import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  fnv1aI32,
  fnv1aU32,
} from '../sim/hash.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
  createReplayCodec,
} from '../sim/replayCodec.ts';
import type {
  BaseSimCommand,
  BaseSimConfig,
  PackedFrameMeta,
  SimModule,
  StateDigest,
} from '../sim/types.ts';
import {
  NODE_WS_READY_STATE_CLOSED,
  NODE_WS_READY_STATE_OPEN,
  NO_INDEX_ROBOTS_TAG,
  NodeRoomServer,
  coerceNodeWsCloseReason,
  coerceNodeWsMessage,
  createInMemoryPeerPair,
  openNodeSqliteRoomPort,
} from './index.ts';
import type { NodeWebSocketLike, RoomLockstepAdapter } from './index.ts';

interface CounterConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

interface CounterCmd extends BaseSimCommand {
  readonly delta: number;
}

const COUNTER_CMD_CODEC = createCommandStreamCodec<CounterConfig, CounterCmd>({
  validateCommand(cmd) {
    if (cmd.playerId < 1 || cmd.playerId > 4) {
      throw new RangeError(`Invalid playerId ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.delta);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    return {
      tick,
      seq,
      playerId: r.readByte(),
      kind: r.readByte(),
      delta: r.readZigZagI32(),
    };
  },
});

function encodeCounterConfig(cfg: CounterConfig): Uint8Array {
  const w = new BinaryWriter(2);
  w.writeByte(cfg.tickHz);
  w.writeByte(cfg.playerCount);
  return w.toUint8Array();
}

function decodeCounterConfig(bytes: Uint8Array, byteOffset = 0): CounterConfig {
  const r = new BinaryReader(bytes, byteOffset);
  const hz = r.readByte();
  if (hz !== 20) throw new RangeError(`Expected 20Hz, got ${hz}`);
  return { tickHz: 20, playerCount: r.readByte() };
}

const COUNTER_PROTOCOL = createLockstepProtocolCodec<
  CounterConfig,
  CounterCmd,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1
>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is 0 | 1 => raw === 0 || raw === 1,
  encodeConfig: encodeCounterConfig,
  decodeConfig: decodeCounterConfig,
  encodeCommandPacket: COUNTER_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: COUNTER_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: COUNTER_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: COUNTER_CMD_CODEC.decodeTickCommands,
});

const COUNTER_REPLAY_CODEC = createReplayCodec<CounterConfig, CounterCmd>({
  encodeConfig: encodeCounterConfig,
  decodeConfig: decodeCounterConfig,
  configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
  encodeCommandStream: COUNTER_CMD_CODEC.encodeReplayCommandStream,
  decodeCommandStream: COUNTER_CMD_CODEC.decodeReplayCommandStream,
});

class CounterSim implements SimModule<CounterConfig, CounterCmd, null, number> {
  public readonly simVersion = '0.1.0-node-e2e';
  private seed = 1;
  private cfg: CounterConfig = { tickHz: 20, playerCount: 2 };
  private tick = 0;
  private branchId = 0;
  private total = 0;

  public init(seed: number, config: CounterConfig): void {
    this.seed = seed >>> 0;
    this.cfg = config;
    this.tick = 0;
    this.branchId = 0;
    this.total = 0;
  }

  public setBranchId(branchId: number): void {
    this.branchId = branchId >>> 0;
  }

  public getTick(): number {
    return this.tick;
  }

  public getRenderBufferByteLength(): number {
    return 0;
  }

  public step(tick: number, commands: readonly CounterCmd[]): void {
    this.tick = tick >>> 0;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      if (cmd !== undefined) {
        this.total = (this.total + cmd.delta) | 0;
      }
    }
  }

  public serialize(): Uint8Array {
    const w = new BinaryWriter(16);
    w.writeU32LE(this.seed);
    w.writeU32LE(this.tick);
    w.writeByte(this.cfg.tickHz);
    w.writeByte(this.cfg.playerCount);
    w.writeI32LE(this.total);
    return w.toUint8Array();
  }

  public deserialize(bytes: Uint8Array): void {
    const r = new BinaryReader(bytes);
    this.seed = r.readU32LE();
    this.tick = r.readU32LE();
    const hz = r.readByte();
    if (hz !== 20) throw new RangeError(`Bad hz ${hz}`);
    this.cfg = { tickHz: 20, playerCount: r.readByte() };
    this.total = r.readI32LE();
  }

  public hash(): StateDigest {
    const h = fnv1aI32(fnv1aU32(FNV1A_OFFSET_BASIS, this.tick), this.total);
    return createStateDigest(h, this.seed, this.cfg.playerCount, 0, 0);
  }

  public packRenderFrame(): PackedFrameMeta<null, number> {
    return {
      tick: this.tick,
      branchId: this.branchId,
      activeUnits: 0,
      worldVersion: 1,
      worldDelta: null,
      hud: this.total,
      hashes: this.hash(),
    };
  }
}

function createServerAdapter(): RoomLockstepAdapter<
  CounterConfig,
  CounterCmd,
  BaseJoinRoomRequest,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1,
  never,
  NodeWebSocketLike
> {
  return {
    simVersion: '0.1.0-node-e2e',
    activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
    protocol: COUNTER_PROTOCOL,
    lobbyPolicy: { kind: 'all_ready_auto', requireFullRoom: true },
    createDefaultConfig: () => ({ tickHz: 20, playerCount: 2 }),
    createRoomConfig: (req) => ({
      tickHz: 20,
      playerCount: req.playerCount ?? 2,
    }),
    configsEqual: (a, b) =>
      a.tickHz === b.tickHz && a.playerCount === b.playerCount,
    getPlayerCount: (cfg) => cfg.playerCount,
    stampIngressCommand: (cmd, tick, seq, slot) => ({
      ...cmd,
      tick,
      seq,
      playerId: slot,
    }),
    inspectSnapshotHeader(blob) {
      const r = new BinaryReader(blob);
      const seed = r.readU32LE();
      const tick = r.readU32LE();
      const hz = r.readByte();
      if (hz !== 20) throw new RangeError(`Bad snapshot hz ${hz}`);
      const playerCount = r.readByte();
      return { seed, tick, config: { tickHz: 20, playerCount } };
    },
    encodeReplayCommandStream: COUNTER_CMD_CODEC.encodeReplayCommandStream,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
}

describe('NodeRoomServer real node:http REST, wsBridge, and 2P LockstepClient E2E', () => {
  it('serves /api/rooms/* over real node:http with security headers, CSRF/Content-Type checks, and /api/* 404 seal', async () => {
    const roomServer = new NodeRoomServer({
      adapter: createServerAdapter(),
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseBaseJoinRoomRequest,
    });

    const httpServer = createServer((req, res) => {
      void roomServer.handleNodeRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const address = httpServer.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected TCP AddressInfo');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // Unmatched /api/* sealed with 404 + security headers
      const notFoundRes = await fetch(`${baseUrl}/api/unknown`);
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get('X-Robots-Tag')).toBe(NO_INDEX_ROBOTS_TAG);
      expect(notFoundRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(notFoundRes.headers.get('Cache-Control')).toBe('no-store');

      // Non-JSON Content-Type rejected with 415
      const badContentType = await fetch(`${baseUrl}/api/rooms/http-test/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      });
      expect(badContentType.status).toBe(415);

      // Cross-site Sec-Fetch-Site rejected with 403
      const csrfRes = await fetch(`${baseUrl}/api/rooms/http-test/join`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: '{}',
      });
      expect(csrfRes.status).toBe(403);

      // Valid POST /join creates room & GET /status + /catchup + /bug-bundle succeed
      const joinRes = await fetch(`${baseUrl}/api/rooms/http-test/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerCount: 2, seed: 555, displayName: 'Alice' }),
      });
      expect(joinRes.status).toBe(200);
      const joinedRaw: unknown = await joinRes.json();
      expect(isPlainRecord(joinedRaw)).toBe(true);
      if (!isPlainRecord(joinedRaw)) return;
      expect(joinedRaw['roomId']).toBe('http-test');
      expect(joinedRaw['slot']).toBe(1);
      expect(joinedRaw['seed']).toBe(555);

      const statusRes = await fetch(`${baseUrl}/api/rooms/http-test/status`);
      expect(statusRes.status).toBe(200);
      const statusRaw: unknown = await statusRes.json();
      expect(isPlainRecord(statusRaw)).toBe(true);
      if (!isPlainRecord(statusRaw)) return;
      expect(statusRaw['initialized']).toBe(true);
      expect(statusRaw['seed']).toBe(555);

      const catchupRes = await fetch(`${baseUrl}/api/rooms/http-test/catchup`);
      expect(catchupRes.status).toBe(200);
      expect(catchupRes.headers.get('Content-Type')).toBe('application/octet-stream');
      const catchupBytes = new Uint8Array(await catchupRes.arrayBuffer());
      const decodedCatchup = COUNTER_PROTOCOL.decodeCatchupBundle(catchupBytes);
      expect(decodedCatchup.seed).toBe(555);

      const bugRes = await fetch(`${baseUrl}/api/rooms/http-test/bug-bundle`);
      expect(bugRes.status).toBe(200);
      const bugBundleRaw: unknown = await bugRes.json();
      expect(isPlainRecord(bugBundleRaw)).toBe(true);
      if (!isPlainRecord(bugBundleRaw)) return;
      expect(bugBundleRaw['roomId']).toBe('http-test');
    } finally {
      await roomServer.close();
      await new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('releases uninitialized room probes, enforces fail-closed WS origin, rejects dead-socket attach, and deduplicates error+close', async () => {
    let closedSqlCount = 0;
    const server = new NodeRoomServer({
      adapter: createServerAdapter(),
      maxRooms: 1,
      openRoomSql: async () => {
        const managed = await openNodeSqliteRoomPort(':memory:');
        return {
          port: managed.port,
          close: () => {
            closedSqlCount++;
            managed.close();
          },
        };
      },
      parseJoinRequest: parseBaseJoinRoomRequest,
    });

    try {
      // 3 probes on nonexistent rooms must NOT exhaust maxRooms=1 or leak SQLite handles
      for (const probeId of ['probe-1', 'probe-2', 'probe-3']) {
        const res = await server.handleFetch(
          new Request(`http://node.local/api/rooms/${probeId}/status`),
          '127.0.0.1',
        );
        expect(res.status).toBe(200);
      }
      expect(server.activeRoomCount).toBe(0);
      expect(closedSqlCount).toBe(3);

      // Creating a real room still succeeds under maxRooms=1
      const joinRes = await server.handleFetch(
        new Request('http://node.local/api/rooms/real-room/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerCount: 2, seed: 42 }),
        }),
        '127.0.0.1',
      );
      expect(joinRes.status).toBe(200);
      const joinedRaw: unknown = await joinRes.json();
      expect(isPlainRecord(joinedRaw)).toBe(true);
      if (!isPlainRecord(joinedRaw)) return;
      const token = String(joinedRaw['sessionToken']);

      // Cross-origin browser WS without expectedOrigin fails closed (403)
      const badOriginAuth = await server.authenticateWsUpgrade('real-room', {
        protocolHeader: `lockstep.v1, token.${token}`,
        originHeader: 'https://evil.example',
      });
      expect(badOriginAuth.ok).toBe(false);
      if (!badOriginAuth.ok) {
        expect(badOriginAuth.status).toBe(403);
      }

      // Attach live peer, then attempt attach with already-closed socket: live peer must stay open
      const livePair = createInMemoryPeerPair();
      const liveClientClosed: number[] = [];
      livePair.connectClient({
        onOpen: () => {},
        onMessage: () => {},
        onClose: (code) => liveClientClosed.push(code),
        onError: () => {},
      });
      const liveAttached = await server.attachWebSocket(
        'real-room',
        livePair.serverSocket,
        {
          protocolHeader: `lockstep.v1, token.${token}`,
          originHeader: 'http://node.local',
          expectedOrigin: 'http://node.local',
        },
      );
      expect(liveAttached.accepted).toBe(true);

      const deadSocket: NodeWebSocketLike = {
        readyState: NODE_WS_READY_STATE_CLOSED,
        send: () => {},
        close: () => {},
        on: () => {},
      };
      const deadAttached = await server.attachWebSocket('real-room', deadSocket, {
        protocolHeader: `lockstep.v1, token.${token}`,
        originHeader: 'http://node.local',
        expectedOrigin: 'http://node.local',
      });
      expect(deadAttached.accepted).toBe(false);
      await flushMicrotasks();
      expect(liveClientClosed).toEqual([]);
      expect(server.getRoomCore('real-room')?.getOpenPeerCount()).toBe(1);

      // error followed by close on a ws-style socket only triggers disconnect once
      const listeners = new Map<string, ((...args: readonly unknown[]) => void)[]>();
      let openState: number = NODE_WS_READY_STATE_OPEN;
      let closeCalls = 0;
      const wsLike: NodeWebSocketLike = {
        get readyState() {
          return openState;
        },
        send: () => {},
        close: () => {
          closeCalls++;
          openState = NODE_WS_READY_STATE_CLOSED;
        },
        on(event, fn) {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
      };
      const join2Res = await server.handleFetch(
        new Request('http://node.local/api/rooms/real-room/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        '127.0.0.1',
      );
      const join2Raw: unknown = await join2Res.json();
      expect(isPlainRecord(join2Raw)).toBe(true);
      if (!isPlainRecord(join2Raw)) return;
      const attach2 = await server.attachWebSocket('real-room', wsLike, {
        protocolHeader: `lockstep.v1, token.${String(join2Raw['sessionToken'])}`,
        originHeader: 'http://node.local',
        expectedOrigin: 'http://node.local',
      });
      expect(attach2.accepted).toBe(true);
      for (const fn of listeners.get('error') ?? []) fn(new Error('boom'));
      for (const fn of listeners.get('close') ?? []) fn(1006, '');
      expect(closeCalls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('coerces ws Buffer, fragmented Buffer[], and close-reason buffers cleanly', () => {
    const bin = coerceNodeWsMessage(Buffer.from([1, 2, 3]), true);
    expect(bin).toBeInstanceOf(Uint8Array);
    expect(Array.from(bin instanceof Uint8Array ? bin : [])).toEqual([1, 2, 3]);

    const text = coerceNodeWsMessage(Buffer.from('ls:ping'), false);
    expect(text).toBe('ls:ping');

    const fragmented = coerceNodeWsMessage(
      [Buffer.from([0xaa, 0xbb]), Buffer.from([0xcc])],
      true,
    );
    expect(Array.from(fragmented instanceof Uint8Array ? fragmented : [])).toEqual([
      0xaa, 0xbb, 0xcc,
    ]);
    expect(coerceNodeWsCloseReason(Buffer.from('Superseded'))).toBe('Superseded');
  });

  it('runs a full 2P LockstepClient match over NodeRoomServer + file-backed node:sqlite, survives rewind and server restart, and evicts idle rooms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ironstep-node-e2e-'));
    const roomDbPath = join(dir, 'coop-room.sqlite');
    let now = 50_000;

    const createServerInstance = () =>
      new NodeRoomServer({
        adapter: createServerAdapter(),
        openRoomSql: () => openNodeSqliteRoomPort(roomDbPath),
        parseJoinRequest: parseBaseJoinRoomRequest,
        idleEvictMs: 1_000,
        nowMs: () => now,
      });

    const connectLockstepClient = (
      server: NodeRoomServer<
        CounterConfig,
        CounterCmd,
        BaseJoinRoomRequest,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1
      >,
    ) => {
      const sim = new CounterSim();
      let latestHud = 0;
      let latestTick = 0;
      let latestBranch = 0;
      let latestHash = 0;
      let clientRef: LockstepClient<
        CounterConfig,
        CounterCmd,
        BaseJoinRoomRequest,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1
      > | null = null;

      const host = new DirectSimHost(sim, {
        onFrame(frame, telemetry) {
          latestHud = frame.meta.hud ?? 0;
          latestTick = frame.meta.tick;
          latestBranch = frame.meta.branchId;
          latestHash = frame.meta.hashes.root;
          clientRef?.notifySimFrame(
            telemetry.sessionId,
            frame.meta.tick,
            frame.meta.branchId,
            frame.meta.hashes,
            0,
          );
        },
      });

      const clientAdapter: LockstepClientAdapter<
        CounterConfig,
        CounterCmd,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1
      > = {
        protocol: COUNTER_PROTOCOL,
        activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
        simVersion: '0.1.0-node-e2e',
        defaultTickHz: 20,
        tabChannelName: 'counter.tabs.v1',
        tabMessagePrefix: 'ct',
        replayCodec: COUNTER_REPLAY_CODEC,
        createDefaultConfig: () => ({ tickHz: 20, playerCount: 2 }),
      };

      const client = new LockstepClient(host, clientAdapter, {
        baseOrigin: 'http://node.local',
        jitterBufferTicks: 0,
        autoUploadSnapshots: false,
        fetchFn: (input, init) => {
          const req = new Request(input, init);
          return server.handleFetch(req, '127.0.0.1');
        },
        openSocketFn: async (wsUrl, protocols, handlers) => {
          const url = new URL(wsUrl.replace(/^ws:/, 'http:'));
          const roomId = url.pathname.split('/')[3] ?? '';
          const pair = createInMemoryPeerPair();
          const conn = pair.connectClient(handlers);
          const attached = await server.attachWebSocket(roomId, pair.serverSocket, {
            protocolHeader: protocols.join(', '),
            originHeader: 'http://node.local',
            expectedOrigin: 'http://node.local',
          });
          if (!attached.accepted) {
            throw new Error(`WS attach failed (${attached.status}): ${attached.error}`);
          }
          return conn;
        },
      });
      clientRef = client;

      return {
        client,
        host,
        getState: () => ({
          hud: latestHud,
          tick: latestTick,
          branch: latestBranch,
          hash: latestHash,
        }),
        dispose: () => {
          client.disconnect();
          host.dispose();
        },
      };
    };

    const server1 = createServerInstance();
    const p1 = connectLockstepClient(server1);
    const p2 = connectLockstepClient(server1);

    try {
      await p1.client.connect('coop-room', {
        waitingRoom: true,
        playerCount: 2,
        seed: 4242,
        displayName: 'Alpha',
      });
      await p2.client.connect('coop-room', { displayName: 'Beta' });
      await flushMicrotasks();

      expect(p1.client.getState().lobby.inLobby).toBe(true);
      expect(p2.client.getState().lobby.inLobby).toBe(true);

      // Both players ready -> waiting room auto-launches
      p1.client.sendLobbyReady(true);
      p2.client.sendLobbyReady(true);
      await flushMicrotasks();

      const core1 = server1.getRoomCore('coop-room');
      expect(core1).toBeDefined();
      expect(p1.client.getState().lobby.inLobby).toBe(false);

      // Both players submit commands; step authoritative ticks deterministically
      p1.client.sendCommands([{ tick: 1, seq: 0, playerId: 1, kind: 1, delta: 10 }]);
      p2.client.sendCommands([{ tick: 1, seq: 0, playerId: 2, kind: 1, delta: 25 }]);
      await flushMicrotasks();

      await core1?.stepAuthoritativeTicks(3);
      await flushMicrotasks(12);

      // Both clients converge on identical state + StateDigest root hash
      expect(p1.getState().hud).toBe(35);
      expect(p2.getState().hud).toBe(35);
      expect(p1.getState().tick).toBe(3);
      expect(p2.getState().tick).toBe(3);
      expect(p1.getState().hash).toBe(p2.getState().hash);

      // Majority rewind to tick 0 truncates commands and advances branchId to 1
      p1.client.requestRewind(0, true);
      await flushMicrotasks();
      p2.client.approvePendingRewind();
      await flushMicrotasks(12);

      expect(p1.getState().branch).toBe(1);
      expect(p2.getState().branch).toBe(1);
      expect(p1.getState().tick).toBe(0);
      expect(p1.getState().hud).toBe(0);

      // Add a post-rewind command on branch 1 and advance 2 ticks before shutting down server1
      p1.client.sendPause(false);
      await flushMicrotasks();
      p1.client.sendCommands([{ tick: 1, seq: 0, playerId: 1, kind: 1, delta: 7 }]);
      await flushMicrotasks();
      await core1?.stepAuthoritativeTicks(2);
      await flushMicrotasks(12);
      expect(p1.getState().hud).toBe(7);
      expect(p2.getState().hud).toBe(7);

      const savedToken = p1.client.getSessionToken();
      expect(savedToken).toBeTruthy();
      if (savedToken === null) {
        throw new Error('Expected sessionToken after connect');
      }

      p1.dispose();
      p2.dispose();
      await server1.close();

      // Reopen a brand-new NodeRoomServer against the same SQLite file
      const server2 = createServerInstance();
      const reconnected = connectLockstepClient(server2);
      try {
        await reconnected.client.connect('coop-room', {
          sessionToken: savedToken,
        });
        await flushMicrotasks(12);

        // Client rehydrates branch 1, tick 2, hud = 7 seamlessly from SQLite catchup
        expect(reconnected.getState().branch).toBe(1);
        expect(reconnected.getState().tick).toBe(2);
        expect(reconnected.getState().hud).toBe(7);

        reconnected.dispose();
        await flushMicrotasks();
        now += 2_000;
        expect(server2.evictIdleRooms(now)).toBe(1);
        expect(server2.activeRoomCount).toBe(0);
      } finally {
        await server2.close();
      }
    } finally {
      p1.dispose();
      p2.dispose();
      await server1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
