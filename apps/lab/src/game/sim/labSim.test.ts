import { describe, expect, it } from 'vitest';
import { bytesToHex } from '@terribleturtles/ironstep/protocol';
import {
  replayBugBundle,
  runDeterminismCheck,
} from '@terribleturtles/ironstep/runtime';
import {
  DEFAULT_LAB_CONFIG,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_UP,
  LAB_CMD_CODEC,
  LAB_SIM_VERSION,
  LabSim,
  createLabInputCmd,
  decodeLabConfig,
  encodeLabConfig,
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
});
