import { describe, expect, it } from 'vitest';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
} from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  CATCHUP_BUNDLE_VERSION,
  DEFAULT_DIGEST_SLOT_LABELS,
  DEFAULT_WS_KEEPALIVE_PING,
  DEFAULT_WS_KEEPALIVE_PONG,
  DEFAULT_WS_SUBPROTOCOL,
  LOCKSTEP_CATCHUP_MAGIC,
  LOCKSTEP_MATCH_ACTIVE,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
  createLockstepProtocolCodec,
  extractWsSessionToken,
  isValidRoomId,
  parseBaseJoinRoomRequest,
  parseRoomBugBundle,
  resolveLockstepTickIntervals,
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
});
