import {
  COS_LUT_Q10,
  FX_STRIDE_I32,
  Q10_HALF,
  Q10_SCALE,
  Q10_SHIFT,
  SIN_LUT_Q10,
  clampInt,
  mulQ10,
} from '@terribleturtles/ironstep/sim';
import { COST_OPEN } from '@terribleturtles/ironstep/spatial';
import {
  FX_SPAWN_PULSE,
  FX_TURRET_PULSE,
  MAX_FX_EVENTS_PER_TICK,
  STRUCT_HIVE,
  STRUCT_LURE,
  STRUCT_SPAWNER,
  STRUCT_STRIDE_I32,
  STRUCT_TURRET,
  TEAM_ENEMY,
  TEAM_FRIENDLY,
  TIDEBREAK_TUNING,
  TILE_CORE,
  TILE_EMPTY,
  TILE_HIVE,
  UNIT_BREACHER,
  UNIT_EXTRA_STRIDE_I32,
  UNIT_SWARMER,
} from './config.ts';
import {
  ST_CD,
  ST_HP,
  ST_KIND_TEAM,
  ST_X,
  ST_Y,
  UE_FLASH,
  UE_HP,
  UE_META,
  UE_PREV_X,
  UE_PREV_Y,
  UE_VX,
  UE_VY,
  isWallCell,
  rebuildFlows,
  spawnUnit,
} from './state.ts';
import type { TidebreakSimState } from './state.ts';

