import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  createLockstepProtocolCodec,
  encodeClientClockPingFrame,
  encodeClientHeartbeatFrame,
  encodeClientLobbyReadyFrame,
  encodeClientPauseFrame,
  encodeClientRewindVoteFrame,
} from '../protocol/index.ts';
import { BinaryReader, BinaryWriter, createCommandStreamCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  CLOCK_PING_COOLDOWN_MS,
  LockstepRoomCore,
} from './lockstepRoomCore.ts';
import type {
  FrameDeliveryMode,
  RoomHostPort,
  RoomLockstepAdapter,
} from './hostPort.ts';
import type { SocketAttachment } from './roomHelpers.ts';
import type { RoomSqlPort, RoomSqlRow } from './sqlPort.ts';

interface TestConfig extends BaseSimConfig {
  readonly tickHz: 20;
  readonly playerCount: number;
}

interface TestCmd extends BaseSimCommand {
  readonly value: number;
}

type TestJoinReq = {
  readonly waitingRoom?: boolean;
  readonly spectator?: boolean;
  readonly playerCount?: number;
  readonly displayName?: string;
  readonly sessionToken?: string;
  readonly seed?: number;
};

type CustomC2S = { readonly type: 'ephemeralPing'; readonly seq: number };
type CustomS2C = { readonly type: 'ephemeralEcho'; readonly seq: number };

const TEST_CMD_CODEC = createCommandStreamCodec<TestConfig, TestCmd>({
  validateCommand() {},
  writeCommand(w, cmd, seqDelta) {
    w.writeVarintU32(seqDelta);
    w.writeByte(cmd.playerId);
    w.writeByte(cmd.kind);
    w.writeZigZagI32(cmd.value);
  },
  readCommand(r, tick, prevSeq, _prevPlayer, idx) {
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    return {
      tick,
      seq,
      playerId: r.readByte(),
      kind: r.readByte(),
      value: r.readZigZagI32(),
    };
  },
});

const CUSTOM_C2S_OP = 0x06;
const CUSTOM_S2C_OP = 0x1d;

const TEST_PROTOCOL = createLockstepProtocolCodec<
  TestConfig,
  TestCmd,
  'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
  0 | 1,
  CustomC2S,
  CustomS2C
>({
  maxPlayers: 4,
  isValidMatchStatus: (raw): raw is 0 | 1 => raw === 0 || raw === 1,
  encodeConfig(cfg) {
    const w = new BinaryWriter(2);
    w.writeByte(cfg.tickHz);
    w.writeByte(cfg.playerCount);
    return w.toUint8Array();
  },
  decodeConfig(bytes) {
    const r = new BinaryReader(bytes);
    const hz = r.readByte();
    if (hz !== 20) throw new RangeError(`Unexpected tickHz ${hz}`);
    return { tickHz: 20, playerCount: r.readByte() };
  },
  encodeCommandPacket: TEST_CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: TEST_CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: TEST_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: TEST_CMD_CODEC.decodeTickCommands,
  decodeCustomClientFrame(opcode, bytes) {
    if (opcode !== CUSTOM_C2S_OP) return null;
    return { type: 'ephemeralPing', seq: bytes[1] ?? 0 };
  },
  decodeCustomServerFrame(opcode, bytes) {
    if (opcode !== CUSTOM_S2C_OP) return null;
    return { type: 'ephemeralEcho', seq: bytes[1] ?? 0 };
  },
});

interface SentFrame {
  readonly bytes: Uint8Array;
  readonly delivery: FrameDeliveryMode;
}

class MemoryPeer {
  public open = true;
  public attachment: SocketAttachment | null = null;
  public readonly sentBinary: SentFrame[] = [];
  public readonly sentText: string[] = [];
  public closedWith: { code: number; reason: string } | null = null;
}

