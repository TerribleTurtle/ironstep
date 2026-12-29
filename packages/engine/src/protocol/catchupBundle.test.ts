import { describe, expect, it } from 'vitest';
import { Prng } from '../sim/prng.ts';
import {
  BinaryReader,
  BinaryWriter,
  createCommandStreamCodec,
} from '../sim/replayCodec.ts';
import type { BaseSimCommand, BaseSimConfig } from '../sim/types.ts';
import {
  CATCHUP_BUNDLE_VERSION,
  LOCKSTEP_CATCHUP_MAGIC,
  SNAPSHOT_MODE_INLINE_LZ4,
  SNAPSHOT_MODE_INLINE_RAW,
  SNAPSHOT_MODE_NONE,
  createCatchupBundleCodecs,
} from './catchupBundle.ts';
import { lz4MaxCompressedSize } from './lz4Block.ts';
import { MAX_CONFIG_WIRE_BYTES, NET_TUNING } from './types.ts';
import type {
  RewindProposalReason,
  RoomCatchupBundle,
  RoomCatchupRewindProposal,
  RoomPlayerProfile,
  RoomSafeSpotRecord,
  RoomTickCommandRow,
} from './types.ts';

interface CatchupTestConfig extends BaseSimConfig {
  readonly tickHz: number;
  readonly playerCount: number;
  readonly mapId: string;
}

interface CatchupTestCmd extends BaseSimCommand {
  readonly impulse: number;
}

type CatchupMatchStatus = 0 | 1 | 2;

const MAX_PLAYERS = 8;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function encodeTestConfig(cfg: CatchupTestConfig): Uint8Array {
  const mapBytes = UTF8_ENCODER.encode(cfg.mapId);
  const w = new BinaryWriter(5 + mapBytes.byteLength);
  w.writeU16LE(cfg.tickHz);
  w.writeByte(cfg.playerCount);
  w.writeU16LE(mapBytes.byteLength);
  w.writeBytes(mapBytes);
  return w.toUint8Array();
}

function decodeTestConfig(bytes: Uint8Array): CatchupTestConfig {
  const r = new BinaryReader(bytes);
  const tickHz = r.readU16LE();
  const playerCount = r.readByte();
  const mapLen = r.readU16LE();
  if (mapLen > r.remaining()) {
    throw new RangeError(`Truncated CatchupTestConfig mapId (${mapLen} > ${r.remaining()})`);
  }
  const mapId = UTF8_DECODER.decode(r.readBytes(mapLen));
  if (r.remaining() !== 0) {
    throw new RangeError(`Trailing bytes in CatchupTestConfig: ${r.remaining()}`);
  }
  return { tickHz, playerCount, mapId };
}

const TEST_CMD_CODEC = createCommandStreamCodec<CatchupTestConfig, CatchupTestCmd>({
  minCommandWireBytes: 4,
  validateCommand(cmd, cfg) {
    const maxP = cfg?.playerCount ?? MAX_PLAYERS;
    if (!Number.isInteger(cmd.playerId) || cmd.playerId < 1 || cmd.playerId > maxP) {
      throw new RangeError(`Invalid playerId ${cmd.playerId}`);
    }
  },
  writeCommand(w, cmd, seqDelta) {
    w.writeByte(cmd.kind);
    w.writeByte(cmd.playerId);
    w.writeVarintU32(seqDelta);
    w.writeZigZagI32(cmd.impulse);
  },
  readCommand(r, tick, prevSeq, _prevPlayerId, idx) {
    const kind = r.readByte();
    const playerId = r.readByte();
    const seqDelta = r.readVarintU32();
    const seq = idx === 0 ? seqDelta : (prevSeq + seqDelta) >>> 0;
    const impulse = r.readZigZagI32();
    return { tick, seq, playerId, kind, impulse };
  },
});

const CATCHUP_CODECS = createCatchupBundleCodecs<
  CatchupTestConfig,
  CatchupTestCmd,
  CatchupMatchStatus
