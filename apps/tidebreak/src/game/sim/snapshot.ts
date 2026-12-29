import {
  FNV1A_OFFSET_BASIS,
  createStateDigest,
  fnv1aBytes,
  fnv1aI32,
  fnv1aI32Array,
  fnv1aU32,
} from '@terribleturtles/ironstep/sim';
import type { StateDigest } from '@terribleturtles/ironstep/sim';
import {
  MATCH_ACTIVE,
  MATCH_DEFEAT,
  MATCH_VICTORY,
  MAX_STRUCTURES,
  SNAPSHOT_HEADER_BYTES,
  STRUCT_STRIDE_I32,
  TEAM_FRIENDLY,
  TIDEBREAK_SNAPSHOT_MAGIC,
  TIDEBREAK_SNAPSHOT_VERSION,
  UNIT_EXTRA_STRIDE_I32,
  computeTidebreakSnapshotBytes,
  validateTidebreakConfig,
} from './config.ts';
import {
  UE_META,
  allocateSimBuffers,
  rebuildFlows,
  syncFlowCosts,
} from './state.ts';
import type { TidebreakSimState } from './state.ts';

export function hashTidebreakState(state: TidebreakSimState): StateDigest {
  let s0: number = FNV1A_OFFSET_BASIS;
  s0 = fnv1aU32(s0, state.tick);
  s0 = fnv1aU32(s0, state.branchId);
  s0 = fnv1aU32(s0, state.seed);
  s0 = fnv1aU32(s0, state.prng.hash());
  s0 = fnv1aU32(s0, state.gridSize);
  s0 = fnv1aU32(s0, state.maxUnits);
  s0 = fnv1aU32(s0, state.tickHz);
  s0 = fnv1aU32(s0, state.activeUnits);
  s0 = fnv1aU32(s0, state.structureCount);
  s0 = fnv1aI32(s0, state.coreHp);
  s0 = fnv1aI32(s0, state.coreMaxHp);
  s0 = fnv1aI32(s0, state.resources);
  s0 = fnv1aU32(s0, state.wave);
  s0 = fnv1aU32(s0, state.kills);
  s0 = fnv1aU32(s0, state.matchStatus);
  s0 = fnv1aI32(s0, state.beaconX);
  s0 = fnv1aI32(s0, state.beaconY);
  s0 = fnv1aU32(s0, state.wallCount);
  s0 = fnv1aU32(s0, state.worldVersion);
  s0 = fnv1aU32(s0, state.terrainVersion);

  const s1 = fnv1aBytes(state.grid, 0, state.gridSize * state.gridSize, FNV1A_OFFSET_BASIS);
  const s2 = fnv1aI32Array(
    state.structs,
    state.structureCount * STRUCT_STRIDE_I32,
    FNV1A_OFFSET_BASIS,
  );

  let s3: number = FNV1A_OFFSET_BASIS;
  s3 = fnv1aI32Array(state.posX, state.activeUnits, s3);
  s3 = fnv1aI32Array(state.posY, state.activeUnits, s3);
  s3 = fnv1aI32Array(state.unitExtra, state.activeUnits * UNIT_EXTRA_STRIDE_I32, s3);

  let s4: number = FNV1A_OFFSET_BASIS;
  s4 = fnv1aU32(s4, state.enemyFlow.hash());
  s4 = fnv1aU32(s4, state.friendlyFlow.hash());
  return createStateDigest(s0, s1, s2, s3, s4);
}

export function serializeTidebreakStateInto(state: TidebreakSimState, dest: Uint8Array): number {
  const cells = state.gridSize * state.gridSize;
  const total = computeTidebreakSnapshotBytes(state.gridSize, state.activeUnits);
  if (dest.byteLength < total) {
    throw new RangeError(`dest too small: ${dest.byteLength} < ${total}`);
  }
  const dv = new DataView(dest.buffer, dest.byteOffset, total);
  const [p0, p1, p2, p3] = state.prng.getState();
  const hdr = [
    TIDEBREAK_SNAPSHOT_MAGIC,
    TIDEBREAK_SNAPSHOT_VERSION,
    state.tick,
    state.branchId,
    state.seed,
    p0,
    p1,
    p2,
    p3,
    state.gridSize,
    state.maxUnits,
    state.tickHz,
    state.activeUnits,
    state.structureCount,
    state.coreHp,
    state.coreMaxHp,
    state.resources,
    state.wave,
    state.kills,
    state.matchStatus,
    state.beaconX,
    state.beaconY,
    state.wallCount,
    state.worldVersion,
    state.terrainVersion,
    0,
  ];
  for (let i = 0; i < hdr.length; i += 1) {
    dv.setUint32(i * 4, (hdr[i] ?? 0) >>> 0, true);
  }

  let off: number = SNAPSHOT_HEADER_BYTES;
  dest.set(state.grid.subarray(0, cells), off);
  off += cells;

  const writeI32 = (arr: Int32Array, count: number): void => {
    for (let i = 0; i < count; i += 1) {
      dv.setInt32(off, arr[i] ?? 0, true);
      off += 4;
    }
  };
  writeI32(state.structs, MAX_STRUCTURES * STRUCT_STRIDE_I32);
  writeI32(state.posX, state.activeUnits);
  writeI32(state.posY, state.activeUnits);
  writeI32(state.unitExtra, state.activeUnits * UNIT_EXTRA_STRIDE_I32);
  return total;
}