function createSqliteHarness(): {
  sql: RoomSqlPort;
  close: () => void;
} {
  const db = new DatabaseSync(':memory:');
  let txDepth = 0;

  const normalize = (bindings: readonly unknown[]): (string | number | Uint8Array | null)[] =>
    bindings.map((v) => {
      if (
        v === null ||
        typeof v === 'string' ||
        typeof v === 'number' ||
        v instanceof Uint8Array
      ) {
        return v;
      }
      if (v instanceof ArrayBuffer) return new Uint8Array(v);
      throw new TypeError(`Unsupported SQL binding: ${typeof v}`);
    });

  const toRow = (raw: unknown): RoomSqlRow => {
    if (typeof raw !== 'object' || raw === null) {
      throw new TypeError('Expected SQL object row');
    }
    const out: RoomSqlRow = {};
    for (const [k, v] of Object.entries(raw)) {
      if (
        v === null ||
        typeof v === 'string' ||
        typeof v === 'number' ||
        v instanceof Uint8Array ||
        v instanceof ArrayBuffer
      ) {
        out[k] = v;
      }
    }
    return out;
  };

  return {
    sql: {
      query: (sql, ...bindings) =>
        db.prepare(sql).all(...normalize(bindings)).map(toRow),
      queryOne: (sql, ...bindings) => {
        const row = db.prepare(sql).get(...normalize(bindings));
        if (row === undefined) throw new Error(`Expected one row: ${sql}`);
        return toRow(row);
      },
      run: (sql, ...bindings) => {
        db.prepare(sql).run(...normalize(bindings));
      },
      execScript: (sql) => {
        db.exec(sql);
      },
      transactionSync<T>(fn: () => T): T {
        const depth = txDepth++;
        const sp = `sp_${depth}`;
        db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
        try {
          const out = fn();
          db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
          return out;
        } catch (err: unknown) {
          db.exec(
            depth === 0
              ? 'ROLLBACK'
              : `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`,
          );
          throw err;
        } finally {
          txDepth--;
        }
      },
    },
    close: () => db.close(),
  };
}

function createRoomHarness(options?: {
  peerLinkPolicy?: 'continue' | 'pause' | 'custom';
}) {
  const { sql, close } = createSqliteHarness();
  const peers = new Set<MemoryPeer>();
  let now = 10_000;

  const host: RoomHostPort<MemoryPeer> = {
    getOpenPeers: () => [...peers].filter((p) => p.open),
    readPeerAttachment: (peer) => peer.attachment,
    writePeerAttachment: (peer, att) => {
      peer.attachment = att;
    },
    sendBinary: (peer, bytes, delivery = 'reliable') => {
      if (peer.open) {
        peer.sentBinary.push({ bytes: bytes.slice(), delivery });
      }
    },
    sendText: (peer, text) => {
      if (peer.open) {
        peer.sentText.push(text);
      }
    },
    closePeer: (peer, code, reason) => {
      peer.open = false;
      peer.closedWith = { code, reason };
      peers.delete(peer);
    },
  };

  const adapter: RoomLockstepAdapter<
    TestConfig,
    TestCmd,
    TestJoinReq,
    'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
    0 | 1,
    CustomC2S,
    MemoryPeer
  > = {
    simVersion: '0.1.0-core',
    activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
    protocol: TEST_PROTOCOL,
    ...(options?.peerLinkPolicy !== undefined
      ? { peerLinkPolicy: options.peerLinkPolicy }
      : {}),
    lobbyPolicy: { kind: 'all_ready_auto', requireFullRoom: true },
    nowMs: () => now,
    createDefaultConfig: () => ({ tickHz: 20, playerCount: 2 }),
    createRoomConfig: (req) => ({ tickHz: 20, playerCount: req.playerCount ?? 2 }),
    configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
    getPlayerCount: (cfg) => cfg.playerCount,
    stampIngressCommand: (cmd, tick, seq, slot) => ({
      ...cmd,
      tick,
      seq,
      playerId: slot,
    }),
    inspectSnapshotHeader: () => ({
      seed: 1234,
      tick: 2,
      config: { tickHz: 20, playerCount: 2 },
    }),
    encodeReplayCommandStream: TEST_CMD_CODEC.encodeReplayCommandStream,
    handleCustomFrame(frame, ctx) {
      if (frame.type === 'ephemeralPing') {
        ctx.broadcastBinary(
          new Uint8Array([CUSTOM_S2C_OP, frame.seq & 0xff]),
          ctx.peer,
          'unreliable',
        );
      }
    },
  };

  const core = new LockstepRoomCore({
    adapter,
    sql,
    host,
    roomIdLabel: 'test-room',
  });

  const connect = async (sessionToken: string): Promise<MemoryPeer> => {
    const auth = await core.authenticateSessionToken(sessionToken);
    if (auth === null) throw new Error('Auth failed');
    const peer = new MemoryPeer();
    peers.add(peer);
    core.attachAuthenticatedPeer(peer, auth);
    return peer;
  };

  return {
    core,
    connect,
    setNow: (ms: number) => {
      now = ms;
    },
    dispose: () => {
      core.dispose();
      close();
    },
  };
}