>({
  magic: LOCKSTEP_CATCHUP_MAGIC,
  maxPlayers: MAX_PLAYERS,
  isValidMatchStatus: (raw): raw is CatchupMatchStatus =>
    raw === 0 || raw === 1 || raw === 2,
  encodeConfig: encodeTestConfig,
  decodeConfig: decodeTestConfig,
  encodeTickCommands: TEST_CMD_CODEC.encodeTickCommands,
  decodeTickCommands: TEST_CMD_CODEC.decodeTickCommands,
});

const REWIND_REASONS: readonly (RewindProposalReason | undefined)[] = [
  undefined,
  'manual',
  'safe_spot',
  'desync',
];
const PAUSE_CHOICES: readonly (boolean | undefined)[] = [undefined, false, true];

function randomAscii(rng: Prng, minLen: number, maxLen: number): string {
  const len = rng.nextRange(minLen, maxLen);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(rng.nextRange(0x21, 0x7e));
  }
  return out;
}

function randomBytes(rng: Prng, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = rng.nextInt(256);
  }
  return out;
}

function randomCompressibleBytes(rng: Prng, len: number): Uint8Array {
  const out = new Uint8Array(len);
  const seed = randomBytes(rng, 12);
  for (let i = 0; i < len; i++) {
    out[i] = i % 48 === 0 ? rng.nextInt(256) : (seed[i % seed.length] ?? 0);
  }
  return out;
}

function makeCommands(
  rng: Prng,
  tick: number,
  maxPlayers: number,
  count: number,
): CatchupTestCmd[] {
  const out: CatchupTestCmd[] = [];
  let seq = rng.nextInt(4);
  for (let i = 0; i < count; i++) {
    seq = (seq + rng.nextRange(1, 5)) >>> 0;
    out.push({
      tick,
      seq,
      playerId: rng.nextRange(1, maxPlayers),
      kind: rng.nextInt(16),
      impulse: rng.nextRange(-10_000, 10_000),
    });
  }
  return out;
}

function isCodecValidationError(err: unknown): boolean {
  if (err instanceof RangeError) {
    return !/Offset is outside the bounds/i.test(err.message);
  }
  if (err instanceof TypeError) {
    return /utf-8|encoded data/i.test(err.message);
  }
  return false;
}