export function stepTidebreakStructures(state: TidebreakSimState): void {
  const g = state.gridSize;
  const maxCoord = (g - 1) * Q10_SCALE - 1;
  const friendlyCap = Math.trunc((state.maxUnits * TIDEBREAK_TUNING.friendlyCapPct) / 100);
  const enemyCap = state.maxUnits - friendlyCap;
  const batchBase = clampInt(Math.trunc(state.maxUnits / 800), 2, 96);
  const shouldSpawn = state.tick % TIDEBREAK_TUNING.spawnIntervalTicks === 0;

  for (let s = 0; s < state.structureCount; s += 1) {
    const b = s * STRUCT_STRIDE_I32;
    if ((state.structs[b + ST_HP] ?? 0) <= 0) continue;
    const kind = (state.structs[b + ST_KIND_TEAM] ?? 0) & 0xff;
    const sx = state.structs[b + ST_X] ?? 0;
    const sy = state.structs[b + ST_Y] ?? 0;

    if (kind === STRUCT_TURRET) {
      const cd = (state.structs[b + ST_CD] ?? 0) - 1;
      if (cd > 0) {
        state.structs[b + ST_CD] = cd;
        continue;
      }
      const cxQ = (sx << Q10_SHIFT) + Q10_HALF;
      const cyQ = (sy << Q10_SHIFT) + Q10_HALF;
      const found = state.spatialGrid.queryRadius(
        cxQ,
        cyQ,
        TIDEBREAK_TUNING.turretRangeQ10,
        state.posX,
        state.posY,
        state.turretQueryOut,
        TIDEBREAK_TUNING.turretMaxTargets,
      );
      let hits = 0;
      let lx = cxQ;
      let ly = cyQ;
      for (let k = 0; k < found; k += 1) {
        const uid = state.turretQueryOut[k] ?? 0;
        const e = uid * UNIT_EXTRA_STRIDE_I32;
        if (((state.unitExtra[e + UE_META] ?? 0) & 0x3) !== TEAM_ENEMY) continue;
        const uhp = state.unitExtra[e + UE_HP] ?? 0;
        if (uhp <= 0) continue;
        state.unitExtra[e + UE_HP] = uhp - TIDEBREAK_TUNING.turretDamage;
        state.unitExtra[e + UE_FLASH] = ((state.unitExtra[e + UE_FLASH] ?? 0) & ~0xff) | 4;
        lx = state.posX[uid] ?? cxQ;
        ly = state.posY[uid] ?? cyQ;
        hits += 1;
      }
      if (hits > 0) {
        state.structs[b + ST_CD] = TIDEBREAK_TUNING.turretCooldownTicks;
        if (state.fxCount < MAX_FX_EVENTS_PER_TICK) {
          const fb = state.fxCount * FX_STRIDE_I32;
          state.fxBuf[fb] = FX_TURRET_PULSE;
          state.fxBuf[fb + 1] = cxQ;
          state.fxBuf[fb + 2] = cyQ;
          state.fxBuf[fb + 3] = lx;
          state.fxBuf[fb + 4] = ly;
          state.fxBuf[fb + 5] = hits;
          state.fxCount += 1;
        }
      }
    } else if (kind === STRUCT_SPAWNER && shouldSpawn) {
      let n = 0;
      while (
        n < batchBase &&
        state.friendlyUnits < friendlyCap &&
        state.activeUnits < state.maxUnits
      ) {
        const ux = clampInt(
          (sx + state.prng.nextRange(-2, 2)) * Q10_SCALE + state.prng.nextInt(Q10_SCALE),
          Q10_SCALE,
          maxCoord,
        );
        const uy = clampInt(
          (sy + state.prng.nextRange(-2, 2)) * Q10_SCALE + state.prng.nextInt(Q10_SCALE),
          Q10_SCALE,
          maxCoord,
        );
        spawnUnit(state, TEAM_FRIENDLY, UNIT_SWARMER, ux, uy, s);
        n += 1;
      }
      if (n > 0 && (state.tick + s * 5) % 20 === 0 && state.fxCount < MAX_FX_EVENTS_PER_TICK) {
        const fb = state.fxCount * FX_STRIDE_I32;
        state.fxBuf[fb] = FX_SPAWN_PULSE;
        state.fxBuf[fb + 1] = (sx << Q10_SHIFT) + Q10_HALF;
        state.fxBuf[fb + 2] = (sy << Q10_SHIFT) + Q10_HALF;
        state.fxBuf[fb + 3] = n;
        state.fxBuf[fb + 4] = 0;
        state.fxBuf[fb + 5] = 0;
        state.fxCount += 1;
      }
    } else if (kind === STRUCT_HIVE && shouldSpawn) {
      const enemyBatch = batchBase + clampInt(state.wave - 1, 0, 24);
      let n = 0;
      while (
        n < enemyBatch &&
        state.enemyUnits < enemyCap &&
        state.activeUnits < state.maxUnits
      ) {
        const ux = clampInt(
          (sx + state.prng.nextRange(-3, 3)) * Q10_SCALE + state.prng.nextInt(Q10_SCALE),
          Q10_SCALE,
          maxCoord,
        );
        const uy = clampInt(
          (sy + state.prng.nextRange(-3, 3)) * Q10_SCALE + state.prng.nextInt(Q10_SCALE),
          Q10_SCALE,
          maxCoord,
        );
        spawnUnit(
          state,
          TEAM_ENEMY,
          (state.tick + n) % 6 === 0 ? UNIT_BREACHER : UNIT_SWARMER,
          ux,
          uy,
          s,
        );
        n += 1;
      }
    }
  }
}