describe('host-agnostic LockstepRoomCore', () => {
  it('runs waiting-room ready -> launch, authoritative ticks, unreliable custom frame delivery, clock ping cooldown, desync halt, and rewind commit', async () => {
    const h = createRoomHarness();
    try {
      const join1 = await h.core.createOrJoinRoom('room-alpha', {
        waitingRoom: true,
        playerCount: 2,
        seed: 1234,
        displayName: 'Host',
      });
      const join2 = await h.core.createOrJoinRoom('room-alpha', {
        displayName: 'Guest',
      });
      expect(join1.inLobby).toBe(true);
      expect(join1.slot).toBe(1);
      expect(join2.slot).toBe(2);

      const peer1 = await h.connect(join1.sessionToken);
      const peer2 = await h.connect(join2.sessionToken);

      // Keepalive text ping -> pong
      h.core.handlePeerMessage(peer1, TEST_PROTOCOL.keepalivePing);
      expect(peer1.sentText).toEqual([TEST_PROTOCOL.keepalivePong]);

      // Both players ready -> all_ready_auto launches match
      h.core.handlePeerMessage(peer1, encodeClientLobbyReadyFrame(0, true));
      h.core.handlePeerMessage(peer2, encodeClientLobbyReadyFrame(0, true));
      const postLaunch = await h.core.getRoomInspection();
      expect(postLaunch.inLobby).toBe(false);
      expect(postLaunch.paused).toBe(false);

      // Enqueue command + step ticks deterministically
      h.core.handlePeerMessage(
        peer1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 1,
          commands: [{ tick: 1, seq: 0, playerId: 1, kind: 1, value: 42 }],
        }),
      );
      await h.core.stepAuthoritativeTicks(2);
      const afterTicks = await h.core.getRoomInspection();
      expect(afterTicks.currentTick).toBe(2);
      expect(afterTicks.tickCommandRowCount).toBe(1);

      // Channel-aware transport seam propagates 'unreliable' delivery hint
      peer2.sentBinary.length = 0;
      h.core.handlePeerMessage(
        peer1,
        new Uint8Array([CUSTOM_C2S_OP, 77]),
        'unreliable',
      );
      expect(peer2.sentBinary).toHaveLength(1);
      expect(peer2.sentBinary[0]?.delivery).toBe('unreliable');
      expect(Array.from(peer2.sentBinary[0]?.bytes ?? [])).toEqual([
        CUSTOM_S2C_OP,
        77,
      ]);

      // CLOCK_PING respects cooldown via nowMs()
      peer1.sentBinary.length = 0;
      h.core.handlePeerMessage(
        peer1,
        encodeClientClockPingFrame({ branchId: 0, seq: 1, clientSendMs: 100 }),
      );
      h.core.handlePeerMessage(
        peer1,
        encodeClientClockPingFrame({ branchId: 0, seq: 2, clientSendMs: 120 }),
      );
      expect(peer1.sentBinary).toHaveLength(1);
      h.setNow(10_000 + CLOCK_PING_COOLDOWN_MS);
      h.core.handlePeerMessage(
        peer1,
        encodeClientClockPingFrame({ branchId: 0, seq: 3, clientSendMs: 350 }),
      );
      expect(peer1.sentBinary).toHaveLength(2);

      // Heartbeat divergence halts room with desyncAlert and persists room_desync
      h.core.handlePeerMessage(
        peer1,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 2,
          hashes: { root: 0x1111, slots: [1, 2, 3, 4, 5] },
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
        }),
      );
      h.core.handlePeerMessage(
        peer2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 2,
          hashes: { root: 0x2222, slots: [1, 99, 3, 4, 5] },
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
        }),
      );
      const desynced = await h.core.getRoomInspection();
      expect(desynced.paused).toBe(true);
      expect(desynced.desync?.subsystem).toBe('slot1');

      // Majority rewind vote truncates future ticks, increments branchId, clears desync
      h.core.handlePeerMessage(
        peer1,
        encodeClientRewindVoteFrame(0, 0, true, 'desync'),
      );
      h.core.handlePeerMessage(
        peer2,
        encodeClientRewindVoteFrame(0, 0, true, 'desync'),
      );
      const rewound = await h.core.getRoomInspection();
      expect(rewound.branchId).toBe(1);
      expect(rewound.currentTick).toBe(0);
      expect(rewound.desync).toBeNull();
      expect(rewound.tickCommandRowCount).toBe(0);

      // Pause/unpause works cleanly after desync cleared
      h.core.handlePeerMessage(peer1, encodeClientPauseFrame(1, false));
      expect((await h.core.getRoomInspection()).paused).toBe(false);
    } finally {
      h.dispose();
    }
  });

  it('auto-pauses on peer disconnect under peerLinkPolicy="pause" and emits a Safe-Spot', async () => {
    const h = createRoomHarness({ peerLinkPolicy: 'pause' });
    try {
      const join1 = await h.core.createOrJoinRoom('room-pause', { playerCount: 2 });
      const join2 = await h.core.createOrJoinRoom('room-pause', {});
      await h.connect(join1.sessionToken);
      const peer2 = await h.connect(join2.sessionToken);

      await h.core.stepAuthoritativeTicks(1);
      h.core.handlePeerClose(peer2, 1006, 'dropped');

      const summary = await h.core.getRoomInspection();
      expect(summary.paused).toBe(true);
      expect(summary.safeSpots).toHaveLength(1);
      expect(summary.peerLinkStatuses[2]).toBe('disconnected');
    } finally {
      h.dispose();
    }
  });

  it('schedules bounded future client command ticks, clamps excessive lead, and drains future commands on pause', async () => {
    const h = createRoomHarness();
    try {
      const join1 = await h.core.createOrJoinRoom('room-future', { playerCount: 1 });
      const peer1 = await h.connect(join1.sessionToken);

      // Step to tick 2
      await h.core.stepAuthoritativeTicks(2);
      peer1.sentBinary.length = 0;

      // Client requests tick 5 (currentTick=2 -> +3 ticks ahead, within bounded window [3..11])
      h.core.handlePeerMessage(
        peer1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 5,
          commands: [{ tick: 5, seq: 0, playerId: 1, kind: 1, value: 42 }],
        }),
      );
      // Client requests tick 999 -> clamped to currentTick + 1 + 8 = 11
      h.core.handlePeerMessage(
        peer1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 999,
          commands: [{ tick: 999, seq: 0, playerId: 1, kind: 1, value: 77 }],
        }),
      );
      // Lockstep client sends tick 0 -> immediately scheduled for currentTick + 1 = 3
      h.core.handlePeerMessage(
        peer1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 0,
          commands: [{ tick: 0, seq: 0, playerId: 1, kind: 1, value: 11 }],
        }),
      );

      await h.core.stepAuthoritativeTicks(9); // closes ticks 3..11
      const tickFrames = peer1.sentBinary
        .map((f) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .filter((f) => f.type === 'tick');

      const byTick = new Map<number, number[]>();
      for (const frame of tickFrames) {
        if (frame.type === 'tick') {
          byTick.set(
            frame.tick,
            frame.commands.map((c) => c.value),
          );
        }
      }
      expect(byTick.get(3)).toEqual([11]);
      expect(byTick.get(4)).toEqual([]);
      expect(byTick.get(5)).toEqual([42]);
      expect(byTick.get(10)).toEqual([]);
      expect(byTick.get(11)).toEqual([77]);

      // Queue a future command for tick 14, then pause before tick 14 closes -> must drain into paused pendingCommands
      h.core.handlePeerMessage(
        peer1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 14,
          commands: [{ tick: 14, seq: 0, playerId: 1, kind: 1, value: 99 }],
        }),
      );
      h.core.handlePeerMessage(peer1, encodeClientPauseFrame(0, true));
      const catchup = TEST_PROTOCOL.decodeCatchupBundle(
        await h.core.getCatchupBundleBytes(),
      );
      expect(catchup.paused).toBe(true);
      expect((catchup.pendingCommands ?? []).map((c) => c.value)).toEqual([99]);
    } finally {
      h.dispose();
    }
  });
});
