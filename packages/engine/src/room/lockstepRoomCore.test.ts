import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  LOCKSTEP_MATCH_ACTIVE,
  WS_ERR_INVALID_SNAPSHOT,
  createLockstepProtocolCodec,
  sha256Bytes,
} from '../protocol/index.ts';
import { BinaryReader, BinaryWriter, createCommandStreamCodec } from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  CLOCK_PING_COOLDOWN_MS,
  LockstepRoomCore,
} from './lockstepRoomCore.ts';
import { RoomQuotaTracker } from './roomQuotaTracker.ts';
import type {
  FrameDeliveryMode,
  RoomHostPort,
  RoomLockstepAdapter,
  RoomQuotaPort,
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

const {
  encodeClientClockPingFrame,
  encodeClientHeartbeatFrame,
  encodeClientLobbyReadyFrame,
  encodeClientPauseFrame,
  encodeClientRewindVoteFrame,
  encodeClientSnapshotUploadFrame,
} = TEST_PROTOCOL;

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
    inspectSnapshotHeader: (blob) => {
      const r = new BinaryReader(blob);
      if (blob.byteLength >= 10) {
        const seed = r.readU32LE();
        const tick = r.readU32LE();
        const hz = r.readByte();
        const playerCount = r.readByte();
        if (hz === 20 && playerCount >= 1 && playerCount <= 4) {
          return { seed, tick, config: { tickHz: 20, playerCount } };
        }
      }
      return {
        seed: 1234,
        tick: 2,
        config: { tickHz: 20, playerCount: 2 },
      };
    },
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

  it('requires canonical sha256(stateBlob) peer consensus, blocks verified=1 overwrites, and rate-limits snapshotUpload floods', async () => {
    const h = createRoomHarness();
    try {
      const join1 = await h.core.createOrJoinRoom('room-snap-sec', {
        playerCount: 2,
        seed: 1234,
      });
      const join2 = await h.core.createOrJoinRoom('room-snap-sec', {});
      const peer1 = await h.connect(join1.sessionToken);
      const peer2 = await h.connect(join2.sessionToken);

      await h.core.stepAuthoritativeTicks(4);

      const buildBlob = (tick: number, bodyByte: number): Uint8Array => {
        const w = new BinaryWriter(16);
        w.writeU32LE(1234);
        w.writeU32LE(tick);
        w.writeByte(20);
        w.writeByte(2);
        w.writeU32LE(bodyByte);
        return w.toUint8Array();
      };

      const honestHashes = { root: 0x12345678, slots: [1, 2, 3, 4, 5] as const };
      const honestBlobTick2 = buildBlob(2, 0xaaaa);
      const poisonedBlobTick2 = buildBlob(2, 0xbbbb);

      // 1. Peer 2 reports honest digest + sha256(honestBlobTick2) BEFORE Slot 1 uploads a poisoned body with honest rootHash -> rejected at upload time!
      h.core.handlePeerMessage(
        peer2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 2,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: honestHashes,
          snapshotSha256: sha256Bytes(honestBlobTick2),
        }),
      );
      const poisonUploadRes = await h.core.uploadSnapshot(
        join1.sessionToken,
        0,
        2,
        honestHashes.root,
        poisonedBlobTick2,
      );
      expect(poisonUploadRes.accepted).toBe(false);
      expect((await h.core.getRoomInspection()).snapshotTicks).toEqual([]);

      // 2. Slot 1 uploads poisoned body FIRST at tick 3 -> 34-byte digest-only heartbeat from Peer 2 must NOT verify it;
      //    66-byte heartbeat with honest sha256 deletes the poisoned upload!
      const honestBlobTick3 = buildBlob(3, 0x1111);
      const poisonedBlobTick3 = buildBlob(3, 0x2222);
      const firstTick3Res = await h.core.uploadSnapshot(
        join1.sessionToken,
        0,
        3,
        honestHashes.root,
        poisonedBlobTick3,
      );
      expect(firstTick3Res.accepted).toBe(true);
      expect((await h.core.getRoomInspection()).snapshotTicks).toEqual([]);

      h.core.handlePeerMessage(
        peer2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 3,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: honestHashes,
        }),
      );
      expect((await h.core.getRoomInspection()).snapshotTicks).toEqual([]);

      h.core.handlePeerMessage(
        peer2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 3,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: honestHashes,
          snapshotSha256: sha256Bytes(honestBlobTick3),
        }),
      );
      expect((await h.core.getRoomInspection()).snapshotTicks).toEqual([]);

      // 3. Honest upload at tick 4 + matching sha256 from Peer 2 -> reaches verified=1 and cannot be overwritten!
      h.setNow(20_000);
      const honestBlobTick4 = buildBlob(4, 0x7777);
      const validUpload = await h.core.uploadSnapshot(
        join1.sessionToken,
        0,
        4,
        honestHashes.root,
        honestBlobTick4,
      );
      expect(validUpload.accepted).toBe(true);
      h.core.handlePeerMessage(
        peer2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 4,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: honestHashes,
          snapshotSha256: sha256Bytes(honestBlobTick4),
        }),
      );
      expect((await h.core.getRoomInspection()).snapshotTicks).toEqual([4]);

      const overwriteAttempt = await h.core.uploadSnapshot(
        join1.sessionToken,
        0,
        4,
        honestHashes.root,
        buildBlob(4, 0x9999),
      );
      expect(overwriteAttempt.accepted).toBe(false);
      const catchup = TEST_PROTOCOL.decodeCatchupBundle(
        await h.core.getCatchupBundleBytes(),
      );
      expect(catchup.snapshot?.stateBlob).toEqual(honestBlobTick4);

      // 4. Flooding WS_C2S_SNAPSHOT_UPLOAD within the same second triggers rate-limit rejection
      await h.core.stepAuthoritativeTicks(10);
      peer1.sentBinary.length = 0;
      for (let t = 5; t <= 12; t++) {
        h.core.handlePeerMessage(
          peer1,
          encodeClientSnapshotUploadFrame({
            branchId: 0,
            tick: t,
            rootHash: honestHashes.root,
            stateBlob: buildBlob(t, t),
          }),
        );
      }
      const errFrames = peer1.sentBinary
        .map((f) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .filter(
          (f) => f.type === 'error' && f.errorCode === WS_ERR_INVALID_SNAPSHOT,
        );
      expect(errFrames).toHaveLength(6);
      for (const frame of errFrames) {
        expect(frame).toEqual({
          type: 'error',
          errorCode: WS_ERR_INVALID_SNAPSHOT,
          message: 'Snapshot upload rate limit exceeded',
        });
      }
    } finally {
      h.dispose();
    }
  });

  it('prevents old-tick heartbeat floods from evicting recent digests in tickHeartbeats', async () => {
    const h = createRoomHarness();
    try {
      const join1 = await h.core.createOrJoinRoom('room-hb-evict', {
        playerCount: 2,
        seed: 1234,
      });
      const join2 = await h.core.createOrJoinRoom('room-hb-evict', {});
      const peer1 = await h.connect(join1.sessionToken);
      const peer2 = await h.connect(join2.sessionToken);

      await h.core.stepAuthoritativeTicks(500);

      // Honest Slot 1 reports digest at recent tick 500
      h.core.handlePeerMessage(
        peer1,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 500,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: { root: 0x1111, slots: [1, 2, 3, 4, 5] },
        }),
      );

      // Malicious Slot 2 sends 60 old-tick heartbeats (both far outside window 1..20 and older in-window 440..495)
      for (let t = 1; t <= 20; t++) {
        h.setNow(10_000 + t * 500);
        h.core.handlePeerMessage(
          peer2,
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: t,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            hashes: { root: 0x9999, slots: [9, 9, 9, 9, 9] },
          }),
        );
      }
      for (let t = 440; t < 495; t++) {
        h.setNow(25_000 + t * 500);
        h.core.handlePeerMessage(
          peer2,
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: t,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            hashes: { root: 0x9999, slots: [9, 9, 9, 9, 9] },
          }),
        );
      }

      // Now Slot 2 reports a divergent digest at tick 500 -> Slot 1's tick-500 digest MUST still be retained and trigger desync!
      h.setNow(300_000);
      h.core.handlePeerMessage(
        peer2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 500,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: { root: 0x2222, slots: [1, 99, 3, 4, 5] },
        }),
      );

      const summary = await h.core.getRoomInspection();
      expect(summary.paused).toBe(true);
      expect(summary.desync?.tick).toBe(500);
      expect(summary.desync?.subsystem).toBe('slot1');
    } finally {
      h.dispose();
    }
  });

  it('orders concurrent player commands canonically by (tick, playerId, perPlayerSeq) regardless of packet arrival order and meters exportBugBundle quota', async () => {
    const quotaBatches: { roomRequests: number; wsMessages: number }[] = [];
    const { sql, close } = createSqliteHarness();
    const peers = new Set<MemoryPeer>();
    const host: RoomHostPort<MemoryPeer> = {
      getOpenPeers: () => [...peers].filter((p) => p.open),
      readPeerAttachment: (peer) => peer.attachment,
      writePeerAttachment: (peer, att) => {
        peer.attachment = att;
      },
      sendBinary: (peer, bytes, delivery = 'reliable') => {
        if (peer.open) peer.sentBinary.push({ bytes: bytes.slice(), delivery });
      },
      sendText: () => {},
      closePeer: (peer) => {
        peer.open = false;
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
      createDefaultConfig: () => ({ tickHz: 20, playerCount: 2 }),
      createRoomConfig: (req: TestJoinReq) => ({
        tickHz: 20,
        playerCount: req.playerCount ?? 2,
      }),
      configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      getPlayerCount: (cfg) => cfg.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        ...cmd,
        tick,
        seq,
        playerId: slot,
      }),
      inspectSnapshotHeader: () => ({
        seed: 1,
        tick: 0,
        config: { tickHz: 20, playerCount: 2 },
      }),
      encodeReplayCommandStream: TEST_CMD_CODEC.encodeReplayCommandStream,
    };
    const quotaTracker = new RoomQuotaTracker({
      getRoomIdLabel: () => 'canon-order-room',
      waitUntil: () => {},
      getQuotaBinding: () => ({
        getByName: () => ({
          tryConsumeNewRoom: async () => ({
            allowed: true,
            reason: 'ok' as const,
            retryAfterSec: 0,
            utcDay: '2026-12-24',
            billedRequests: 1,
            dailyBilledCap: 80_000,
            ipRoomsCreated: 1,
            ipDailyCap: 20,
          }),
          recordRoomUsage: async (wsMessages, directRequests = 0) => {
            quotaBatches.push({ roomRequests: directRequests, wsMessages });
          },
        }),
      }),
    });
    const core = new LockstepRoomCore({
      adapter,
      sql,
      host,
      roomIdLabel: 'canon-order-room',
      quota: quotaTracker,
    });

    try {
      const j1 = await core.createOrJoinRoom('canon-order-room', { playerCount: 2 });
      const j2 = await core.createOrJoinRoom('canon-order-room', {});
      const p1 = new MemoryPeer();
      const p2 = new MemoryPeer();
      peers.add(p1);
      peers.add(p2);
      core.attachAuthenticatedPeer(
        p1,
        (await core.authenticateSessionToken(j1.sessionToken))!,
      );
      core.attachAuthenticatedPeer(
        p2,
        (await core.authenticateSessionToken(j2.sessionToken))!,
      );
      p1.sentBinary.length = 0;

      // Slot 2's packets arrive BEFORE Slot 1's packets on both immediate tick 1 and future tick 3!
      core.handlePeerMessage(
        p2,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 1,
          commands: [
            { tick: 1, seq: 0, playerId: 2, kind: 1, value: 200 },
            { tick: 1, seq: 1, playerId: 2, kind: 1, value: 201 },
          ],
        }),
      );
      core.handlePeerMessage(
        p1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 1,
          commands: [
            { tick: 1, seq: 0, playerId: 1, kind: 1, value: 100 },
            { tick: 1, seq: 1, playerId: 1, kind: 1, value: 101 },
          ],
        }),
      );

      core.handlePeerMessage(
        p2,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 3,
          commands: [{ tick: 3, seq: 0, playerId: 2, kind: 1, value: 230 }],
        }),
      );
      core.handlePeerMessage(
        p1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 3,
          commands: [{ tick: 3, seq: 0, playerId: 1, kind: 1, value: 130 }],
        }),
      );

      await core.stepAuthoritativeTicks(3);
      const tickFrames = p1.sentBinary
        .map((f) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .filter((f) => f.type === 'tick');
      expect(tickFrames[0]?.type === 'tick' ? tickFrames[0].commands : []).toEqual([
        { tick: 1, seq: 0, playerId: 1, kind: 1, value: 100 },
        { tick: 1, seq: 1, playerId: 1, kind: 1, value: 101 },
        { tick: 1, seq: 2, playerId: 2, kind: 1, value: 200 },
        { tick: 1, seq: 3, playerId: 2, kind: 1, value: 201 },
      ]);
      expect(tickFrames[2]?.type === 'tick' ? tickFrames[2].commands : []).toEqual([
        { tick: 3, seq: 0, playerId: 1, kind: 1, value: 130 },
        { tick: 3, seq: 1, playerId: 2, kind: 1, value: 230 },
      ]);

      // P2-17: exportBugBundle records direct request activity on RoomQuotaTracker (join2 + exportBugBundle = 2 buffered direct requests flushed on dispose)
      quotaBatches.length = 0;
      await core.exportBugBundle();
      core.dispose();
      const totalDirectRequests = quotaBatches.reduce(
        (acc, b) => acc + b.roomRequests,
        0,
      );
      expect(totalDirectRequests).toBe(2);
    } finally {
      core.dispose();
      close();
    }
  });

  it('preserves clockPing cooldown and rtcSignal sliding-window rate limits per playerUid across WebSocket reconnects', async () => {
    let nowMs = 50_000;
    const h = createRoomHarness();
    h.setNow(nowMs);
    try {
      const j1 = await h.core.createOrJoinRoom('rate-reconnect-room', {
        playerCount: 2,
        waitingRoom: false,
      });
      const j2 = await h.core.createOrJoinRoom('rate-reconnect-room', {});

      const p1a = await h.connect(j1.sessionToken);
      const p2 = await h.connect(j2.sessionToken);
      h.core.handlePeerMessage(p1a, TEST_PROTOCOL.encodeClientPauseFrame(0, false));
      p1a.sentBinary.length = 0;
      p2.sentBinary.length = 0;

      // 1. clockPing on p1a succeeds, then immediate reconnect p1b within CLOCK_PING_COOLDOWN_MS is still throttled
      h.core.handlePeerMessage(
        p1a,
        TEST_PROTOCOL.encodeClientClockPingFrame({ branchId: 0, seq: 1, clientSendMs: nowMs }),
      );
      expect(
        p1a.sentBinary.some(
          (f: SentFrame) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes).type === 'clockPong',
        ),
      ).toBe(true);

      nowMs += 50; // < 250ms CLOCK_PING_COOLDOWN_MS
      h.setNow(nowMs);
      const p1b = await h.connect(j1.sessionToken);
      p1b.sentBinary.length = 0;
      h.core.handlePeerMessage(
        p1b,
        TEST_PROTOCOL.encodeClientClockPingFrame({ branchId: 0, seq: 2, clientSendMs: nowMs }),
      );
      expect(
        p1b.sentBinary.some(
          (f: SentFrame) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes).type === 'clockPong',
        ),
      ).toBe(false);

      // 2. Exhaust 64 rtcSignal messages across p1b, reconnect as p1c within 5s window -> 65th signal is still dropped
      p2.sentBinary.length = 0;
      const sigPayload = new Uint8Array([1, 2, 3]);
      for (let i = 0; i < 64; i++) {
        h.core.handlePeerMessage(
          p1b,
          TEST_PROTOCOL.encodeClientRtcSignalFrame({
            branchId: 0,
            toSlot: 2,
            signalKind: 'ice',
            payload: sigPayload,
          }),
        );
      }
      expect(p2.sentBinary).toHaveLength(64);

      nowMs += 100;
      h.setNow(nowMs);
      const p1c = await h.connect(j1.sessionToken);
      h.core.handlePeerMessage(
        p1c,
        TEST_PROTOCOL.encodeClientRtcSignalFrame({
          branchId: 0,
          toSlot: 2,
          signalKind: 'ice',
          payload: sigPayload,
        }),
      );
      expect(
        p2.sentBinary.filter(
          (f: SentFrame) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes).type === 'rtcSignal',
        ),
      ).toHaveLength(64);
    } finally {
      h.dispose();
    }
  });

  it('enforces >= 2 peer votes on multi-player snapshots, protects verified rows from unverified pruning & 3rd-peer deletion, allows replacement uploader overwrite, and isolates per-slot heartbeats', async () => {
    const buildBlob = (tick: number, salt: number, playerCount = 3): Uint8Array => {
      const w = new BinaryWriter(14);
      w.writeU32LE(1337);
      w.writeU32LE(tick);
      w.writeByte(20);
      w.writeByte(playerCount);
      w.writeU32LE(salt >>> 0);
      return w.toUint8Array();
    };
    const honestHashes = {
      root: 0x55aa1122,
      slots: [1, 2, 3, 4, 5] as const,
    };

    // Part A: 3P room solo upload + transient disconnect + replacement uploader + 3rd-peer forged heartbeat
    const h3 = createRoomHarness();
    h3.setNow(10_000);
    try {
      const j1 = await h3.core.createOrJoinRoom('snap-quorum-3p', {
        playerCount: 3,
        waitingRoom: false,
        seed: 1337,
      });
      const p1 = await h3.connect(j1.sessionToken);
      h3.core.handlePeerMessage(p1, encodeClientPauseFrame(0, false));
      await h3.core.stepAuthoritativeTicks(3);

      // Finding #1 (Vector B): Solo connected player in a 3P room cannot self-verify a snapshot
      const soloUpload = await h3.core.uploadSnapshot(
        j1.sessionToken,
        0,
        1,
        honestHashes.root,
        buildBlob(1, 0xbad1, 3),
      );
      expect(soloUpload.accepted).toBe(true);
      expect((await h3.core.getRoomInspection()).snapshotTicks).toEqual([]);

      // Join Slot 2 & Slot 3; connect Slot 2, upload unverified at tick 2, then disconnect Slot 2 (Finding #1 Vector A)
      const j2 = await h3.core.createOrJoinRoom('snap-quorum-3p', {});
      const j3 = await h3.core.createOrJoinRoom('snap-quorum-3p', {});
      const p2 = await h3.connect(j2.sessionToken);
      h3.setNow(20_000);
      const pendingTick2 = await h3.core.uploadSnapshot(
        j1.sessionToken,
        0,
        2,
        honestHashes.root,
        buildBlob(2, 0xbad2, 3),
      );
      expect(pendingTick2.accepted).toBe(true);
      p2.open = false;
      h3.core.handlePeerClose(p2, 1001, 'transient drop');
      // Sole remaining connected Slot 1 MUST NOT have its unverified snapshot promoted!
      expect((await h3.core.getRoomInspection()).snapshotTicks).toEqual([]);

      // Disconnect Slot 1; reconnect Slot 2 (now designated uploader!) & Slot 3 -> Finding #10: Slot 2 overwrites Slot 1's unverified tick 2
      p1.open = false;
      h3.core.handlePeerClose(p1, 1001, 'uploader drop');
      const p2b = await h3.connect(j2.sessionToken);
      const p3 = await h3.connect(j3.sessionToken);
      expect(p2b.open).toBe(true);
      h3.setNow(30_000);
      const honestTick2Blob = buildBlob(2, 0x900d, 3);
      const replaceRes = await h3.core.uploadSnapshot(
        j2.sessionToken,
        0,
        2,
        honestHashes.root,
        honestTick2Blob,
      );
      expect(replaceRes.accepted).toBe(true);
      h3.core.handlePeerMessage(
        p3,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 2,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: honestHashes,
          snapshotSha256: sha256Bytes(honestTick2Blob),
        }),
      );
      expect((await h3.core.getRoomInspection()).snapshotTicks).toEqual([2]);

      // Finding #6: Reconnecting malicious 3rd peer (Slot 1) sends divergent heartbeat at tick 2 -> room halts on desync,
      //             but verified=1 snapshot at tick 2 MUST NOT be deleted!
      const p1b = await h3.connect(j1.sessionToken);
      h3.core.handlePeerMessage(
        p1b,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 2,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: { root: 0xdeadbeef, slots: [9, 9, 9, 9, 9] },
        }),
      );
      const afterAttack = await h3.core.getRoomInspection();
      expect(afterAttack.desync).not.toBeNull();
      expect(afterAttack.snapshotTicks).toEqual([2]);
    } finally {
      h3.dispose();
    }

    // Part B: Finding #2 (unverified uploads cannot evict verified=1 snapshots) + Finding #8 (per-slot heartbeat isolation) + Finding #12
    let recordedDirectRequests = 0;
    const quota: RoomQuotaPort = {
      async assertAndConsumeNewRoom() {},
      recordDirectRequest() {
        recordedDirectRequests += 1;
      },
      recordWsMessage() {},
      flush() {},
    };
    const sqlH = createSqliteHarness();
    let nowB = 10_000;
    const peersB: MemoryPeer[] = [];
    const hostB: RoomHostPort<MemoryPeer> = {
      getOpenPeers: () => peersB.filter((p) => p.open),
      readPeerAttachment: (p) => p.attachment,
      writePeerAttachment: (p, att) => {
        p.attachment = att;
      },
      sendBinary: (p, bytes, delivery = 'reliable') => {
        if (p.open) p.sentBinary.push({ bytes: bytes.slice(), delivery });
      },
      sendText: (p, text) => {
        if (p.open) p.sentText.push(text);
      },
      closePeer: (p, code, reason) => {
        p.open = false;
        p.closedWith = { code, reason };
      },
    };
    const templateHarness = createRoomHarness();
    const sharedAdapter = templateHarness.core.adapter;
    templateHarness.dispose();
    const makeCoreB = () =>
      new LockstepRoomCore<
        TestConfig,
        TestCmd,
        TestJoinReq,
        'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
        0 | 1,
        CustomC2S,
        MemoryPeer
      >({
        adapter: sharedAdapter,
        sql: sqlH.sql,
        host: hostB,
        roomIdLabel: 'snap-prune-2p',
        nowMs: () => nowB,
        quota,
      });

    const coreB = makeCoreB();
    try {
      const j1 = await coreB.createOrJoinRoom('snap-prune-2p', {
        playerCount: 2,
        waitingRoom: false,
        seed: 1337,
      });
      const j2 = await coreB.createOrJoinRoom('snap-prune-2p', {});
      const connectOn = async (c: typeof coreB, tok: string) => {
        const att = await c.authenticateSessionToken(tok);
        const mp = new MemoryPeer();
        peersB.push(mp);
        c.attachAuthenticatedPeer(mp, att!);
        return mp;
      };
      const p1 = await connectOn(coreB, j1.sessionToken);
      const p2 = await connectOn(coreB, j2.sessionToken);
      coreB.handlePeerMessage(p1, encodeClientPauseFrame(0, false));
      await coreB.stepAuthoritativeTicks(60);

      // Verify snapshot at tick 1
      const tick1Blob = buildBlob(1, 0x1111, 2);
      expect(
        (await coreB.uploadSnapshot(j1.sessionToken, 0, 1, honestHashes.root, tick1Blob))
          .accepted,
      ).toBe(true);
      coreB.handlePeerMessage(
        p2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 1,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: honestHashes,
          snapshotSha256: sha256Bytes(tick1Blob),
        }),
      );
      expect((await coreB.getRoomInspection()).snapshotTicks).toEqual([1]);

      // Finding #12: uploadSnapshot() rejects > maxSnapshotBytes (4 MiB) and records direct request quota
      recordedDirectRequests = 0;
      const hugeRes = await coreB.uploadSnapshot(
        j1.sessionToken,
        0,
        2,
        honestHashes.root,
        new Uint8Array(4 * 1024 * 1024 + 1),
      );
      expect(hugeRes.accepted).toBe(false);
      expect(recordedDirectRequests).toBe(1);

      // Finding #2: 8 unverified snapshot uploads across ticks 2..9 MUST NOT evict verified tick 1!
      for (let t = 2; t <= 9; t++) {
        nowB += 5_000;
        const up = await coreB.uploadSnapshot(
          j1.sessionToken,
          0,
          t,
          honestHashes.root,
          buildBlob(t, 0x2000 + t, 2),
        );
        expect(up.accepted).toBe(true);
      }
      expect((await coreB.getRoomInspection()).snapshotTicks).toEqual([1]);

      // Finding #8: Honest Slot 2 reports heartbeat at tick 10; Slot 1 spamming 48 heartbeats for ticks 11..58
      //             MUST NOT evict Slot 2's tick-10 digest (divergent Slot 1 heartbeat at tick 10 later still triggers desync!)
      coreB.handlePeerMessage(
        p2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 10,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: honestHashes,
        }),
      );
      for (let t = 11; t <= 58; t++) {
        nowB += 1_000;
        coreB.handlePeerMessage(
          p1,
          encodeClientHeartbeatFrame({
            branchId: 0,
            tick: t,
            matchStatus: LOCKSTEP_MATCH_ACTIVE,
            hashes: honestHashes,
          }),
        );
      }
      nowB += 1_000;
      coreB.handlePeerMessage(
        p1,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 10,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: { root: 0xbad00010, slots: [9, 2, 3, 4, 5] },
        }),
      );
      expect((await coreB.getRoomInspection()).desync?.tick).toBe(10);

      // Finding #12: Propose rewind to tick 5 (1/2 votes while both connected), disconnect p2 without handlePeerClose
      //              (simulating crash/hibernation wake with only p1 open), dispose coreB, and rehydrate ->
      //              rewind quorum (1/1 connected) MUST auto-commit to branchId=1, currentTick=5 (clearing desync),
      //              and a future-scheduled command queued before dispose() while peers are open MUST persist across rehydrate!
      coreB.handlePeerMessage(p1, encodeClientRewindVoteFrame(0, 5, false));
      expect((await coreB.getRoomInspection()).branchId).toBe(0);
      p2.open = false;
      coreB.dispose();

      const coreRehydrated = makeCoreB();
      coreRehydrated.rehydrateFromStorageSync();
      const rehydratedInfo = await coreRehydrated.getRoomInspection();
      expect(rehydratedInfo.branchId).toBe(1);
      expect(rehydratedInfo.currentTick).toBe(5);
      expect(rehydratedInfo.desync).toBeNull();

      coreRehydrated.handlePeerMessage(
        p1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 1,
          tick: 8,
          commands: [{ tick: 8, seq: 0, playerId: 1, kind: 1, value: 777 }],
        }),
      );
      coreRehydrated.dispose();

      const coreAfterFutureDispose = makeCoreB();
      coreAfterFutureDispose.rehydrateFromStorageSync();
      p1.sentBinary.length = 0;
      await coreAfterFutureDispose.stepAuthoritativeTicks(1);
      const tick6Decoded = p1.sentBinary
        .map((f: SentFrame) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .find((f) => f.type === 'tick');
      expect(tick6Decoded?.type === 'tick' ? tick6Decoded.commands : []).toEqual([
        { tick: 6, seq: 0, playerId: 1, kind: 1, value: 777 },
      ]);
      coreAfterFutureDispose.dispose();
    } finally {
      coreB.dispose();
      sqlH.close();
    }
  });

  it('serializes concurrent first-join room creation so creator atomically claims slot 1 with 1x quota and eliminates double room_meta writes & split desync snapshot deletes', async () => {
    const sqlH = createSqliteHarness();
    let metaUpdates = 0;
    let txDepth = 0;
    const opsInCurrentTx: string[] = [];
    const committedTxOps: string[][] = [];

    const tracedSql: RoomSqlPort = {
      query: (q, ...b) => sqlH.sql.query(q, ...b),
      queryOne: (q, ...b) => sqlH.sql.queryOne(q, ...b),
      run: (q, ...b) => {
        const trimmed = q.trim();
        if (trimmed.startsWith('UPDATE room_meta')) {
          metaUpdates += 1;
        }
        if (txDepth > 0) {
          opsInCurrentTx.push(trimmed.split(/\s+/).slice(0, 3).join(' '));
        }
        sqlH.sql.run(q, ...b);
      },
      execScript: (q) => sqlH.sql.execScript(q),
      transactionSync: <T>(fn: () => T): T => {
        const outer = txDepth === 0;
        if (outer) {
          opsInCurrentTx.length = 0;
        }
        txDepth += 1;
        try {
          const res = sqlH.sql.transactionSync(fn);
          if (outer) {
            committedTxOps.push([...opsInCurrentTx]);
          }
          return res;
        } finally {
          txDepth -= 1;
        }
      },
    };

    const peers = new Set<MemoryPeer>();
    const host: RoomHostPort<MemoryPeer> = {
      getOpenPeers: () => [...peers].filter((p) => p.open),
      readPeerAttachment: (p) => p.attachment,
      writePeerAttachment: (p, att) => {
        p.attachment = att;
      },
      sendBinary: (p, bytes, delivery = 'reliable') => {
        if (p.open) p.sentBinary.push({ bytes: bytes.slice(), delivery });
      },
      sendText: () => {},
      closePeer: (p) => {
        p.open = false;
        peers.delete(p);
      },
    };

    const quotaAttempts: string[] = [];
    let directRequests = 0;
    const quota: RoomQuotaPort = {
      async assertAndConsumeNewRoom(creatorIpHash) {
        const key = creatorIpHash ?? 'anon';
        quotaAttempts.push(key);
        await new Promise((r) => globalThis.setTimeout(r, 15));
        if (key === 'capped-ip') {
          throw new Error('[ROOM_RATE_LIMITED] IP cap hit');
        }
      },
      recordDirectRequest() {
        directRequests += 1;
      },
      recordWsMessage() {},
      flush() {},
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
      createDefaultConfig: () => ({ tickHz: 20, playerCount: 3 }),
      createRoomConfig: (req) => ({ tickHz: 20, playerCount: req.playerCount ?? 3 }),
      configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      getPlayerCount: (cfg) => cfg.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        ...cmd,
        tick,
        seq,
        playerId: slot,
      }),
      inspectSnapshotHeader: (blob) => {
        const r = new BinaryReader(blob);
        const seed = r.readU32LE();
        const tick = r.readU32LE();
        const hz = r.readByte();
        const playerCount = r.readByte();
        if (hz !== 20) throw new RangeError('bad hz');
        return { seed, tick, config: { tickHz: 20, playerCount } };
      },
      encodeReplayCommandStream: TEST_CMD_CODEC.encodeReplayCommandStream,
    };

    const core = new LockstepRoomCore({
      adapter,
      sql: tracedSql,
      host,
      quota,
      roomIdLabel: 'race-room',
    });

    try {
      // 1. Concurrent 4-way first-join race:
      //    - Caller 1 ('capped-ip', with stale sessionToken) fails quota after 15ms
      //    - Caller 2 ('creator-ip', with stale sessionToken) wins creation and MUST atomically claim slot 1 ('host')
      //    - Callers 3 & 4 ('guest-a', 'guest-b') MUST wait on Caller 2's init (zero duplicate quota!) and get slots 2 & 3
      const staleToken = 'a'.repeat(64);
      const [r1, r2, r3, r4] = await Promise.allSettled([
        core.createOrJoinRoom(
          'race-room',
          { playerCount: 3, seed: 9001, sessionToken: staleToken, displayName: 'Blocked' },
          { creatorIpHash: 'capped-ip' },
        ),
        core.createOrJoinRoom(
          'race-room',
          { playerCount: 3, seed: 7777, sessionToken: staleToken, displayName: 'Creator' },
          { creatorIpHash: 'creator-ip' },
        ),
        core.createOrJoinRoom(
          'race-room',
          { displayName: 'GuestA' },
          { creatorIpHash: 'guest-a-ip' },
        ),
        core.createOrJoinRoom(
          'race-room',
          { displayName: 'GuestB' },
          { creatorIpHash: 'guest-b-ip' },
        ),
      ]);

      expect(r1.status).toBe('rejected');
      expect(r2.status).toBe('fulfilled');
      expect(r3.status).toBe('fulfilled');
      expect(r4.status).toBe('fulfilled');
      if (
        r2.status !== 'fulfilled' ||
        r3.status !== 'fulfilled' ||
        r4.status !== 'fulfilled'
      ) {
        return;
      }

      // Strictly 1 failed quota attempt + 1 successful creator quota attempt (zero duplicate guest quota charges!)
      expect(quotaAttempts).toEqual(['capped-ip', 'creator-ip']);
      expect(directRequests).toBe(2);
      expect(r2.value.slot).toBe(1);
      expect(r2.value.role).toBe('host');
      expect(r2.value.seed).toBe(7777);
      expect([r3.value.slot, r4.value.slot].sort()).toEqual([2, 3]);
      expect(r3.value.role).toBe('guest');
      expect(r4.value.role).toBe('guest');

      // `room_meta` + creator `room_players` row were inserted together in ONE atomic transactionSync
      expect(committedTxOps[0]).toEqual([
        'INSERT INTO room_meta',
        'INSERT INTO room_players',
      ]);

      // 2. Connect players, step to tick 2, upload unverified snapshot at tick 2, then trigger heartbeat desync:
      //    deleteSnapshotAtTick + upsertRoomDesync + updateRoomMeta MUST commit inside ONE transactionSync!
      const connectToken = async (token: string): Promise<MemoryPeer> => {
        const auth = await core.authenticateSessionToken(token);
        if (auth === null) throw new Error('expected auth');
        const p = new MemoryPeer();
        peers.add(p);
        core.attachAuthenticatedPeer(p, auth);
        return p;
      };
      const p1 = await connectToken(r2.value.sessionToken);
      const p2 = await connectToken(r3.value.sessionToken);
      await core.stepAuthoritativeTicks(2);

      const snapBlob = (() => {
        const w = new BinaryWriter(16);
        w.writeU32LE(7777);
        w.writeU32LE(2);
        w.writeByte(20);
        w.writeByte(3);
        w.writeU32LE(123);
        return w.toUint8Array();
      })();
      expect(
        (await core.uploadSnapshot(r2.value.sessionToken, 0, 2, 0x1111, snapBlob))
          .accepted,
      ).toBe(true);

      committedTxOps.length = 0;
      core.handlePeerMessage(
        p2,
        encodeClientHeartbeatFrame({
          branchId: 0,
          tick: 2,
          matchStatus: LOCKSTEP_MATCH_ACTIVE,
          hashes: { root: 0x2222, slots: [1, 2, 3, 4, 5] },
        }),
      );
      expect(committedTxOps).toHaveLength(1);
      expect(committedTxOps[0]).toEqual([
        'DELETE FROM snapshots',
        'INSERT OR REPLACE',
        'UPDATE room_meta SET',
      ]);

      // 3. Rewind commit (paused), pause/unpause, and resetRoomMatchSync each write `UPDATE room_meta` strictly ONCE!
      metaUpdates = 0;
      core.handlePeerMessage(p1, encodeClientRewindVoteFrame(0, 0, true, 'desync'));
      core.handlePeerMessage(p2, encodeClientRewindVoteFrame(0, 0, true, 'desync'));
      expect(metaUpdates).toBe(1);

      metaUpdates = 0;
      core.setPausedStateSync(false, 1);
      expect(metaUpdates).toBe(1);

      metaUpdates = 0;
      core.setPausedStateSync(true, 1);
      expect(metaUpdates).toBe(1);

      metaUpdates = 0;
      core.resetRoomMatchSync({
        actorSlot: 1,
        seed: 8888,
        config: { tickHz: 20, playerCount: 3 },
        paused: true,
        enterLobby: true,
      });
      expect(metaUpdates).toBe(1);
    } finally {
      core.dispose();
      sqlH.close();
    }
  });

  it('restarts metronome on unpaused DO wake and bumps branchId after unpersisted quiet-tick eviction so live peers never drop commands', async () => {
    const sqlH = createSqliteHarness();
    const peers = new Set<MemoryPeer>();
    let nowMs = 1_000;
    let nextTimerId = 1;
    const timers = new Map<number, { dueMs: number; cb: () => void }>();

    const host: RoomHostPort<MemoryPeer> = {
      getOpenPeers: () => [...peers].filter((p) => p.open),
      readPeerAttachment: (p) => p.attachment,
      writePeerAttachment: (p, att) => {
        p.attachment = att;
      },
      sendBinary: (p, bytes, delivery = 'reliable') => {
        if (p.open) p.sentBinary.push({ bytes: bytes.slice(), delivery });
      },
      sendText: () => {},
      closePeer: (p) => {
        p.open = false;
        peers.delete(p);
      },
      setTimer: (cb, delayMs) => {
        const id = nextTimerId++;
        timers.set(id, { dueMs: nowMs + Math.max(1, delayMs), cb });
        return id;
      },
      clearTimer: (handle) => {
        if (typeof handle === 'number') {
          timers.delete(handle);
        }
      },
    };

    const advanceTimersBy = (deltaMs: number): void => {
      const target = nowMs + deltaMs;
      while (true) {
        let earliestId = -1;
        let earliestDue = Infinity;
        for (const [id, entry] of timers) {
          if (entry.dueMs <= target && entry.dueMs < earliestDue) {
            earliestDue = entry.dueMs;
            earliestId = id;
          }
        }
        if (earliestId === -1) break;
        nowMs = earliestDue;
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        entry?.cb();
      }
      nowMs = target;
    };

    const makeAdapter = (): RoomLockstepAdapter<
      TestConfig,
      TestCmd,
      TestJoinReq,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      0 | 1,
      CustomC2S,
      MemoryPeer
    > => ({
      simVersion: '0.1.0-core',
      activeMatchStatus: LOCKSTEP_MATCH_ACTIVE,
      protocol: TEST_PROTOCOL,
      nowMs: () => nowMs,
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
        seed: 1,
        tick: 0,
        config: { tickHz: 20, playerCount: 2 },
      }),
      encodeReplayCommandStream: TEST_CMD_CODEC.encodeReplayCommandStream,
    });

    const core1 = new LockstepRoomCore({
      adapter: makeAdapter(),
      sql: sqlH.sql,
      host,
      nowMs: () => nowMs,
      roomIdLabel: 'wake-quiet-room',
    });

    let wokenCore: LockstepRoomCore<
      TestConfig,
      TestCmd,
      TestJoinReq,
      'slot0' | 'slot1' | 'slot2' | 'slot3' | 'slot4',
      0 | 1,
      CustomC2S,
      MemoryPeer
    > | null = null;

    try {
      const j1 = await core1.createOrJoinRoom('wake-quiet-room', { playerCount: 2 });
      const j2 = await core1.createOrJoinRoom('wake-quiet-room', {});
      const auth1 = await core1.authenticateSessionToken(j1.sessionToken);
      const auth2 = await core1.authenticateSessionToken(j2.sessionToken);
      expect(auth1).not.toBeNull();
      expect(auth2).not.toBeNull();

      const p1 = new MemoryPeer();
      const p2 = new MemoryPeer();
      peers.add(p1);
      peers.add(p2);
      core1.attachAuthenticatedPeer(p1, auth1!);
      core1.attachAuthenticatedPeer(p2, auth2!);

      // Step 1 command tick (persisted at tick 1) followed by 5 quiet metronome ticks (ticks 2..6 unpersisted!)
      core1.handlePeerMessage(
        p1,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 0,
          tick: 0,
          commands: [{ tick: 0, seq: 0, playerId: 1, kind: 1, value: 42 }],
        }),
      );
      advanceTimersBy(300); // 6 ticks @ 20 Hz (50 ms/tick)
      expect((await core1.getRoomInspection()).currentTick).toBe(6);

      // Simulate abrupt DO isolate eviction WITHOUT calling core1.dispose() (clearing abandoned isolate's in-memory timers)
      timers.clear();
      p1.sentBinary.length = 0;
      p2.sentBinary.length = 0;

      wokenCore = new LockstepRoomCore({
        adapter: makeAdapter(),
        sql: sqlH.sql,
        host,
        nowMs: () => nowMs,
        roomIdLabel: 'wake-quiet-room',
      });
      wokenCore.rehydrateFromStorageSync();

      const wokenInfo = await wokenCore.getRoomInspection();
      // 1. Metronome restarted immediately on wake because shouldRunMetronome() === true
      expect(wokenInfo.activeTimer).toBe(true);
      // 2. Because quiet ticks 2..6 had been broadcast on branch 0 before eviction, wake bumped branchId -> 1 at maxPersistedTick (1)
      expect(wokenInfo.branchId).toBe(1);
      expect(wokenInfo.currentTick).toBe(1);

      // Both rehydrated live peers received WS_S2C_REMOTE_BRANCH(branchId: 1, targetTick: 1, paused: false)
      const p1RemoteBranch = p1.sentBinary
        .map((f) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .find((f) => f.type === 'remoteBranch');
      const p2RemoteBranch = p2.sentBinary
        .map((f) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .find((f) => f.type === 'remoteBranch');
      expect(p1RemoteBranch).toEqual({
        type: 'remoteBranch',
        paused: false,
        actorSlot: 0,
        branchId: 1,
        targetTick: 1,
      });
      expect(p2RemoteBranch).toEqual(p1RemoteBranch);

      // Advancing virtual timers steps the woken metronome on branch 1 from tick 2 onward with new commands intact
      wokenCore.handlePeerMessage(
        p2,
        TEST_PROTOCOL.encodeClientCommandsFrame({
          branchId: 1,
          tick: 0,
          commands: [{ tick: 0, seq: 0, playerId: 2, kind: 1, value: 99 }],
        }),
      );
      p1.sentBinary.length = 0;
      advanceTimersBy(60);
      const tick2Frame = p1.sentBinary
        .map((f) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .find((f) => f.type === 'tick');
      expect(tick2Frame).toEqual({
        type: 'tick',
        branchId: 1,
        tick: 2,
        commands: [{ tick: 2, seq: 0, playerId: 2, kind: 1, value: 99 }],
      });
    } finally {
      wokenCore?.dispose();
      timers.clear();
      sqlH.close();
    }
  });

  it('enforces idempotency guards and per-peer rate limits on pause, rewindVote, dismissSafeSpot, and lobbyReady', async () => {
    const sqlH = createSqliteHarness();
    let sqlWriteCount = 0;
    const tracedSql: RoomSqlPort = {
      query: (q, ...b) => {
        if (q.trim().toUpperCase().startsWith('DELETE ')) {
          sqlWriteCount += 1;
        }
        return sqlH.sql.query(q, ...b);
      },
      queryOne: (q, ...b) => sqlH.sql.queryOne(q, ...b),
      run: (q, ...b) => {
        sqlWriteCount += 1;
        sqlH.sql.run(q, ...b);
      },
      execScript: (q) => sqlH.sql.execScript(q),
      transactionSync: (fn) => sqlH.sql.transactionSync(fn),
    };

    const peers = new Set<MemoryPeer>();
    let nowMs = 10_000;
    const host: RoomHostPort<MemoryPeer> = {
      getOpenPeers: () => [...peers].filter((p) => p.open),
      readPeerAttachment: (p) => p.attachment,
      writePeerAttachment: (p, att) => {
        p.attachment = att;
      },
      sendBinary: (p, bytes, delivery = 'reliable') => {
        if (p.open) p.sentBinary.push({ bytes: bytes.slice(), delivery });
      },
      sendText: () => {},
      closePeer: (p) => {
        p.open = false;
        peers.delete(p);
      },
      setTimer: () => 1,
      clearTimer: () => {},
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
      lobbyPolicy: {
        kind: 'countdown',
        firstReadyCountdownMs: 60_000,
        allReadyCountdownMs: 5_000,
        minPlayersForFastCountdown: 2,
      },
      nowMs: () => nowMs,
      createDefaultConfig: () => ({ tickHz: 20, playerCount: 3 }),
      createRoomConfig: (req) => ({ tickHz: 20, playerCount: req.playerCount ?? 3 }),
      configsEqual: (a, b) => a.tickHz === b.tickHz && a.playerCount === b.playerCount,
      getPlayerCount: (cfg) => cfg.playerCount,
      stampIngressCommand: (cmd, tick, seq, slot) => ({
        ...cmd,
        tick,
        seq,
        playerId: slot,
      }),
      inspectSnapshotHeader: () => ({
        seed: 1,
        tick: 0,
        config: { tickHz: 20, playerCount: 3 },
      }),
      encodeReplayCommandStream: TEST_CMD_CODEC.encodeReplayCommandStream,
    };

    const core = new LockstepRoomCore({
      adapter,
      sql: tracedSql,
      host,
      nowMs: () => nowMs,
      roomIdLabel: 'ctrl-rate-room',
    });

    try {
      const j1 = await core.createOrJoinRoom('ctrl-rate-room', {
        playerCount: 3,
        waitingRoom: true,
      });
      const j2 = await core.createOrJoinRoom('ctrl-rate-room', {});
      const j3 = await core.createOrJoinRoom('ctrl-rate-room', {});
      const connect = async (token: string): Promise<MemoryPeer> => {
        const auth = await core.authenticateSessionToken(token);
        const p = new MemoryPeer();
        peers.add(p);
        core.attachAuthenticatedPeer(p, auth!);
        return p;
      };
      const p1 = await connect(j1.sessionToken);
      const p2 = await connect(j2.sessionToken);
      const p3 = await connect(j3.sessionToken);

      // 1. lobbyReady idempotency (neither writes SQLite, broadcasts, nor resets countdown!) + rate limit
      core.handlePeerMessage(p1, encodeClientLobbyReadyFrame(0, true));
      nowMs += 10_000; // 50_000 ms left on 60_000 ms countdown
      p2.sentBinary.length = 0;
      sqlWriteCount = 0;
      core.handlePeerMessage(p1, encodeClientLobbyReadyFrame(0, true));
      expect(p2.sentBinary).toHaveLength(0);
      expect(sqlWriteCount).toBe(0);
      expect((await core.getRoomInspection()).lobbyCountdownMs).toBe(50_000);

      // Rapid lobbyReady toggle flood from p1 is rate-limited within 5s window
      p2.sentBinary.length = 0;
      for (let i = 0; i < 40; i += 1) {
        core.handlePeerMessage(p1, encodeClientLobbyReadyFrame(0, i % 2 === 0));
      }
      expect(p2.sentBinary.length).toBeLessThanOrEqual(16);

      // Launch match by advancing window and readying all 3 players
      nowMs += 6_000;
      core.handlePeerMessage(p1, encodeClientLobbyReadyFrame(0, true));
      core.handlePeerMessage(p2, encodeClientLobbyReadyFrame(0, true));
      core.handlePeerMessage(p3, encodeClientLobbyReadyFrame(0, true));
      core.handlePeerMessage(p1, TEST_PROTOCOL.encodeClientLobbyStartFrame(0));
      await core.stepAuthoritativeTicks(20);

      // 2. pause idempotency + rate limit
      core.handlePeerMessage(p1, encodeClientPauseFrame(0, true));
      expect((await core.getRoomInspection()).paused).toBe(true);
      p2.sentBinary.length = 0;
      sqlWriteCount = 0;
      // Redundant pause(true) from p1 or p2 is a 0-write, 0-broadcast no-op (and preserves pausedBySlot=1)
      core.handlePeerMessage(p1, encodeClientPauseFrame(0, true));
      core.handlePeerMessage(p2, encodeClientPauseFrame(0, true));
      expect(p2.sentBinary).toHaveLength(0);
      expect(sqlWriteCount).toBe(0);

      // Rapid pause toggle flood is rate-limited
      p2.sentBinary.length = 0;
      for (let i = 0; i < 40; i += 1) {
        core.handlePeerMessage(p1, encodeClientPauseFrame(0, i % 2 === 0));
      }
      expect(p2.sentBinary.length).toBeLessThanOrEqual(16);

      // 3. rewindVote idempotency + rate limit
      nowMs += 6_000;
      core.handlePeerMessage(p1, encodeClientRewindVoteFrame(0, 10, true, 'manual'));
      p2.sentBinary.length = 0;
      sqlWriteCount = 0;
      // Duplicate identical rewindVote from proposer p1 produces 0 writes and 0 broadcasts
      core.handlePeerMessage(p1, encodeClientRewindVoteFrame(0, 10, true, 'manual'));
      expect(p2.sentBinary).toHaveLength(0);
      expect(sqlWriteCount).toBe(0);

      // Proposer spamming changing targetTick values is capped by per-peer rate limit
      p2.sentBinary.length = 0;
      for (let i = 0; i < 40; i += 1) {
        core.handlePeerMessage(
          p1,
          encodeClientRewindVoteFrame(0, (i % 15) + 1, true, 'manual'),
        );
      }
      expect(p2.sentBinary.length).toBeLessThanOrEqual(16);

      // 4. dismissSafeSpot idempotency (unknown/already-deleted ID emits 0 broadcasts) + rate limit
      core.handlePeerClose(p3, 1000, 'disconnect');
      const spots = (await core.getRoomInspection()).safeSpots;
      expect(spots).toHaveLength(1);
      const spotId = spots[0]!.id;

      p1.sentBinary.length = 0;
      p2.sentBinary.length = 0;
      // Unknown ID -> 0 broadcasts
      core.handlePeerMessage(
        p1,
        TEST_PROTOCOL.encodeClientDismissSafeSpotFrame(0, 999_999),
      );
      expect(p2.sentBinary).toHaveLength(0);

      // Valid ID -> 1 broadcast; second dismiss of same ID -> 0 broadcasts
      core.handlePeerMessage(
        p1,
        TEST_PROTOCOL.encodeClientDismissSafeSpotFrame(0, spotId),
      );
      expect(p2.sentBinary).toHaveLength(1);
      core.handlePeerMessage(
        p1,
        TEST_PROTOCOL.encodeClientDismissSafeSpotFrame(0, spotId),
      );
      expect(p2.sentBinary).toHaveLength(1);

      // Random-ID dismiss flood is bounded by per-peer rate limit (<= 32 SQLite deletes per 5s window)
      sqlWriteCount = 0;
      for (let i = 0; i < 80; i += 1) {
        core.handlePeerMessage(
          p1,
          TEST_PROTOCOL.encodeClientDismissSafeSpotFrame(0, 10_000 + i),
        );
      }
      expect(sqlWriteCount).toBeLessThanOrEqual(32);
    } finally {
      core.dispose();
      sqlH.close();
    }
  });

  it('unifies branch resets across rewind and room reset via resetBranchSubsystems (clearing pending chunked uploads and quota state)', async () => {
    const h = createRoomHarness();
    try {
      const j1 = await h.core.createOrJoinRoom('branch-reset-room', {
        playerCount: 1,
        seed: 1234,
      });
      const p1 = await h.connect(j1.sessionToken);
      await h.core.stepAuthoritativeTicks(10);

      const makeValidBlob = (tick: number, byteLength = 2500): Uint8Array => {
        const w = new BinaryWriter(byteLength);
        w.writeU32LE(1234);
        w.writeU32LE(tick);
        w.writeByte(20);
        w.writeByte(1);
        for (let i = 10; i < byteLength; i += 1) {
          w.writeByte((i * 31) & 0xff);
        }
        return w.toUint8Array();
      };

      // Exhaust all 4 snapshot upload burst tokens on branch 0 (3 single uploads + chunk #0 of a 3-chunk upload)
      for (const tick of [2, 4, 6]) {
        h.core.handlePeerMessage(
          p1,
          encodeClientSnapshotUploadFrame({
            branchId: 0,
            tick,
            rootHash: 0x1111,
            stateBlob: makeValidBlob(tick, 64),
          }),
        );
      }
      const chunksBranch0 = TEST_PROTOCOL.encodeClientSnapshotUploadChunkFrames(
        {
          branchId: 0,
          tick: 8,
          rootHash: 0x2222,
          stateBlob: makeValidBlob(8, 2500),
        },
        { chunkBytes: 1024, compression: 'none' },
      );
      expect(chunksBranch0).toHaveLength(3);
      h.core.handlePeerMessage(p1, chunksBranch0[0]!);

      // Rewind to tick 4 -> advances to branch 1 and calls resetBranchSubsystems()
      h.core.handlePeerMessage(p1, encodeClientRewindVoteFrame(0, 4, false, 'manual'));
      expect((await h.core.getRoomInspection()).branchId).toBe(1);

      // Trying to send chunk #1 forged onto branch 1 must reject because pendingChunkUpload was cleared!
      p1.sentBinary.length = 0;
      const forgedChunk1 = chunksBranch0[1]!.slice();
      new DataView(forgedChunk1.buffer).setUint32(2, 1, true);
      new DataView(forgedChunk1.buffer).setUint32(6, 4, true);
      h.core.handlePeerMessage(p1, forgedChunk1);
      const errAfterRewind = p1.sentBinary
        .map((f) => TEST_PROTOCOL.decodeServerWsFrame(f.bytes))
        .filter((f) => f.type === 'error');
      expect(errAfterRewind).toEqual([
        {
          type: 'error',
          errorCode: WS_ERR_INVALID_SNAPSHOT,
          message: 'Unexpected snapshot upload chunk #1 for tick 4',
        },
      ]);

      // And snapshot upload quota was reset on branch 1 (all 4 burst uploads accepted immediately with 0 time elapsed)
      await h.core.stepAuthoritativeTicks(4);
      for (const tick of [5, 6, 7, 8]) {
        p1.sentBinary.length = 0;
        h.core.handlePeerMessage(
          p1,
          encodeClientSnapshotUploadFrame({
            branchId: 1,
            tick,
            rootHash: 0x3333 + tick,
            stateBlob: makeValidBlob(tick, 64),
          }),
        );
        expect(p1.sentBinary).toEqual([]);
      }
      expect((await h.core.getRoomInspection()).snapshotTicks).toEqual([
        2, 4, 5, 6, 7, 8,
      ]);

      // Resetting room match advances to branch 2 and resets branch subsystems again
      h.core.resetRoomMatchSync({
        actorSlot: 1,
        seed: 1234,
        config: { tickHz: 20, playerCount: 1 },
        paused: false,
      });
      await h.core.stepAuthoritativeTicks(2);
      p1.sentBinary.length = 0;
      h.core.handlePeerMessage(
        p1,
        encodeClientSnapshotUploadFrame({
          branchId: 2,
          tick: 2,
          rootHash: 0x9999,
          stateBlob: makeValidBlob(2, 64),
        }),
      );
      expect(p1.sentBinary).toEqual([]);
      expect((await h.core.getRoomInspection()).snapshotTicks).toEqual([2]);
    } finally {
      h.dispose();
    }
  });
});
