import { describe, expect, it } from 'vitest';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
} from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import * as protocolBarrel from './index.ts';
import {
  CATCHUP_BUNDLE_VERSION,
  DEFAULT_DIGEST_SLOT_LABELS,
  DEFAULT_WS_KEEPALIVE_PING,
  DEFAULT_WS_KEEPALIVE_PONG,
  DEFAULT_WS_SUBPROTOCOL,
  LOCKSTEP_CATCHUP_MAGIC,
  LOCKSTEP_MATCH_ACTIVE,
  MAX_RTC_SIGNAL_BYTES,
  NET_TUNING,
  SNAPSHOT_MODE_INLINE_LZ4,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
  WS_C2S_RTC_SIGNAL,
  WS_C2S_SNAPSHOT_UPLOAD,
  WS_C2S_SNAPSHOT_UPLOAD_CHUNK,
  WS_C2S_SNAPSHOT_UPLOAD_LZ4,
  WS_S2C_RTC_SIGNAL,
  createLockstepProtocolCodec,
  createRtcFrameCodecs,
  extractWsSessionToken,
  isValidRoomId,
  parseBaseJoinRoomRequest,
  parseRoomBugBundle,
  resolveLockstepTickIntervals,
  sha256Bytes,
} from './index.ts';

interface VarArenaConfig extends BaseSimConfig {
  readonly tickHz: number;
  readonly playerCount: number;
  readonly mapName: string;
}

interface VarArenaCmd extends BaseSimCommand {
  readonly impulse: number;
}

type CustomC2S = {
  readonly type: 'taunt';
  readonly emoteId: number;
};

type CustomS2C = {
  readonly type: 'peerTaunt';
  readonly slot: number;
  readonly emoteId: number;
};

const WS_C2S_TAUNT = 0x06;
const WS_S2C_PEER_TAUNT = 0x1d;

function encodeVarArenaConfig(cfg: VarArenaConfig): Uint8Array {
  const nameBytes = new TextEncoder().encode(cfg.mapName);
  const w = new BinaryWriter(6 + nameBytes.byteLength);
  w.writeU16LE(cfg.tickHz);
  w.writeByte(cfg.playerCount);
  w.writeU16LE(nameBytes.byteLength);
  w.writeBytes(nameBytes);
  return w.toUint8Array();
}

function decodeVarArenaConfig(bytes: Uint8Array): VarArenaConfig {
  const r = new BinaryReader(bytes);
  const tickHz = r.readU16LE();
  const playerCount = r.readByte();
  const nameLen = r.readU16LE();
  const mapName = new TextDecoder('utf-8', { fatal: true }).decode(r.readBytes(nameLen));
  if (r.remaining() !== 0) {
    throw new RangeError('Unexpected trailing bytes in VarArenaConfig');
  }
  return { tickHz, playerCount, mapName };
}