export function stepTidebreakUnits(state: TidebreakSimState): void {
  const g = state.gridSize;
  const minCoord = Q10_SCALE;
  const maxCoord = (g - 1) * Q10_SCALE - 1;
  const cx = g >> 1;
  const cy = g >> 1;
  const cellStart = state.spatialGrid.cellStart;
  const cellCursor = state.spatialGrid.cellCursor;
  const sortedIds = state.spatialGrid.sortedUnitIds;
  const grid = state.grid;
  const uxArr = state.unitExtra;
  const maxDelta = TIDEBREAK_TUNING.maxStepDeltaQ10;
  let terrainBreached = false;
  let hiveDestroyed = false;

  let lureCount = 0;
  for (let s = 0; s < state.structureCount && lureCount < 16; s += 1) {
    const sb = s * STRUCT_STRIDE_I32;
    if (
      ((state.structs[sb + ST_KIND_TEAM] ?? 0) & 0xff) === STRUCT_LURE &&
      (state.structs[sb + ST_HP] ?? 0) > 0
    ) {
      state.activeLureSlots[lureCount] = s;
      state.activeLureX[lureCount] = state.structs[sb + ST_X] ?? 0;
      state.activeLureY[lureCount] = state.structs[sb + ST_Y] ?? 0;
      lureCount += 1;
    }
  }
  const beaconOrbitR2 =
    TIDEBREAK_TUNING.beaconOrbitRadiusTiles * TIDEBREAK_TUNING.beaconOrbitRadiusTiles;
  const beaconInnerR2 =
    TIDEBREAK_TUNING.beaconInnerRadiusTiles * TIDEBREAK_TUNING.beaconInnerRadiusTiles;
  const lureRangeR2 = TIDEBREAK_TUNING.lureRangeTiles * TIDEBREAK_TUNING.lureRangeTiles;
  const lureFeedR2 = TIDEBREAK_TUNING.lureFeedRadiusTiles * TIDEBREAK_TUNING.lureFeedRadiusTiles;

  for (let i = 0; i < state.activeUnits; i += 1) {
    const px = state.posX[i] ?? 0;
    const py = state.posY[i] ?? 0;
    const e = i * UNIT_EXTRA_STRIDE_I32;
    uxArr[e + UE_PREV_X] = px;
    uxArr[e + UE_PREV_Y] = py;
    if ((uxArr[e + UE_HP] ?? 0) <= 0) continue;

    const meta = uxArr[e + UE_META] ?? 0;
    const team = meta & 0x3;
    const kind = (meta >>> 2) & 0xf;
    const flWord = uxArr[e + UE_FLASH] ?? 0;
    if ((flWord & 0xff) > 0) uxArr[e + UE_FLASH] = (flWord & ~0xff) | ((flWord & 0xff) - 1);

    const tx = clampInt(px >> Q10_SHIFT, 0, g - 1);
    const ty = clampInt(py >> Q10_SHIFT, 0, g - 1);
    const flow = team === TEAM_FRIENDLY ? state.friendlyFlow : state.enemyFlow;
    flow.sampleVectorQ10(tx, ty, state.flowVec, 0);
    let steerX = state.flowVec[0] ?? 0;
    let steerY = state.flowVec[1] ?? 0;

    // Replace 8-direction octile quantization with smooth 360-degree radial steering in open water
    // while preserving exact FlowField pathing whenever routing around walls.
    const goalBaseX = team === TEAM_FRIENDLY ? state.beaconX : cx;
    const goalBaseY = team === TEAM_FRIENDLY ? state.beaconY : cy;
    const spreadAng = (i * 7) & 255;
    const goalX = goalBaseX + ((COS_LUT_Q10[spreadAng] ?? 0) >> 7);
    const goalY = goalBaseY + ((SIN_LUT_Q10[spreadAng] ?? 0) >> 7);
    const rdx = goalX - tx;
    const rdy = goalY - ty;
    const arx = rdx < 0 ? -rdx : rdx;
    const ary = rdy < 0 ? -rdy : rdy;
    const rMax = arx > ary ? arx : ary;
    const rMin = arx > ary ? ary : arx;
    const rLen = rMax + ((rMin * 3) >> 3);
    if (rLen > 2) {
      const radX = Math.trunc((rdx * Q10_SCALE) / rLen);
      const radY = Math.trunc((rdy * Q10_SCALE) / rLen);
      const dot = (steerX * radX + steerY * radY) >> Q10_SHIFT;
      if (dot >= 450) {
        const stepX = radX > 256 ? 1 : radX < -256 ? -1 : 0;
        const stepY = radY > 256 ? 1 : radY < -256 ? -1 : 0;
        const p1x = clampInt(tx + stepX, 0, g - 1);
        const p1y = clampInt(ty + stepY, 0, g - 1);
        const p2x = clampInt(tx + stepX * 2, 0, g - 1);
        const p2y = clampInt(ty + stepY * 2, 0, g - 1);
        if (
          !isWallCell(grid[p1y * g + p1x] ?? TILE_EMPTY) &&
          !isWallCell(grid[p2y * g + p2x] ?? TILE_EMPTY)
        ) {
          steerX = radX;
          steerY = radY;
        }
      }
    }

    if (team === TEAM_FRIENDLY) {
      const bdx = tx - state.beaconX;
      const bdy = ty - state.beaconY;
      const bd2 = bdx * bdx + bdy * bdy;
      if (bd2 <= beaconOrbitR2) {
        steerX = (-bdy * 64) | 0;
        steerY = (bdx * 64) | 0;
        if (bd2 < beaconInnerR2) {
          if (bdx === 0 && bdy === 0) {
            const oa = (i * 19) & 255;
            steerX = (steerX + ((COS_LUT_Q10[oa] ?? 0) >> 1)) | 0;
            steerY = (steerY + ((SIN_LUT_Q10[oa] ?? 0) >> 1)) | 0;
          } else {
            steerX = (steerX + bdx * 110) | 0;
            steerY = (steerY + bdy * 110) | 0;
          }
        }
      }
    } else if (lureCount > 0) {
      let bestIdx = -1;
      let bestD2 = lureRangeR2 + 1;
      for (let l = 0; l < lureCount; l += 1) {
        const slot = state.activeLureSlots[l] ?? 0;
        if ((state.structs[slot * STRUCT_STRIDE_I32 + ST_HP] ?? 0) <= 0) continue;
        const ldx = (state.activeLureX[l] ?? 0) - tx;
        const ldy = (state.activeLureY[l] ?? 0) - ty;
        const d2 = ldx * ldx + ldy * ldy;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestIdx = l;
        }
      }
      if (bestIdx >= 0) {
        const ldx = (state.activeLureX[bestIdx] ?? 0) - tx;
        const ldy = (state.activeLureY[bestIdx] ?? 0) - ty;
        if (bestD2 <= lureFeedR2) {
          steerX = (-ldy * 96 + ldx * 32) | 0;
          steerY = (ldx * 96 + ldy * 32) | 0;
          if (((state.tick + i) & 3) === 0) {
            const sb = (state.activeLureSlots[bestIdx] ?? 0) * STRUCT_STRIDE_I32;
            const nextLureHp = (state.structs[sb + ST_HP] ?? 0) - 1;
            if (nextLureHp <= 0) {
              state.structs[sb + ST_HP] = 0;
              hiveDestroyed = true;
            } else {
              state.structs[sb + ST_HP] = nextLureHp;
            }
          }
        } else {
          steerX = clampInt(ldx * 48, -1024, 1024);
          steerY = clampInt(ldy * 48, -1024, 1024);
        }
      }
    }

    const wAng = (i * 13 + (state.tick >>> 2)) & 255;
    steerX = (steerX + ((COS_LUT_Q10[wAng] ?? 0) >> 2)) | 0;
    steerY = (steerY + ((SIN_LUT_Q10[wAng] ?? 0) >> 2)) | 0;

    const cell = ty * g + tx;
    const start = cellStart[cell] ?? 0;
    const end = cellCursor[cell] ?? 0;
    let sepX = 0;
    let sepY = 0;
    let engaged = false;
    let checked = 0;

    for (let k = start; k < end && checked < 6; k += 1) {
      const other = sortedIds[k] ?? 0;
      if (other === i) continue;
      const oe = other * UNIT_EXTRA_STRIDE_I32;
      const otherHp = uxArr[oe + UE_HP] ?? 0;
      if (otherHp <= 0) continue;
      checked += 1;
      if (((uxArr[oe + UE_META] ?? 0) & 0x3) !== team) {
        const dmg =
          team === TEAM_FRIENDLY
            ? TIDEBREAK_TUNING.friendlyDamage
            : kind === UNIT_BREACHER
              ? TIDEBREAK_TUNING.enemyBreacherDamage
              : TIDEBREAK_TUNING.enemySwarmerDamage;
        uxArr[oe + UE_HP] = otherHp - dmg;
        uxArr[oe + UE_FLASH] = ((uxArr[oe + UE_FLASH] ?? 0) & ~0xff) | 4;
        engaged = true;
        break;
      }
      const dx = px - (state.posX[other] ?? 0);
      const dy = py - (state.posY[other] ?? 0);
      sepX = (sepX + (dx > 0 ? 240 : dx < 0 ? -240 : (i & 1) === 0 ? 120 : -120)) | 0;
      sepY = (sepY + (dy > 0 ? 240 : dy < 0 ? -240 : (i & 2) === 0 ? 120 : -120)) | 0;
    }

    const baseSpeed =
      team === TEAM_FRIENDLY
        ? TIDEBREAK_TUNING.friendlySpeedQ10
        : kind === UNIT_BREACHER
          ? TIDEBREAK_TUNING.enemyBreacherSpeedQ10
          : TIDEBREAK_TUNING.enemySwarmerSpeedQ10;
    const jitter = ((Math.imul(i, 2654435761) >>> 24) & 63) - 32;
    const speed = (baseSpeed + ((baseSpeed * jitter) >> 8)) | 0;
    steerX = (steerX + sepX) | 0;
    steerY = (steerY + sepY) | 0;
    let vx = (mulQ10(uxArr[e + UE_VX] ?? 0, 560) + mulQ10(steerX, speed)) | 0;
    let vy = (mulQ10(uxArr[e + UE_VY] ?? 0, 560) + mulQ10(steerY, speed)) | 0;
    if (engaged) {
      vx >>= 1;
      vy >>= 1;
    }
    vx = clampInt(vx, -maxDelta, maxDelta);
    vy = clampInt(vy, -maxDelta, maxDelta);

    const nx = clampInt((px + vx) | 0, minCoord, maxCoord);
    const ny = clampInt((py + vy) | 0, minCoord, maxCoord);
    const ntx = nx >> Q10_SHIFT;
    const nty = ny >> Q10_SHIFT;
    const nCell = nty * g + ntx;
    const dest = grid[nCell] ?? TILE_EMPTY;

    if (isWallCell(dest)) {
      if (team === TEAM_ENEMY) {
        const rem =
          dest -
          (kind === UNIT_BREACHER
            ? TIDEBREAK_TUNING.breacherWallDamage
            : TIDEBREAK_TUNING.enemyWallDamage);
        if (rem <= 0) {
          grid[nCell] = TILE_EMPTY;
          state.enemyFlow.costField[nCell] = COST_OPEN;
          state.enemyFlow.markDirtyCell(nCell);
          state.friendlyFlow.costField[nCell] = COST_OPEN;
          state.friendlyFlow.markDirtyCell(nCell);
          state.wallCount -= 1;
          terrainBreached = true;
        } else {
          grid[nCell] = rem;
        }
        uxArr[e + UE_VX] = 0;
        uxArr[e + UE_VY] = 0;
      } else if (!isWallCell(grid[ty * g + ntx] ?? 0)) {
        state.posX[i] = nx;
        uxArr[e + UE_VX] = vx;
        uxArr[e + UE_VY] = 0;
      } else if (!isWallCell(grid[nty * g + tx] ?? 0)) {
        state.posY[i] = ny;
        uxArr[e + UE_VX] = 0;
        uxArr[e + UE_VY] = vy;
      } else {
        uxArr[e + UE_VX] = 0;
        uxArr[e + UE_VY] = 0;
      }
      continue;
    }

    state.posX[i] = nx;
    state.posY[i] = ny;
    uxArr[e + UE_VX] = vx;
    uxArr[e + UE_VY] = vy;

    if (
      team === TEAM_ENEMY &&
      (dest === TILE_CORE || (Math.abs(ntx - cx) <= 2 && Math.abs(nty - cy) <= 2))
    ) {
      state.coreHp -= kind === UNIT_BREACHER ? 24 : 10;
      uxArr[e + UE_HP] = 0;
    } else if (team === TEAM_FRIENDLY && dest === TILE_HIVE) {
      for (let s = 0; s < state.structureCount; s += 1) {
        const b = s * STRUCT_STRIDE_I32;
        if (((state.structs[b + ST_KIND_TEAM] ?? 0) & 0xff) !== STRUCT_HIVE) continue;
        const shp = state.structs[b + ST_HP] ?? 0;
        if (shp <= 0) continue;
        const hx = state.structs[b + ST_X] ?? 0;
        const hy = state.structs[b + ST_Y] ?? 0;
        if (Math.abs(ntx - hx) <= 2 && Math.abs(nty - hy) <= 2) {
          const nextHp = shp - TIDEBREAK_TUNING.friendlyDamage;
          if (nextHp <= 0) {
            state.structs[b + ST_HP] = 0;
            state.resources += TIDEBREAK_TUNING.hiveKillReward;
            for (let dy = -1; dy <= 1; dy += 1) {
              for (let dx = -1; dx <= 1; dx += 1) {
                const hc = (hy + dy) * g + (hx + dx);
                if (grid[hc] === TILE_HIVE) {
                  grid[hc] = TILE_EMPTY;
                  terrainBreached = true;
                }
              }
            }
            hiveDestroyed = true;
          } else {
            state.structs[b + ST_HP] = nextHp;
          }
          break;
        }
      }
    }
  }

  if (terrainBreached) {
    state.terrainVersion = (state.terrainVersion + 1) >>> 0;
    rebuildFlows(state, true, true, false);
    state.rebuiltFlowThisTick = true;
  }
  if (hiveDestroyed) state.worldVersion = (state.worldVersion + 1) >>> 0;
}