function makeSeededBundle(
  rng: Prng,
  mode: 'none' | 'raw' | 'lz4',
): {
  readonly bundle: RoomCatchupBundle<
    CatchupTestConfig,
    CatchupTestCmd,
    CatchupMatchStatus
  >;
  readonly expectedDecodedTickCmds: readonly {
    readonly tick: number;
    readonly commands: readonly CatchupTestCmd[];
  }[];
} {
  const tickChoices = [20, 30, 60] as const;
  const playerCount = rng.nextRange(1, MAX_PLAYERS);
  const config: CatchupTestConfig = {
    tickHz: tickChoices[rng.nextInt(tickChoices.length)] ?? 20,
    playerCount,
    mapId: randomAscii(rng, 2, 20),
  };
  const branchId = rng.nextU32();
  const baseTick = rng.nextRange(10, 5000);
  const rowCount = rng.nextRange(0, 8);
  const tickCommands: RoomTickCommandRow[] = [];
  const expectedDecodedTickCmds: { tick: number; commands: CatchupTestCmd[] }[] = [];
  let cursorTick = baseTick;
  for (let i = 0; i < rowCount; i++) {
    cursorTick += rng.nextRange(1, 4);
    const cmds = makeCommands(rng, cursorTick, playerCount, rng.nextRange(0, 4));
    tickCommands.push({
      tick: cursorTick,
      commandsBlob:
        cmds.length === 0
          ? new Uint8Array([0])
          : TEST_CMD_CODEC.encodeTickCommands(cmds, config),
    });
    expectedDecodedTickCmds.push({ tick: cursorTick, commands: cmds });
  }
  const currentTick = cursorTick + rng.nextRange(0, 5);

  const snapshot =
    mode === 'none'
      ? null
      : {
          tick: baseTick,
          branchId,
          rootHash: rng.nextU32(),
          stateBlob:
            mode === 'lz4'
              ? randomCompressibleBytes(rng, rng.nextRange(192, 1024))
              : randomBytes(rng, rng.nextRange(1, 256)),
        };

  const safeSpotCount = rng.nextRange(0, 3);
  const safeSpots: RoomSafeSpotRecord[] = [];
  for (let i = 0; i < safeSpotCount; i++) {
    safeSpots.push({
      id: i + 1,
      branchId,
      tick: rng.nextRange(1, currentTick),
      reason: `disconnect:slot-${rng.nextRange(1, playerCount)}`,
      createdAt: 1_700_000_000_000 + rng.nextInt(100_000),
    });
  }

  const hasProposal = rng.nextInt(2) === 1;
  const pauseChoice = PAUSE_CHOICES[rng.nextInt(PAUSE_CHOICES.length)];
  const reasonChoice = REWIND_REASONS[rng.nextInt(REWIND_REASONS.length)];
  const rewindProposal: RoomCatchupRewindProposal | null = hasProposal
    ? {
        proposerSlot: rng.nextRange(1, playerCount),
        votesRequired: rng.nextRange(1, playerCount),
        votedMask: rng.nextInt(256),
        declinedMask: rng.nextInt(256),
        ...(pauseChoice !== undefined ? { pause: pauseChoice } : {}),
        ...(reasonChoice !== undefined ? { reason: reasonChoice } : {}),
        branchId,
        targetTick: rng.nextRange(0, currentTick),
      }
    : null;

  const pendingCommands = makeCommands(
    rng,
    (currentTick + 1) >>> 0,
    playerCount,
    rng.nextRange(0, 4),
  );

  const dirCount = rng.nextRange(0, playerCount);
  const players: RoomPlayerProfile[] = [];
  for (let i = 0; i < dirCount; i++) {
    players.push({
      slot: i + 1,
      role: i === 0 ? 'host' : 'guest',
      connected: rng.nextInt(2) === 1,
      displayName: `Runner-${i + 1}-${randomAscii(rng, 1, 8)}`,
    });
  }

  const paused = rng.nextInt(2) === 1;
  const pausedBySlot = paused && rng.nextInt(2) === 1 ? rng.nextRange(1, playerCount) : 0;
  const spectatorCount = rng.nextInt(16);
  const statusPool = [0, 1, 2] as const;
  const matchStatus: CatchupMatchStatus = statusPool[rng.nextInt(statusPool.length)] ?? 0;

  return {
    bundle: {
      simVersion: `${rng.nextInt(5)}.${rng.nextInt(20)}.${rng.nextInt(20)}`,
      seed: rng.nextU32(),
      config,
      branchId,
      currentTick,
      paused,
      ...(pausedBySlot > 0 ? { pausedBySlot } : {}),
      matchStatus,
      snapshot,
      tickCommands,
      safeSpots,
      rewindProposal,
      pendingCommands,
      players,
      spectatorCount,
    },
    expectedDecodedTickCmds,
  };
}

