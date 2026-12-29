import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LockstepClient } from '../net/index.ts';
import type { LockstepClientAdapter } from '../net/index.ts';
import {
  HEX_TOKEN_RE,
  LOCKSTEP_MATCH_ACTIVE,
  MAX_RTC_SIGNAL_BYTES,
  WS_C2S_RTC_SIGNAL,
  WS_ERR_BAD_FRAME,
  WS_ERR_UNAUTHORIZED,
  WS_S2C_RTC_SIGNAL,
  createLockstepProtocolCodec,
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
  attachNodeHttpUpgrade,
  coerceNodeWsCloseReason,
  coerceNodeWsMessage,
  createDirectorySqliteRoomStorage,
  createInMemoryPeerPair,
  openNodeSqliteRoomPort,
} from './index.ts';
import type {
  NodeWebSocketLike,
  NodeWsUpgradeContext,
  RoomLockstepAdapter,
} from './index.ts';

interface CounterConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

      // Cross-origin browser WS without expectedOrigin fails closed (403) without invoking upgrade callback
      let badOriginUpgradeCalled = false;
      const badOriginAuth = await server.withWsUpgrade(
        'real-room',
        {
          protocolHeader: `lockstep.v1, token.${token}`,
          originHeader: 'https://evil.example',
        },
        () => {
          badOriginUpgradeCalled = true;
          return null;
        },
      );
      expect(badOriginUpgradeCalled).toBe(false);
      expect(badOriginAuth.accepted).toBe(false);
      if (!badOriginAuth.accepted) {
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
      expect(savedToken).toMatch(HEX_TOKEN_RE);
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

  it('relays authenticated unicast WS_C2S_RTC_SIGNAL -> WS_S2C_RTC_SIGNAL in lobby, active, and paused matches with 64/5s rate limit', async () => {
    let fakeNowMs = 50_000;
    const roomServer = new NodeRoomServer({
      adapter: {
        ...createServerAdapter(),
        nowMs: () => fakeNowMs,
      },
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseBaseJoinRoomRequest,
      nowMs: () => fakeNowMs,
    });

    try {
      const joinSlot = async (body: Record<string, unknown>) => {
        const res = await roomServer.handleFetch(
          new Request('http://node.local/api/rooms/rtc-node-room/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
          '127.0.0.1',
        );
        expect(res.status).toBe(200);
        return COUNTER_PROTOCOL.parseJoinRoomResponse(await res.json());
      };

      const join1 = await joinSlot({ playerCount: 3, waitingRoom: true });
      const join2 = await joinSlot({});
      const join3 = await joinSlot({});
      const joinSpec = await joinSlot({ spectator: true });

      const connectSlot = async (token: string) => {
        const received: Uint8Array[] = [];
        const pair = createInMemoryPeerPair();
        const conn = pair.connectClient({
          onOpen: () => {},
          onMessage: (data) => {
            if (data instanceof Uint8Array) {
              received.push(data.slice());
            }
          },
          onClose: () => {},
          onError: () => {},
        });
        const attached = await roomServer.attachWebSocket('rtc-node-room', pair.serverSocket, {
          protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(token).join(', '),
          originHeader: 'http://node.local',
          expectedOrigin: 'http://node.local',
        });
        expect(attached.accepted).toBe(true);
        await flushMicrotasks();
        return {
          conn,
          received,
          clear: () => {
            received.length = 0;
          },
          decodeAll: () => received.map((raw) => COUNTER_PROTOCOL.decodeServerWsFrame(raw)),
          send: async (bytes: Uint8Array) => {
            conn.send(bytes);
            await flushMicrotasks();
          },
        };
      };

      const p1 = await connectSlot(join1.sessionToken);
      const p2 = await connectSlot(join2.sessionToken);
      const p3 = await connectSlot(join3.sessionToken);
      const spec = await connectSlot(joinSpec.sessionToken);
      const clearAll = () => {
        p1.clear();
        p2.clear();
        p3.clear();
        spec.clear();
      };
      clearAll();

      // 1. In Waiting Room (inLobby === true): Slot 1 -> Slot 2 offer is unicast only to Slot 2
      const offerPayload = new TextEncoder().encode('v=0\r\ns=lobby-offer\r\n');
      await p1.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 2,
          signalKind: 'offer',
          payload: offerPayload,
        }),
      );
      const p2LobbyFrames = p2.decodeAll();
      expect(p2LobbyFrames).toEqual([
        {
          type: 'rtcSignal',
          branchId: 0,
          fromSlot: 1,
          signalKind: 'offer',
          payload: offerPayload,
        },
      ]);
      expect(p1.received).toHaveLength(0);
      expect(p3.received).toHaveLength(0);
      expect(spec.received).toHaveLength(0);

      // 2. Spectator signal rejected with WS_ERR_UNAUTHORIZED (zero relay)
      clearAll();
      await spec.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 1,
          signalKind: 'ready',
          payload: new Uint8Array(0),
        }),
      );
      expect(spec.decodeAll()).toEqual([
        {
          type: 'error',
          errorCode: WS_ERR_UNAUTHORIZED,
          message: expect.any(String),
        },
      ]);
      expect(p1.received).toHaveLength(0);

      // 3. Self-signal, out-of-range toSlot (> playerCount), and oversized payload rejected with WS_ERR_BAD_FRAME
      clearAll();
      await p1.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 1,
          signalKind: 'ready',
          payload: new Uint8Array(0),
        }),
      );
      await p1.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 4, // protocol maxPlayers=4, room playerCount=3
          signalKind: 'ready',
          payload: new Uint8Array(0),
        }),
      );
      const oversized = new Uint8Array(10 + MAX_RTC_SIGNAL_BYTES + 1);
      oversized[0] = WS_C2S_RTC_SIGNAL;
      oversized[1] = 2;
      oversized[2] = 2;
      new DataView(oversized.buffer).setUint16(8, MAX_RTC_SIGNAL_BYTES + 1, true);
      await p1.send(oversized);

      const p1Errors = p1.decodeAll();
      expect(p1Errors).toHaveLength(3);
      for (const errFrame of p1Errors) {
        expect(errFrame).toEqual({
          type: 'error',
          errorCode: WS_ERR_BAD_FRAME,
          message: expect.any(String),
        });
      }
      expect(p2.received).toHaveLength(0);

      // 4. Launch match (active) -> signal relays; pause match -> signal STILL relays
      clearAll();
      await p1.send(COUNTER_PROTOCOL.encodeClientLobbyReadyFrame(0, true));
      await p2.send(COUNTER_PROTOCOL.encodeClientLobbyReadyFrame(0, true));
      await p3.send(COUNTER_PROTOCOL.encodeClientLobbyReadyFrame(0, true));
      clearAll();

      const iceActive = new TextEncoder().encode('cand-active');
      await p2.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 1,
          signalKind: 'ice',
          payload: iceActive,
        }),
      );
      expect(p1.decodeAll()).toEqual([
        {
          type: 'rtcSignal',
          branchId: 0,
          fromSlot: 2,
          signalKind: 'ice',
          payload: iceActive,
        },
      ]);

      // Pause match and verify signaling still relays cleanly
      await p1.send(COUNTER_PROTOCOL.encodeClientPauseFrame(0, true));
      clearAll();
      const icePaused = new TextEncoder().encode('cand-paused');
      await p3.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 2,
          signalKind: 'answer',
          payload: icePaused,
        }),
      );
      expect(p2.decodeAll()).toEqual([
        {
          type: 'rtcSignal',
          branchId: 0,
          fromSlot: 3,
          signalKind: 'answer',
          payload: icePaused,
        },
      ]);
      expect(p1.received).toHaveLength(0);

      // 5. Stale branchId is silently ignored (zero error, zero relay)
      clearAll();
      await p1.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 99,
          toSlot: 2,
          signalKind: 'ice',
          payload: new Uint8Array([1, 2]),
        }),
      );
      expect(p1.received).toHaveLength(0);
      expect(p2.received).toHaveLength(0);

      // 6. Rate limit: 64 signals within 5,000 ms succeed; 65th is silently dropped until window expires
      clearAll();
      fakeNowMs = 100_000;
      for (let i = 0; i < 64; i++) {
        p1.conn.send(
          COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 2,
            signalKind: 'ice',
            payload: new Uint8Array([i]),
          }),
        );
      }
      await flushMicrotasks();
      expect(p2.received.filter((b) => b[0] === WS_S2C_RTC_SIGNAL)).toHaveLength(64);
      expect(p1.received).toHaveLength(0);

      // 65th within 5 s window silently dropped
      fakeNowMs = 104_999;
      await p1.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 2,
          signalKind: 'ice',
          payload: new Uint8Array([99]),
        }),
      );
      expect(p2.received.filter((b) => b[0] === WS_S2C_RTC_SIGNAL)).toHaveLength(64);
      expect(p1.received).toHaveLength(0);

      // After 5,000 ms window rolls over, signal relays again
      fakeNowMs = 105_000;
      await p1.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 2,
          signalKind: 'ice',
          payload: new Uint8Array([100]),
        }),
      );
      expect(p2.received.filter((b) => b[0] === WS_S2C_RTC_SIGNAL)).toHaveLength(65);

      // 7. Offline target slot silently dropped (zero error, zero broadcast)
      p2.conn.close(1000, 'bye');
      await flushMicrotasks();
      clearAll();
      await p1.send(
        COUNTER_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 2,
          signalKind: 'bye',
          payload: new Uint8Array(0),
        }),
      );
      expect(p1.received).toHaveLength(0);
      expect(p3.received).toHaveLength(0);
      expect(spec.received).toHaveLength(0);

      p1.conn.close(1000, 'done');
      p3.conn.close(1000, 'done');
      spec.conn.close(1000, 'done');
      await flushMicrotasks();
    } finally {
      await roomServer.close();
    }
  });

  it('prevents unauthenticated SQLite file creation on 404 probes, supports handleApiFetch fallthrough, checkRateLimit, requireAuthOnRead, and runs LockstepClient over real TCP HTTP + WebSocket', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ironstep-node-tcp-'));
    const storage = createDirectorySqliteRoomStorage(tempDir);

    let rateLimitBlocked = false;
    let wsRateLimitCalls = 0;
    let requireAuth = false;

    const roomServer = new NodeRoomServer({
      adapter: createServerAdapter(),
      ...storage,
      parseJoinRequest: parseBaseJoinRoomRequest,
      checkRateLimit: (input) => {
        if (input.action === 'ws') {
          wsRateLimitCalls += 1;
        }
        if (rateLimitBlocked && input.action === 'status') {
          return {
            allowed: false,
            status: 429,
            message: 'Too many status probes',
            retryAfterSeconds: 30,
          };
        }
        return { allowed: true };
      },
    });

    const authServer = new NodeRoomServer({
      adapter: createServerAdapter(),
      ...storage,
      parseJoinRequest: parseBaseJoinRoomRequest,
      requireAuthOnRead: true,
    });

    // Minimal zero-dep RFC 6455 binary WebSocket adapter over node:http upgrade socket
    function adaptRfc6455Socket(
      tcpSocket: Duplex,
      initialHead: Buffer,
    ): NodeWebSocketLike {
      let readyState: number = NODE_WS_READY_STATE_OPEN;
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      let rxBuf = Buffer.from(initialHead);

      const emit = (event: string, ...args: unknown[]): void => {
        const set = listeners.get(event);
        if (set === undefined) return;
        for (const fn of set) fn(...args);
      };

      const sendFrame = (opcode: number, payload: Uint8Array): void => {
        if (readyState !== NODE_WS_READY_STATE_OPEN || tcpSocket.destroyed) return;
        const len = payload.byteLength;
        let header: Buffer;
        if (len < 126) {
          header = Buffer.alloc(2);
          header[0] = 0x80 | opcode;
          header[1] = len;
        } else if (len < 65536) {
          header = Buffer.alloc(4);
          header[0] = 0x80 | opcode;
          header[1] = 126;
          header.writeUInt16BE(len, 2);
        } else {
          header = Buffer.alloc(10);
          header[0] = 0x80 | opcode;
          header[1] = 127;
          header.writeBigUInt64BE(BigInt(len), 2);
        }
        tcpSocket.write(Buffer.concat([header, Buffer.from(payload)]));
      };

      const parseFrames = (): void => {
        while (rxBuf.length >= 2) {
          const b0 = rxBuf[0] ?? 0;
          const b1 = rxBuf[1] ?? 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (rxBuf.length < 4) return;
            payloadLen = rxBuf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (rxBuf.length < 10) return;
            payloadLen = Number(rxBuf.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.length < offset + maskLen + payloadLen) return;
          const maskKey = masked ? rxBuf.subarray(offset, offset + 4) : null;
          const rawPayload = rxBuf.subarray(
            offset + maskLen,
            offset + maskLen + payloadLen,
          );
          rxBuf = rxBuf.subarray(offset + maskLen + payloadLen);

          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] =
              maskKey !== null
                ? (rawPayload[i] ?? 0) ^ (maskKey[i & 3] ?? 0)
                : (rawPayload[i] ?? 0);
          }

          if (opcode === 0x08) {
            const closeCode = unmasked.length >= 2 ? unmasked.readUInt16BE(0) : 1000;
            const closeReason =
              unmasked.length > 2 ? unmasked.subarray(2).toString('utf8') : '';
            if (readyState === NODE_WS_READY_STATE_OPEN) {
              readyState = NODE_WS_READY_STATE_CLOSED;
              tcpSocket.end();
              emit('close', closeCode, closeReason);
            }
            return;
          }
          if (opcode === 0x09) {
            sendFrame(0x0a, unmasked);
            continue;
          }
          if (opcode === 0x01) {
            emit('message', unmasked.toString('utf8'));
          } else if (opcode === 0x02) {
            emit('message', new Uint8Array(unmasked));
          }
        }
      };

      tcpSocket.on('data', (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        parseFrames();
      });
      tcpSocket.on('close', () => {
        if (readyState !== NODE_WS_READY_STATE_CLOSED) {
          readyState = NODE_WS_READY_STATE_CLOSED;
          emit('close', 1006, '');
        }
      });
      tcpSocket.on('error', (err: Error) => {
        emit('error', err);
      });

      return {
        get readyState() {
          return readyState;
        },
        send(data: string | ArrayBuffer | ArrayBufferView) {
          if (typeof data === 'string') {
            sendFrame(0x01, new TextEncoder().encode(data));
          } else if (data instanceof ArrayBuffer) {
            sendFrame(0x02, new Uint8Array(data));
          } else {
            sendFrame(
              0x02,
              new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
            );
          }
        },
        close(code?: number, reason?: string) {
          if (readyState === NODE_WS_READY_STATE_CLOSED) return;
          const codeBuf = Buffer.alloc(2);
          codeBuf.writeUInt16BE(code ?? 1000, 0);
          const reasonBuf = Buffer.from(reason ?? '', 'utf8');
          sendFrame(0x08, Buffer.concat([codeBuf, reasonBuf]));
          readyState = NODE_WS_READY_STATE_CLOSED;
          tcpSocket.end();
        },
        on(event: string, listener: (...args: unknown[]) => void) {
          let set = listeners.get(event);
          if (set === undefined) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(listener);
        },
      };
    }

    const httpServer = createServer((req, res) => {
      const target = requireAuth ? authServer : roomServer;
      void target.handleNodeRequest(req, res);
    });

    httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const match = /^\/api\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
      if (match?.[1] === undefined) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const roomId = match[1];
      const wsKey = req.headers['sec-websocket-key'];
      if (typeof wsKey !== 'string') {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      const protocolHeader =
        typeof req.headers['sec-websocket-protocol'] === 'string'
          ? req.headers['sec-websocket-protocol']
          : null;
      const originHeader =
        typeof req.headers['origin'] === 'string' ? req.headers['origin'] : null;

      void (async () => {
        let upgraded = false;
        const attached = await roomServer.withWsUpgrade(
          roomId,
          {
            protocolHeader,
            originHeader,
            expectedOrigin: url.origin,
            remoteIp: req.socket.remoteAddress ?? '127.0.0.1',
          },
          (ctx) => {
            const accept = createHash('sha1')
              .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
              .digest('base64');
            const headers = [
              'HTTP/1.1 101 Switching Protocols',
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Accept: ${accept}`,
            ];
            if (ctx.selectedProtocol !== null) {
              headers.push(`Sec-WebSocket-Protocol: ${ctx.selectedProtocol}`);
            }
            upgraded = true;
            socket.write(`${headers.join('\r\n')}\r\n\r\n`);
            return adaptRfc6455Socket(socket, head);
          },
        );
        if (!attached.accepted && !upgraded) {
          socket.write(`HTTP/1.1 ${attached.status} Rejected\r\n\r\n`);
          socket.destroy();
        }
      })();
    });

    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const address = httpServer.address();
    const port =
      typeof address === 'object' && address !== null ? address.port : 0;
    const baseOrigin = `http://127.0.0.1:${port}`;

    try {
      // 1. handleApiFetch returns null for non-/api paths and 404 for unknown /api/* paths
      expect(
        await roomServer.handleApiFetch(new Request(`${baseOrigin}/index.html`)),
      ).toBeNull();
      const unknownApi = await roomServer.handleApiFetch(
        new Request(`${baseOrigin}/api/unknown`),
      );
      expect(unknownApi?.status).toBe(404);

      // 2. Unauthenticated probes against nonexistent rooms create ZERO .sqlite files on disk,
      //    with GET /status standardized on 200 { initialized: false } and /catchup + /bug-bundle on 404!
      const ghostStatusRes = await fetch(`${baseOrigin}/api/rooms/ghost-probe-999/status`);
      expect(ghostStatusRes.status).toBe(200);
      expect(await ghostStatusRes.json()).toMatchObject({
        initialized: false,
        tickCommandRowCount: 0,
        snapshotTicks: [],
        safeSpots: [],
        desync: null,
      });
      for (const action of ['catchup', 'bug-bundle'] as const) {
        const res = await fetch(`${baseOrigin}/api/rooms/ghost-probe-999/${action}`);
        expect(res.status).toBe(404);
      }
      const wsGhostAuth = await roomServer.withWsUpgrade(
        'ghost-ws-888',
        {
          authorizationHeader: `Bearer ${'a'.repeat(64)}`,
          originHeader: baseOrigin,
          expectedOrigin: baseOrigin,
        },
        () => null,
      );
      expect(wsGhostAuth.accepted).toBe(false);
      if (!wsGhostAuth.accepted) {
        expect(wsGhostAuth.status).toBe(404);
      }
      expect(readdirSync(tempDir)).toEqual([]);

      // 3. checkRateLimit rejects with 429 + Retry-After before touching storage
      rateLimitBlocked = true;
      const limitedRes = await fetch(`${baseOrigin}/api/rooms/ghost-probe-999/status`);
      expect(limitedRes.status).toBe(429);
      expect(limitedRes.headers.get('Retry-After')).toBe('30');
      rateLimitBlocked = false;

      // 4. Real TCP HTTP + native Node 22 WebSocket driving LockstepClient end-to-end
      const sim = new CounterSim();
      let clientRef: LockstepClient<
        CounterConfig,
        CounterCmd,
        BaseJoinRoomRequest & { readonly playerCount?: number },
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1
      > | null = null;
      const host = new DirectSimHost(sim, {
        tickHz: 20,
        onFrame: (frame, tel) => {
          clientRef?.notifySimFrame(
            tel.sessionId,
            frame.meta.tick,
            frame.meta.branchId,
            frame.meta.hashes,
            frame.meta.hud === 1 ? 1 : LOCKSTEP_MATCH_ACTIVE,
          );
        },
      });
      let capturedJoinToken = '';
      const client = new LockstepClient<
        CounterConfig,
        CounterCmd,
        BaseJoinRoomRequest & { readonly playerCount?: number },
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1
      >(
        host,
        {
          activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
          createDefaultConfig: () => ({ tickHz: 20, playerCount: 1 }),
          protocol: COUNTER_PROTOCOL,
          simVersion: '0.1.0-node-e2e',
        },
        {
          baseOrigin,
          tabProbeTimeoutMs: 10,
          fetchFn: async (input, init) => {
            const res = await fetch(input, init);
            if (typeof input === 'string' && input.endsWith('/join')) {
              const cloned: unknown = await res.clone().json();
              if (
                isPlainRecord(cloned) &&
                typeof cloned['sessionToken'] === 'string'
              ) {
                capturedJoinToken = cloned['sessionToken'];
              }
            }
            return res;
          },
        },
      );
      clientRef = client;

      await client.connect('tcp-live-room', { playerCount: 1 });
      const connectDeadline = Date.now() + 2500;
      while (
        client.getState().connectedMask === 0 &&
        Date.now() < connectDeadline
      ) {
        await new Promise((r) => globalThis.setTimeout(r, 10));
      }
      expect(client.getState().connectedMask).toBe(1);
      expect(capturedJoinToken).toMatch(HEX_TOKEN_RE);
      expect(client.sendCommands([{ tick: 0, seq: 0, playerId: 1, kind: 1, delta: 7 }])).toBe(
        true,
      );

      // Wait for real metronome ticks to arrive over live loopback TCP WebSocket
      const deadline = Date.now() + 2500;
      while ((sim.packRenderFrame().hud ?? 0) < 7 && Date.now() < deadline) {
        await new Promise((r) => globalThis.setTimeout(r, 25));
      }
      expect(sim.packRenderFrame().hud).toBe(7);

      // Only the real joined room has a hex-encoded SQLite file on disk (zero ghost files!)
      const expectedHexFile = `room-${Buffer.from('tcp-live-room', 'utf8').toString('hex')}.sqlite`;
      const diskFiles = readdirSync(tempDir);
      expect(diskFiles.some((f) => f === expectedHexFile)).toBe(true);
      expect(diskFiles.filter((f) => f.endsWith('.sqlite'))).toEqual([expectedHexFile]);
      // Exactly 2 ws rate-limit checks: 1 for ghost-ws-888 + 1 for tcp-live-room (no double charge on attach!)
      expect(wsRateLimitCalls).toBe(2);

      // 5. requireAuthOnRead rejects missing Bearer with 401 before touching SQLite (no existence oracle)
      client.dispose();
      host.dispose();
      await roomServer.close();

      requireAuth = true;
      const unauthMissingRoom = await fetch(
        `${baseOrigin}/api/rooms/never-existed-777/status`,
      );
      expect(unauthMissingRoom.status).toBe(401);
      const unauthStatus = await fetch(`${baseOrigin}/api/rooms/tcp-live-room/status`);
      expect(unauthStatus.status).toBe(401);
      const authStatus = await fetch(`${baseOrigin}/api/rooms/tcp-live-room/status`, {
        headers: { Authorization: `Bearer ${capturedJoinToken}` },
      });
      expect(authStatus.status).toBe(200);
    } finally {
      httpServer.close();
      await roomServer.close();
      await authServer.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces P1-9..P1-16 hardening: re-entrant supersede ordering, 0 orphaned .sqlite files, activeJoins race guard, spectator cap & playerless eviction, trustedProxyHops XFF, and constructor RangeErrors', async () => {
    // 1. P1-16: Non-finite / out-of-range numeric options throw RangeError
    expect(
      () =>
        new NodeRoomServer({
          adapter: createServerAdapter(),
          openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
          parseJoinRequest: parseBaseJoinRoomRequest,
          maxRooms: Number.NaN,
        }),
    ).toThrow(/NodeRoomServer maxRooms must be an integer >= 1/);
    expect(
      () =>
        new NodeRoomServer({
          adapter: createServerAdapter(),
          openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
          parseJoinRequest: parseBaseJoinRoomRequest,
          maxJoinJsonBytes: Number.NaN,
        }),
    ).toThrow(/NodeRoomServer maxJoinJsonBytes must be an integer in 1\.\./);
    expect(
      () =>
        new NodeRoomServer({
          adapter: createServerAdapter(),
          openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
          parseJoinRequest: parseBaseJoinRoomRequest,
          maxRooms: 0,
        }),
    ).toThrow(/NodeRoomServer maxRooms must be an integer >= 1/);
    expect(
      () =>
        new NodeRoomServer({
          adapter: createServerAdapter(),
          openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
          parseJoinRequest: parseBaseJoinRoomRequest,
          trustedProxyHops: 0,
        }),
    ).toThrow(/NodeRoomServer trustedProxyHops must be an integer >= 1/);

    // 2. P1-10: Unauthenticated spectator & bad-config /join probes leave 0 .sqlite files on disk
    const tempDir = mkdtempSync(join(tmpdir(), 'ironstep-node-hardening-'));
    const storage = createDirectorySqliteRoomStorage(tempDir);
    let nowMs = 10_000;
    const seenRateIps: string[] = [];

    const strictAdapter: RoomLockstepAdapter<
      CounterConfig,
      CounterCmd,
      BaseJoinRoomRequest,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      0 | 1,
      never,
      NodeWebSocketLike
    > = {
      ...createServerAdapter(),
      createRoomConfig: (req) => {
        const pc = req.playerCount ?? 2;
        if (pc < 1 || pc > 4) {
          throw new RangeError(`Invalid playerCount ${pc}`);
        }
        return { tickHz: 20, playerCount: pc };
      },
    };

    const server = new NodeRoomServer({
      adapter: strictAdapter,
      roomExists: storage.roomExists,
      openRoomSql: storage.openRoomSql,
      parseJoinRequest: parseBaseJoinRoomRequest,
      trustProxyHeaders: true,
      trustedProxyHops: 2,
      maxConnectedSpectators: 2,
      idleEvictMs: 1_000,
      nowMs: () => nowMs,
      checkRateLimit: async (input) => {
        seenRateIps.push(`${input.action}:${input.clientIp}`);
        if (input.action === 'join' && input.roomId === 'quota-fail-room') {
          return { allowed: true };
        }
        return { allowed: true };
      },
    });

    try {
      const specProbe = await server.handleFetch(
        new Request('http://node.local/api/rooms/ghost-spec-room/join', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '198.51.100.77, 203.0.113.42, 10.0.0.2',
          },
          body: JSON.stringify({ spectator: true }),
        }),
        '10.0.0.1',
      );
      expect(specProbe.status).toBe(404);

      const badCfgProbe = await server.handleFetch(
        new Request('http://node.local/api/rooms/ghost-badcfg-room/join', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': 'not-an-ip-literal',
          },
          body: JSON.stringify({ playerCount: 99 }),
        }),
        '192.0.2.55',
      );
      expect(badCfgProbe.status).toBe(400);

      expect(readdirSync(tempDir)).toEqual([]);
      expect(storage.roomExists('ghost-spec-room')).toBe(false);
      expect(storage.roomExists('ghost-badcfg-room')).toBe(false);

      // P1-11: Right-to-left 2-hop X-Forwarded-For extracted 203.0.113.42 (ignoring spoofed 198.51.100.77),
      // and non-IP literal fell back to remoteIp 192.0.2.55!
      expect(seenRateIps).toEqual([
        'join:203.0.113.42',
        'join:192.0.2.55',
      ]);

      // 3. P1-14: Concurrent GET /catchup probe while POST /join is suspended awaiting async work
      //    must NEVER close SQLite out from under the creator!
      let notifyJoinSuspended: () => void = () => {};
      const joinSuspended = new Promise<void>((r) => {
        notifyJoinSuspended = r;
      });
      const origOpenSql = storage.openRoomSql;
      const delayedRaceServer = new NodeRoomServer({
        adapter: strictAdapter,
        roomExists: storage.roomExists,
        openRoomSql: async (id, ctx) => {
          const opened = await origOpenSql(id, ctx);
          if (opened !== null && ctx.createIfMissing) {
            queueMicrotask(() => {
              notifyJoinSuspended();
            });
          }
          return opened;
        },
        parseJoinRequest: parseBaseJoinRoomRequest,
      });
      const joinPromise = delayedRaceServer.handleFetch(
        new Request('http://node.local/api/rooms/race-join-room/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            playerCount: 2,
            seed: 888,
            sessionToken: 'a'.repeat(64),
          }),
        }),
        '127.0.0.1',
      );
      await joinSuspended;
      const concurrentCatchup = await delayedRaceServer.handleFetch(
        new Request('http://node.local/api/rooms/race-join-room/catchup'),
        '127.0.0.1',
      );
      const joinRes = await joinPromise;
      expect(joinRes.status).toBe(200);
      expect([200, 404]).toContain(concurrentCatchup.status);
      expect(delayedRaceServer.activeRoomCount).toBe(1);
      await delayedRaceServer.close();

      // 4. P1-9: Re-entrant synchronous-close socket supersede sends WELCOME before PEER_ROSTER
      //    and NEVER promotes an unverified snapshot to verified=1!
      const joinP1Res = await server.handleFetch(
        new Request('http://node.local/api/rooms/live-hard-room/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerCount: 2, seed: 777 }),
        }),
        '127.0.0.1',
      );
      const joinP1 = COUNTER_PROTOCOL.parseJoinRoomResponse(await joinP1Res.json());
      const joinP2Res = await server.handleFetch(
        new Request('http://node.local/api/rooms/live-hard-room/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        '127.0.0.1',
      );
      const joinP2 = COUNTER_PROTOCOL.parseJoinRoomResponse(await joinP2Res.json());

      const makeSyncCloseSocket = () => {
        let state: number = NODE_WS_READY_STATE_OPEN;
        const sent: Uint8Array[] = [];
        const listeners = new Map<string, ((...args: readonly unknown[]) => void)[]>();
        const sock: NodeWebSocketLike = {
          get readyState() {
            return state;
          },
          send(data) {
            if (state === NODE_WS_READY_STATE_OPEN && data instanceof Uint8Array) {
              sent.push(data.slice());
            }
          },
          close(code = 1000, reason = '') {
            if (state === NODE_WS_READY_STATE_CLOSED) return;
            state = NODE_WS_READY_STATE_CLOSED;
            // Re-entrantly emit 'close' synchronously!
            for (const fn of listeners.get('close') ?? []) {
              fn(code, reason);
            }
          },
          on(event, fn) {
            const list = listeners.get(event) ?? [];
            list.push(fn);
            listeners.set(event, list);
          },
        };
        return { sock, sent };
      };

      const p1SockA = makeSyncCloseSocket();
      const p2SockA = makeSyncCloseSocket();
      expect(
        (
          await server.attachWebSocket('live-hard-room', p1SockA.sock, {
            protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(joinP1.sessionToken).join(', '),
            originHeader: 'http://node.local',
            expectedOrigin: 'http://node.local',
          })
        ).accepted,
      ).toBe(true);
      expect(
        (
          await server.attachWebSocket('live-hard-room', p2SockA.sock, {
            protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(joinP2.sessionToken).join(', '),
            originHeader: 'http://node.local',
            expectedOrigin: 'http://node.local',
          })
        ).accepted,
      ).toBe(true);

      const core = server.getRoomCore('live-hard-room')!;
      await core.stepAuthoritativeTicks(2);

      // Slot 1 uploads an unverified snapshot at tick 2 (no heartbeat from Slot 2)
      const unverifiedBlob = (() => {
        const w = new BinaryWriter(16);
        w.writeU32LE(777);
        w.writeU32LE(2);
        w.writeByte(20);
        w.writeByte(2);
        w.writeI32LE(0);
        return w.toUint8Array();
      })();
      const upRes = await core.uploadSnapshot(
        joinP1.sessionToken,
        0,
        2,
        0x12345678,
        unverifiedBlob,
      );
      expect(upRes.accepted).toBe(true);
      expect((await core.getRoomInspection()).snapshotTicks).toEqual([]);

      // Slot 2 reconnects with p2SockB while p2SockA emits 'close' synchronously on supersede!
      const p2SockB = makeSyncCloseSocket();
      expect(
        (
          await server.attachWebSocket('live-hard-room', p2SockB.sock, {
            protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(joinP2.sessionToken).join(', '),
            originHeader: 'http://node.local',
            expectedOrigin: 'http://node.local',
          })
        ).accepted,
      ).toBe(true);

      // WELCOME (0x12) MUST be p2SockB's first frame, and unverified snapshot MUST remain unverified!
      expect(p2SockB.sent[0]?.[0]).toBe(0x12);
      expect((await core.getRoomInspection()).snapshotTicks).toEqual([]);

      // 5. P1-10: maxConnectedSpectators = 2 caps connected spectator sockets while allowing reconnect supersede,
      //    and playerless rooms are evicted even when spectators stay open and send keepalives!
      const joinSpec = async () => {
        const r = await server.handleFetch(
          new Request('http://node.local/api/rooms/live-hard-room/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ spectator: true }),
          }),
          '127.0.0.1',
        );
        return COUNTER_PROTOCOL.parseJoinRoomResponse(await r.json());
      };
      const sp1 = await joinSpec();
      const sp2 = await joinSpec();
      const sp3 = await joinSpec();

      const spSock1 = makeSyncCloseSocket();
      const spSock2 = makeSyncCloseSocket();
      const spSock3 = makeSyncCloseSocket();
      expect(
        (
          await server.attachWebSocket('live-hard-room', spSock1.sock, {
            protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(sp1.sessionToken).join(', '),
            originHeader: 'http://node.local',
            expectedOrigin: 'http://node.local',
          })
        ).accepted,
      ).toBe(true);
      expect(
        (
          await server.attachWebSocket('live-hard-room', spSock2.sock, {
            protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(sp2.sessionToken).join(', '),
            originHeader: 'http://node.local',
            expectedOrigin: 'http://node.local',
          })
        ).accepted,
      ).toBe(true);

      const thirdSpecRes = await server.attachWebSocket('live-hard-room', spSock3.sock, {
        protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(sp3.sessionToken).join(', '),
        originHeader: 'http://node.local',
        expectedOrigin: 'http://node.local',
      });
      expect(thirdSpecRes.accepted).toBe(false);
      if (!thirdSpecRes.accepted) {
        expect(thirdSpecRes.status).toBe(503);
      }

      // Reconnecting existing sp1 succeeds by superseding spSock1
      const spSock1Reconnect = makeSyncCloseSocket();
      expect(
        (
          await server.attachWebSocket('live-hard-room', spSock1Reconnect.sock, {
            protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(sp1.sessionToken).join(', '),
            originHeader: 'http://node.local',
            expectedOrigin: 'http://node.local',
          })
        ).accepted,
      ).toBe(true);

      // Disconnect all players, leaving 2 spectators connected; advance idleEvictMs -> room MUST evict!
      p1SockA.sock.close(1000, 'leave');
      p2SockB.sock.close(1000, 'leave');
      nowMs += 500;
      core.handlePeerMessage(spSock2.sock, COUNTER_PROTOCOL.keepalivePing);
      nowMs += 600;
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      expect(server.activeRoomCount).toBe(0);
    } finally {
      await server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects missing WS Origin with 403, matches Sec-WebSocket-Protocol by exact token, and rejects bad Node HTTP routes/CSRF before reading request bodies', async () => {
    const server = new NodeRoomServer({
      adapter: createServerAdapter(),
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseBaseJoinRoomRequest,
    });
    const httpServer = createServer((req, res) => {
      void server.handleNodeRequest(req, res);
    });
    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    const baseOrigin = `http://127.0.0.1:${port}`;

    try {
      const joinRes = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/parity-room/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: baseOrigin },
          body: JSON.stringify({ playerCount: 2 }),
        }),
      );
      expect(joinRes.status).toBe(200);
      const joined = COUNTER_PROTOCOL.parseJoinRoomResponse(await joinRes.json());

      // 1. Missing WS Origin must fail closed with 403 (matching Cloudflare roomEdgeRouter)
      const missingOriginAuth = await server.withWsUpgrade(
        'parity-room',
        {
          protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(joined.sessionToken).join(', '),
          expectedOrigin: baseOrigin,
        },
        () => null,
      );
      expect(missingOriginAuth).toEqual({
        accepted: false,
        status: 403,
        error: 'Cross-origin WebSocket upgrade rejected',
      });

      // 2. Substring Sec-WebSocket-Protocol (e.g. "super-counter.v1-beta") must NOT match "counter.v1"
      let capturedCtx: NodeWsUpgradeContext | null = null;
      await server.withWsUpgrade(
        'parity-room',
        {
          protocolHeader: `super-${COUNTER_PROTOCOL.wsSubprotocol}-beta, token.${joined.sessionToken}`,
          originHeader: baseOrigin,
          expectedOrigin: baseOrigin,
        },
        (ctx) => {
          capturedCtx = ctx;
          return null;
        },
      );
      expect(capturedCtx).not.toBeNull();
      expect(capturedCtx!.selectedProtocol).toBeNull();

      // 3. handleNodeRequest rejects bad route / CSRF / wrong Content-Type BEFORE awaiting request body end!
      const sendStalledPost = (
        path: string,
        headers: Record<string, string>,
      ): Promise<number> =>
        new Promise<number>((resolveStatus, rejectErr) => {
          const req = httpRequest(
            `${baseOrigin}${path}`,
            {
              method: 'POST',
              headers: {
                'Transfer-Encoding': 'chunked',
                ...headers,
              },
            },
            (res) => {
              res.resume();
              resolveStatus(res.statusCode ?? 0);
              req.destroy();
            },
          );
          req.on('error', () => {
            // Expected after early server rejection + req.destroy()
          });
          req.write('{"partial":');
          // Intentionally NEVER call req.end() — server MUST respond immediately without waiting for body EOF!
          globalThis.setTimeout(() => {
            req.destroy();
            rejectErr(new Error(`Timed out waiting for pre-body rejection on ${path}`));
          }, 1500);
        });

      expect(await sendStalledPost('/not-api', { 'Content-Type': 'application/json' })).toBe(404);
      expect(
        await sendStalledPost('/api/rooms/parity-room/join', {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        }),
      ).toBe(403);
      expect(
        await sendStalledPost('/api/rooms/parity-room/join', {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
        }),
      ).toBe(403);
      expect(
        await sendStalledPost('/api/rooms/parity-room/join', {
          'Content-Type': 'text/plain',
        }),
      ).toBe(415);
    } finally {
      httpServer.close();
      await server.close();
    }
  });

  it('prevents HTTP read polling from pinning idle rooms, seals requireAuthOnRead 401 parity, orders CSRF/method before checkRateLimit, parses rightmost X-Forwarded-Proto, and cleans up post-upgrade error listeners', async () => {
    let nowMs = 10_000;
    let rateLimitCalls = 0;

    const server = new NodeRoomServer({
      adapter: createServerAdapter(),
      parseJoinRequest: parseBaseJoinRoomRequest,
      nowMs: () => nowMs,
      idleEvictMs: 5_000,
      maxRooms: 2,
      requireAuthOnRead: true,
      trustProxyHeaders: true,
      trustedProxyHops: 1,
      checkRateLimit: () => {
        rateLimitCalls += 1;
        return { allowed: true };
      },
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
    });

    const upgradeErrors: unknown[] = [];
    const httpServer = createServer((req, res) => {
      void server.handleNodeRequest(req, res);
    });
    attachNodeHttpUpgrade(httpServer, server, {
      trustProxyHeaders: true,
      onUpgradeError: (err) => upgradeErrors.push(err),
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    const baseOrigin = `http://127.0.0.1:${port}`;

    try {
      // 1. Finding #7b: Wrong method (GET /join), cross-origin Origin, cross-site Sec-Fetch-Site, and non-JSON Content-Type
      //    MUST be rejected BEFORE invoking checkRateLimit!
      rateLimitCalls = 0;
      expect(
        (
          await server.handleFetch(
            new Request(`${baseOrigin}/api/rooms/room1/join`, { method: 'GET' }),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await server.handleFetch(
            new Request(`${baseOrigin}/api/rooms/room1/join`, {
              method: 'POST',
              headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
              body: '{}',
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await server.handleFetch(
            new Request(`${baseOrigin}/api/rooms/room1/join`, {
              method: 'POST',
              headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
              body: '{}',
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await server.handleFetch(
            new Request(`${baseOrigin}/api/rooms/room1/join`, {
              method: 'POST',
              headers: { 'Content-Type': 'text/plain' },
              body: '{}',
            }),
          )
        ).status,
      ).toBe(415);
      expect(rateLimitCalls).toBe(0);

      // 2. Finding #7a: Under requireAuthOnRead: true, dummy 64-hex token against a MISSING room returns 401 (never 404 or 400!)
      const dummyBearer = `Bearer ${'f'.repeat(64)}`;
      for (const path of [
        '/api/rooms/missing-room/status',
        '/api/rooms/missing-room/catchup?fromTick=not-a-number',
        '/api/rooms/missing-room/bug-bundle',
      ]) {
        const res = await server.handleFetch(
          new Request(`${baseOrigin}${path}`, { headers: { Authorization: dummyBearer } }),
        );
        expect(res.status).toBe(401);
      }

      // 3. Create room room1, poll HTTP read routes every 3s -> Finding #5: HTTP reads MUST NOT refresh lastActivityAtMs!
      const joinRes = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/room1/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerCount: 2 }),
        }),
      );
      expect(joinRes.status).toBe(200);
      const joined = COUNTER_PROTOCOL.parseJoinRoomResponse(await joinRes.json());
      const validBearer = `Bearer ${joined.sessionToken}`;

      nowMs += 3_000;
      expect(
        (
          await server.handleFetch(
            new Request(`${baseOrigin}/api/rooms/room1/status`, {
              headers: { Authorization: validBearer },
            }),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await server.handleFetch(
            new Request(`${baseOrigin}/api/rooms/room1/catchup`, {
              headers: { Authorization: validBearer },
            }),
          )
        ).status,
      ).toBe(200);
      nowMs += 3_000; // Total 6_000 ms >= idleEvictMs (5_000 ms) since last player join/socket activity!
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      expect(server.activeRoomCount).toBe(0);

      // 4. Finding #11: X-Forwarded-Proto rightmost trusted hop ("http, https" -> https) rejects http:// Origin with 403!
      const protoSpoofStatus = await new Promise<number>((resolveStatus, rejectErr) => {
        const req = httpRequest(
          `${baseOrigin}/api/rooms/room2/join`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Forwarded-Proto': 'http, https',
              Origin: `http://127.0.0.1:${port}`,
            },
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on('error', rejectErr);
        req.end('{}');
      });
      expect(protoSpoofStatus).toBe(403);

      // 5. Finding #12: Missing Host header over raw TCP returns 400 Bad Request
      const missingHostLine = await new Promise<string>((resolveLine, rejectErr) => {
        const raw = createConnection({ host: '127.0.0.1', port }, () => {
          raw.write('GET /api/rooms/room2/status HTTP/1.0\r\n\r\n');
        });
        let text = '';
        raw.setEncoding('utf8');
        raw.on('data', (chunk: string) => {
          text += chunk;
        });
        raw.on('end', () => resolveLine(text.split('\r\n')[0] ?? ''));
        raw.on('error', rejectErr);
      });
      expect(missingHostLine).toContain('400');

      // 6. Finding #12: Post-upgrade socket error after 101 Switching Protocols MUST NOT fire onUpgradeError!
      const j2Res = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/room2/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerCount: 2 }),
        }),
      );
      const j2 = COUNTER_PROTOCOL.parseJoinRoomResponse(await j2Res.json());
      await new Promise<void>((resolveDone, rejectErr) => {
        const raw = createConnection({ host: '127.0.0.1', port }, () => {
          const protocols = COUNTER_PROTOCOL.buildClientWsProtocols(j2.sessionToken).join(', ');
          raw.write(
            [
              'GET /api/rooms/room2/ws HTTP/1.1',
              `Host: 127.0.0.1:${port}`,
              `Origin: ${baseOrigin}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              'Sec-WebSocket-Version: 13',
              `Sec-WebSocket-Key: ${Buffer.alloc(16, 9).toString('base64')}`,
              `Sec-WebSocket-Protocol: ${protocols}`,
              '',
              '',
            ].join('\r\n'),
          );
        });
        raw.once('data', (buf: Buffer) => {
          expect(buf.toString('utf8')).toContain('101 Switching Protocols');
          // Abrupt RST / destroy after 101 upgrade
          raw.resetAndDestroy();
          globalThis.setTimeout(resolveDone, 30);
        });
        raw.on('error', () => {});
        globalThis.setTimeout(() => rejectErr(new Error('WS upgrade timed out')), 1500);
      });
      expect(upgradeErrors).toEqual([]);
    } finally {
      httpServer.close();
      await server.close();
    }
  });

  it('propagates maxConnectedSpectators > 32 to LockstepRoomCore, marks entry.disposed before idle eviction closes, aligns checkRateLimit/HEAD/throw edge contracts, and allows cross-site join when Origin matches allowedOrigins', async () => {
    let nowMs = 20_000;
    let rateLimitMode: 'allow' | 'deny_default' | 'throw' = 'allow';
    let failNextOpenRoomId: string | null = null;

    const tempDir = mkdtempSync(join(tmpdir(), 'ironstep-node-a1-'));
    const storage = createDirectorySqliteRoomStorage(tempDir);

    const server = new NodeRoomServer({
      adapter: createServerAdapter(),
      roomExists: (roomId) => {
        if (roomId === failNextOpenRoomId) {
          throw new Error('simulated_storage_io_failure');
        }
        return storage.roomExists(roomId);
      },
      openRoomSql: storage.openRoomSql,
      parseJoinRequest: parseBaseJoinRoomRequest,
      allowedOrigins: ['https://frontend.example.test'],
      maxConnectedSpectators: 35,
      maxRooms: 2,
      idleEvictMs: 1_000,
      nowMs: () => nowMs,
      checkRateLimit: async () => {
        if (rateLimitMode === 'throw') {
          throw new Error('transient_redis_outage');
        }
        if (rateLimitMode === 'deny_default') {
          return { allowed: false };
        }
        return { allowed: true };
      },
    });

    const httpServer = createServer((req, res) => {
      void server.handleNodeRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    const baseOrigin = `http://127.0.0.1:${port}`;

    const makeSyncSocket = () => {
      let state: number = NODE_WS_READY_STATE_OPEN;
      const sent: Uint8Array[] = [];
      const listeners = new Map<string, ((...args: readonly unknown[]) => void)[]>();
      const sock: NodeWebSocketLike = {
        get readyState() {
          return state;
        },
        send(data) {
          if (state === NODE_WS_READY_STATE_OPEN && data instanceof Uint8Array) {
            sent.push(data.slice());
          }
        },
        close(code = 1000, reason = '') {
          if (state === NODE_WS_READY_STATE_CLOSED) return;
          state = NODE_WS_READY_STATE_CLOSED;
          for (const fn of listeners.get('close') ?? []) {
            fn(code, reason);
          }
        },
        on(event, fn) {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
      };
      return { sock, sent };
    };

    try {
      // 1. HEAD returns 405 Method Not Allowed on room routes across handleNodeRequest, handleFetch, and handleApiFetch
      //    (while handleApiFetch still returns null for non-/api/ HEAD fallthrough)
      const headNodeStatus = await fetch(`${baseOrigin}/api/rooms/spec-35-room/status`, {
        method: 'HEAD',
      });
      expect(headNodeStatus.status).toBe(405);
      expect(
        (
          await server.handleFetch(
            new Request(`${baseOrigin}/api/rooms/spec-35-room/status`, { method: 'HEAD' }),
          )
        ).status,
      ).toBe(405);
      expect(
        (
          await server.handleApiFetch(
            new Request(`${baseOrigin}/api/rooms/spec-35-room/ws`, { method: 'HEAD' }),
          )
        )?.status,
      ).toBe(405);
      expect(
        await server.handleApiFetch(
          new Request(`${baseOrigin}/index.html`, { method: 'HEAD' }),
        ),
      ).toBeNull();

      // 2. checkRateLimit default Retry-After is '60' (EDGE_RATE_LIMIT_RETRY_AFTER_SEC), and throws fail open!
      rateLimitMode = 'deny_default';
      const rlHttp = await fetch(`${baseOrigin}/api/rooms/spec-35-room/status`);
      expect(rlHttp.status).toBe(429);
      expect(rlHttp.headers.get('Retry-After')).toBe('60');

      const rlWs = await server.withWsUpgrade(
        'spec-35-room',
        {
          protocolHeader: `counter.v1, token.${'a'.repeat(64)}`,
          originHeader: 'https://frontend.example.test',
          expectedOrigin: baseOrigin,
        },
        () => null,
      );
      expect(rlWs).toEqual({
        accepted: false,
        status: 429,
        error: 'Rate limit exceeded',
        retryAfterSeconds: 60,
      });

      rateLimitMode = 'throw';
      const failOpenStatus = await fetch(`${baseOrigin}/api/rooms/spec-35-room/status`);
      expect(failOpenStatus.status).toBe(200);
      expect(await failOpenStatus.json()).toMatchObject({ initialized: false });
      expect(readdirSync(tempDir)).toEqual([]);
      rateLimitMode = 'allow';

      // 3. Cross-site POST /join with Origin matching allowedOrigins + Sec-Fetch-Site: cross-site succeeds!
      const hostJoinRes = await fetch(`${baseOrigin}/api/rooms/spec-35-room/join`, {
        method: 'POST',
        headers: {
          Origin: 'https://frontend.example.test',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ playerCount: 2, seed: 4242 }),
      });
      expect(hostJoinRes.status).toBe(200);

      // 4. maxConnectedSpectators = 35 (> 32 core default) accepts all 35 spectators without silent 1008 closes!
      const specSockets: ReturnType<typeof makeSyncSocket>[] = [];
      for (let i = 0; i < 35; i++) {
        const spRes = await server.handleFetch(
          new Request(`${baseOrigin}/api/rooms/spec-35-room/join`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ spectator: true }),
          }),
        );
        const spJoin = COUNTER_PROTOCOL.parseJoinRoomResponse(await spRes.json());
        const spSock = makeSyncSocket();
        const attached = await server.attachWebSocket('spec-35-room', spSock.sock, {
          protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(spJoin.sessionToken).join(', '),
          originHeader: 'https://frontend.example.test',
          expectedOrigin: baseOrigin,
        });
        expect(attached.accepted).toBe(true);
        expect(spSock.sock.readyState).toBe(NODE_WS_READY_STATE_OPEN);
        expect(spSock.sent[0]?.[0]).toBe(0x12); // WELCOME frame received
        specSockets.push(spSock);
      }

      // 36th spectator rejected with 503 + retryAfterSeconds: 60
      const sp36Res = await server.handleFetch(
        new Request(`${baseOrigin}/api/rooms/spec-35-room/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ spectator: true }),
        }),
      );
      const sp36Join = COUNTER_PROTOCOL.parseJoinRoomResponse(await sp36Res.json());
      const sp36Upgrade = await server.withWsUpgrade(
        'spec-35-room',
        {
          protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(sp36Join.sessionToken).join(', '),
          originHeader: 'https://frontend.example.test',
          expectedOrigin: baseOrigin,
        },
        () => null,
      );
      expect(sp36Upgrade).toEqual({
        accepted: false,
        status: 503,
        error: 'Room spectator capacity reached',
        retryAfterSeconds: 60,
      });

      // 5. Unexpected storage throw in withWsUpgrade / attachWebSocket closes socket 1011 and rethrows (never mapped to 404!)
      failNextOpenRoomId = 'boom-room';
      let closedCode = 0;
      const errSock: NodeWebSocketLike = {
        readyState: NODE_WS_READY_STATE_OPEN,
        send: () => {},
        close: (code = 1000) => {
          closedCode = code;
        },
        on: () => {},
      };
      await expect(
        server.attachWebSocket('boom-room', errSock, {
          protocolHeader: `counter.v1, token.${'b'.repeat(64)}`,
          originHeader: 'https://frontend.example.test',
          expectedOrigin: baseOrigin,
        }),
      ).rejects.toThrow('simulated_storage_io_failure');
      expect(closedCode).toBe(1011);
      failNextOpenRoomId = null;

      // 6. Idle eviction marks entry.disposed = true BEFORE closing sockets so closing spectator #0
      //    never triggers re-entrant PEER_ROSTER / PLAYER_DIRECTORY broadcasts to spectators #1..34!
      for (const s of specSockets) {
        s.sent.length = 0;
      }
      nowMs += 2_000;
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      for (const s of specSockets) {
        expect(s.sent).toEqual([]);
      }
    } finally {
      httpServer.close();
      await server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('pins activeJoins during withWsUpgrade to prevent idle eviction from closing SQLite mid-login, and survives concurrent server.close()', async () => {
    let nowMs = 50_000;
    const tempDir = mkdtempSync(join(tmpdir(), 'ironstep-node-ws-pin-'));
    const storage = createDirectorySqliteRoomStorage(tempDir);

    const server = new NodeRoomServer({
      adapter: createServerAdapter(),
      roomExists: storage.roomExists,
      openRoomSql: storage.openRoomSql,
      parseJoinRequest: parseBaseJoinRoomRequest,
      maxRooms: 1,
      idleEvictMs: 1_000,
      nowMs: () => nowMs,
    });

    try {
      const origin = 'http://node.local';
      const joinARes = await server.handleFetch(
        new Request(`${origin}/api/rooms/idle-room-a/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerCount: 2, seed: 111 }),
        }),
        '127.0.0.1',
      );
      expect(joinARes.status).toBe(200);
      const joinA = COUNTER_PROTOCOL.parseJoinRoomResponse(await joinARes.json());

      // Advance past idleEvictMs with 0 connected sockets so idle-room-a is eligible for eviction
      nowMs += 2_000;

      // Start WS upgrade auth on idle-room-a (suspends on WebCrypto sha256TokenBytes)
      // while synchronously invoking getOrOpenRoom('contender-room-b') at maxRooms=1 (which runs evictIdleRooms() BEFORE any await!)
      let seenIdentity: NodeWsUpgradeContext['identity'] | null = null;
      const wsAuthPromise = server.withWsUpgrade(
        'idle-room-a',
        {
          protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(joinA.sessionToken).join(', '),
          originHeader: origin,
          expectedOrigin: origin,
        },
        (ctx) => {
          seenIdentity = ctx.identity;
          return null;
        },
      );
      await expect(
        server.getOrOpenRoom('contender-room-b'),
      ).rejects.toThrow('[ROOM_CAPACITY_LIMITED]');

      await wsAuthPromise;

      // In-flight WS login on idle-room-a MUST succeed instead of crashing on a closed DatabaseSync!
      expect(seenIdentity).toEqual({
        slot: 1,
        playerUid: joinA.playerUid,
        role: 'host',
      });

      // Once withWsUpgrade finished (and upgrade returned null), activeJoins returned to 0 so idle eviction now works
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      expect(server.activeRoomCount).toBe(0);

      // Re-open idle-room-a from disk, start another withWsUpgrade, and concurrently shut down server.close()
      // while token hashing is suspended -> must NOT throw ERR_INVALID_STATE: database is not open!
      const reopenStatus = await server.handleFetch(
        new Request(`${origin}/api/rooms/idle-room-a/status`),
        '127.0.0.1',
      );
      expect(reopenStatus.status).toBe(200);
      expect(server.activeRoomCount).toBe(1);

      const closingWsAuthPromise = server.withWsUpgrade(
        'idle-room-a',
        {
          protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(joinA.sessionToken).join(', '),
          originHeader: origin,
          expectedOrigin: origin,
        },
        () => null,
      );
      await server.close();
      const closingWsAuth = await closingWsAuthPromise;
      expect(closingWsAuth.accepted).toBe(false);
      if (!closingWsAuth.accepted) {
        expect(closingWsAuth.status).toBe(503);
      }
    } finally {
      await server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('works end-to-end with LockstepClient under requireAuthOnRead: true, emits Retry-After: 60 without leaking maxRooms on HTTP capacity errors, and sanitizes unknown HTTP errors to 500', async () => {
    let throwInternalOnOpen = false;
    const server = new NodeRoomServer({
      adapter: createServerAdapter(),
      openRoomSql: async (roomId) => {
        if (throwInternalOnOpen && roomId === 'boom-sql-room') {
          throw new Error('SQLITE_CANTOPEN: /var/private/rooms/boom-sql-room.sqlite');
        }
        return openNodeSqliteRoomPort(':memory:');
      },
      parseJoinRequest: parseBaseJoinRoomRequest,
      requireAuthOnRead: true,
      maxRooms: 1,
    });

    const makeAuthedClient = () => {
      const sim = new CounterSim();
      let latestHud = 0;
      let clientRef: LockstepClient<
        CounterConfig,
        CounterCmd,
        BaseJoinRoomRequest,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1
      > | null = null;
      const host = new DirectSimHost(sim, {
        timeline: { snapshotIntervalTicks: 2 },
        onFrame(frame, telemetry) {
          latestHud = frame.meta.hud ?? 0;
          clientRef?.notifySimFrame(
            telemetry.sessionId,
            frame.meta.tick,
            frame.meta.branchId,
            frame.meta.hashes,
            0,
          );
        },
        onError(msg) {
          clientRef?.notifySimError(msg);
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
        createDefaultConfig: () => ({ tickHz: 20, playerCount: 3 }),
      };
      const client = new LockstepClient(host, clientAdapter, {
        baseOrigin: 'http://node.local',
        jitterBufferTicks: 0,
        heartbeatIntervalTicks: 2,
        snapshotUploadIntervalTicks: 4,
        autoUploadSnapshots: true,
        fetchFn: (input, init) => server.handleFetch(new Request(input, init), '127.0.0.1'),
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
        getHud: () => latestHud,
        dispose: () => {
          client.dispose();
          host.dispose();
        },
      };
    };

    const p1 = makeAuthedClient();
    const p2 = makeAuthedClient();
    const p3 = makeAuthedClient();
    try {
      // 1. Unauthenticated read probe returns 401
      const unauthCatchup = await server.handleFetch(
        new Request('http://node.local/api/rooms/authed-e2e/catchup'),
      );
      expect(unauthCatchup.status).toBe(401);

      // 2. LockstepClient connects, late-joins from verified snapshot, rewinds below minReplayableTick,
      //    exports full replay, and exports desync bug bundle seamlessly under requireAuthOnRead: true
      await p1.client.connect('authed-e2e', { playerCount: 3, seed: 5150 });
      await p2.client.connect('authed-e2e');
      await flushMicrotasks(12);

      p1.client.sendCommands([{ tick: 1, seq: 0, playerId: 1, kind: 1, delta: 11 }]);
      await flushMicrotasks();
      const core = server.getRoomCore('authed-e2e');
      await core?.stepAuthoritativeTicks(4);
      await new Promise((r) => setTimeout(r, 25));
      await core?.stepAuthoritativeTicks(2);
      await new Promise((r) => setTimeout(r, 25));
      expect(p1.getHud()).toBe(11);
      expect(p2.getHud()).toBe(11);

      // p3 late-joins at tick 6 and hydrates from the verified tick-4 snapshot (minReplayableTick === 4 > 0)
      await p3.client.connect('authed-e2e');
      await flushMicrotasks(12);
      expect(p3.getHud()).toBe(11);
      expect(p3.host.getTelemetry()?.minReplayableTick).toBe(4);

      // exportFullReplay() when minReplayableTick > 0 fetches /catchup?ignoreSnapshots=1 WITH Bearer auth
      const replay = await p3.client.exportFullReplay();
      expect(replay.usedCatchupHistory).toBe(true);
      expect(replay.tick).toBeGreaterThanOrEqual(6);
      expect(replay.tick).toBe(p3.host.getTelemetry()?.tick);

      // Non-local rewind to tick 1 (< minReplayableTick 100) fetches /catchup WITH Bearer auth on p3
      p3.client.requestRewind(1, false, 'manual');
      await flushMicrotasks(12);
      p1.client.approvePendingRewind();
      p2.client.approvePendingRewind();
      await new Promise((r) => setTimeout(r, 25));
      expect(p1.client.getBranchId()).toBe(1);
      expect(p2.client.getBranchId()).toBe(1);
      expect(p3.client.getBranchId()).toBe(1);

      const exportedDiag = await p3.client.exportDesyncBugBundle();
      expect(exportedDiag.serverBundle.roomId).toBe('authed-e2e');

      // 3. maxRooms=1 capacity rejection over HTTP POST /join returns 503 with Retry-After: '60' (not secondsUntilNextUtcDay) and hides maxRooms integer
      const capRes = await server.handleFetch(
        new Request('http://node.local/api/rooms/second-room/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerCount: 2 }),
        }),
      );
      expect(capRes.status).toBe(503);
      expect(capRes.headers.get('Retry-After')).toBe('60');
      const capJson: unknown = await capRes.json();
      const capError =
        typeof capJson === 'object' &&
        capJson !== null &&
        'error' in capJson &&
        typeof capJson.error === 'string'
          ? capJson.error
          : '';
      expect(capError).toBe(
        'Server reached maximum active room capacity; please try again shortly.',
      );
      expect(capError).not.toContain('(1)');

      // 4. Malformed JSON returns 400; unexpected storage error returns sanitized 500 Internal Server Error
      p1.dispose();
      p2.dispose();
      p3.dispose();
      await server.close();

      const errServer = new NodeRoomServer({
        adapter: createServerAdapter(),
        openRoomSql: async () => {
          throw new Error('SQLITE_CANTOPEN: /var/private/rooms/secret.sqlite');
        },
        parseJoinRequest: parseBaseJoinRoomRequest,
      });
      try {
        const badJson = await errServer.handleFetch(
          new Request('http://node.local/api/rooms/boom-sql-room/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{bad',
          }),
        );
        expect(badJson.status).toBe(400);

        throwInternalOnOpen = true;
        const internal500 = await errServer.handleFetch(
          new Request('http://node.local/api/rooms/boom-sql-room/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }),
        );
        expect(internal500.status).toBe(500);
        expect(await internal500.json()).toEqual({ error: 'Internal Server Error' });
      } finally {
        await errServer.close();
      }
    } finally {
      p1.dispose();
      p2.dispose();
      p3.dispose();
      await server.close();
    }
  });

  it('T3 withWsUpgrade transaction unpins on abort/sync-throw/async-reject, blocks concurrent evictIdleRooms across async upgrade, hides LockstepRoomCore, and rejects double-attach', async () => {
    let nowMs = 100_000;
    let rateLimitWsCalls = 0;
    const server = new NodeRoomServer({
      adapter: createServerAdapter(),
      openRoomSql: () => openNodeSqliteRoomPort(':memory:'),
      parseJoinRequest: parseBaseJoinRoomRequest,
      idleEvictMs: 1_000,
      nowMs: () => nowMs,
      checkRateLimit: ({ action }) => {
        if (action === 'ws') {
          rateLimitWsCalls += 1;
        }
        return { allowed: true };
      },
    });

    try {
      // Split-lease / replay side-channels are structurally absent from NodeRoomServer
      expect('authenticateWsUpgrade' in server).toBe(false);
      expect('attachAuthenticatedWebSocket' in server).toBe(false);

      const origin = 'http://node.local';
      const createRoomAndJoin = async (roomId: string) => {
        const res = await server.handleFetch(
          new Request(`${origin}/api/rooms/${roomId}/join`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ playerCount: 2, seed: 777 }),
          }),
          '127.0.0.1',
        );
        expect(res.status).toBe(200);
        return COUNTER_PROTOCOL.parseJoinRoomResponse(await res.json());
      };

      const headersFor = (token: string) => ({
        protocolHeader: COUNTER_PROTOCOL.buildClientWsProtocols(token).join(', '),
        originHeader: origin,
        expectedOrigin: origin,
      });

      // 1a. Abort (upgrade returns null) unpins activeJoins and never leaks LockstepRoomCore
      const jAbort = await createRoomAndJoin('t3-abort-room');
      nowMs += 5_000;
      const seenContexts: NodeWsUpgradeContext[] = [];
      const abortRes = await server.withWsUpgrade(
        't3-abort-room',
        headersFor(jAbort.sessionToken),
        (ctx) => {
          seenContexts.push(ctx);
          return null;
        },
      );
      expect(abortRes.accepted).toBe(false);
      expect(seenContexts).toHaveLength(1);
      const inspectedCtx = seenContexts[0]!;
      expect('core' in inspectedCtx).toBe(false);
      expect(Object.isFrozen(inspectedCtx)).toBe(true);
      expect(Object.isFrozen(inspectedCtx.identity)).toBe(true);
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      expect(server.activeRoomCount).toBe(0);

      // 1b. Synchronous throw inside upgrade(ctx) unpins activeJoins
      const jSyncThrow = await createRoomAndJoin('t3-syncthrow-room');
      nowMs += 5_000;
      await expect(
        server.withWsUpgrade(
          't3-syncthrow-room',
          headersFor(jSyncThrow.sessionToken),
          () => {
            throw new Error('upgrade_sync_boom');
          },
        ),
      ).rejects.toThrow('upgrade_sync_boom');
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      expect(server.activeRoomCount).toBe(0);

      // 1c. Async rejection inside upgrade(ctx) unpins activeJoins
      const jAsyncThrow = await createRoomAndJoin('t3-asyncthrow-room');
      nowMs += 5_000;
      await expect(
        server.withWsUpgrade(
          't3-asyncthrow-room',
          headersFor(jAsyncThrow.sessionToken),
          async () => {
            await Promise.resolve();
            throw new Error('upgrade_async_boom');
          },
        ),
      ).rejects.toThrow('upgrade_async_boom');
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      expect(server.activeRoomCount).toBe(0);

      // 2. Concurrent evictIdleRooms() during async upgrade(ctx) handshake is blocked until socket attaches
      const jAsyncOk = await createRoomAndJoin('t3-async-ok');
      await createRoomAndJoin('t3-other-room');
      nowMs += 5_000;

      const pair = createInMemoryPeerPair();
      const clientMessages: Uint8Array[] = [];
      const clientCloses: number[] = [];
      const clientConn = pair.connectClient({
        onOpen: () => {},
        onMessage: (d) => {
          if (d instanceof Uint8Array) {
            clientMessages.push(d.slice());
          }
        },
        onClose: (code) => clientCloses.push(code),
        onError: () => {},
      });

      let releaseHandshake!: () => void;
      const handshakeBarrier = new Promise<void>((resolve) => {
        releaseHandshake = resolve;
      });
      let notifyEnteredUpgrade!: () => void;
      const enteredUpgradePromise = new Promise<void>((resolve) => {
        notifyEnteredUpgrade = resolve;
      });

      const pendingUpgrade = server.withWsUpgrade(
        't3-async-ok',
        headersFor(jAsyncOk.sessionToken),
        async (ctx) => {
          expect(ctx.roomId).toBe('t3-async-ok');
          expect(ctx.selectedProtocol).toBe(COUNTER_PROTOCOL.wsSubprotocol);
          notifyEnteredUpgrade();
          await handshakeBarrier;
          return pair.serverSocket;
        },
      );

      await enteredUpgradePromise;

      // t3-other-room evicts (1), while t3-async-ok stays pinned across the async handshake!
      expect(server.evictIdleRooms(nowMs)).toBe(1);
      expect(server.getRoomCore('t3-other-room')).toBeUndefined();
      expect(server.getRoomCore('t3-async-ok')).toBeDefined();

      releaseHandshake();
      const attachedRes = await pendingUpgrade;
      expect(attachedRes).toEqual({
        accepted: true,
        identity: {
          slot: 1,
          playerUid: jAsyncOk.playerUid,
          role: 'host',
        },
        selectedProtocol: COUNTER_PROTOCOL.wsSubprotocol,
      });
      await flushMicrotasks();
      expect(clientMessages[0]?.[0]).toBe(0x12); // WELCOME received

      // 3. Double-attach rejection: attempting to attach the SAME live serverSocket again
      //    (either to the same room or a second room) is rejected with 400 without adding duplicate
      //    listeners or closing the active session, and every upgrade attempt runs checkRateLimit!
      const jRoom2 = await createRoomAndJoin('t3-second-room');
      const rlBeforeDouble = rateLimitWsCalls;

      const doubleSameRoom = await server.withWsUpgrade(
        't3-async-ok',
        headersFor(jAsyncOk.sessionToken),
        () => pair.serverSocket,
      );
      expect(doubleSameRoom).toEqual({
        accepted: false,
        status: 400,
        error: 'WebSocket is already attached to a room',
      });

      const doubleOtherRoom = await server.attachWebSocket(
        't3-second-room',
        pair.serverSocket,
        headersFor(jRoom2.sessionToken),
      );
      expect(doubleOtherRoom).toEqual({
        accepted: false,
        status: 400,
        error: 'WebSocket is already attached to a room',
      });
      expect(rateLimitWsCalls).toBe(rlBeforeDouble + 2);
      expect(clientCloses).toEqual([]);
      expect(server.getRoomCore('t3-async-ok')?.getConnectedPlayerCount()).toBe(1);
      expect(server.getRoomCore('t3-second-room')?.getConnectedPlayerCount()).toBe(0);

      // Sending a keepalive ping proves only ONE message listener was wired on pair.serverSocket
      let pongCount = 0;
      const pair2 = createInMemoryPeerPair();
      const conn2 = pair2.connectClient({
        onOpen: () => {},
        onMessage: (d) => {
          if (d === COUNTER_PROTOCOL.keepalivePong) {
            pongCount += 1;
          }
        },
        onClose: () => {},
        onError: () => {},
      });
      expect(
        (
          await server.attachWebSocket(
            't3-second-room',
            pair2.serverSocket,
            headersFor(jRoom2.sessionToken),
          )
        ).accepted,
      ).toBe(true);
      await server.attachWebSocket(
        't3-second-room',
        pair2.serverSocket,
        headersFor(jRoom2.sessionToken),
      );
      conn2.send(COUNTER_PROTOCOL.keepalivePing);
      await flushMicrotasks();
      expect(pongCount).toBe(1);

      // Clean disconnect releases connected player and allows idle eviction
      conn2.close(1000, 'done');
      clientConn.close(1000, 'done');
      await flushMicrotasks();
      nowMs += 5_000;
      expect(server.evictIdleRooms(nowMs)).toBe(2);
      expect(server.activeRoomCount).toBe(0);
    } finally {
      await server.close();
    }
  });
});