export function compactDeadTidebreakUnits(state: TidebreakSimState): void {
  let i = 0;
  const ux = state.unitExtra;
  while (i < state.activeUnits) {
    const e = i * UNIT_EXTRA_STRIDE_I32;
    if ((ux[e + UE_HP] ?? 0) > 0) {
      i += 1;
      continue;
    }
    if (((ux[e + UE_META] ?? 0) & 0x3) === TEAM_FRIENDLY) {
      state.friendlyUnits -= 1;
    } else {
      state.enemyUnits -= 1;
      state.kills = (state.kills + 1) >>> 0;
      state.resources += TIDEBREAK_TUNING.enemyKillReward;
    }
    const last = state.activeUnits - 1;
    state.activeUnits = last;
    if (i < last) {
      state.posX[i] = state.posX[last] ?? 0;
      state.posY[i] = state.posY[last] ?? 0;
      const le = last * UNIT_EXTRA_STRIDE_I32;
      for (let f = 0; f < UNIT_EXTRA_STRIDE_I32; f += 1) {
        ux[e + f] = ux[le + f] ?? 0;
      }
    }
  }
}

export function countAliveHives(state: TidebreakSimState): number {
  let hivesAlive = 0;
  for (let s = 0; s < state.structureCount; s += 1) {
    const b = s * STRUCT_STRIDE_I32;
    if (
      ((state.structs[b + ST_KIND_TEAM] ?? 0) & 0xff) === STRUCT_HIVE &&
      (state.structs[b + ST_HP] ?? 0) > 0
    ) {
      hivesAlive += 1;
    }
  }
  return hivesAlive;
}
