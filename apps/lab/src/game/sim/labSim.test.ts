import { describe, expect, it } from 'vitest';
import { bytesToHex } from '@terribleturtles/ironstep/protocol';
import {
  replayBugBundle,
  runDeterminismCheck,
} from '@terribleturtles/ironstep/runtime';
import { Q10_SCALE, digestsEqual } from '@terribleturtles/ironstep/sim';
import {
  DEFAULT_LAB_CONFIG,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  LAB_ARENA_W,
  LAB_CMD_CODEC,
  LAB_SIM_VERSION,
  LAB_SNAPSHOT_BYTES,
  LabSim,
  createLabInputCmd,
  decodeLabConfig,
  encodeLabConfig,
  inspectLabSnapshotHeader,
} from './labSim.ts';
import { LAB_DIGEST_SLOTS } from '../net/protocol.ts';

describe('apps/lab LabSim determinism & replayBugBundle pinpoint', () => {
  it('passes runDeterminismCheck() with serializeInto parity and chaos rollback Sync-Test', () => {
    const result = runDeterminismCheck({
      createSim: () => new LabSim(),
      seed: 1337,
      config: DEFAULT_LAB_CONFIG,
      totalTicks: 90,
      commands: [
        createLabInputCmd(1, INPUT_RIGHT, 5),
        createLabInputCmd(2, INPUT_LEFT | INPUT_UP, 8),
        createLabInputCmd(1, INPUT_DOWN, 30),
        createLabInputCmd(2, INPUT_RIGHT, 55),
      ],
      snapshotTicks: [30, 60],
      syncTest: { chaos: true, maxChaosFrames: 6, seed: 0x12345 },
      encodeConfig: encodeLabConfig,
      encodeReplayCommandStream: LAB_CMD_CODEC.encodeReplayCommandStream,
      digestSlotLabels: LAB_DIGEST_SLOTS,
    });

    expect(result.ok).toBe(true);
    expect(result.checkedInPlaceRoundTrip).toBe(true);
    expect(result.syncTestChecks).toBeGreaterThan(0);
  });

  it('pinpoints injected local drift on slot 1 in the players subsystem via replayBugBundle()', () => {
    const cmds = [
      { ...createLabInputCmd(1, INPUT_RIGHT, 4), seq: 1 },
      { ...createLabInputCmd(2, INPUT_LEFT, 6), seq: 2 },
    ];
    const cleanSim = new LabSim();
    const driftedSim = new LabSim();
    cleanSim.init(1337, DEFAULT_LAB_CONFIG);
    driftedSim.init(1337, DEFAULT_LAB_CONFIG);

    for (let t = 1; t <= 20; t += 1) {
      const tickCmds = cmds.filter((c) => c.tick === t);
      cleanSim.step(t, tickCmds);
      driftedSim.step(t, tickCmds);
      if (t === 15) {
        driftedSim.injectLocalDrift();
      }
    }

    const verdict = replayBugBundle({
      bundle: {
        roomId: 'lab-unit',
        simVersion: LAB_SIM_VERSION,
        seed: 1337,
        configHex: bytesToHex(encodeLabConfig(DEFAULT_LAB_CONFIG)),
        branchId: 0,
        currentTick: 20,
        replayStreamHex: bytesToHex(
          LAB_CMD_CODEC.encodeReplayCommandStream(cmds, DEFAULT_LAB_CONFIG),
        ),
        desync: {
          branchId: 0,
          tick: 20,
          slotA: 1,
          slotB: 2,
          subsystem: 'players',
          hashesA: driftedSim.hash(),
          hashesB: cleanSim.hash(),
        },
      },
      createSim: () => new LabSim(),
      decodeConfig: decodeLabConfig,
      decodeReplayCommandStream: LAB_CMD_CODEC.decodeReplayCommandStream,
      digestSlotLabels: LAB_DIGEST_SLOTS,
    });

    expect(verdict.verdict).toBe('slotA_drifted');
    expect(verdict.driftedSlots).toEqual([1]);
    expect(verdict.driftedSubsystem).toBe('players');
  });

  it('moves at equal Euclidean speed across horizontal, vertical, and diagonal directions', () => {
    const runDir = (mask: number): number => {
      const sim = new LabSim();
      sim.init(1337, DEFAULT_LAB_CONFIG);
      const start = sim.packRenderFrame().hud?.players[0];
      if (start === undefined) throw new Error('missing p1');
      sim.step(1, [{ ...createLabInputCmd(1, mask, 1), seq: 1 }]);
      for (let t = 2; t <= 20; t += 1) {
        sim.step(t, []);
      }
      const end = sim.packRenderFrame().hud?.players[0];
      if (end === undefined) throw new Error('missing p1');
      return Math.hypot(end.xQ10 - start.xQ10, end.yQ10 - start.yQ10);
    };

    const horiz = runDir(INPUT_RIGHT);
    const vert = runDir(INPUT_DOWN);
    const diag = runDir(INPUT_RIGHT | INPUT_DOWN);

    expect(horiz).toBe(vert);
    expect(Math.abs(diag - horiz) / horiz).toBeLessThan(0.015);
  });

  it('mutates position and digest via injectLocalDrift() even at x === 30 * Q10_SCALE and x === 31 * Q10_SCALE boundaries', () => {
    for (const boundaryTiles of [LAB_ARENA_W - 2, LAB_ARENA_W - 1]) {
      const sim = new LabSim();
      sim.init(1337, DEFAULT_LAB_CONFIG);
      const snap = sim.serialize();
      const dv = new DataView(snap.buffer, snap.byteOffset, snap.byteLength);
      // Player 1 xQ10 sits at offset 12
      dv.setInt32(12, boundaryTiles * Q10_SCALE, true);
      sim.deserializeInPlace(snap);

      const beforeHud = sim.packRenderFrame().hud;
      const beforeHash = sim.hash();
      expect(beforeHud?.players[0]?.xQ10).toBe(boundaryTiles * Q10_SCALE);

      sim.injectLocalDrift(1);

      const afterHud = sim.packRenderFrame().hud;
      const afterHash = sim.hash();
      expect(afterHud?.players[0]?.xQ10).not.toBe(boundaryTiles * Q10_SCALE);
      expect(digestsEqual(beforeHash, afterHash)).toBe(false);
    }
  });

  it('guards deserializeInPlace() and serializeInto() against truncated buffers while accepting padded snapshots', () => {
    const sim = new LabSim();
    sim.init(1337, DEFAULT_LAB_CONFIG);
    const valid = sim.serialize();
    expect(valid.byteLength).toBe(LAB_SNAPSHOT_BYTES);

    expect(() => sim.deserializeInPlace(valid.subarray(0, LAB_SNAPSHOT_BYTES - 1))).toThrow(RangeError);
    expect(() => sim.deserialize(new Uint8Array(12))).toThrow(RangeError);
    expect(() => sim.serializeInto(new Uint8Array(LAB_SNAPSHOT_BYTES - 1))).toThrow(RangeError);

    // Padded snapshots (e.g. Dev Budget Advisor spike) remain valid
    const padded = new Uint8Array(LAB_SNAPSHOT_BYTES + 256);
    padded.set(valid);
    expect(() => sim.deserializeInPlace(padded)).not.toThrow();
  });

  it('supports 20 Hz alongside 30 Hz across config codec, snapshots, distinct digests, and determinism checks while rejecting other rates', () => {
    const cfg20 = decodeLabConfig(new Uint8Array([20, 2]));
    expect(cfg20).toEqual({ tickHz: 20, playerCount: 2 });
    expect(encodeLabConfig(cfg20)).toEqual(new Uint8Array([20, 2]));
    expect(() => decodeLabConfig(new Uint8Array([15, 2]))).toThrow(RangeError);
    expect(() => decodeLabConfig(new Uint8Array([60, 2]))).toThrow(RangeError);

    const sim20 = new LabSim();
    const sim30 = new LabSim();
    sim20.init(1337, cfg20);
    sim30.init(1337, DEFAULT_LAB_CONFIG);
    expect(digestsEqual(sim20.hash(), sim30.hash())).toBe(false);

    const snap20 = sim20.serialize();
    expect(inspectLabSnapshotHeader(snap20).config).toEqual({ tickHz: 20, playerCount: 2 });

    const restored = new LabSim();
    restored.deserializeInPlace(snap20);
    expect(digestsEqual(restored.hash(), sim20.hash())).toBe(true);

    const check20 = runDeterminismCheck({
      createSim: () => new LabSim(),
      seed: 1337,
      config: cfg20,
      totalTicks: 60,
      commands: [
        createLabInputCmd(1, INPUT_RIGHT, 5),
        createLabInputCmd(2, INPUT_LEFT | INPUT_UP, 8),
        createLabInputCmd(1, INPUT_DOWN, 25),
      ],
      snapshotTicks: [20, 40],
      syncTest: { chaos: true, maxChaosFrames: 6, seed: 0x54321 },
      encodeConfig: encodeLabConfig,
      encodeReplayCommandStream: LAB_CMD_CODEC.encodeReplayCommandStream,
      digestSlotLabels: LAB_DIGEST_SLOTS,
    });
    expect(check20.ok).toBe(true);
    expect(check20.checkedInPlaceRoundTrip).toBe(true);
    expect(check20.syncTestChecks).toBeGreaterThan(0);
  });
});
