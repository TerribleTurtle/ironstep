import { digestsEqual, stepReplayTicks } from '@terribleturtles/ironstep/sim';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import {
  MAX_NSWM_FINAL_TICK,
  NSWM_REPLAY_CODEC,
  decodeNswmReplay,
  encodeNswmReplay,
} from './codec.ts';
import type { NullSwarmCommand, NullSwarmConfig } from './config.ts';
import { SIM_VERSION } from './config.ts';
import { createNullSwarmSim } from './nullSwarmSim.ts';
import { inspectNullSwarmSnapshotHeader } from './snapshot.ts';

export interface NullSwarmExportView {
  readonly tick: number;
  readonly branchId?: number;
  readonly hashes: StateDigest;
  readonly snapshot: Uint8Array;
  readonly commands?: readonly NullSwarmCommand[];
}

export interface NswmReplayVerificationResult {
  readonly verified: boolean;
  readonly finalTick: number;
  readonly expectedHash: number;
  readonly actualHash: number;
  readonly totalKills: number;
  readonly teamLevel: number;
  readonly totalReboots: number;
}

/** Encode a linear tick-0 `.nswm` replay binary from an exported worker/sim state. */
export function exportNswmReplayFromState(
  exported: NullSwarmExportView,
): Uint8Array {
  const header = inspectNullSwarmSnapshotHeader(exported.snapshot, SIM_VERSION);
  return encodeNswmReplay({
    simVersion: header.simVersion,
    seed: header.seed,
    config: header.config,
    branchId: exported.branchId ?? header.branchId,
    finalTick: exported.tick,
    claimedRootHash: exported.hashes.root,
    commands: exported.commands ?? [],
  });
}

/**
 * Headlessly replay a `.nswm` binary from tick 0 to `finalTick` and assert
 * 100% bit-exact root hash equality (even across Smart System Rollbacks).
 */
export function verifyNswmReplay(
  bytes: Uint8Array,
  expectedConfig?: NullSwarmConfig,
): NswmReplayVerificationResult {
  const decoded = decodeNswmReplay(bytes, expectedConfig);
  const sim = createNullSwarmSim();
  sim.init(decoded.seed, decoded.config);
  stepReplayTicks(sim, decoded, MAX_NSWM_FINAL_TICK);
  const actualDigest = sim.hash();
  const state = sim.getState();
  const expectedHash = decoded.claimedRootHash >>> 0;
  const actualHash = actualDigest.root >>> 0;

  return {
    verified:
      actualHash === expectedHash &&
      digestsEqual(actualDigest, sim.hash()),
    finalTick: decoded.finalTick,
    expectedHash,
    actualHash,
    totalKills: state.totalKills,
    teamLevel: state.teamLevel,
    totalReboots: state.totalReboots,
  };
}

export { NSWM_REPLAY_CODEC };