describe('catchupBundle seeded property & fuzzing suite', () => {
  it('round-trips raw, LZ4-compressed, empty-snapshot, and multi-tick catch-up bundles across seeded trials', () => {
    const rng = new Prng(0x4c53_4342);

    for (const mode of ['none', 'raw', 'lz4'] as const) {
      for (let trial = 0; trial < 15; trial++) {
        const { bundle, expectedDecodedTickCmds } = makeSeededBundle(rng, mode);
        const encoded = CATCHUP_CODECS.encodeCatchupBundle(
          bundle,
          mode === 'lz4' ? { snapshotCompression: 'lz4' } : undefined,
        );

        const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
        expect(view.getUint32(0, true)).toBe(LOCKSTEP_CATCHUP_MAGIC);
        expect(view.getUint16(4, true)).toBe(CATCHUP_BUNDLE_VERSION);
        const verLen = view.getUint16(6, true);
        const snapshotModeByte = encoded[8 + verLen + 14];
        if (mode === 'none') {
          expect(snapshotModeByte).toBe(SNAPSHOT_MODE_NONE);
        } else if (mode === 'raw') {
          expect(snapshotModeByte).toBe(SNAPSHOT_MODE_INLINE_RAW);
        } else {
          expect(snapshotModeByte).toBe(SNAPSHOT_MODE_INLINE_LZ4);
        }

        const decoded = CATCHUP_CODECS.decodeCatchupBundle(encoded);
        expect(decoded).toEqual(bundle);

        // Verify expandCatchupTickEntries matches every tick entry + trailing currentTick sentinel
        const startAfter = bundle.snapshot?.tick ?? 0;
        const expanded = CATCHUP_CODECS.expandCatchupTickEntries(decoded, startAfter);
        const filtered = expectedDecodedTickCmds.filter(
          (row) => row.tick > startAfter && row.tick <= bundle.currentTick,
        );
        const lastFilteredTick =
          filtered.length > 0 ? (filtered[filtered.length - 1]?.tick ?? startAfter) : startAfter;
        const expectedExpanded =
          bundle.currentTick > lastFilteredTick
            ? [...filtered, { tick: bundle.currentTick, commands: [] }]
            : filtered;
        expect(expanded).toEqual(expectedExpanded);
      }
    }

    // Incompressible snapshot with snapshotCompression: 'lz4' automatically falls back to SNAPSHOT_MODE_INLINE_RAW
    const incompressibleCfg: CatchupTestConfig = { tickHz: 20, playerCount: 2, mapId: 'tiny' };
    const fallbackBytes = CATCHUP_CODECS.encodeCatchupBundle(
      {
        simVersion: '1.0.0',
        seed: 7,
        config: incompressibleCfg,
        branchId: 0,
        currentTick: 1,
        paused: false,
        matchStatus: 0,
        snapshot: {
          tick: 1,
          branchId: 0,
          rootHash: 123,
          stateBlob: new Uint8Array([1, 2, 3]),
        },
        tickCommands: [],
        safeSpots: [],
      },
      { snapshotCompression: 'lz4' },
    );
    const fbVerLen = new DataView(fallbackBytes.buffer).getUint16(6, true);
    expect(fallbackBytes[8 + fbVerLen + 14]).toBe(SNAPSHOT_MODE_INLINE_RAW);
    expect(CATCHUP_CODECS.decodeCatchupBundle(fallbackBytes).snapshot?.stateBlob).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it('enforces maxSnapshotBytes cap on raw and LZ4 bundles and validates decode options', () => {
    const rng = new Prng(0x4341_5001);
    const cfg: CatchupTestConfig = { tickHz: 30, playerCount: 2, mapId: 'cap-test' };

    // Invalid maxSnapshotBytes option values
    const minimal = CATCHUP_CODECS.encodeCatchupBundle({
      simVersion: '1.0.0',
      seed: 1,
      config: cfg,
      branchId: 0,
      currentTick: 0,
      paused: false,
      matchStatus: 0,
      snapshot: null,
      tickCommands: [],
      safeSpots: [],
    });
    for (const badCap of [0, -1, 1.5, NET_TUNING.maxChunkedSnapshotBytes + 1]) {
      expect(() =>
        CATCHUP_CODECS.decodeCatchupBundle(minimal, { maxSnapshotBytes: badCap }),
      ).toThrow(/Invalid decodeCatchupBundle maxSnapshotBytes/);
    }

    // Raw snapshot exact cap passes, cap - 1 fails
    const rawBlob = randomBytes(rng, 256);
    const rawEncoded = CATCHUP_CODECS.encodeCatchupBundle({
      simVersion: '1.0.0',
      seed: 1,
      config: cfg,
      branchId: 0,
      currentTick: 5,
      paused: false,
      matchStatus: 0,
      snapshot: { tick: 5, branchId: 0, rootHash: 99, stateBlob: rawBlob },
      tickCommands: [],
      safeSpots: [],
    });
    expect(
      CATCHUP_CODECS.decodeCatchupBundle(rawEncoded, { maxSnapshotBytes: 256 }).snapshot
        ?.stateBlob,
    ).toEqual(rawBlob);
    expect(() =>
      CATCHUP_CODECS.decodeCatchupBundle(rawEncoded, { maxSnapshotBytes: 255 }),
    ).toThrow(/Invalid catch-up snapshot blob length: 256/);

    // LZ4 snapshot exact cap passes, cap - 1 fails on uncompressedLen
    const lz4Blob = randomCompressibleBytes(rng, 512);
    const lz4Encoded = CATCHUP_CODECS.encodeCatchupBundle(
      {
        simVersion: '1.0.0',
        seed: 1,
        config: cfg,
        branchId: 0,
        currentTick: 5,
        paused: false,
        matchStatus: 0,
        snapshot: { tick: 5, branchId: 0, rootHash: 99, stateBlob: lz4Blob },
        tickCommands: [],
        safeSpots: [],
      },
      { snapshotCompression: 'lz4' },
    );
    expect(
      CATCHUP_CODECS.decodeCatchupBundle(lz4Encoded, { maxSnapshotBytes: 512 }).snapshot
        ?.stateBlob,
    ).toEqual(lz4Blob);
    expect(() =>
      CATCHUP_CODECS.decodeCatchupBundle(lz4Encoded, { maxSnapshotBytes: 511 }),
    ).toThrow(/Invalid catch-up LZ4 uncompressed snapshot length: 512/);

    // Forged LZ4 header with compressedLen > lz4MaxCompressedSize(uncompressedLen)
    const verLen = new DataView(lz4Encoded.buffer).getUint16(6, true);
    const cfgLen = encodeTestConfig(cfg).byteLength;
    const snapOff = 8 + verLen + 16 + 2 + cfgLen;
    const forgedCompressed = lz4Encoded.slice();
    const forgedView = new DataView(forgedCompressed.buffer);
    forgedView.setUint32(snapOff + 16, 4, true); // uncompressedLen = 4
    forgedView.setUint32(snapOff + 12, lz4MaxCompressedSize(4) + 1, true);
    expect(() => CATCHUP_CODECS.decodeCatchupBundle(forgedCompressed)).toThrow(
      /Invalid catch-up LZ4 compressed snapshot length/,
    );
  });

  it('rejects every truncated prefix 0..len-1 and any trailing byte across none, raw, and LZ4 bundles', () => {
    const rng = new Prng(0x7472_756e);

    for (const mode of ['none', 'raw', 'lz4'] as const) {
      const { bundle } = makeSeededBundle(rng, mode);
      const encoded = CATCHUP_CODECS.encodeCatchupBundle(
        bundle,
        mode === 'lz4' ? { snapshotCompression: 'lz4' } : undefined,
      );

      for (let len = 0; len < encoded.byteLength; len++) {
        let thrown: unknown = null;
        try {
          CATCHUP_CODECS.decodeCatchupBundle(encoded.subarray(0, len));
        } catch (err: unknown) {
          thrown = err;
        }
        expect(
          isCodecValidationError(thrown),
          `mode=${mode} prefix len=${len}/${encoded.byteLength} threw unexpected: ${String(thrown)}`,
        ).toBe(true);
      }

      const withTrailing = new Uint8Array(encoded.byteLength + 1);
      withTrailing.set(encoded, 0);
      expect(() => CATCHUP_CODECS.decodeCatchupBundle(withTrailing)).toThrow(
        /Catch-up bundle has 1 trailing byte\(s\)/,
      );
    }
  });

  it('rejects magic/version bit-flips with exact errors and survives single-bit flips at every byte offset', () => {
    const rng = new Prng(0x666c_6970);
    const { bundle: rawBundle } = makeSeededBundle(rng, 'raw');
    const { bundle: lz4Bundle } = makeSeededBundle(rng, 'lz4');
    const rawBytes = CATCHUP_CODECS.encodeCatchupBundle(rawBundle);
    const lz4Bytes = CATCHUP_CODECS.encodeCatchupBundle(lz4Bundle, {
      snapshotCompression: 'lz4',
    });

    // Every bit flip in 4-byte magic MUST fail with magic error
    for (let bit = 0; bit < 32; bit++) {
      const badMagic = rawBytes.slice();
      const idx = bit >>> 3;
      badMagic[idx] = (badMagic[idx] ?? 0) ^ (1 << (bit & 7));
      expect(() => CATCHUP_CODECS.decodeCatchupBundle(badMagic)).toThrow(
        /Invalid catch-up bundle magic/,
      );
    }

    // Every bit flip in 2-byte formatVersion MUST fail with version error
    for (let bit = 0; bit < 16; bit++) {
      const badVer = rawBytes.slice();
      const idx = 4 + (bit >>> 3);
      badVer[idx] = (badVer[idx] ?? 0) ^ (1 << (bit & 7));
      expect(() => CATCHUP_CODECS.decodeCatchupBundle(badVer)).toThrow(
        /Unsupported catch-up bundle version/,
      );
    }

    // Single-bit flips across every byte offset of both raw and LZ4 bundles
    for (const [label, bytes] of [
      ['raw', rawBytes],
      ['lz4', lz4Bytes],
    ] as const) {
      for (let byteIdx = 0; byteIdx < bytes.byteLength; byteIdx++) {
        const mask = 1 << rng.nextInt(8);
        const mutated = bytes.slice();
        mutated[byteIdx] = (mutated[byteIdx] ?? 0) ^ mask;
        try {
          const decoded = CATCHUP_CODECS.decodeCatchupBundle(mutated);
          expect(decoded.simVersion.length, `${label}@${byteIdx}`).toBeGreaterThan(0);
          expect(decoded.config.playerCount, `${label}@${byteIdx}`).toBeGreaterThanOrEqual(0);
        } catch (err: unknown) {
          expect(
            isCodecValidationError(err),
            `${label}@${byteIdx} mask=0x${mask.toString(16)} threw unexpected: ${String(err)}`,
          ).toBe(true);
        }
      }
    }

    // Explicit header/field rejection patterns
    expect(() => CATCHUP_CODECS.decodeCatchupBundle(new Uint8Array(7))).toThrow(
      /Catch-up bundle too short/,
    );
    const verLen = new DataView(rawBytes.buffer).getUint16(6, true);
    const flagsOff = 8 + verLen + 12;

    const badPaused = rawBytes.slice();
    badPaused[flagsOff] = 2;
    expect(() => CATCHUP_CODECS.decodeCatchupBundle(badPaused)).toThrow(
      /Invalid catch-up paused flag: 2/,
    );

    const badMatchStatus = rawBytes.slice();
    badMatchStatus[flagsOff + 1] = 9;
    expect(() => CATCHUP_CODECS.decodeCatchupBundle(badMatchStatus)).toThrow(
      /Invalid wire matchStatus: 9/,
    );

    const badSnapMode = rawBytes.slice();
    badSnapMode[flagsOff + 2] = 7;
    expect(() => CATCHUP_CODECS.decodeCatchupBundle(badSnapMode)).toThrow(
      /Invalid catch-up snapshotMode: 7/,
    );

    const badPausedBy = rawBytes.slice();
    badPausedBy[flagsOff + 3] = MAX_PLAYERS + 1;
    expect(() => CATCHUP_CODECS.decodeCatchupBundle(badPausedBy)).toThrow(
      /Invalid catch-up pausedBySlot/,
    );

    const badCfgLen = rawBytes.slice();
    new DataView(badCfgLen.buffer).setUint16(flagsOff + 4, MAX_CONFIG_WIRE_BYTES + 1, true);
    expect(() => CATCHUP_CODECS.decodeCatchupBundle(badCfgLen)).toThrow(
      /Invalid or truncated catch-up configByteLength/,
    );
  });
});
