import { describe, expect, it } from 'vitest';
import {
  TIDEBREAK_CMD_CODEC,
  TIDEBREAK_CONFIG_WIRE_BYTES,
  TIDEBREAK_REPLAY_CODEC,
  decodeTidebreakConfig,
  encodeTidebreakConfig,
  inspectTidebreakSnapshotHeader,
  tidebreakConfigsEqual,
} from './codec.ts';
import {
  CMD_ERASE_WALL,
  CMD_PAINT_WALL,
  CMD_PLACE_SPAWNER,
  CMD_PLACE_TURRET,
  CMD_SET_BEACON,
  createDefaultTidebreakConfig,
} from './config.ts';
import type { TidebreakCommand } from './config.ts';
import { createTidebreakSim } from './tidebreakSim.ts';

describe('Tidebreak binary config, command, replay & snapshot header codecs', () => {
  it('roundtrips TidebreakConfig and rejects truncated/invalid config buffers', () => {
    const cfg = createDefaultTidebreakConfig(50_000, 512, 4);
    const bytes = encodeTidebreakConfig(cfg);
    expect(bytes.byteLength).toBe(TIDEBREAK_CONFIG_WIRE_BYTES);
    const decoded = decodeTidebreakConfig(bytes);
    expect(decoded).toEqual({
      tickHz: 20,
      playerCount: 4,
      gridSize: 512,
      maxUnits: 50_000,
      initialUnits: 50_000,
    });
    expect(tidebreakConfigsEqual(cfg, decoded)).toBe(true);
    expect(
      tidebreakConfigsEqual(cfg, createDefaultTidebreakConfig(25_000, 512, 4)),
    ).toBe(false);

    expect(() => decodeTidebreakConfig(bytes.subarray(0, 8))).toThrow();
    const badReserved = bytes.slice();
    badReserved[12] = 1;
    expect(() => decodeTidebreakConfig(badReserved)).toThrow(/reserved/i);
  });

  it('roundtrips Tidebreak commands & replays deterministically and rejects out-of-range fields', () => {
    const cfg = createDefaultTidebreakConfig(50_000, 512, 4);
    const cmds: TidebreakCommand[] = [
      { tick: 4, seq: 1, playerId: 1, kind: CMD_PAINT_WALL, argA: 240, argB: 256, argC: 3 },
      { tick: 4, seq: 2, playerId: 2, kind: CMD_SET_BEACON, argA: 300, argB: 210, argC: 2 },
      { tick: 9, seq: 3, playerId: 3, kind: CMD_PLACE_SPAWNER, argA: 220, argB: 220, argC: 1 },
      { tick: 9, seq: 4, playerId: 4, kind: CMD_PLACE_TURRET, argA: 280, argB: 280, argC: 1 },
      { tick: 12, seq: 5, playerId: 1, kind: CMD_ERASE_WALL, argA: 240, argB: 256, argC: 4 },
    ];
    const encodedReplay = TIDEBREAK_REPLAY_CODEC.encode({
      simVersion: '0.1.0',
      seed: 0x12345678,
      finalTick: 12,
      claimedRootHash: 0xdeadbeef,
      config: cfg,
      commands: cmds,
    });
    const decodedReplay = TIDEBREAK_REPLAY_CODEC.decode(encodedReplay);
    expect(decodedReplay.seed).toBe(0x12345678);
    expect(decodedReplay.finalTick).toBe(12);
    expect(decodedReplay.claimedRootHash).toBe(0xdeadbeef);
    expect(decodedReplay.commands).toEqual(cmds);

    expect(() =>
      TIDEBREAK_CMD_CODEC.encodeCommandPacket(
        {
          branchId: 0,
          tick: 1,
          commands: [
            { tick: 1, seq: 1, playerId: 5, kind: CMD_PAINT_WALL, argA: 10, argB: 10, argC: 2 },
          ],
        },
        cfg,
      ),
    ).toThrow(/playerId/i);
    expect(() =>
      TIDEBREAK_CMD_CODEC.encodeCommandPacket(
        {
          branchId: 0,
          tick: 1,
          commands: [
            { tick: 1, seq: 1, playerId: 1, kind: 99, argA: 10, argB: 10, argC: 2 },
          ],
        },
        cfg,
      ),
    ).toThrow(/kind/i);
  });

  it('inspects valid Tidebreak snapshots and rejects corrupted magic/length', () => {
    const sim = createTidebreakSim();
    const cfg = createDefaultTidebreakConfig(512, 64, 4);
    sim.init(0x55aa1122, cfg);
    sim.step(1, []);
    sim.step(2, []);
    const snap = sim.serialize();

    const hdr = inspectTidebreakSnapshotHeader(snap);
    expect(hdr.seed).toBe(0x55aa1122);
    expect(hdr.tick).toBe(2);
    expect(tidebreakConfigsEqual(hdr.config, cfg)).toBe(true);

    const badMagic = snap.slice();
    badMagic[0] = (badMagic[0] ?? 0) ^ 0xff;
    expect(() => inspectTidebreakSnapshotHeader(badMagic)).toThrow(/magic/i);
    expect(() => inspectTidebreakSnapshotHeader(snap.subarray(0, snap.byteLength - 4))).toThrow(
      /length/i,
    );
  });
});
