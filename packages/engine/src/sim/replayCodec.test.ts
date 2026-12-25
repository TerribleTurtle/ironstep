import { describe, expect, it } from 'vitest';
import type { BaseSimCommand, BaseSimConfig, StateDigest } from './types.ts';
import {
  BinaryReader,
  BinaryWriter,
  DEFAULT_REPLAY_FORMAT_VERSION,
  DEFAULT_REPLAY_MAGIC,
  MAX_COMMANDS_PER_TICK,
  createCommandStreamCodec,
  createReplayCodec,
  decodeVarintU32,
  encodeVarintU32,
  isValidSemver,
  sortCommandsIfNeeded,
  stepReplayTicks,
  zigzagDecodeI32,
  zigzagEncodeI32,
} from './replayCodec.ts';

interface ArenaTestConfig extends BaseSimConfig {
  readonly tickHz: number;
  readonly arenaRadius: number;
  readonly modeTag: string;
}

interface ArenaTestCommand extends BaseSimCommand {
  readonly dx: number;
  readonly dy: number;
}

function encodeArenaConfig(cfg: ArenaTestConfig): Uint8Array {
  const tagBytes = new TextEncoder().encode(cfg.modeTag);
  const writer = new BinaryWriter(8 + tagBytes.byteLength);
  writer.writeU16LE(cfg.tickHz);
  writer.writeI32LE(cfg.arenaRadius);
  writer.writeU16LE(tagBytes.byteLength);
  writer.writeBytes(tagBytes);
  return writer.toUint8Array();
}

function decodeArenaConfig(bytes: Uint8Array, byteOffset = 0): ArenaTestConfig {
  const reader = new BinaryReader(bytes.subarray(byteOffset));
  const tickHz = reader.readU16LE();
  const arenaRadius = reader.readI32LE();
  const tagLen = reader.readU16LE();
  const modeTag = new TextDecoder('utf-8', { fatal: true }).decode(
    reader.readBytes(tagLen),
  );
  if (reader.remaining() !== 0) {
    throw new RangeError('Unexpected trailing bytes in ArenaTestConfig');
  }
  return { tickHz, arenaRadius, modeTag };
}

function arenaConfigsEqual(a: ArenaTestConfig, b: ArenaTestConfig): boolean {
  return (
    a.tickHz === b.tickHz &&
    a.arenaRadius === b.arenaRadius &&
    a.modeTag === b.modeTag
  );
}

const ARENA_CMD_STREAM_CODEC = createCommandStreamCodec<
  ArenaTestConfig,
  ArenaTestCommand
>({
  minCommandWireBytes: 5,
  validateCommand(cmd) {
    if (!Number.isInteger(cmd.playerId) || cmd.playerId < 1 || cmd.playerId > 8) {
      throw new RangeError(`Invalid playerId: ${cmd.playerId}`);
    }
    if (cmd.kind !== 1 && cmd.kind !== 2) {
      throw new RangeError(`Invalid command kind: ${cmd.kind}`);
    }
  },
  writeCommand(writer, cmd, seqDelta) {
    writer.writeByte(cmd.kind);
    writer.writeVarintU32(cmd.playerId);
    writer.writeVarintU32(seqDelta);
    writer.writeZigZagI32(cmd.dx);
    writer.writeZigZagI32(cmd.dy);
  },
  readCommand(reader, tick, prevSeq) {
    const kind = reader.readByte();
    const playerId = reader.readVarintU32();
    const seqDelta = reader.readVarintU32();
    const dx = reader.readZigZagI32();
    const dy = reader.readZigZagI32();
    return {
      tick,
      seq: (prevSeq + seqDelta) >>> 0,
      playerId,
      kind,
      dx,
      dy,
    };
  },
});

const ARENA_REPLAY_CODEC = createReplayCodec<ArenaTestConfig, ArenaTestCommand>({
  defaultSimVersion: '0.4.0',
  encodeConfig: encodeArenaConfig,
  decodeConfig: decodeArenaConfig,
  configsEqual: arenaConfigsEqual,
  encodeCommandStream: ARENA_CMD_STREAM_CODEC.encodeReplayCommandStream,
  decodeCommandStream: ARENA_CMD_STREAM_CODEC.decodeReplayCommandStream,
});

