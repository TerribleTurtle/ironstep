import { describe, expect, it } from 'vitest';
import { Prng } from './prng.ts';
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

  it('round-trips seeded BinaryWriter/BinaryReader sequences, varint/ZigZag boundaries, and rejects every truncated prefix', () => {
    const rng = new Prng(0x4249_4e01);

    // Exhaustive varint & ZigZag boundary roundtrips
    const boundaryU32 = [
      0, 1, 0x7f, 0x80, 0x3fff, 0x4000, 0x1fffff, 0x200000, 0x0fffffff, 0x10000000,
      0x7fffffff, 0x80000000, 0xffffffff,
    ];
    for (const v of boundaryU32) {
      const enc = encodeVarintU32(v);
      expect(enc.byteLength).toBeGreaterThanOrEqual(1);
      expect(enc.byteLength).toBeLessThanOrEqual(5);
      expect(decodeVarintU32(enc)).toEqual({ value: v, nextOffset: enc.byteLength });
      // Every proper prefix of a multi-byte varint throws truncated varint
      for (let len = 1; len < enc.byteLength; len++) {
        expect(() => decodeVarintU32(enc.subarray(0, len))).toThrow(/truncated varint/);
      }
    }

    // 5th-byte u32 overflow (> 0x0f) & 6-byte continuation rejection
    for (const fifthByte of [0x10, 0x1f, 0x7f, 0x80, 0xff]) {
      const overflow = new Uint8Array([0x80, 0x80, 0x80, 0x80, fifthByte, 0x00]);
      expect(() => decodeVarintU32(overflow)).toThrow(/5-byte u32 overflow/);
    }
    expect(() => decodeVarintU32(new Uint8Array(0), 0)).toThrow(/out-of-bounds offset/);
    expect(() => decodeVarintU32(new Uint8Array([0]), -1)).toThrow(/out-of-bounds offset/);
    expect(() => decodeVarintU32(new Uint8Array([0]), 1)).toThrow(/out-of-bounds offset/);

    // Seeded BinaryWriter / BinaryReader roundtrip + every-prefix truncation
    for (let trial = 0; trial < 15; trial++) {
      type Op =
        | { readonly kind: 'u8'; readonly val: number }
        | { readonly kind: 'u16'; readonly val: number }
        | { readonly kind: 'u32'; readonly val: number }
        | { readonly kind: 'i32'; readonly val: number }
        | { readonly kind: 'varint'; readonly val: number }
        | { readonly kind: 'zigzag'; readonly val: number }
        | { readonly kind: 'bytes'; readonly val: Uint8Array };

      const ops: Op[] = [];
      const w = new BinaryWriter(16);
      const count = rng.nextRange(4, 16);
      for (let i = 0; i < count; i++) {
        const pick = rng.nextInt(7);
        if (pick === 0) {
          const val = rng.nextInt(256);
          ops.push({ kind: 'u8', val });
          w.writeByte(val);
        } else if (pick === 1) {
          const val = rng.nextInt(0x10000);
          ops.push({ kind: 'u16', val });
          w.writeU16LE(val);
        } else if (pick === 2) {
          const val = rng.nextU32();
          ops.push({ kind: 'u32', val });
          w.writeU32LE(val);
        } else if (pick === 3) {
          const val = rng.nextU32() | 0;
          ops.push({ kind: 'i32', val });
          w.writeI32LE(val);
        } else if (pick === 4) {
          const val = rng.nextU32();
          ops.push({ kind: 'varint', val });
          w.writeVarintU32(val);
        } else if (pick === 5) {
          const val = rng.nextU32() | 0;
          ops.push({ kind: 'zigzag', val });
          w.writeZigZagI32(val);
        } else {
          const len = rng.nextRange(0, 12);
          const buf = new Uint8Array(len);
          for (let b = 0; b < len; b++) buf[b] = rng.nextInt(256);
          ops.push({ kind: 'bytes', val: buf });
          w.writeBytes(buf);
        }
      }

      const encoded = w.toUint8Array();
      const replayOps = (bytes: Uint8Array): void => {
        const r = new BinaryReader(bytes);
        for (const op of ops) {
          switch (op.kind) {
            case 'u8':
              expect(r.readByte()).toBe(op.val);
              break;
            case 'u16':
              expect(r.readU16LE()).toBe(op.val);
              break;
            case 'u32':
              expect(r.readU32LE()).toBe(op.val);
              break;
            case 'i32':
              expect(r.readI32LE()).toBe(op.val);
              break;
            case 'varint':
              expect(r.readVarintU32()).toBe(op.val);
              break;
            case 'zigzag':
              expect(r.readZigZagI32()).toBe(op.val);
              break;
            case 'bytes':
              expect(r.readBytes(op.val.byteLength)).toEqual(op.val);
              break;
          }
        }
        expect(r.remaining()).toBe(0);
      };

      replayOps(encoded);

      if (trial < 4) {
        for (let len = 0; len < encoded.byteLength; len++) {
          expect(() => replayOps(encoded.subarray(0, len))).toThrow(RangeError);
        }
      }
    }
  });

  it('fuzzes CommandStreamCodec & ReplayCodec (variable + fixed config) across seeded roundtrips, prefix truncations, bit-flips, and malformed caps', () => {
    const rng = new Prng(0x5250_4c59);
    const FIXED_CFG_CODEC = createReplayCodec<
      { readonly tickHz: number; readonly arenaRadius: number },
      ArenaTestCommand
    >({
      magic: 0x5453_5452,
      formatVersion: 2,
      defaultSimVersion: '1.2.3-rc.1',
      fixedConfigByteLength: 6,
      maxFinalTick: 1000,
      maxReplayBytes: 4096,
      label: 'FixedTest',
      encodeConfig(cfg) {
        const w = new BinaryWriter(6);
        w.writeU16LE(cfg.tickHz);
        w.writeI32LE(cfg.arenaRadius);
        return w.toUint8Array();
      },
      decodeConfig(bytes, byteOffset = 0) {
        const r = new BinaryReader(bytes, byteOffset);
        return { tickHz: r.readU16LE(), arenaRadius: r.readI32LE() };
      },
      configsEqual: (a, b) =>
        a.tickHz === b.tickHz && a.arenaRadius === b.arenaRadius,
      encodeCommandStream: ARENA_CMD_STREAM_CODEC.encodeReplayCommandStream,
      decodeCommandStream: ARENA_CMD_STREAM_CODEC.decodeReplayCommandStream,
    });

    const isCodecRangeError = (err: unknown): boolean =>
      err instanceof RangeError && !/Offset is outside the bounds/i.test(err.message);

    // 1. Seeded roundtrip for variable-length & fixed-length ReplayCodec + CommandStreamCodec
    for (let trial = 0; trial < 20; trial++) {
      const finalTick = rng.nextRange(1, 500);
      const cmdCount = trial === 0 ? 0 : rng.nextRange(1, 25);
      const cmds: ArenaTestCommand[] = [];
      for (let i = 0; i < cmdCount; i++) {
        cmds.push({
          tick: rng.nextRange(1, finalTick),
          seq: rng.nextRange(0, 1000),
          playerId: rng.nextRange(1, 8),
          kind: rng.nextRange(1, 2),
          dx: rng.nextRange(-5000, 5000),
          dy: rng.nextRange(-5000, 5000),
        });
      }
      const sorted = sortCommandsIfNeeded(cmds);
      const cfg: ArenaTestConfig = {
        tickHz: 60,
        arenaRadius: rng.nextRange(64, 4096),
        modeTag: `mode-${trial}-${rng.nextInt(1000)}`,
      };

      // Replay command stream roundtrip & canonical idempotence
      const streamBytes = ARENA_CMD_STREAM_CODEC.encodeReplayCommandStream(cmds, cfg);
      expect(ARENA_CMD_STREAM_CODEC.decodeReplayCommandStream(streamBytes, cfg)).toEqual(
        sorted,
      );

      // Variable-length config ReplayCodec roundtrip
      const replayBytes = ARENA_REPLAY_CODEC.encode({
        seed: rng.nextU32(),
        config: cfg,
        branchId: rng.nextU32(),
        finalTick,
        claimedRootHash: rng.nextU32(),
        commands: cmds,
      });
      const decoded = ARENA_REPLAY_CODEC.decode(replayBytes, cfg);
      expect(decoded.commands).toEqual(sorted);
      expect(decoded.config).toEqual(cfg);
      expect(decoded.finalTick).toBe(finalTick);

      // Fixed-length config ReplayCodec roundtrip
      const fixedCfg = { tickHz: 30, arenaRadius: rng.nextRange(128, 2048) };
      const fixedBytes = FIXED_CFG_CODEC.encode({
        seed: rng.nextU32(),
        config: fixedCfg,
        branchId: rng.nextU32(),
        finalTick,
        claimedRootHash: rng.nextU32(),
        commands: cmds,
      });
      const decodedFixed = FIXED_CFG_CODEC.decode(fixedBytes, fixedCfg);
      expect(decodedFixed.commands).toEqual(sorted);
      expect(decodedFixed.config).toEqual(fixedCfg);

      // Prefix truncation sweep on representative trials
      if (trial > 0 && trial <= 3) {
        for (let len = 0; len < streamBytes.byteLength; len++) {
          let thrown: unknown = null;
          try {
            ARENA_CMD_STREAM_CODEC.decodeReplayCommandStream(
              streamBytes.subarray(0, len),
              cfg,
            );
          } catch (err: unknown) {
            thrown = err;
          }
          expect(
            isCodecRangeError(thrown),
            `stream#${trial} prefix len=${len} threw: ${String(thrown)}`,
          ).toBe(true);
        }

        for (let len = 0; len < replayBytes.byteLength; len++) {
          let thrown: unknown = null;
          try {
            ARENA_REPLAY_CODEC.decode(replayBytes.subarray(0, len));
          } catch (err: unknown) {
            thrown = err;
          }
          expect(
            isCodecRangeError(thrown),
            `varReplay#${trial} prefix len=${len} threw: ${String(thrown)}`,
          ).toBe(true);
        }

        for (let len = 0; len < fixedBytes.byteLength; len++) {
          let thrown: unknown = null;
          try {
            FIXED_CFG_CODEC.decode(fixedBytes.subarray(0, len));
          } catch (err: unknown) {
            thrown = err;
          }
          expect(
            isCodecRangeError(thrown),
            `fixedReplay#${trial} prefix len=${len} threw: ${String(thrown)}`,
          ).toBe(true);
        }
      }
    }

    // 2. Single-bit flip fuzzing across ReplayCodec magic, version, header, and command body
    const cfg: ArenaTestConfig = { tickHz: 60, arenaRadius: 512, modeTag: 'bitflip' };
    const sampleReplay = ARENA_REPLAY_CODEC.encode({
      simVersion: '1.4.2',
      seed: 0x11223344,
      config: cfg,
      branchId: 3,
      finalTick: 40,
      claimedRootHash: 0x55667788,
      commands: [
        { tick: 5, seq: 0, playerId: 1, kind: 1, dx: 10, dy: -20 },
        { tick: 15, seq: 0, playerId: 2, kind: 2, dx: -5, dy: 8 },
        { tick: 15, seq: 1, playerId: 3, kind: 1, dx: 0, dy: 12 },
      ],
    });

    for (let bit = 0; bit < 32; bit++) {
      const badMagic = sampleReplay.slice();
      const idx = bit >>> 3;
      badMagic[idx] = (badMagic[idx] ?? 0) ^ (1 << (bit & 7));
      expect(() => ARENA_REPLAY_CODEC.decode(badMagic)).toThrow(/Invalid Replay magic/);
    }
    for (let bit = 0; bit < 16; bit++) {
      const badVersion = sampleReplay.slice();
      const idx = 4 + (bit >>> 3);
      badVersion[idx] = (badVersion[idx] ?? 0) ^ (1 << (bit & 7));
      expect(() => ARENA_REPLAY_CODEC.decode(badVersion)).toThrow(
        /Unsupported Replay formatVersion/,
      );
    }
    for (let byteIdx = 6; byteIdx < sampleReplay.byteLength; byteIdx++) {
      const bit = 1 << rng.nextInt(8);
      const mutated = sampleReplay.slice();
      mutated[byteIdx] = (mutated[byteIdx] ?? 0) ^ bit;
      try {
        const decoded = ARENA_REPLAY_CODEC.decode(mutated);
        expect(decoded.finalTick).toBeLessThanOrEqual(ARENA_REPLAY_CODEC.maxFinalTick);
      } catch (err: unknown) {
        expect(
          isCodecRangeError(err) ||
            (err instanceof TypeError && /utf-8|encoded data/i.test(err.message)),
          `replay bitflip@${byteIdx} threw unexpected: ${String(err)}`,
        ).toBe(true);
      }
    }

    // 3. Cap, OOM pre-check, and malformed-header fuzzing
    // finalTick > maxFinalTick
    expect(() =>
      FIXED_CFG_CODEC.encode({
        seed: 1,
        config: { tickHz: 30, arenaRadius: 100 },
        finalTick: 1001,
        claimedRootHash: 0,
        commands: [],
      }),
    ).toThrow(/exceeds maxFinalTick/);

    // Replay exceeding maxReplayBytes on decode
    expect(() => FIXED_CFG_CODEC.decode(new Uint8Array(4097))).toThrow(
      /exceeds maxReplayBytes/,
    );

    // Tick-0 command or command > finalTick rejected on encode
    expect(() =>
      FIXED_CFG_CODEC.encode({
        seed: 1,
        config: { tickHz: 30, arenaRadius: 100 },
        finalTick: 10,
        claimedRootHash: 0,
        commands: [{ tick: 0, seq: 0, playerId: 1, kind: 1, dx: 0, dy: 0 }],
      }),
    ).toThrow(/outside valid step range/);
    expect(() =>
      FIXED_CFG_CODEC.encode({
        seed: 1,
        config: { tickHz: 30, arenaRadius: 100 },
        finalTick: 10,
        claimedRootHash: 0,
        commands: [{ tick: 11, seq: 0, playerId: 1, kind: 1, dx: 0, dy: 0 }],
      }),
    ).toThrow(/outside valid step range/);

    // Forged huge groupCount / command count rejected by OOM pre-check without allocating
    const forgedHugeGroups = encodeVarintU32(200_000);
    expect(() =>
      ARENA_CMD_STREAM_CODEC.decodeReplayCommandStream(forgedHugeGroups, cfg),
    ).toThrow(/Truncated replay command stream/);
    const forgedHugeTickCmds = encodeVarintU32(MAX_COMMANDS_PER_TICK + 1);
    expect(() =>
      ARENA_CMD_STREAM_CODEC.decodeTickCommands(forgedHugeTickCmds, 1, cfg),
    ).toThrow(/exceeds MAX_COMMANDS_PER_TICK/);

    // Non-ascending tickDelta = 0 on second group
    const dupTickWriter = new BinaryWriter(32);
    dupTickWriter.writeVarintU32(2); // 2 groups
    dupTickWriter.writeVarintU32(5); // tick 5
    dupTickWriter.writeVarintU32(1); // 1 cmd
    dupTickWriter.writeByte(1);
    dupTickWriter.writeVarintU32(1);
    dupTickWriter.writeVarintU32(0);
    dupTickWriter.writeZigZagI32(0);
    dupTickWriter.writeZigZagI32(0);
    dupTickWriter.writeVarintU32(0); // tickDelta=0 -> non-ascending!
    dupTickWriter.writeVarintU32(1);
    dupTickWriter.writeByte(1);
    dupTickWriter.writeVarintU32(1);
    dupTickWriter.writeVarintU32(0);
    dupTickWriter.writeZigZagI32(0);
    dupTickWriter.writeZigZagI32(0);
    expect(() =>
      ARENA_CMD_STREAM_CODEC.decodeReplayCommandStream(dupTickWriter.toUint8Array(), cfg),
    ).toThrow(/Non-ascending tickDelta=0/);

    // Non-canonical playerId order on equal seq within same tick
    const badOrderWriter = new BinaryWriter(32);
    badOrderWriter.writeVarintU32(2); // 2 commands
    badOrderWriter.writeByte(1);
    badOrderWriter.writeVarintU32(3); // playerId 3
    badOrderWriter.writeVarintU32(5); // seq 5
    badOrderWriter.writeZigZagI32(0);
    badOrderWriter.writeZigZagI32(0);
    badOrderWriter.writeByte(1);
    badOrderWriter.writeVarintU32(1); // playerId 1 < 3 on same seq 5!
    badOrderWriter.writeVarintU32(0); // seqDelta 0 -> seq 5
    badOrderWriter.writeZigZagI32(0);
    badOrderWriter.writeZigZagI32(0);
    expect(() =>
      ARENA_CMD_STREAM_CODEC.decodeTickCommands(badOrderWriter.toUint8Array(), 1, cfg),
    ).toThrow(/Non-canonical playerId order/);

    // Trailing byte on command stream
    const withTrailing = new Uint8Array([0, 0]);
    expect(() =>
      ARENA_CMD_STREAM_CODEC.decodeReplayCommandStream(withTrailing, cfg),
    ).toThrow(/trailing byte\(s\)/);
  });
});
