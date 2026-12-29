import { FX_STRIDE_I32, UNIT_STRIDE_BYTES, UNIT_STRIDE_I32 } from '@terribleturtles/ironstep/sim';
import type { PackedFrameMeta } from '@terribleturtles/ironstep/sim';
import {
  MAX_PACKED_RENDER_UNITS,
  STRUCT_HIVE,
  STRUCT_SPAWNER,
  STRUCT_STRIDE_I32,
  STRUCT_TURRET,
  UNIT_EXTRA_STRIDE_I32,
  computeTidebreakSnapshotBytes,
} from './config.ts';
import type { TidebreakHudState, TidebreakWorldDelta } from './config.ts';
import { hashTidebreakState } from './snapshot.ts';
import {
  ST_HP,
  ST_KIND_TEAM,
  UE_FLASH,
  UE_HP,
  UE_META,
  UE_PREV_X,
  UE_PREV_Y,
} from './state.ts';
import type { TidebreakSimState } from './state.ts';

export function getTidebreakRenderBufferByteLength(maxUnits: number): number {
  return Math.min(maxUnits, MAX_PACKED_RENDER_UNITS) * UNIT_STRIDE_BYTES;
}

export function packTidebreakRenderFrame(
  state: TidebreakSimState,
  unitBuf: ArrayBuffer,
  lastWorldVersion: number,
  lastTerrainVersion = -1,
): PackedFrameMeta<TidebreakWorldDelta, TidebreakHudState> {
  const out = new Int32Array(unitBuf);
  const maxOut = Math.min(Math.trunc(out.length / UNIT_STRIDE_I32), MAX_PACKED_RENDER_UNITS);
  const { minX, minY, maxX, maxY } = state.viewport;
  const ux = state.unitExtra;

  let visible = 0;
  for (let i = 0; i < state.activeUnits && visible < maxOut; i += 1) {
    const x = state.posX[i] ?? 0;
    const y = state.posY[i] ?? 0;
    if (x < minX || x > maxX || y < minY || y > maxY) continue;
    const b = visible * UNIT_STRIDE_I32;
    const e = i * UNIT_EXTRA_STRIDE_I32;
    const meta = ux[e + UE_META] ?? 0;
    const flash = ((ux[e + UE_FLASH] ?? 0) & 0xff) > 0 ? 1 : 0;
    out[b] = ux[e + UE_PREV_X] ?? x;
    out[b + 1] = ux[e + UE_PREV_Y] ?? y;
    out[b + 2] = x;
    out[b + 3] = y;
    out[b + 4] = (meta & 0x3f) | (flash << 6);
    out[b + 5] = ux[e + UE_HP] ?? 0;
    visible += 1;
  }

  let hivesAlive = 0;
  let hivesTotal = 0;
  let spawnerCount = 0;
  let turretCount = 0;
  for (let s = 0; s < state.structureCount; s += 1) {
    const sb = s * STRUCT_STRIDE_I32;
    const kind = (state.structs[sb + ST_KIND_TEAM] ?? 0) & 0xff;
    const shp = state.structs[sb + ST_HP] ?? 0;
    if (kind === STRUCT_HIVE) {
      hivesTotal += 1;
      if (shp > 0) hivesAlive += 1;
    } else if (kind === STRUCT_SPAWNER && shp > 0) {
      spawnerCount += 1;
    } else if (kind === STRUCT_TURRET && shp > 0) {
      turretCount += 1;
    }
  }

  const needGrid = lastTerrainVersion !== state.terrainVersion;
  const needWorld =
    needGrid || lastWorldVersion !== state.worldVersion || hivesAlive !== hivesTotal;
  const worldDelta: TidebreakWorldDelta | null = needWorld
    ? {
        gridSize: state.gridSize,
        grid: needGrid ? state.grid.slice(0, state.gridSize * state.gridSize) : null,
        structures: state.structs.slice(0, state.structureCount * STRUCT_STRIDE_I32),
        structureCount: state.structureCount,
        beaconX: state.beaconX,
        beaconY: state.beaconY,
      }
    : null;

  return {
    tick: state.tick,
    branchId: state.branchId,
    activeUnits: visible,
    worldVersion: state.worldVersion,
    terrainVersion: state.terrainVersion,
    worldDelta,
    fxEvents: state.fxCount > 0 ? state.fxBuf.slice(0, state.fxCount * FX_STRIDE_I32) : null,
    hud: {
      tick: state.tick,
      gridSize: state.gridSize,
      maxUnits: state.maxUnits,
      totalUnits: state.activeUnits,
      visibleUnits: visible,
      friendlyUnits: state.friendlyUnits,
      enemyUnits: state.enemyUnits,
      coreHp: state.coreHp,
      coreMaxHp: state.coreMaxHp,
      resources: state.resources,
      wave: state.wave,
      kills: state.kills,
      hivesAlive,
      hivesTotal,
      spawnerCount,
      turretCount,
      wallCount: state.wallCount,
      matchStatus: state.matchStatus,
      beaconX: state.beaconX,
      beaconY: state.beaconY,
      rebuiltFlowThisTick: state.rebuiltFlowThisTick,
      snapshotBytesEstimate: computeTidebreakSnapshotBytes(state.gridSize, state.activeUnits),
    },
    hashes: hashTidebreakState(state),
  };
}