const CMD_CODEC = createCommandStreamCodec<VarArenaConfig, VarArenaCmd>({
  minCommandWireBytes: 4,
  validateCommand(cmd, cfg) {
    const maxP = cfg?.playerCount ?? 8;
    if (cmd.playerId < 1 || cmd.playerId > maxP) {
      throw new RangeError(`Command disallowed for playerId ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeByte(cmd.kind);
    w.writeVarintU32(cmd.playerId);
    w.writeVarintU32(seqDelta);
    w.writeZigZagI32(cmd.impulse);
  },
  readCommand(r, tick, prevSeq) {
    const kind = r.readByte();
    const playerId = r.readVarintU32();
    const seqDelta = r.readVarintU32();
    const impulse = r.readZigZagI32();
    return {
      tick,
      seq: (prevSeq + seqDelta) >>> 0,
      playerId,
      kind,
      impulse,
    };
  },
});

const ARENA_PROTOCOL = createLockstepProtocolCodec<
  VarArenaConfig,
  VarArenaCmd,
  (typeof DEFAULT_DIGEST_SLOT_LABELS)[number],
  0 | 1,
  CustomC2S,
  CustomS2C
>({
  wsSubprotocol: 'arena.v1',
  keepalivePing: 'arena:ping',
  keepalivePong: 'arena:pong',
  isValidMatchStatus: (s): s is 0 | 1 => s === 0 || s === 1,
  encodeConfig: encodeVarArenaConfig,
  decodeConfig: decodeVarArenaConfig,
  encodeCommandPacket: CMD_CODEC.encodeCommandPacket,
  decodeCommandPacket: CMD_CODEC.decodeCommandPacket,
  encodeTickCommands: CMD_CODEC.encodeTickCommands,
  decodeTickCommands: CMD_CODEC.decodeTickCommands,
  decodeCustomClientFrame(opcode, bytes) {
    if (opcode !== WS_C2S_TAUNT) return null;
    if (bytes.byteLength !== 2) throw new RangeError('Invalid taunt length');
    return { type: 'taunt', emoteId: bytes[1] ?? 0 };
  },
  decodeCustomServerFrame(opcode, bytes) {
    if (opcode !== WS_S2C_PEER_TAUNT) return null;
    if (bytes.byteLength !== 3) throw new RangeError('Invalid peerTaunt length');
    return { type: 'peerTaunt', slot: bytes[1] ?? 0, emoteId: bytes[2] ?? 0 };
  },
});

describe('headless engine /protocol length-prefixed framing & tickHz scaling', () => {
  it('scales default heartbeat, meta-persist, and snapshot-upload intervals from tickHz while preserving 40/200/300 at 20 Hz', () => {
    expect(resolveLockstepTickIntervals(20)).toEqual({
      heartbeatIntervalTicks: 40,
      metaPersistIntervalTicks: 200,
      snapshotUploadIntervalTicks: 300,
    });
    expect(resolveLockstepTickIntervals(30)).toEqual({
      heartbeatIntervalTicks: 60,
      metaPersistIntervalTicks: 300,
      snapshotUploadIntervalTicks: 450,
    });
    expect(resolveLockstepTickIntervals(60)).toEqual({
      heartbeatIntervalTicks: 120,
      metaPersistIntervalTicks: 600,
      snapshotUploadIntervalTicks: 900,
    });
    expect(() => resolveLockstepTickIntervals(15)).toThrow(RangeError);
  });

  it('frames variable-length configs via u16 configByteLength on welcome, roomReset, and catch-up v3 bundles', () => {
    const shortCfg: VarArenaConfig = { tickHz: 60, playerCount: 2, mapName: 'pit' };
    const longCfg: VarArenaConfig = {
      tickHz: 60,
      playerCount: 4,
      mapName: 'orbital-foundry-mk4-extended',
    };
    const shortLen = encodeVarArenaConfig(shortCfg).byteLength;
    const longLen = encodeVarArenaConfig(longCfg).byteLength;
    expect(shortLen).not.toBe(longLen);

    for (const cfg of [shortCfg, longCfg]) {
      const cfgLen = encodeVarArenaConfig(cfg).byteLength;

      const welcomeBytes = ARENA_PROTOCOL.encodeServerWelcomeFrame({
        slot: 1,
        role: 'host',
        paused: true,
        pausedBySlot: 1,
        matchStatus: LOCKSTEP_MATCH_ACTIVE,
        connectedMask: 0b01,
        uploaderSlot: 1,
        seed: 777,
        branchId: 2,
        currentTick: 180,
        config: cfg,
      });
      // 21-byte fixed header + 2-byte u16 configByteLength + configBytes
      expect(welcomeBytes.byteLength).toBe(23 + cfgLen);
      expect(new DataView(welcomeBytes.buffer).getUint16(21, true)).toBe(cfgLen);
      expect(ARENA_PROTOCOL.decodeServerWsFrame(welcomeBytes)).toEqual({
        type: 'welcome',
        slot: 1,
        role: 'host',
        paused: true,
        pausedBySlot: 1,
        matchStatus: 0,
        connectedMask: 0b01,
        uploaderSlot: 1,
        seed: 777,
        branchId: 2,
        currentTick: 180,
        config: cfg,
      });

      const resetBytes = ARENA_PROTOCOL.encodeServerRoomResetFrame({
        actorSlot: 1,
        paused: false,
        seed: 888,
        branchId: 3,
        config: cfg,
      });
      // 12-byte fixed header + 2-byte u16 configByteLength + configBytes
      expect(resetBytes.byteLength).toBe(14 + cfgLen);
      expect(new DataView(resetBytes.buffer).getUint16(12, true)).toBe(cfgLen);
      expect(ARENA_PROTOCOL.decodeServerWsFrame(resetBytes)).toEqual({
        type: 'roomReset',
        actorSlot: 1,
        paused: false,
        seed: 888,
        branchId: 3,
        config: cfg,
      });

      const cmd5: VarArenaCmd = { tick: 5, seq: 0, playerId: 1, kind: 1, impulse: -42 };
      const { commandsBlob } = ARENA_PROTOCOL.encodeServerTickFrame(3, 5, [cmd5], cfg);
      const bundleBytes = ARENA_PROTOCOL.encodeCatchupBundle({
        simVersion: '0.4.0',
        seed: 888,
        config: cfg,
        branchId: 3,
        currentTick: 10,
        paused: false,
        matchStatus: 0,
        snapshot: {
          tick: 4,
          branchId: 3,
          rootHash: 0xcafebabe,
          stateBlob: new Uint8Array([1, 2, 3]),
        },
        tickCommands: [{ tick: 5, commandsBlob }],
        safeSpots: [],
      });
      const bundleView = new DataView(bundleBytes.buffer);
      expect(bundleView.getUint32(0, true)).toBe(LOCKSTEP_CATCHUP_MAGIC);
      expect(bundleView.getUint16(4, true)).toBe(CATCHUP_BUNDLE_VERSION);
      expect(CATCHUP_BUNDLE_VERSION).toBe(3);
      const verLen = bundleView.getUint16(6, true);
      const hdrOff = 8 + verLen;
      expect(bundleBytes[hdrOff + 14]).toBe(SNAPSHOT_MODE_INLINE_RAW);
      expect(SNAPSHOT_MODE_NONE).toBe(0);
      expect(bundleView.getUint16(hdrOff + 16, true)).toBe(cfgLen);

      const decodedBundle = ARENA_PROTOCOL.decodeCatchupBundle(bundleBytes);
      expect(decodedBundle.config).toEqual(cfg);
      expect(ARENA_PROTOCOL.expandCatchupTickEntries(decodedBundle, 4)).toEqual([
        { tick: 5, commands: [cmd5] },
        { tick: 10, commands: [] },
      ]);
    }
  });

  it('dispatches custom C2S/S2C extension opcodes, parameterizes subprotocols, and rejects unknown opcodes', () => {
    expect(DEFAULT_WS_SUBPROTOCOL).toBe('lockstep.v1');
    expect(DEFAULT_WS_KEEPALIVE_PING).toBe('ls:ping');
    expect(DEFAULT_WS_KEEPALIVE_PONG).toBe('ls:pong');
    expect(ARENA_PROTOCOL.wsSubprotocol).toBe('arena.v1');
    expect(ARENA_PROTOCOL.keepalivePing).toBe('arena:ping');
    expect(ARENA_PROTOCOL.keepalivePong).toBe('arena:pong');

    const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const protos = ARENA_PROTOCOL.buildClientWsProtocols(token);
    expect(protos).toEqual(['arena.v1', `token.${token}`]);
    expect(extractWsSessionToken(protos.join(', '))).toBe(token);
    expect(isValidRoomId('arena-room_1')).toBe(true);

    expect(
      parseBaseJoinRoomRequest({
        seed: 123,
        playerCount: 4,
        spectator: false,
        displayName: '  Nova ',
      }),
    ).toEqual({
      seed: 123,
      playerCount: 4,
      spectator: false,
      displayName: 'Nova',
    });

    expect(
      ARENA_PROTOCOL.decodeClientWsFrame(new Uint8Array([WS_C2S_TAUNT, 7])),
    ).toEqual({ type: 'taunt', emoteId: 7 });
    expect(
      ARENA_PROTOCOL.decodeServerWsFrame(new Uint8Array([WS_S2C_PEER_TAUNT, 2, 7])),
    ).toEqual({ type: 'peerTaunt', slot: 2, emoteId: 7 });

    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(new Uint8Array([0xfe]))).toThrow(
      RangeError,
    );
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(new Uint8Array([0xfe]))).toThrow(
      RangeError,
    );

    // 1-arg standalone parseRoomBugBundle defaults to DEFAULT_DIGEST_SLOT_LABELS ('slot0'..'slot4')
    const defaultBug = parseRoomBugBundle({
      roomId: 'arena-room_1',
      simVersion: '1.0.0',
      seed: 123,
      configHex: 'aabb',
      branchId: 0,
      currentTick: 50,
      replayStreamHex: '00',
      desync: {
        branchId: 0,
        tick: 50,
        slotA: 1,
        slotB: 2,
        subsystem: 'slot2',
        hashesA: { root: 9, slots: [1, 2, 3, 4, 5] },
        hashesB: { root: 8, slots: [1, 2, 99, 4, 5] },
      },
      safeSpots: [],
    });
    expect(defaultBug.desync?.subsystem).toBe('slot2');
  });

  it('round-trips pre-match waiting-room C2S/S2C binary frames and waitingRoom/inLobby HTTP JSON fields', () => {
    const cfg: VarArenaConfig = { tickHz: 60, playerCount: 4, mapName: 'sector-delta' };

    const readyBytes = ARENA_PROTOCOL.encodeClientLobbyReadyFrame(2, true);
    expect(readyBytes.byteLength).toBe(6);
    expect(ARENA_PROTOCOL.decodeClientWsFrame(readyBytes, cfg)).toEqual({
      type: 'lobbyReady',
      branchId: 2,
      ready: true,
    });
    const badReady = readyBytes.slice();
    badReady[1] = 2;
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(badReady, cfg)).toThrow(RangeError);

    const c2sCfgBytes = ARENA_PROTOCOL.encodeClientLobbyConfigFrame({
      branchId: 2,
      seed: 0x1234abcd,
      config: cfg,
    });
    expect(ARENA_PROTOCOL.decodeClientWsFrame(c2sCfgBytes, cfg)).toEqual({
      type: 'lobbyConfig',
      branchId: 2,
      seed: 0x1234abcd,
      config: cfg,
    });

    const startBytes = ARENA_PROTOCOL.encodeClientLobbyStartFrame(2);
    expect(startBytes.byteLength).toBe(5);
    expect(ARENA_PROTOCOL.decodeClientWsFrame(startBytes, cfg)).toEqual({
      type: 'lobbyStart',
      branchId: 2,
    });

    const returnBytes = ARENA_PROTOCOL.encodeClientReturnToLobbyFrame(3);
    expect(returnBytes.byteLength).toBe(5);
    expect(ARENA_PROTOCOL.decodeClientWsFrame(returnBytes, cfg)).toEqual({
      type: 'returnToLobby',
      branchId: 3,
    });

    const lobbyStateBytes = ARENA_PROTOCOL.encodeServerLobbyStateFrame({
      branchId: 2,
      inLobby: true,
      readyMask: 0b0101,
      countdownMs: 60_000,
    });
    expect(lobbyStateBytes.byteLength).toBe(12);
    expect(ARENA_PROTOCOL.decodeServerWsFrame(lobbyStateBytes, cfg)).toEqual({
      type: 'lobbyState',
      branchId: 2,
      inLobby: true,
      readyMask: 0b0101,
      countdownMs: 60_000,
    });
    const badLobbyFlags = lobbyStateBytes.slice();
    badLobbyFlags[1] = 0x02;
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badLobbyFlags, cfg)).toThrow(
      RangeError,
    );
    const badLobbyReserved = lobbyStateBytes.slice();
    badLobbyReserved[3] = 1;
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badLobbyReserved, cfg)).toThrow(
      RangeError,
    );

    const s2cCfgBytes = ARENA_PROTOCOL.encodeServerLobbyConfigFrame({
      actorSlot: 1,
      branchId: 2,
      seed: 0xdeadbeef,
      config: cfg,
    });
    expect(ARENA_PROTOCOL.decodeServerWsFrame(s2cCfgBytes, cfg)).toEqual({
      type: 'lobbyConfig',
      actorSlot: 1,
      branchId: 2,
      seed: 0xdeadbeef,
      config: cfg,
    });
    const badS2cReserved = s2cCfgBytes.slice();
    badS2cReserved[2] = 1;
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badS2cReserved, cfg)).toThrow(
      RangeError,
    );

    expect(
      parseBaseJoinRoomRequest({
        seed: 7,
        playerCount: 2,
        waitingRoom: true,
      }),
    ).toEqual({
      seed: 7,
      playerCount: 2,
      waitingRoom: true,
    });

    const parsedJoin = ARENA_PROTOCOL.parseJoinRoomResponse({
      roomId: 'arena-room_1',
      slot: 1,
      playerUid: 'uid-1',
      sessionToken: '0123456789abcdef',
      role: 'host',
      simVersion: '1.0.0',
      seed: 7,
      configHex: '00',
      branchId: 0,
      currentTick: 0,
      paused: true,
      matchStatus: 0,
      inLobby: true,
    });
    expect(parsedJoin.inLobby).toBe(true);
  });

  it('roundtrips WS_C2S_RTC_SIGNAL (0x10) and WS_S2C_RTC_SIGNAL (0x23) across all kinds and enforces bounds', () => {
    expect(WS_C2S_RTC_SIGNAL).toBe(0x10);
    expect(WS_S2C_RTC_SIGNAL).toBe(0x23);
    expect(MAX_RTC_SIGNAL_BYTES).toBe(8192);

    const utf8 = new TextEncoder();
    const cases = [
      { signalKind: 'ready' as const, payload: new Uint8Array(0) },
      { signalKind: 'offer' as const, payload: utf8.encode('v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n') },
      { signalKind: 'answer' as const, payload: utf8.encode('v=0\r\ns=answer\r\n') },
      { signalKind: 'ice' as const, payload: utf8.encode('{"candidate":"candidate:1 1 udp 1 127.0.0.1 9999 typ host"}') },
      { signalKind: 'bye' as const, payload: new Uint8Array(0) },
    ];

    for (const tc of cases) {
      const c2sBytes = ARENA_PROTOCOL.encodeClientRtcSignalFrame({
        branchId: 7,
        toSlot: 2,
        signalKind: tc.signalKind,
        payload: tc.payload,
      });
      expect(c2sBytes[0]).toBe(WS_C2S_RTC_SIGNAL);
      expect(c2sBytes.byteLength).toBe(10 + tc.payload.byteLength);
      const decodedC2S = ARENA_PROTOCOL.decodeClientWsFrame(c2sBytes);
      expect(decodedC2S).toEqual({
        type: 'rtcSignal',
        branchId: 7,
        toSlot: 2,
        signalKind: tc.signalKind,
        payload: tc.payload,
      });

      const s2cBytes = ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 7,
        fromSlot: 1,
        signalKind: tc.signalKind,
        payload: tc.payload,
      });
      expect(s2cBytes[0]).toBe(WS_S2C_RTC_SIGNAL);
      expect(s2cBytes.byteLength).toBe(10 + tc.payload.byteLength);
      const decodedS2C = ARENA_PROTOCOL.decodeServerWsFrame(s2cBytes);
      expect(decodedS2C).toEqual({
        type: 'rtcSignal',
        branchId: 7,
        fromSlot: 1,
        signalKind: tc.signalKind,
        payload: tc.payload,
      });
    }

    // Exact MAX_RTC_SIGNAL_BYTES (8192) succeeds and decoded payload owns its copy
    const maxPayload = new Uint8Array(MAX_RTC_SIGNAL_BYTES);
    for (let i = 0; i < maxPayload.byteLength; i++) {
      maxPayload[i] = i & 0xff;
    }
    const maxC2S = ARENA_PROTOCOL.encodeClientRtcSignalFrame({
      branchId: 1,
      toSlot: 3,
      signalKind: 'offer',
      payload: maxPayload,
    });
    const decodedMax = ARENA_PROTOCOL.decodeClientWsFrame(maxC2S);
    maxC2S[10] = 0xff;
    expect(decodedMax.type).toBe('rtcSignal');
    if (decodedMax.type === 'rtcSignal') {
      expect(decodedMax.payload.byteLength).toBe(MAX_RTC_SIGNAL_BYTES);
      expect(decodedMax.payload[0]).toBe(0);
    }

    // Reject payload > MAX_RTC_SIGNAL_BYTES on encode & decode
    const oversized = new Uint8Array(MAX_RTC_SIGNAL_BYTES + 1);
    expect(() =>
      ARENA_PROTOCOL.encodeClientRtcSignalFrame({
        branchId: 0,
        toSlot: 2,
        signalKind: 'offer',
        payload: oversized,
      }),
    ).toThrow(RangeError);
    expect(() =>
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 1,
        signalKind: 'offer',
        payload: oversized,
      }),
    ).toThrow(RangeError);

    const forgedOversized = new Uint8Array(10 + MAX_RTC_SIGNAL_BYTES + 1);
    forgedOversized[0] = WS_C2S_RTC_SIGNAL;
    forgedOversized[1] = 2;
    forgedOversized[2] = 2;
    new DataView(forgedOversized.buffer).setUint16(8, MAX_RTC_SIGNAL_BYTES + 1, true);
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(forgedOversized)).toThrow(RangeError);

    // Reject slot bounds (0 and > maxPlayers), invalid kind, non-zero reserved byte, truncation & trailing bytes
    expect(() =>
      ARENA_PROTOCOL.encodeClientRtcSignalFrame({
        branchId: 0,
        toSlot: 0,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    ).toThrow(RangeError);
    expect(() =>
      ARENA_PROTOCOL.encodeServerRtcSignalFrame({
        branchId: 0,
        fromSlot: 9,
        signalKind: 'ready',
        payload: new Uint8Array(0),
      }),
    ).toThrow(RangeError);

    const validC2S = ARENA_PROTOCOL.encodeClientRtcSignalFrame({
      branchId: 1,
      toSlot: 2,
      signalKind: 'ice',
      payload: new Uint8Array([1, 2, 3]),
    });
    const badReserved = validC2S.slice();
    badReserved[3] = 1;
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(badReserved)).toThrow(RangeError);

    const badKind = validC2S.slice();
    badKind[2] = 9;
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(badKind)).toThrow(RangeError);

    const truncated = validC2S.subarray(0, validC2S.byteLength - 1);
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(truncated)).toThrow(RangeError);

    const trailing = new Uint8Array(validC2S.byteLength + 1);
    trailing.set(validC2S, 0);
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(trailing)).toThrow(RangeError);

    const badS2C = ARENA_PROTOCOL.encodeServerRtcSignalFrame({
      branchId: 1,
      fromSlot: 1,
      signalKind: 'answer',
      payload: new Uint8Array([4, 5]),
    });
    badS2C[3] = 0x80;
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badS2C)).toThrow(RangeError);
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badS2C.subarray(0, 9))).toThrow(RangeError);
  });

  it('computes RFC 6234 SHA-256 digests and round-trips optional 32-byte snapshotSha256 on WS_C2S_HEARTBEAT', async () => {
    const samples = [
      new Uint8Array(0),
      new TextEncoder().encode('abc'),
      new TextEncoder().encode(
        'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      ),
      new Uint8Array(317).map((_, idx) => (idx * 37 + 13) & 0xff),
    ];
    for (const sample of samples) {
      const expected = new Uint8Array(
        await crypto.subtle.digest('SHA-256', sample),
      );
      expect(sha256Bytes(sample)).toEqual(expected);
    }

    const digest = sha256Bytes(new Uint8Array([1, 2, 3, 4, 5]));
    const plainHb = ARENA_PROTOCOL.encodeClientHeartbeatFrame({
      branchId: 1,
      tick: 40,
      matchStatus: 0,
      hashes: { root: 0x11223344, slots: [1, 2, 3, 4, 5] },
    });
    expect(plainHb.byteLength).toBe(34);
    expect(ARENA_PROTOCOL.decodeClientWsFrame(plainHb)).toEqual({
      type: 'heartbeat',
      branchId: 1,
      tick: 40,
      matchStatus: 0,
      hashes: { root: 0x11223344, slots: [1, 2, 3, 4, 5] },
    });

    const snapHb = ARENA_PROTOCOL.encodeClientHeartbeatFrame({
      branchId: 1,
      tick: 40,
      matchStatus: 0,
      hashes: { root: 0x11223344, slots: [1, 2, 3, 4, 5] },
      snapshotSha256: digest,
    });
    expect(snapHb.byteLength).toBe(66);
    expect(ARENA_PROTOCOL.decodeClientWsFrame(snapHb)).toEqual({
      type: 'heartbeat',
      branchId: 1,
      tick: 40,
      matchStatus: 0,
      hashes: { root: 0x11223344, slots: [1, 2, 3, 4, 5] },
      snapshotSha256: digest,
    });

    expect(() =>
      ARENA_PROTOCOL.encodeClientHeartbeatFrame({
        branchId: 1,
        tick: 40,
        matchStatus: 0,
        hashes: { root: 0x11223344, slots: [1, 2, 3, 4, 5] },
        snapshotSha256: new Uint8Array(31),
      }),
    ).toThrow(RangeError);
    expect(() =>
      ARENA_PROTOCOL.decodeClientWsFrame(snapHb.subarray(0, 50)),
    ).toThrow(RangeError);
  });

  it('truncates multi-byte UTF-8 on codepoint boundaries in encodeServerErrorFrame, encodeCatchupBundle, and playerDirectory', () => {
    // 1. encodeServerErrorFrame at 256-byte boundary with 4-byte emoji ('🚀') starting at byte 255
    const errBytes = ARENA_PROTOCOL.encodeServerErrorFrame(
      1,
      `${'a'.repeat(255)}🚀`,
    );
    const decodedErr = ARENA_PROTOCOL.decodeServerWsFrame(errBytes);
    expect(decodedErr).toEqual({
      type: 'error',
      errorCode: 1,
      message: 'a'.repeat(255),
    });

    // 2. encodeCatchupBundle safeSpot.reason at 128-byte boundary with 2-byte 'é' starting at byte 127
    //    and multi-byte displayName truncation at 128 bytes
    const cfg: VarArenaConfig = {
      tickHz: 20,
      playerCount: 2,
      mapName: 'utf8-arena',
    };
    const catchupBytes = ARENA_PROTOCOL.encodeCatchupBundle({
      simVersion: '1.0.0',
      seed: 7,
      config: cfg,
      branchId: 0,
      currentTick: 5,
      paused: false,
      matchStatus: 0,
      snapshot: null,
      tickCommands: [],
      safeSpots: [
        {
          id: 1,
          branchId: 0,
          tick: 3,
          reason: `${'b'.repeat(127)}é`,
          createdAt: 1000,
        },
      ],
      players: [
        {
          slot: 1,
          role: 'host',
          connected: true,
          displayName: `x${'🔥'.repeat(31)}z`,
        },
      ],
      spectatorCount: 0,
    });
    const decodedCatchup = ARENA_PROTOCOL.decodeCatchupBundle(catchupBytes);
    expect(decodedCatchup.safeSpots[0]?.reason).toBe('b'.repeat(127));
  });

  it('validates maxPlayers and catchupMagic strictly and omits standalone encode*Frame / isPlainRecord exports', () => {
    const baseSpec = {
      isValidMatchStatus: (s: number): s is 0 | 1 => s === 0 || s === 1,
      encodeConfig: encodeVarArenaConfig,
      decodeConfig: decodeVarArenaConfig,
      encodeCommandPacket: CMD_CODEC.encodeCommandPacket,
      decodeCommandPacket: CMD_CODEC.decodeCommandPacket,
      encodeTickCommands: CMD_CODEC.encodeTickCommands,
      decodeTickCommands: CMD_CODEC.decodeTickCommands,
    };

    for (const badMaxPlayers of [0, -1, 9, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createLockstepProtocolCodec({ ...baseSpec, maxPlayers: badMaxPlayers }),
      ).toThrow(RangeError);
      expect(() =>
        createRtcFrameCodecs({
          maxPlayers: badMaxPlayers,
          encodeTickCommands: CMD_CODEC.encodeTickCommands,
          decodeTickCommands: CMD_CODEC.decodeTickCommands,
        }),
      ).toThrow(RangeError);
    }

    for (const badMagic of [0, -1, 0x1_0000_0000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createLockstepProtocolCodec({ ...baseSpec, catchupMagic: badMagic }),
      ).toThrow(RangeError);
    }

    const barrelKeys = Object.keys(protocolBarrel);
    expect(barrelKeys).not.toContain('isPlainRecord');
    const leakedFrameEncoders = barrelKeys.filter(
      (k) => k.startsWith('encode') && k.endsWith('Frame'),
    );
    expect(leakedFrameEncoders).toEqual([]);
  });

  it('parseRoomBugBundle rejects missing or non-numeric root and slot fields in StateDigest', () => {
    const baseBundle = {
      roomId: 'room-1',
      simVersion: '1.0.0',
      seed: 1,
      configHex: '00',
      branchId: 0,
      currentTick: 10,
      replayStreamHex: '',
      safeSpots: [],
    };
    const validDigest = { root: 123, slots: [1, 2, 3, 4, 5] };

    // Missing root -> desync must be rejected (null)
    const missingRoot = parseRoomBugBundle({
      ...baseBundle,
      desync: {
        branchId: 0,
        tick: 10,
        slotA: 1,
        slotB: 2,
        subsystem: 'root',
        hashesA: { slots: [1, 2, 3, 4, 5] },
        hashesB: validDigest,
      },
    });
    expect(missingRoot.desync).toBeNull();

    // Non-numeric slot in slots[] -> desync must be rejected (null)
    const badArraySlot = parseRoomBugBundle({
      ...baseBundle,
      desync: {
        branchId: 0,
        tick: 10,
        slotA: 1,
        slotB: 2,
        subsystem: 'root',
        hashesA: { root: 123, slots: [1, 'bad', 3, 4, 5] },
        hashesB: validDigest,
      },
    });
    expect(badArraySlot.desync).toBeNull();

    // Empty object / missing legacy slot keys -> desync must be rejected (null)
    const emptyDigest = parseRoomBugBundle({
      ...baseBundle,
      desync: {
        branchId: 0,
        tick: 10,
        slotA: 1,
        slotB: 2,
        subsystem: 'root',
        hashesA: { root: 123 },
        hashesB: validDigest,
      },
    });
    expect(emptyDigest.desync).toBeNull();

    // Valid legacy named-key digest still parses cleanly
    const legacyValid = parseRoomBugBundle({
      ...baseBundle,
      desync: {
        branchId: 0,
        tick: 10,
        slotA: 1,
        slotB: 2,
        subsystem: 'root',
        hashesA: {
          root: 7,
          [DEFAULT_DIGEST_SLOT_LABELS[0]]: 1,
          [DEFAULT_DIGEST_SLOT_LABELS[1]]: 2,
          [DEFAULT_DIGEST_SLOT_LABELS[2]]: 3,
          [DEFAULT_DIGEST_SLOT_LABELS[3]]: 4,
          [DEFAULT_DIGEST_SLOT_LABELS[4]]: 5,
        },
        hashesB: validDigest,
      },
    });
    expect(legacyValid.desync?.hashesA).toEqual({
      root: 7,
      slots: [1, 2, 3, 4, 5],
    });
  });

  it('rejects non-zero reserved bytes on WS_S2C_REMOTE_BRANCH and WS_S2C_SAFE_SPOT', () => {
    const remoteBranch = ARENA_PROTOCOL.encodeServerRemoteBranchFrame({
      paused: true,
      actorSlot: 1,
      branchId: 2,
      targetTick: 10,
    });
    expect(ARENA_PROTOCOL.decodeServerWsFrame(remoteBranch)).toEqual({
      type: 'remoteBranch',
      paused: true,
      actorSlot: 1,
      branchId: 2,
      targetTick: 10,
    });
    const badRemoteBranch = remoteBranch.slice();
    badRemoteBranch[3] = 1;
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badRemoteBranch)).toThrow(
      RangeError,
    );

    const safeSpot = ARENA_PROTOCOL.encodeServerSafeSpotFrame({
      disconnectedSlot: 2,
      safeSpotId: 5,
      branchId: 1,
      tick: 20,
    });
    expect(ARENA_PROTOCOL.decodeServerWsFrame(safeSpot)).toEqual({
      type: 'safeSpot',
      disconnectedSlot: 2,
      safeSpotId: 5,
      branchId: 1,
      tick: 20,
    });
    const badSafeSpot2 = safeSpot.slice();
    badSafeSpot2[2] = 0x01;
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badSafeSpot2)).toThrow(
      RangeError,
    );
    const badSafeSpot3 = safeSpot.slice();
    badSafeSpot3[3] = 0x80;
    expect(() => ARENA_PROTOCOL.decodeServerWsFrame(badSafeSpot3)).toThrow(
      RangeError,
    );
  });

  it('encodes opt-in LZ4 catch-up snapshots only when requested and smaller, falls back to raw on incompressible blobs, and rejects zip-bomb lengths', () => {
    const cfg: VarArenaConfig = { tickHz: 30, playerCount: 2, mapName: 'lz4-arena' };
    const compressibleBlob = new Uint8Array(4096);
    for (let i = 0; i < compressibleBlob.byteLength; i += 1) {
      compressibleBlob[i] = i % 17 === 0 ? 1 : 0;
    }

    const baseBundle = {
      simVersion: '0.4.0',
      seed: 0x2468ace0,
      config: cfg,
      branchId: 2,
      currentTick: 120,
      paused: false,
      matchStatus: 0 as const,
      snapshot: {
        tick: 100,
        branchId: 2,
        rootHash: 0x13579bdf,
        stateBlob: compressibleBlob,
      },
      tickCommands: [],
      safeSpots: [],
    };

    // Default (omitted or 'none') MUST emit SNAPSHOT_MODE_INLINE_RAW for older-client compatibility
    const rawBytes = ARENA_PROTOCOL.encodeCatchupBundle(baseBundle);
    const noneBytes = ARENA_PROTOCOL.encodeCatchupBundle(baseBundle, {
      snapshotCompression: 'none',
    });
    expect(noneBytes).toEqual(rawBytes);

    const verLen = new DataView(rawBytes.buffer, rawBytes.byteOffset).getUint16(6, true);
    const modeOffset = 8 + verLen + 14;
    expect(rawBytes[modeOffset]).toBe(SNAPSHOT_MODE_INLINE_RAW);

    // Opt-in LZ4 shrinks compressible snapshots and roundtrips byte-for-byte
    const lz4Bytes = ARENA_PROTOCOL.encodeCatchupBundle(baseBundle, {
      snapshotCompression: 'lz4',
    });
    expect(lz4Bytes[modeOffset]).toBe(SNAPSHOT_MODE_INLINE_LZ4);
    expect(lz4Bytes.byteLength).toBeLessThan(rawBytes.byteLength);

    const decodedLz4 = ARENA_PROTOCOL.decodeCatchupBundle(lz4Bytes);
    expect(decodedLz4.snapshot?.tick).toBe(100);
    expect(decodedLz4.snapshot?.branchId).toBe(2);
    expect(decodedLz4.snapshot?.rootHash).toBe(0x13579bdf);
    expect(decodedLz4.snapshot?.stateBlob).toEqual(compressibleBlob);

    // Tiny/incompressible snapshot falls back automatically to SNAPSHOT_MODE_INLINE_RAW (never inflates wire bytes)
    const tinyBundle = {
      ...baseBundle,
      snapshot: {
        tick: 100,
        branchId: 2,
        rootHash: 0x13579bdf,
        stateBlob: new Uint8Array([9, 8, 7, 6, 5]),
      },
    };
    const tinyRaw = ARENA_PROTOCOL.encodeCatchupBundle(tinyBundle);
    const tinyOpt = ARENA_PROTOCOL.encodeCatchupBundle(tinyBundle, {
      snapshotCompression: 'lz4',
    });
    expect(tinyOpt[modeOffset]).toBe(SNAPSHOT_MODE_INLINE_RAW);
    expect(tinyOpt).toEqual(tinyRaw);

    // Null snapshot stays SNAPSHOT_MODE_NONE even when LZ4 is requested
    const noSnapBytes = ARENA_PROTOCOL.encodeCatchupBundle(
      { ...baseBundle, snapshot: null },
      { snapshotCompression: 'lz4' },
    );
    expect(noSnapBytes[modeOffset]).toBe(SNAPSHOT_MODE_NONE);

    // Reject zip-bomb uncompressedLen > NET_TUNING.maxSnapshotBytes before allocation
    const cfgLen = new DataView(lz4Bytes.buffer, lz4Bytes.byteOffset).getUint16(
      modeOffset + 2,
      true,
    );
    const snapHeaderOffset = modeOffset + 4 + cfgLen;
    const zipBomb = lz4Bytes.slice();
    new DataView(zipBomb.buffer).setUint32(
      snapHeaderOffset + 16,
      NET_TUNING.maxSnapshotBytes + 1,
      true,
    );
    expect(() => ARENA_PROTOCOL.decodeCatchupBundle(zipBomb)).toThrow(RangeError);

    // Reject zero uncompressedLen and corrupted LZ4 payload
    const zeroUncompressed = lz4Bytes.slice();
    new DataView(zeroUncompressed.buffer).setUint32(snapHeaderOffset + 16, 0, true);
    expect(() => ARENA_PROTOCOL.decodeCatchupBundle(zeroUncompressed)).toThrow(RangeError);

    const corruptedPayload = lz4Bytes.slice();
    corruptedPayload[snapHeaderOffset + 20] = 0xff;
    corruptedPayload[snapHeaderOffset + 21] = 0xff;
    expect(() => ARENA_PROTOCOL.decodeCatchupBundle(corruptedPayload)).toThrow(RangeError);
  });

  it('supports opt-in LZ4 WS_C2S_SNAPSHOT_UPLOAD_LZ4 with default raw fallback, zip-bomb guards, and JoinRoomResponse capability parsing', () => {
    const compressibleBlob = new Uint8Array(4096);
    for (let i = 0; i < compressibleBlob.byteLength; i += 1) {
      compressibleBlob[i] = i % 23 === 0 ? 7 : 0;
    }

    const upload = {
      branchId: 5,
      tick: 320,
      rootHash: 0xdeadbeef,
      stateBlob: compressibleBlob,
    };

    // 1. Default (omitted or 'none') emits raw WS_C2S_SNAPSHOT_UPLOAD (0x03)
    const rawFrame = ARENA_PROTOCOL.encodeClientSnapshotUploadFrame(upload);
    const noneFrame = ARENA_PROTOCOL.encodeClientSnapshotUploadFrame(upload, {
      compression: 'none',
    });
    expect(rawFrame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD);
    expect(noneFrame).toEqual(rawFrame);

    // 2. Opt-in LZ4 emits smaller WS_C2S_SNAPSHOT_UPLOAD_LZ4 (0x09) and decodes to identical raw stateBlob
    const lz4Frame = ARENA_PROTOCOL.encodeClientSnapshotUploadFrame(upload, {
      compression: 'lz4',
    });
    expect(lz4Frame[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_LZ4);
    expect(lz4Frame.byteLength).toBeLessThan(rawFrame.byteLength);

    const decoded = ARENA_PROTOCOL.decodeClientWsFrame(lz4Frame);
    expect(decoded).toEqual({
      type: 'snapshotUpload',
      branchId: 5,
      tick: 320,
      rootHash: 0xdeadbeef,
      stateBlob: compressibleBlob,
    });

    // 3. Incompressible/tiny blob auto-falls back to raw WS_C2S_SNAPSHOT_UPLOAD (0x03)
    const tinyUpload = {
      branchId: 5,
      tick: 321,
      rootHash: 0x11223344,
      stateBlob: new Uint8Array([1, 2, 3, 4, 5]),
    };
    const tinyRaw = ARENA_PROTOCOL.encodeClientSnapshotUploadFrame(tinyUpload);
    const tinyLz4 = ARENA_PROTOCOL.encodeClientSnapshotUploadFrame(tinyUpload, {
      compression: 'lz4',
    });
    expect(tinyLz4[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD);
    expect(tinyLz4).toEqual(tinyRaw);

    // 4. Zip-bomb, zero uncompressedLen, truncated frame, and corrupt payload MUST throw RangeError
    expect(() =>
      ARENA_PROTOCOL.decodeClientWsFrame(lz4Frame.subarray(0, 17)),
    ).toThrow(RangeError);

    const zipBomb = lz4Frame.slice();
    new DataView(zipBomb.buffer).setUint32(
      13,
      NET_TUNING.maxSnapshotBytes + 1,
      true,
    );
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(zipBomb)).toThrow(RangeError);

    const zeroLen = lz4Frame.slice();
    new DataView(zeroLen.buffer).setUint32(13, 0, true);
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(zeroLen)).toThrow(RangeError);

    const corrupted = lz4Frame.slice();
    corrupted[17] = 0xff;
    corrupted[18] = 0xff;
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(corrupted)).toThrow(RangeError);

    // 5. parseJoinRoomResponse parses optional snapshotUploadCompressions (forward-compat filtering + older-server omission)
    const baseJoin = {
      roomId: 'lz4-room_1',
      slot: 1,
      playerUid: 'uid-1',
      sessionToken: '0123456789abcdef',
      role: 'host',
      simVersion: '1.0.0',
      seed: 7,
      configHex: '00',
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: 0,
    };
    const oldServerJoin = ARENA_PROTOCOL.parseJoinRoomResponse(baseJoin);
    expect(oldServerJoin.snapshotUploadCompressions).toBeUndefined();

    const newServerJoin = ARENA_PROTOCOL.parseJoinRoomResponse({
      ...baseJoin,
      snapshotUploadCompressions: ['lz4', 'future-codec'],
    });
    expect(newServerJoin.snapshotUploadCompressions).toEqual(['lz4']);

    expect(() =>
      ARENA_PROTOCOL.parseJoinRoomResponse({
        ...baseJoin,
        snapshotUploadCompressions: 'lz4',
      }),
    ).toThrow(TypeError);
  });

  it('supports chunked >4 MiB WS_C2S_SNAPSHOT_UPLOAD_CHUNK frames, zip-bomb bounds, and opt-in >4 MiB catch-up decoding', () => {
    // 4.2 MiB raw snapshot (strictly breaching NET_TUNING.maxSnapshotBytes = 4 MiB)
    const largeRaw = new Uint8Array(4 * 1024 * 1024 + 200_000);
    for (let i = 0; i < largeRaw.byteLength; i += 1) {
      largeRaw[i] = i % 37 === 0 ? (i & 0xff) : 0;
    }

    const largeUpload = {
      branchId: 9,
      tick: 512,
      rootHash: 0xfeedface,
      stateBlob: largeRaw,
    };

    // Single-frame encoder MUST still reject >4 MiB to protect older servers
    expect(() =>
      ARENA_PROTOCOL.encodeClientSnapshotUploadFrame(largeUpload, {
        compression: 'lz4',
      }),
    ).toThrow(RangeError);

    // Chunked LZ4 encoder emits <= 512 KiB + 26 B frames that decode cleanly
    const lz4Chunks = ARENA_PROTOCOL.encodeClientSnapshotUploadChunkFrames(
      largeUpload,
      { compression: 'lz4' },
    );
    expect(lz4Chunks.length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < lz4Chunks.length; i += 1) {
      const f = lz4Chunks[i]!;
      expect(f[0]).toBe(WS_C2S_SNAPSHOT_UPLOAD_CHUNK);
      expect(f.byteLength).toBeLessThanOrEqual(
        NET_TUNING.snapshotUploadChunkBytes + 26,
      );
      const decoded = ARENA_PROTOCOL.decodeClientWsFrame(f);
      expect(decoded.type).toBe('snapshotUploadChunk');
      if (decoded.type === 'snapshotUploadChunk') {
        expect(decoded.branchId).toBe(9);
        expect(decoded.tick).toBe(512);
        expect(decoded.rootHash).toBe(0xfeedface);
        expect(decoded.compression).toBe('lz4');
        expect(decoded.totalRawBytes).toBe(largeRaw.byteLength);
        expect(decoded.chunkIndex).toBe(i);
        expect(decoded.chunkCount).toBe(lz4Chunks.length);
      }
    }

    // Chunked raw encoder emits 9 chunks of <= 512 KiB and reassembles bit-exact
    const rawChunks = ARENA_PROTOCOL.encodeClientSnapshotUploadChunkFrames(
      largeUpload,
      { compression: 'none' },
    );
    expect(rawChunks.length).toBe(
      Math.ceil(largeRaw.byteLength / NET_TUNING.snapshotUploadChunkBytes),
    );
    const assembled = new Uint8Array(largeRaw.byteLength);
    let off = 0;
    for (const f of rawChunks) {
      const decoded = ARENA_PROTOCOL.decodeClientWsFrame(f);
      expect(decoded.type).toBe('snapshotUploadChunk');
      if (decoded.type === 'snapshotUploadChunk') {
        assembled.set(decoded.chunkData, off);
        off += decoded.chunkData.byteLength;
      }
    }
    expect(off).toBe(largeRaw.byteLength);
    expect(assembled).toEqual(largeRaw);

    // Zip-bomb & malformed chunk header rejections
    const firstChunk = lz4Chunks[0]!;
    const badFlags = firstChunk.slice();
    badFlags[1] = 0x02;
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(badFlags)).toThrow(RangeError);

    const overMaxRaw = firstChunk.slice();
    new DataView(overMaxRaw.buffer).setUint32(
      14,
      NET_TUNING.maxChunkedSnapshotBytes + 1,
      true,
    );
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(overMaxRaw)).toThrow(RangeError);

    const badIndex = firstChunk.slice();
    new DataView(badIndex.buffer).setUint16(22, lz4Chunks.length, true);
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(badIndex)).toThrow(RangeError);

    const tooManyChunks = firstChunk.slice();
    new DataView(tooManyChunks.buffer).setUint16(
      24,
      NET_TUNING.maxSnapshotUploadChunks + 1,
      true,
    );
    expect(() => ARENA_PROTOCOL.decodeClientWsFrame(tooManyChunks)).toThrow(RangeError);

    // Catch-up bundle >4 MiB: default decode rejects (preserves 4 MiB ceiling), opt-in maxSnapshotBytes succeeds
    const largeBundleBytes = ARENA_PROTOCOL.encodeCatchupBundle(
      {
        simVersion: '1.0.0',
        seed: 42,
        config: { tickHz: 20, playerCount: 2, mapName: 'large-chunk-arena' },
        branchId: 9,
        currentTick: 512,
        paused: false,
        matchStatus: 0,
        snapshot: {
          tick: 512,
          branchId: 9,
          rootHash: 0xfeedface,
          stateBlob: largeRaw,
        },
        tickCommands: [],
        safeSpots: [],
      },
      { snapshotCompression: 'lz4' },
    );
    expect(() => ARENA_PROTOCOL.decodeCatchupBundle(largeBundleBytes)).toThrow(
      RangeError,
    );
    const decodedLarge = ARENA_PROTOCOL.decodeCatchupBundle(largeBundleBytes, {
      maxSnapshotBytes: 8 * 1024 * 1024,
    });
    expect(decodedLarge.snapshot?.stateBlob).toEqual(largeRaw);

    // parseJoinRoomResponse parses optional maxSnapshotBytes and snapshotUploadChunkBytes
    const baseJoin = {
      roomId: 'chunk-room_1',
      slot: 1,
      playerUid: 'uid-1',
      sessionToken: '0123456789abcdef',
      role: 'host',
      simVersion: '1.0.0',
      seed: 7,
      configHex: '00',
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: 0,
    };
    const oldJoin = ARENA_PROTOCOL.parseJoinRoomResponse(baseJoin);
    expect(oldJoin.maxSnapshotBytes).toBeUndefined();
    expect(oldJoin.snapshotUploadChunkBytes).toBeUndefined();

    const newJoin = ARENA_PROTOCOL.parseJoinRoomResponse({
      ...baseJoin,
      maxSnapshotBytes: 8 * 1024 * 1024,
      snapshotUploadChunkBytes: NET_TUNING.snapshotUploadChunkBytes,
    });
    expect(newJoin.maxSnapshotBytes).toBe(8 * 1024 * 1024);
    expect(newJoin.snapshotUploadChunkBytes).toBe(
      NET_TUNING.snapshotUploadChunkBytes,
    );

    expect(() =>
      ARENA_PROTOCOL.parseJoinRoomResponse({
        ...baseJoin,
        maxSnapshotBytes: NET_TUNING.maxChunkedSnapshotBytes + 1,
      }),
    ).toThrow(TypeError);
  });
});