describe('pure engine ReplayCodec & CommandStreamCodec (/sim)', () => {
  it('round-trips variable-length u16-prefixed configs, command streams, and headless step execution', () => {
    const cfgShort: ArenaTestConfig = {
      tickHz: 60,
      arenaRadius: 512,
      modeTag: 'duel',
    };
    const cfgLong: ArenaTestConfig = {
      tickHz: 60,
      arenaRadius: 2048,
      modeTag: 'elimination-championship-bo5',
    };
    expect(encodeArenaConfig(cfgShort).byteLength).not.toBe(
      encodeArenaConfig(cfgLong).byteLength,
    );

    const unsortedCmds: readonly ArenaTestCommand[] = [
      { tick: 12, seq: 1, playerId: 2, kind: 1, dx: -15, dy: 40 },
      { tick: 3, seq: 0, playerId: 2, kind: 1, dx: 10, dy: -5 },
      { tick: 3, seq: 0, playerId: 1, kind: 2, dx: 4, dy: 8 },
    ];

    for (const cfg of [cfgShort, cfgLong]) {
      const encoded = ARENA_REPLAY_CODEC.encode({
        seed: 0x12345678,
        config: cfg,
        branchId: 2,
        finalTick: 20,
        claimedRootHash: 0xdeadbeef,
        commands: unsortedCmds,
      });

      const header = ARENA_REPLAY_CODEC.inspectHeader(encoded);
      expect(header.magic).toBe(DEFAULT_REPLAY_MAGIC);
      expect(header.formatVersion).toBe(DEFAULT_REPLAY_FORMAT_VERSION);
      expect(header.simVersion).toBe('0.4.0');
      expect(header.seed).toBe(0x12345678);
      expect(header.config).toEqual(cfg);
      expect(header.branchId).toBe(2);
      expect(header.finalTick).toBe(20);
      expect(header.claimedRootHash).toBe(0xdeadbeef);

      const decoded = ARENA_REPLAY_CODEC.decode(encoded, cfg);
      expect(decoded.commands).toEqual(sortCommandsIfNeeded(unsortedCmds));

      // Config mismatch throws cleanly
      const otherCfg = cfg === cfgShort ? cfgLong : cfgShort;
      expect(() => ARENA_REPLAY_CODEC.decode(encoded, otherCfg)).toThrow(RangeError);

      // Step headless simulation across 1..finalTick deterministically
      let accX = 0;
      let accY = 0;
      let steppedTicks = 0;
      let appliedBranchId = 0;
      const miniSim = {
        init(seed: number, initCfg: ArenaTestConfig): void {
          accX = seed & 0xff;
          accY = initCfg.arenaRadius;
          steppedTicks = 0;
          appliedBranchId = 0;
        },
        setBranchId(branchId: number): void {
          appliedBranchId = branchId >>> 0;
        },
        step(_tick: number, commands: readonly ArenaTestCommand[]): void {
          steppedTicks++;
          for (const c of commands) {
            accX += c.dx * c.playerId;
            accY += c.dy * c.kind;
          }
        },
        hash(): StateDigest {
          return {
            root: (((accX & 0xffff) ^ ((accY & 0xffff) << 16)) ^ appliedBranchId) >>> 0,
            slots: [accX >>> 0, accY >>> 0, steppedTicks >>> 0, appliedBranchId, 0],
          };
        },
      };

      stepReplayTicks(miniSim, decoded);
      expect(appliedBranchId).toBe(2);
      expect(steppedTicks).toBe(20);
      expect(accX).toBe((0x78 + 4 * 1 + 10 * 2 + -15 * 2) | 0);
      expect(accY).toBe((cfg.arenaRadius + 8 * 2 + -5 * 1 + 40 * 1) | 0);
    }
  });

  it('validates SemVer strings, varints, ZigZag i32, packet bounds, and malformed length prefixes', () => {
    expect(isValidSemver('0.4.0')).toBe(true);
    expect(isValidSemver('1.2.3-rc.1+build.9')).toBe(true);
    expect(isValidSemver('../0.4.0')).toBe(false);
    expect(isValidSemver('')).toBe(false);

    expect(zigzagDecodeI32(zigzagEncodeI32(-0x80000000))).toBe(-0x80000000);
    expect(zigzagDecodeI32(zigzagEncodeI32(0x7fffffff))).toBe(0x7fffffff);
    expect(decodeVarintU32(encodeVarintU32(0xffffffff)).value).toBe(0xffffffff);
    expect(MAX_COMMANDS_PER_TICK).toBe(4096);

    const cfg: ArenaTestConfig = { tickHz: 30, arenaRadius: 128, modeTag: 'ctf' };
    const pktBytes = ARENA_CMD_STREAM_CODEC.encodeCommandPacket(
      {
        branchId: 4,
        tick: 9,
        commands: [{ tick: 0, seq: 0, playerId: 1, kind: 1, dx: -3, dy: 7 }],
      },
      cfg,
    );
    expect(ARENA_CMD_STREAM_CODEC.decodeCommandPacket(pktBytes, cfg)).toEqual({
      branchId: 4,
      tick: 9,
      commands: [{ tick: 9, seq: 0, playerId: 1, kind: 1, dx: -3, dy: 7 }],
    });

    // Corrupt u16 configByteLength in length-prefixed replay header fails closed
    const validReplay = ARENA_REPLAY_CODEC.encode({
      seed: 99,
      config: cfg,
      finalTick: 10,
      claimedRootHash: 111,
      commands: [],
    });
    const corruptedLen = validReplay.slice();
    const versionLen = new DataView(corruptedLen.buffer).getUint16(6, true);
    const configLenOffset = 8 + versionLen + 4; // after prefix(8) + version + seed(4)
    new DataView(corruptedLen.buffer).setUint16(configLenOffset, 0, true);
    expect(() => ARENA_REPLAY_CODEC.inspectHeader(corruptedLen)).toThrow(RangeError);

    new DataView(corruptedLen.buffer).setUint16(configLenOffset, 9999, true);
    expect(() => ARENA_REPLAY_CODEC.inspectHeader(corruptedLen)).toThrow(RangeError);
  });

  it('roundtrips BinaryWriter/BinaryReader little-endian scalars via byte shifts and exposes zero-copy subarray()', () => {
    const u16Values = [0, 1, 0x00ff, 0xff00, 0x1234, 0xffff];
    const u32Values = [0, 1, 0x7fffffff, 0x80000000, 0xdeadbeef, 0xffffffff];
    const i32Values = [0, 1, -1, -128, -32768, 0x7fffffff, -0x80000000];

    // Small initial capacity forces multiple buffer growths
    const writer = new BinaryWriter(16);
    for (const v of u16Values) writer.writeU16LE(v);
    for (const v of u32Values) writer.writeU32LE(v);
    for (const v of i32Values) writer.writeI32LE(v);

    const liveView = writer.subarray();
    const detachedCopy = writer.toUint8Array();
    expect(liveView).toEqual(detachedCopy);
    expect(liveView.byteLength).toBe(writer.byteLength);

    // Compare byte-for-byte against a DataView reference
    const refView = new DataView(
      detachedCopy.buffer,
      detachedCopy.byteOffset,
      detachedCopy.byteLength,
    );
    let offset = 0;
    for (const v of u16Values) {
      expect(refView.getUint16(offset, true)).toBe(v);
      offset += 2;
    }
    for (const v of u32Values) {
      expect(refView.getUint32(offset, true)).toBe(v);
      offset += 4;
    }
    for (const v of i32Values) {
      expect(refView.getInt32(offset, true)).toBe(v);
      offset += 4;
    }

    // Read back from a slice with non-zero byteOffset via BinaryReader
    const padded = new Uint8Array(detachedCopy.byteLength + 5);
    padded.set(detachedCopy, 3);
    const reader = new BinaryReader(padded.subarray(3, 3 + detachedCopy.byteLength));
    for (const v of u16Values) expect(reader.readU16LE()).toBe(v);
    for (const v of u32Values) expect(reader.readU32LE()).toBe(v);
    for (const v of i32Values) expect(reader.readI32LE()).toBe(v);
    expect(reader.remaining()).toBe(0);

    // Mutating detachedCopy must not affect liveView; writing after copy extends live buffer
    detachedCopy[0] = (detachedCopy[0] ?? 0) ^ 0xff;
    expect(liveView[0]).not.toBe(detachedCopy[0]);

    // Truncated stream checks
    expect(() => new BinaryReader(new Uint8Array(1)).readU16LE()).toThrow(RangeError);
    expect(() => new BinaryReader(new Uint8Array(3)).readU32LE()).toThrow(RangeError);
    expect(() => new BinaryReader(new Uint8Array(3)).readI32LE()).toThrow(RangeError);
  });
});