export function serializeTidebreakState(state: TidebreakSimState): Uint8Array {
  const out = new Uint8Array(computeTidebreakSnapshotBytes(state.gridSize, state.activeUnits));
  serializeTidebreakStateInto(state, out);
  return out;
}

export function deserializeTidebreakStateInPlace(
  state: TidebreakSimState,
  src: Uint8Array,
): void {
  if (src.byteLength < SNAPSHOT_HEADER_BYTES) {
    throw new RangeError(`snapshot too short: ${src.byteLength}`);
  }
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  if (
    dv.getUint32(0, true) !== TIDEBREAK_SNAPSHOT_MAGIC ||
    dv.getUint32(4, true) !== TIDEBREAK_SNAPSHOT_VERSION
  ) {
    throw new RangeError('invalid snapshot header');
  }
  const gridSize = dv.getUint32(36, true);
  const maxUnits = dv.getUint32(40, true);
  const tickHz = dv.getUint32(44, true);
  const activeUnits = dv.getUint32(48, true);
  const structureCount = dv.getUint32(52, true);
  validateTidebreakConfig({ gridSize, maxUnits, tickHz, initialUnits: 0 });
  if (activeUnits > maxUnits || structureCount > MAX_STRUCTURES || dv.getUint32(100, true) !== 0) {
    throw new RangeError('invalid snapshot bounds');
  }
  if (src.byteLength !== computeTidebreakSnapshotBytes(gridSize, activeUnits)) {
    throw new RangeError('snapshot length mismatch');
  }

  state.gridSize = gridSize;
  state.maxUnits = maxUnits;
  state.tickHz = tickHz;
  allocateSimBuffers(state, gridSize, maxUnits);

  state.tick = dv.getUint32(8, true);
  state.branchId = dv.getUint32(12, true);
  state.seed = dv.getUint32(16, true);
  state.prng.setState(
    dv.getUint32(20, true),
    dv.getUint32(24, true),
    dv.getUint32(28, true),
    dv.getUint32(32, true),
  );
  state.activeUnits = activeUnits;
  state.structureCount = structureCount;
  state.coreHp = dv.getInt32(56, true);
  state.coreMaxHp = dv.getInt32(60, true);
  state.resources = dv.getInt32(64, true);
  state.wave = dv.getUint32(68, true);
  state.kills = dv.getUint32(72, true);
  const rawStatus = dv.getUint32(76, true);
  state.matchStatus =
    rawStatus === MATCH_VICTORY
      ? MATCH_VICTORY
      : rawStatus === MATCH_DEFEAT
        ? MATCH_DEFEAT
        : MATCH_ACTIVE;
  state.beaconX = dv.getInt32(80, true);
  state.beaconY = dv.getInt32(84, true);
  state.wallCount = dv.getUint32(88, true);
  state.worldVersion = dv.getUint32(92, true);
  state.terrainVersion = dv.getUint32(96, true);

  const cells = gridSize * gridSize;
  let off: number = SNAPSHOT_HEADER_BYTES;
  state.grid.set(src.subarray(off, off + cells), 0);
  off += cells;

  const readI32 = (arr: Int32Array, count: number): void => {
    for (let i = 0; i < count; i += 1) {
      arr[i] = dv.getInt32(off, true);
      off += 4;
    }
  };
  readI32(state.structs, MAX_STRUCTURES * STRUCT_STRIDE_I32);
  readI32(state.posX, activeUnits);
  readI32(state.posY, activeUnits);
  readI32(state.unitExtra, activeUnits * UNIT_EXTRA_STRIDE_I32);

  let fCount = 0;
  let eCount = 0;
  for (let i = 0; i < activeUnits; i += 1) {
    if (((state.unitExtra[i * UNIT_EXTRA_STRIDE_I32 + UE_META] ?? 0) & 0x3) === TEAM_FRIENDLY) {
      fCount += 1;
    } else {
      eCount += 1;
    }
  }
  state.friendlyUnits = fCount;
  state.enemyUnits = eCount;
  state.fxCount = 0;
  syncFlowCosts(state);
  rebuildFlows(state, true, true, true);
}
